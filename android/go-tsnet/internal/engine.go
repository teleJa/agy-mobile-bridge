package internal

import (
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"tailscale.com/client/local"
	"tailscale.com/ipn/ipnstate"
	"tailscale.com/tsnet"
)

const (
	DefaultHostname = "agy-android"

	StateStopped    = "stopped"
	StateStarting   = "starting"
	StateNeedsLogin = "needs_login"
	StateRunning    = "running"
	StateError      = "error"

	logFileName       = "android-tsnet.log"
	logMaxBytes       = 2 * 1024 * 1024 // rotate/trim when exceeding 2 MiB
	logKeepBytes      = 512 * 1024      // keep newest 512 KiB on trim
	authLogScanWindow = 256 * 1024
	defaultLogTailMax = 16 * 1024
	hardLogTailMax    = 256 * 1024
	statusPollEvery   = 2 * time.Second
	probeTimeout      = 5 * time.Second
)

// AuthURLPattern matches Tailscale interactive login URLs emitted in UserLogf.
var AuthURLPattern = regexp.MustCompile(`https://login\.tailscale\.com/a/[A-Za-z0-9]+`)

// EngineError carries a machine-readable code alongside a human-readable error.
type EngineError struct {
	Code    string
	Message string
}

func (e *EngineError) Error() string { return e.Message }

func newEngineError(code, msg string) *EngineError {
	return &EngineError{Code: code, Message: msg}
}

// EngineSnapshot matches the frozen Kotlin EngineSnapshot JSON contract.
type EngineSnapshot struct {
	State        string `json:"state"`
	BackendState string `json:"backendState"`
	Hostname     string `json:"hostname"`
	TailscaleIP  string `json:"tailscaleIp"`
	DNSName      string `json:"dnsName"`
	TailnetName  string `json:"tailnetName"`
	AuthURL      string `json:"authUrl"`
	ProxyOrigin  string `json:"proxyOrigin"`
	TargetOrigin string `json:"targetOrigin"`
	TargetHost   string `json:"targetHost"`
	LastError    string `json:"lastError"`
}

// ConnectResult matches the frozen Kotlin ConnectResult JSON contract.
type ConnectResult struct {
	ProxyURL     string `json:"proxyUrl"`
	ProxyOrigin  string `json:"proxyOrigin"`
	TargetOrigin string `json:"targetOrigin"`
	TargetHost   string `json:"targetHost"`
	HasPairCode  bool   `json:"hasPairCode"`
}

// ProbeResult matches the frozen Kotlin ProbeResult JSON contract.
type ProbeResult struct {
	Reachable  bool   `json:"reachable"`
	StatusCode int    `json:"statusCode"`
	LatencyMs  int64  `json:"latencyMs"`
	Error      string `json:"error,omitempty"`
}

// LogsResult matches the frozen Kotlin LogsResult JSON contract.
type LogsResult struct {
	Logs string `json:"logs"`
}

// Engine manages the process-wide embedded tsnet node and loopback proxy.
type Engine struct {
	lifecycleMu sync.Mutex

	mu          sync.RWMutex
	filesDir    string
	logPath     string
	logWriter   *cappedLogFile
	logger      *log.Logger
	server      *tsnet.Server
	dialFn      DialContextFunc
	tlsConfig   *tls.Config
	portCands   []int
	monitorDone chan struct{}
	cancel      context.CancelFunc
	proxy       *LoopbackProxy
	state       EngineSnapshot

	// Updater state (protected by updateMu; never nested inside e.mu locks).
	updaterHTTPClient       *http.Client // optional test override; desktop bridge fallback uses tsnet.Server.Dial
	githubUpdaterHTTPClient *http.Client // optional test override; GitHub Releases uses direct HTTPS net.Dialer
	githubReleaseURL        string       // optional override; defaults to DefaultGitHubLatestReleaseURL
	updatePublicKeyHex      string       // optional override; defaults to DefaultUpdateEd25519PublicKeyHex
	pinnedCertSha256        string       // optional override; defaults to DefaultPinnedSigningCertSha256
	updateMu                sync.Mutex
	updateGen               uint64
	updateCancel            context.CancelFunc
	updateDone              chan struct{}
	updateProg              UpdateProgress
	lastCheckedManifest     *UpdateManifest
	cachedGitHubAsset       *verifiedGitHubAsset
}

// NewEngine creates an idle Engine ready to be started.
func NewEngine() *Engine {
	return &Engine{
		state: EngineSnapshot{
			State:        StateStopped,
			BackendState: "NoState",
			Hostname:     DefaultHostname,
		},
		updateProg: UpdateProgress{
			Phase: UpdatePhaseIdle,
		},
	}
}

// Start launches the embedded tsnet server persisted inside filesDir/tsnet.
// Calling Start while already active with the same filesDir is idempotent.
func (e *Engine) Start(filesDir, hostname string) (EngineSnapshot, error) {
	e.lifecycleMu.Lock()
	defer e.lifecycleMu.Unlock()

	filesDir = strings.TrimSpace(filesDir)
	if filesDir == "" {
		return e.Snapshot(), newEngineError("INVALID_ARGS", "应用私有目录路径不能为空")
	}
	hostname = sanitizeHostname(hostname)

	e.mu.RLock()
	alreadyRunning := e.server != nil && e.filesDir == filesDir
	e.mu.RUnlock()
	if alreadyRunning {
		return e.Snapshot(), nil
	}

	// Tear down any previous instance bound to a different directory.
	e.stopLocked()

	tsnetDir := filepath.Join(filesDir, "tsnet")
	logsDir := filepath.Join(filesDir, "tailscale-logs")
	tmpDir := filepath.Join(filesDir, "tmp")
	updatesDir := filepath.Join(filesDir, updatesSubdir)
	for _, dir := range []string{tsnetDir, logsDir, tmpDir, updatesDir} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			return e.Snapshot(), newEngineError("STORAGE_ERROR", fmt.Sprintf("创建目录失败 %s：%v", dir, err))
		}
	}
	_ = cleanupUpdatesDir(filesDir, 0)

	// CRITICAL Android tsnet requirement: Tailscale's log policy calls
	// UserCacheDir/Getwd and panics if TMPDIR is unavailable on Android.
	_ = os.Setenv("TS_LOGS_DIR", logsDir)
	_ = os.Setenv("TMPDIR", tmpDir)
	_ = os.Setenv("TMP", tmpDir)

	logPath := filepath.Join(filesDir, logFileName)
	logWriter, err := newCappedLogFile(logPath, logMaxBytes, logKeepBytes)
	if err != nil {
		return e.Snapshot(), newEngineError("STORAGE_ERROR", fmt.Sprintf("打开日志文件失败：%v", err))
	}
	logger := log.New(io.MultiWriter(logWriter, os.Stderr), "agy-tsnet ", log.LstdFlags|log.Lmicroseconds)

	// CRITICAL Android tsnet requirement: register UDP-dial netmon interface
	// getter before server.Start() to avoid netlinkrib permission denied.
	registerAndroidNetmon(logger)

	srv := &tsnet.Server{
		Dir:      tsnetDir,
		Hostname: hostname,
		Logf:     func(format string, args ...any) { logger.Printf("tsnet: "+format, args...) },
		UserLogf: func(format string, args ...any) { logger.Printf("tsnet-user: "+format, args...) },
	}

	if err := srv.Start(); err != nil {
		_ = srv.Close()
		_ = logWriter.Close()
		e.mu.Lock()
		e.filesDir = filesDir
		e.logPath = logPath
		e.state = EngineSnapshot{
			State:        StateError,
			BackendState: "NoState",
			Hostname:     hostname,
			LastError:    fmt.Sprintf("tsnet 启动失败：%v", err),
		}
		e.mu.Unlock()
		return e.Snapshot(), newEngineError("TSNET_START_FAILED", fmt.Sprintf("tsnet 启动失败：%v", err))
	}

	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})

	e.mu.Lock()
	e.filesDir = filesDir
	e.logPath = logPath
	e.logWriter = logWriter
	e.logger = logger
	e.server = srv
	e.dialFn = srv.Dial
	e.cancel = cancel
	e.monitorDone = done
	e.state = EngineSnapshot{
		State:        StateStarting,
		BackendState: "Starting",
		Hostname:     hostname,
	}
	e.mu.Unlock()

	logger.Printf("engine started: hostname=%s dir=%s", hostname, tsnetDir)
	go e.monitor(ctx, srv, logger, done)

	return e.Snapshot(), nil
}

// Stop shuts down the active loopback proxy and embedded tsnet server.
func (e *Engine) Stop() EngineSnapshot {
	e.lifecycleMu.Lock()
	defer e.lifecycleMu.Unlock()
	e.stopLocked()
	return e.Snapshot()
}

func (e *Engine) stopLocked() {
	e.mu.Lock()
	cancel := e.cancel
	done := e.monitorDone
	srv := e.server
	proxy := e.proxy
	lw := e.logWriter
	logger := e.logger
	hostname := e.state.Hostname
	if hostname == "" {
		hostname = DefaultHostname
	}
	e.cancel = nil
	e.monitorDone = nil
	e.server = nil
	e.dialFn = nil
	e.proxy = nil
	e.logWriter = nil
	e.logger = nil
	e.state = EngineSnapshot{
		State:        StateStopped,
		BackendState: "Stopped",
		Hostname:     hostname,
	}
	e.mu.Unlock()

	e.cancelAndWaitActiveUpdate()
	if cancel != nil {
		cancel()
	}
	if proxy != nil {
		proxy.Close()
	}
	if srv != nil {
		if logger != nil {
			logger.Printf("engine stopping tsnet server")
		}
		_ = srv.Close()
	}
	if done != nil {
		select {
		case <-done:
		case <-time.After(3 * time.Second):
		}
	}
	if lw != nil {
		_ = lw.Close()
	}
}

// ConnectQr validates qrRaw (either a desktop pairing QR URL or a saved origin),
// starts or reuses the loopback reverse proxy targeting that desktop over tsnet,
// and returns the local URL to load in the Android WebView.
func (e *Engine) ConnectQr(qrRaw string) (ConnectResult, error) {
	parsed, err := ParseQR(qrRaw)
	if err != nil {
		return ConnectResult{}, newEngineError("INVALID_QR", err.Error())
	}

	e.lifecycleMu.Lock()
	defer e.lifecycleMu.Unlock()

	e.mu.RLock()
	dialFn := e.dialFn
	tlsCfg := e.tlsConfig
	portCands := e.portCands
	logger := e.logger
	currentProxy := e.proxy
	currentState := e.state.State
	e.mu.RUnlock()

	if dialFn == nil {
		return ConnectResult{}, newEngineError("NOT_RUNNING", "内嵌 Tailscale 尚未启动，请先启动并登录 Tailscale")
	}
	if currentState != StateRunning {
		return ConnectResult{}, newEngineError("NOT_RUNNING", "内嵌 Tailscale 尚未接入网络，请完成登录后重试")
	}

	var activeProxy *LoopbackProxy
	if currentProxy != nil && currentProxy.TargetOrigin() == parsed.TargetOrigin {
		activeProxy = currentProxy
	} else {
		// Release the previous target's port before binding so the new target
		// consistently claims the primary stable port (19423).
		if currentProxy != nil {
			currentProxy.Close()
			e.mu.Lock()
			e.proxy = nil
			e.state.ProxyOrigin = ""
			e.state.TargetOrigin = ""
			e.state.TargetHost = ""
			e.mu.Unlock()
		}
		nextProxy, proxyErr := StartLoopbackProxy(ProxyOptions{
			TargetOrigin:    parsed.TargetOrigin,
			DialContext:     dialFn,
			TLSClientConfig: tlsCfg,
			Logger:          logger,
			PortCandidates:  portCands,
		})
		if proxyErr != nil {
			return ConnectResult{}, newEngineError("PROXY_START_FAILED", proxyErr.Error())
		}
		e.mu.Lock()
		e.proxy = nextProxy
		e.state.ProxyOrigin = nextProxy.ProxyOrigin()
		e.state.TargetOrigin = parsed.TargetOrigin
		e.state.TargetHost = parsed.TargetHost
		e.mu.Unlock()
		activeProxy = nextProxy
	}

	proxyURL := activeProxy.ProxyOrigin() + "/"
	if parsed.HasPairCode {
		proxyURL = activeProxy.ProxyOrigin() + "/pair#c=" + parsed.PairCode
	}

	if logger != nil {
		// Never log the pair code!
		logger.Printf("connect target=%s proxy=%s has_pair_code=%t",
			parsed.TargetOrigin, activeProxy.ProxyOrigin(), parsed.HasPairCode)
	}

	return ConnectResult{
		ProxyURL:     proxyURL,
		ProxyOrigin:  activeProxy.ProxyOrigin(),
		TargetOrigin: parsed.TargetOrigin,
		TargetHost:   parsed.TargetHost,
		HasPairCode:  parsed.HasPairCode,
	}, nil
}

// DisconnectTarget stops the active loopback reverse proxy while keeping the
// embedded tsnet node connected to the tailnet.
func (e *Engine) DisconnectTarget() EngineSnapshot {
	e.lifecycleMu.Lock()
	defer e.lifecycleMu.Unlock()

	e.mu.Lock()
	proxy := e.proxy
	logger := e.logger
	e.proxy = nil
	e.state.ProxyOrigin = ""
	e.state.TargetOrigin = ""
	e.state.TargetHost = ""
	e.mu.Unlock()

	if proxy != nil {
		proxy.Close()
		if logger != nil {
			logger.Printf("disconnected target proxy")
		}
	}
	return e.Snapshot()
}

// ProbeTarget performs a 5s HTTPS GET <targetOrigin>/health probe through tsnet.
func (e *Engine) ProbeTarget(targetOrigin string) (ProbeResult, error) {
	parsed, err := ParseQR(targetOrigin)
	if err != nil {
		return ProbeResult{}, newEngineError("INVALID_TARGET", err.Error())
	}

	e.mu.RLock()
	dialFn := e.dialFn
	tlsCfg := e.tlsConfig
	logger := e.logger
	e.mu.RUnlock()

	if dialFn == nil {
		return ProbeResult{}, newEngineError("NOT_RUNNING", "内嵌 Tailscale 尚未启动")
	}

	if tlsCfg == nil {
		tlsCfg = &tls.Config{MinVersion: tls.VersionTLS12}
	} else {
		tlsCfg = tlsCfg.Clone()
	}

	tr := &http.Transport{
		DialContext:        dialFn,
		TLSClientConfig:    tlsCfg,
		ForceAttemptHTTP2:  false,
		TLSNextProto:       make(map[string]func(authority string, c *tls.Conn) http.RoundTripper),
		DisableCompression: true,
	}
	defer tr.CloseIdleConnections()

	client := &http.Client{
		Transport: tr,
		Timeout:   probeTimeout,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}

	ctx, cancel := context.WithTimeout(context.Background(), probeTimeout)
	defer cancel()

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, parsed.TargetOrigin+"/health", nil)
	if err != nil {
		return ProbeResult{}, newEngineError("PROBE_ERROR", err.Error())
	}

	started := time.Now()
	resp, err := client.Do(req)
	latency := time.Since(started).Milliseconds()
	if err != nil {
		friendly := classifyUpstreamError(err)
		if logger != nil {
			logger.Printf("probe target=%s failed latency=%dms: %v", parsed.TargetOrigin, latency, err)
		}
		return ProbeResult{
			Reachable:  false,
			StatusCode: 0,
			LatencyMs:  latency,
			Error:      friendly,
		}, nil
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))

	reachable := resp.StatusCode >= 200 && resp.StatusCode < 300
	probeErr := ""
	if !reachable {
		switch resp.StatusCode {
		case http.StatusBadGateway, http.StatusServiceUnavailable, http.StatusGatewayTimeout:
			probeErr = errMsgBridgeNotStarted
		default:
			probeErr = fmt.Sprintf("桌面桥接服务健康检查返回异常状态（HTTP %d），请检查电脑端 Mobile Connect 服务", resp.StatusCode)
		}
	}
	if logger != nil {
		logger.Printf("probe target=%s status=%d reachable=%t latency=%dms",
			parsed.TargetOrigin, resp.StatusCode, reachable, latency)
	}
	return ProbeResult{
		Reachable:  reachable,
		StatusCode: resp.StatusCode,
		LatencyMs:  latency,
		Error:      probeErr,
	}, nil
}

// LogoutAndReset logs out the tsnet node (best-effort), shuts down tsnet and
// any active proxy, and wipes <filesDir>/tsnet so the next Start generates a
// fresh tailnet node identity and login URL.
func (e *Engine) LogoutAndReset() (EngineSnapshot, error) {
	e.lifecycleMu.Lock()
	defer e.lifecycleMu.Unlock()

	e.mu.RLock()
	srv := e.server
	filesDir := e.filesDir
	logger := e.logger
	e.mu.RUnlock()

	if srv != nil {
		if lc, err := srv.LocalClient(); err == nil && lc != nil {
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			if logoutErr := lc.Logout(ctx); logoutErr != nil && logger != nil {
				logger.Printf("tsnet logout warning (continuing local reset): %v", logoutErr)
			}
			cancel()
		}
	}

	e.stopLocked()

	if filesDir != "" {
		tsnetDir := filepath.Join(filesDir, "tsnet")
		if err := os.RemoveAll(tsnetDir); err != nil {
			return e.Snapshot(), newEngineError("RESET_FAILED", fmt.Sprintf("清理节点状态目录失败：%v", err))
		}
		if err := os.MkdirAll(tsnetDir, 0o700); err != nil {
			return e.Snapshot(), newEngineError("RESET_FAILED", fmt.Sprintf("重建节点状态目录失败：%v", err))
		}
	}

	e.mu.Lock()
	e.state.BackendState = "NoState"
	e.state.LastError = ""
	e.mu.Unlock()

	return e.Snapshot(), nil
}

// GetRecentLogs returns up to maxBytes of the tail of android-tsnet.log.
func (e *Engine) GetRecentLogs(maxBytes int) (LogsResult, error) {
	if maxBytes <= 0 {
		maxBytes = defaultLogTailMax
	}
	if maxBytes > hardLogTailMax {
		maxBytes = hardLogTailMax
	}

	e.mu.RLock()
	logPath := e.logPath
	e.mu.RUnlock()

	if logPath == "" {
		return LogsResult{Logs: ""}, nil
	}
	raw := tailFile(logPath, int64(maxBytes))
	return LogsResult{Logs: strings.ToValidUTF8(raw, "\uFFFD")}, nil
}

// NotifyNetworkChanged drops idle pooled proxy connections and refreshes
// tsnet status after Android Wi-Fi/cellular switches or Doze wakeups.
func (e *Engine) NotifyNetworkChanged() EngineSnapshot {
	e.mu.RLock()
	proxy := e.proxy
	srv := e.server
	logger := e.logger
	e.mu.RUnlock()

	if proxy != nil {
		proxy.CloseIdleConnections()
	}
	if logger != nil {
		logger.Printf("network changed: closed idle proxy connections")
	}
	if srv != nil {
		go func() {
			lc, err := srv.LocalClient()
			if err != nil {
				return
			}
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			e.pollStatusOnce(ctx, srv, lc, logger)
		}()
	}
	return e.Snapshot()
}

// Snapshot returns a thread-safe copy of the current engine state, applying
// the UserLogf AuthURL regex fallback strictly when state == "needs_login".
func (e *Engine) Snapshot() EngineSnapshot {
	e.mu.RLock()
	snap := e.state
	logPath := e.logPath
	e.mu.RUnlock()

	if snap.State == StateNeedsLogin && snap.AuthURL == "" && logPath != "" {
		snap.AuthURL = ExtractAuthURLFromLog(tailFile(logPath, authLogScanWindow))
	}
	return snap
}

// ExtractAuthURLFromLog returns the most recent Tailscale auth URL found in log
// content. Callers MUST gate this on state == "needs_login" so stale URLs from
// an earlier login never surface once the backend is Running.
func ExtractAuthURLFromLog(logContent string) string {
	matches := AuthURLPattern.FindAllString(logContent, -1)
	if len(matches) == 0 {
		return ""
	}
	return matches[len(matches)-1]
}

func (e *Engine) monitor(ctx context.Context, srv *tsnet.Server, logger *log.Logger, done chan struct{}) {
	defer close(done)

	lc, err := srv.LocalClient()
	if err != nil {
		e.setMonitorError(srv, fmt.Sprintf("tsnet local client 失败：%v", err), logger)
		return
	}

	// Poll immediately once so NeedsLogin/Running surfaces right away.
	e.pollStatusOnce(ctx, srv, lc, logger)

	ticker := time.NewTicker(statusPollEvery)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			e.pollStatusOnce(ctx, srv, lc, logger)
		}
	}
}

func (e *Engine) pollStatusOnce(ctx context.Context, srv *tsnet.Server, lc *local.Client, logger *log.Logger) {
	pollCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()

	status, err := lc.Status(pollCtx)
	if err != nil {
		if ctx.Err() != nil {
			return
		}
		e.setMonitorError(srv, fmt.Sprintf("tsnet status 失败：%v", err), logger)
		return
	}
	e.applyStatus(srv, status, logger)
}

func (e *Engine) applyStatus(srv *tsnet.Server, status *ipnstate.Status, logger *log.Logger) {
	if status == nil {
		return
	}

	stateName := StateStarting
	switch status.BackendState {
	case "Running":
		stateName = StateRunning
	case "NeedsLogin", "NeedsMachineAuth":
		stateName = StateNeedsLogin
	case "Stopped":
		stateName = StateStopped
	}

	ip := pickPreferredTailscaleIP(status)
	dnsName := ""
	hostname := ""
	if status.Self != nil {
		dnsName = strings.TrimSuffix(strings.TrimSpace(status.Self.DNSName), ".")
		hostname = strings.TrimSpace(status.Self.HostName)
	}
	tailnetName := ""
	if status.CurrentTailnet != nil {
		tailnetName = strings.TrimSpace(status.CurrentTailnet.Name)
	}

	e.mu.Lock()
	if srv != nil && e.server != srv {
		e.mu.Unlock()
		return
	}
	prevBackend := e.state.BackendState
	prevAuth := e.state.AuthURL
	e.state.State = stateName
	e.state.BackendState = status.BackendState
	if hostname != "" {
		e.state.Hostname = hostname
	}
	e.state.TailscaleIP = ip
	e.state.DNSName = dnsName
	e.state.TailnetName = tailnetName
	e.state.AuthURL = strings.TrimSpace(status.AuthURL)
	if stateName == StateRunning {
		e.state.LastError = ""
	}
	e.mu.Unlock()

	if logger != nil && (prevBackend != status.BackendState || prevAuth != status.AuthURL) {
		logger.Printf("status changed: state=%s backend=%s ip=%s dns=%s tailnet=%s has_auth_url=%t",
			stateName, status.BackendState, ip, dnsName, tailnetName, status.AuthURL != "")
	}
}

func pickPreferredTailscaleIP(status *ipnstate.Status) string {
	if status == nil || len(status.TailscaleIPs) == 0 {
		return ""
	}
	for _, ip := range status.TailscaleIPs {
		if ip.Is4() {
			return ip.String()
		}
	}
	return status.TailscaleIPs[0].String()
}

func sanitizeHostname(raw string) string {
	lower := strings.ToLower(strings.TrimSpace(raw))
	if lower == "" {
		return DefaultHostname
	}
	var b strings.Builder
	for _, r := range lower {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') || r == '-' {
			b.WriteRune(r)
		} else if r == '_' || r == ' ' || r == '.' {
			b.WriteByte('-')
		}
	}
	cleaned := strings.Trim(b.String(), "-")
	if len(cleaned) > 63 {
		cleaned = strings.TrimRight(cleaned[:63], "-")
	}
	if cleaned == "" {
		return DefaultHostname
	}
	return cleaned
}

func tailFile(path string, maxBytes int64) string {
	f, err := os.Open(path)
	if err != nil {
		return ""
	}
	defer f.Close()

	info, err := f.Stat()
	if err != nil || info.Size() <= 0 {
		return ""
	}
	offset := info.Size() - maxBytes
	if offset < 0 {
		offset = 0
	}
	if _, err := f.Seek(offset, io.SeekStart); err != nil {
		return ""
	}
	data, err := io.ReadAll(io.LimitReader(f, maxBytes))
	if err != nil {
		return ""
	}
	// If we sought into the middle of a multi-byte UTF-8 sequence, skip partial
	// leading continuation bytes so the returned string starts on a rune boundary.
	for len(data) > 0 && !utf8.Valid(data[:min(len(data), 4)]) && (data[0]&0xC0) == 0x80 {
		data = data[1:]
	}
	return string(data)
}

func (e *Engine) setMonitorError(srv *tsnet.Server, msg string, logger *log.Logger) {
	e.mu.Lock()
	if e.server == srv {
		e.state.State = StateError
		e.state.LastError = msg
	}
	e.mu.Unlock()
	if logger != nil {
		logger.Printf("monitor error: %s", msg)
	}
}

// cappedLogFile is a mutex-protected append-only log file that trims itself to
// keepBytes whenever its size exceeds maxBytes, bounding phone storage usage.
type cappedLogFile struct {
	mu        sync.Mutex
	path      string
	file      *os.File
	size      int64
	maxBytes  int64
	keepBytes int64
}

func newCappedLogFile(path string, maxBytes, keepBytes int64) (*cappedLogFile, error) {
	f, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return nil, err
	}
	var size int64
	if info, statErr := f.Stat(); statErr == nil {
		size = info.Size()
	}
	return &cappedLogFile{
		path:      path,
		file:      f,
		size:      size,
		maxBytes:  maxBytes,
		keepBytes: keepBytes,
	}, nil
}

func (l *cappedLogFile) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.file == nil {
		return 0, errors.New("log file closed")
	}
	n, err := l.file.Write(p)
	l.size += int64(n)
	if err == nil && l.maxBytes > 0 && l.size > l.maxBytes {
		l.trimLocked()
	}
	return n, err
}

func (l *cappedLogFile) trimLocked() {
	tail := tailFile(l.path, l.keepBytes)
	_ = l.file.Close()
	tmp := l.path + ".tmp"
	if err := os.WriteFile(tmp, []byte(tail), 0o600); err == nil {
		_ = os.Rename(tmp, l.path)
	}
	f, err := os.OpenFile(l.path, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err == nil {
		l.file = f
		l.size = int64(len(tail))
	} else {
		l.file = nil
		l.size = 0
	}
}

func (l *cappedLogFile) Close() error {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.file == nil {
		return nil
	}
	err := l.file.Close()
	l.file = nil
	return err
}
