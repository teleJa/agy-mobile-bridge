package internal

import (
	"context"
	"crypto/sha256"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

const (
	fixedProxyPortStart   = 19423
	proxyPortFallbacks    = 10
	proxyListenAttempts   = 3
	proxyListenRetryDelay = 150 * time.Millisecond
)

// DialContextFunc dials upstream connections (tsnet.Server.Dial in production).
type DialContextFunc func(ctx context.Context, network, addr string) (net.Conn, error)

// ProxyOptions configures a loopback reverse proxy instance.
type ProxyOptions struct {
	TargetOrigin    string
	DialContext     DialContextFunc
	TLSClientConfig *tls.Config
	Logger          *log.Logger
	// PortCandidates overrides the default 19423..19432 list (primarily for tests).
	PortCandidates []int
}

// LoopbackProxy listens on 127.0.0.1:<stablePort> and forwards HTTP/1.1 +
// WebSocket traffic to an upstream https://<ts-host>:8443 target over tsnet.
type LoopbackProxy struct {
	targetOrigin string
	targetHost   string
	proxyHost    string
	proxyOrigin  string
	listenAddr   string
	port         int
	fixedPort    bool

	listener  net.Listener
	server    *http.Server
	transport *http.Transport
	cancel    context.CancelFunc

	closeOnce sync.Once
}

// StartLoopbackProxy binds a stable loopback port and starts serving the
// reverse proxy for opts.TargetOrigin.
func StartLoopbackProxy(opts ProxyOptions) (*LoopbackProxy, error) {
	targetURL, err := url.Parse(strings.TrimSpace(opts.TargetOrigin))
	if err != nil || !strings.EqualFold(targetURL.Scheme, "https") || targetURL.Host == "" {
		return nil, fmt.Errorf("无效的上游目标地址：%q", opts.TargetOrigin)
	}
	if opts.DialContext == nil {
		return nil, fmt.Errorf("缺少上游网络拨号器")
	}

	candidates := opts.PortCandidates
	if len(candidates) == 0 {
		candidates = defaultProxyPortCandidates()
	}

	listener, port, fixed, err := listenProxyPort(net.Listen, candidates, proxyListenAttempts, proxyListenRetryDelay, nil)
	if err != nil {
		return nil, fmt.Errorf("无法启动本地回环代理：%w", err)
	}

	canonicalOrigin := "https://" + targetURL.Host
	sum := sha256.Sum256([]byte(canonicalOrigin))
	proxyHost := net.JoinHostPort(fmt.Sprintf("agy-%x.localhost", sum[:8]), strconv.Itoa(port))
	proxyOrigin := "http://" + proxyHost

	tlsCfg := opts.TLSClientConfig
	if tlsCfg == nil {
		tlsCfg = &tls.Config{MinVersion: tls.VersionTLS12}
	} else {
		tlsCfg = tlsCfg.Clone()
		if tlsCfg.MinVersion == 0 {
			tlsCfg.MinVersion = tls.VersionTLS12
		}
	}

	// CRITICAL: Force HTTP/1.1 against HTTPS upstream so Go's
	// httputil.ReverseProxy performs RFC 6455 WebSocket 101 upgrades cleanly.
	// Setting BOTH ForceAttemptHTTP2=false AND a non-nil empty TLSNextProto
	// prevents ALPN from negotiating h2.
	transport := &http.Transport{
		DialContext:           opts.DialContext,
		TLSClientConfig:       tlsCfg,
		ForceAttemptHTTP2:     false,
		TLSNextProto:          make(map[string]func(authority string, c *tls.Conn) http.RoundTripper),
		DisableCompression:    true,
		IdleConnTimeout:       60 * time.Second,
		ResponseHeaderTimeout: 30 * time.Second,
	}

	rp := &httputil.ReverseProxy{
		Transport: transport,
		Rewrite: func(pr *httputil.ProxyRequest) {
			pr.SetURL(targetURL) // sets Out.URL.{Scheme,Host} and Out.Host = targetURL.Host

			// Strip forwarding headers so Tailscale Serve stamps the real tsnet
			// peer IP and Tailscale-User-Login without spoofed values.
			pr.Out.Header.Del("X-Forwarded-For")
			pr.Out.Header.Del("X-Forwarded-Host")
			pr.Out.Header.Del("X-Forwarded-Proto")

			if pr.In.Header.Get("Origin") != "" {
				pr.Out.Header.Set("Origin", canonicalOrigin)
			}
			if ref := pr.In.Header.Get("Referer"); ref != "" {
				if rewritten, ok := rewritePrefixCaseInsensitive(ref, proxyOrigin, canonicalOrigin); ok {
					pr.Out.Header.Set("Referer", rewritten)
				}
			}
		},
		ModifyResponse: func(resp *http.Response) error {
			rewriteSetCookieHeaders(resp.Header)
			rewriteCSPHeaders(resp.Header, targetURL.Host, proxyHost)
			rewriteLocationHeader(resp.Header, canonicalOrigin, proxyOrigin)
			return nil
		},
		ErrorHandler: func(w http.ResponseWriter, r *http.Request, proxyErr error) {
			if opts.Logger != nil {
				opts.Logger.Printf("proxy error %s %s: %v", r.Method, r.URL.Path, proxyErr)
			}
			friendlyMsg := classifyUpstreamError(proxyErr)
			w.Header().Set("X-Agy-Proxy-Error", "UPSTREAM_UNREACHABLE")
			w.Header().Set("Cache-Control", "no-store")
			if isHTMLDocumentNavigation(r) {
				w.Header().Set("Content-Type", "text/html; charset=utf-8")
				w.WriteHeader(http.StatusBadGateway)
				_, _ = io.WriteString(w, renderProxyErrorHTML(friendlyMsg, targetURL.Host))
				return
			}
			w.Header().Set("Content-Type", "application/json; charset=utf-8")
			w.WriteHeader(http.StatusBadGateway)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"ok":    false,
				"code":  "UPSTREAM_UNREACHABLE",
				"error": friendlyMsg,
			})
		},
	}

	ctx, cancel := context.WithCancel(context.Background())
	srv := &http.Server{
		ReadHeaderTimeout: 10 * time.Second,
		BaseContext:       func(net.Listener) context.Context { return ctx },
		Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if !strings.EqualFold(r.Host, proxyHost) {
				http.Error(w, "misdirected host", http.StatusMisdirectedRequest)
				return
			}
			if r.Method == http.MethodConnect || r.URL.IsAbs() {
				http.Error(w, "forbidden request form", http.StatusForbidden)
				return
			}
			if origin := r.Header.Get("Origin"); origin != "" && !strings.EqualFold(origin, proxyOrigin) {
				http.Error(w, "forbidden origin", http.StatusForbidden)
				return
			}
			rp.ServeHTTP(w, r)
		}),
	}

	p := &LoopbackProxy{
		targetOrigin: canonicalOrigin,
		targetHost:   targetURL.Host,
		proxyHost:    proxyHost,
		proxyOrigin:  proxyOrigin,
		listenAddr:   listener.Addr().String(),
		port:         port,
		fixedPort:    fixed,
		listener:     listener,
		server:       srv,
		transport:    transport,
		cancel:       cancel,
	}

	if opts.Logger != nil {
		opts.Logger.Printf("loopback proxy started: origin=%s listen=%s target=%s fixed_port=%t",
			proxyOrigin, p.listenAddr, canonicalOrigin, fixed)
	}

	go func() {
		if serveErr := srv.Serve(listener); serveErr != nil && serveErr != http.ErrServerClosed {
			if opts.Logger != nil {
				opts.Logger.Printf("loopback proxy serve stopped: %v", serveErr)
			}
		}
	}()

	return p, nil
}

func (p *LoopbackProxy) TargetOrigin() string { return p.targetOrigin }
func (p *LoopbackProxy) TargetHost() string   { return p.targetHost }
func (p *LoopbackProxy) ProxyHost() string    { return p.proxyHost }
func (p *LoopbackProxy) ProxyOrigin() string  { return p.proxyOrigin }
func (p *LoopbackProxy) ListenAddr() string   { return p.listenAddr }
func (p *LoopbackProxy) Port() int            { return p.port }
func (p *LoopbackProxy) FixedPort() bool      { return p.fixedPort }

// CloseIdleConnections drops pooled upstream connections (used when Android
// switches Wi-Fi/cellular networks or wakes from Doze).
func (p *LoopbackProxy) CloseIdleConnections() {
	if p == nil || p.transport == nil {
		return
	}
	p.transport.CloseIdleConnections()
}

// Close shuts down the loopback server and releases its listener port.
func (p *LoopbackProxy) Close() {
	if p == nil {
		return
	}
	p.closeOnce.Do(func() {
		p.cancel()
		_ = p.server.Close()
		_ = p.listener.Close()
		p.transport.CloseIdleConnections()
	})
}

func defaultProxyPortCandidates() []int {
	ports := make([]int, 0, proxyPortFallbacks)
	for i := 0; i < proxyPortFallbacks; i++ {
		ports = append(ports, fixedProxyPortStart+i)
	}
	return ports
}

type listenFunc func(network, address string) (net.Listener, error)

func listenProxyPort(
	listen listenFunc,
	candidates []int,
	attempts int,
	delay time.Duration,
	sleep func(time.Duration),
) (net.Listener, int, bool, error) {
	if attempts < 1 {
		attempts = 1
	}
	if sleep == nil {
		sleep = time.Sleep
	}
	var lastErr error
	for _, port := range candidates {
		if port < 1 || port > 65535 {
			continue
		}
		addr := fmt.Sprintf("127.0.0.1:%d", port)
		for attempt := 1; attempt <= attempts; attempt++ {
			ln, err := listen("tcp4", addr)
			if err == nil {
				return ln, port, true, nil
			}
			lastErr = err
			if attempt < attempts {
				sleep(delay)
			}
		}
	}

	ln, err := listen("tcp4", "127.0.0.1:0")
	if err != nil {
		if lastErr != nil {
			return nil, 0, false, fmt.Errorf("固定端口均不可用（最后错误：%v），随机端口也失败：%w", lastErr, err)
		}
		return nil, 0, false, err
	}
	port := 0
	if tcp, ok := ln.Addr().(*net.TCPAddr); ok {
		port = tcp.Port
	}
	return ln, port, false, nil
}

// rewriteSetCookieHeaders strips the Secure attribute from Set-Cookie headers
// for the phone-local http://agy-*.localhost loopback hop while preserving
// HttpOnly, SameSite, Path, Max-Age, etc.
func rewriteSetCookieHeaders(h http.Header) {
	values := h.Values("Set-Cookie")
	if len(values) == 0 {
		return
	}
	rewritten := make([]string, 0, len(values))
	for _, raw := range values {
		rewritten = append(rewritten, stripSecureFromSetCookie(raw))
	}
	h["Set-Cookie"] = rewritten
}

func stripSecureFromSetCookie(cookie string) string {
	parts := strings.Split(cookie, ";")
	if len(parts) <= 1 {
		return cookie
	}
	kept := make([]string, 0, len(parts))
	kept = append(kept, strings.TrimSpace(parts[0]))
	for _, part := range parts[1:] {
		attr := strings.TrimSpace(part)
		if attr == "" || strings.EqualFold(attr, "secure") {
			continue
		}
		kept = append(kept, attr)
	}
	return strings.Join(kept, "; ")
}

// rewriteCSPHeaders rewrites upstream wss://<targetHost> and https://<targetHost>
// tokens in Content-Security-Policy to the local loopback proxy origin so
// WebView WebSocket and fetch connections succeed on all Android WebView versions.
func rewriteCSPHeaders(h http.Header, targetHost, proxyHost string) {
	values := h.Values("Content-Security-Policy")
	if len(values) == 0 {
		return
	}
	rewritten := make([]string, 0, len(values))
	for _, csp := range values {
		out := replaceCaseInsensitive(csp, "wss://"+targetHost, "ws://"+proxyHost)
		out = replaceCaseInsensitive(out, "https://"+targetHost, "http://"+proxyHost)
		rewritten = append(rewritten, out)
	}
	h["Content-Security-Policy"] = rewritten
}

func rewriteLocationHeader(h http.Header, targetOrigin, proxyOrigin string) {
	loc := h.Get("Location")
	if loc == "" {
		return
	}
	if rewritten, ok := rewritePrefixCaseInsensitive(loc, targetOrigin, proxyOrigin); ok {
		h.Set("Location", rewritten)
	}
}

func rewritePrefixCaseInsensitive(s, prefix, replacement string) (string, bool) {
	if len(s) < len(prefix) {
		return s, false
	}
	if !strings.EqualFold(s[:len(prefix)], prefix) {
		return s, false
	}
	return replacement + s[len(prefix):], true
}

func replaceCaseInsensitive(s, old, replacement string) string {
	if old == "" {
		return s
	}
	lowerS := strings.ToLower(s)
	lowerOld := strings.ToLower(old)
	if !strings.Contains(lowerS, lowerOld) {
		return s
	}
	var b strings.Builder
	b.Grow(len(s))
	start := 0
	for {
		idx := strings.Index(lowerS[start:], lowerOld)
		if idx < 0 {
			b.WriteString(s[start:])
			break
		}
		b.WriteString(s[start : start+idx])
		b.WriteString(replacement)
		start += idx + len(old)
	}
	return b.String()
}

const (
	errMsgBridgeNotStarted = "桌面 Antigravity 桥接服务未启动，请在电脑端左侧 Plugins → Mobile Connect 点击「启动服务」"
	errMsgConnectTimeout   = "连接桌面超时，请确认电脑在线、Tailscale 已连接且未休眠"
	errMsgDNSOrUnreachable = "无法解析或访问桌面 Tailscale 地址，请确认电脑已接入同一 Tailnet 且在线"
	errMsgTLSFailure       = "与桌面建立 HTTPS 加密连接失败，请确认电脑端 Tailscale HTTPS 证书与服务正常"
	errMsgConnInterrupted  = "与桌面桥接服务的连接中断，请确认电脑端 Mobile Connect 服务正在运行"
	errMsgUpstreamGeneric  = "无法连接到桌面 Antigravity 桥接服务，请确认电脑端已打开 Antigravity 并启动 Mobile Connect 服务"
)

// classifyUpstreamError turns low-level net/tsnet/TLS dial failures into a
// clear, actionable Chinese diagnosis for end users without dumping raw dial strings.
func classifyUpstreamError(err error) string {
	if err == nil {
		return ""
	}
	if errors.Is(err, syscall.ECONNREFUSED) {
		return errMsgBridgeNotStarted
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return errMsgConnectTimeout
	}
	var netErr net.Error
	if errors.As(err, &netErr) && netErr.Timeout() {
		return errMsgConnectTimeout
	}
	var dnsErr *net.DNSError
	if errors.As(err, &dnsErr) {
		return errMsgDNSOrUnreachable
	}

	lower := strings.ToLower(err.Error())
	switch {
	case strings.Contains(lower, "connection refused"),
		strings.Contains(lower, "connection was refused"),
		strings.Contains(lower, "econnrefused"):
		return errMsgBridgeNotStarted
	case strings.Contains(lower, "deadline exceeded"),
		strings.Contains(lower, "i/o timeout"),
		strings.Contains(lower, "timeout"):
		return errMsgConnectTimeout
	case strings.Contains(lower, "no such host"),
		strings.Contains(lower, "lookup "),
		strings.Contains(lower, "dns"),
		strings.Contains(lower, "no route to host"),
		strings.Contains(lower, "host is unreachable"),
		strings.Contains(lower, "network is unreachable"):
		return errMsgDNSOrUnreachable
	case strings.Contains(lower, "tls:"),
		strings.Contains(lower, "x509:"),
		strings.Contains(lower, "certificate"),
		strings.Contains(lower, "handshake"):
		return errMsgTLSFailure
	case errors.Is(err, io.EOF),
		errors.Is(err, io.ErrUnexpectedEOF),
		strings.Contains(lower, "connection reset"),
		strings.Contains(lower, "broken pipe"),
		strings.Contains(lower, "eof"):
		return errMsgConnInterrupted
	default:
		return errMsgUpstreamGeneric
	}
}

func isHTMLDocumentNavigation(r *http.Request) bool {
	if r == nil {
		return false
	}
	path := r.URL.Path
	if path == "/api" || strings.HasPrefix(path, "/api/") {
		return false
	}
	accept := strings.ToLower(r.Header.Get("Accept"))
	return strings.Contains(accept, "text/html")
}

func renderProxyErrorHTML(message, targetHost string) string {
	escapedMsg := html.EscapeString(message)
	escapedHost := html.EscapeString(targetHost)
	hostLine := ""
	if escapedHost != "" {
		hostLine = `<p class="host">` + escapedHost + `</p>`
	}
	return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>无法连接到桌面 Antigravity 服务</title>
<style>
:root{color-scheme:light dark;--bg:#f5f7fb;--card:#ffffff;--border:rgba(15,23,42,.1);--text:#0f172a;--muted:#475569;--chip:#edf1f7;--accent:#2563eb;--accent-fg:#ffffff}
@media(prefers-color-scheme:dark){:root{--bg:#0b0e14;--card:#141923;--border:rgba(148,163,184,.18);--text:#f1f5f9;--muted:#94a3b8;--chip:#1e2636;--accent:#3b82f6;--accent-fg:#ffffff}}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;background:var(--bg);color:var(--text);font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"PingFang SC","Noto Sans SC",sans-serif}
.card{width:100%;max-width:420px;background:var(--card);border:1px solid var(--border);border-radius:16px;padding:24px 20px;text-align:center}
.badge{display:inline-flex;align-items:center;gap:6px;padding:4px 10px;border-radius:999px;background:var(--chip);color:var(--muted);font-size:12px;font-weight:600;margin-bottom:12px}
h1{margin:0 0 10px;font-size:18px;line-height:1.35}
.msg{margin:0 0 14px;font-size:14px;line-height:1.6;color:var(--muted)}
.host{margin:0 0 18px;padding:6px 10px;border-radius:8px;background:var(--chip);color:var(--text);font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;word-break:break-all}
.btn{width:100%;height:44px;border:0;border-radius:10px;background:var(--accent);color:var(--accent-fg);font-size:14px;font-weight:600;cursor:pointer}
.btn:active{opacity:.85}
</style>
</head>
<body>
<main class="card" role="alert">
<div class="badge">502 · 连接未就绪</div>
<h1>无法连接到桌面 Antigravity 服务</h1>
<p class="msg">` + escapedMsg + `</p>` + hostLine + `
<button class="btn" type="button" onclick="location.reload()">重试连接</button>
</main>
</body>
</html>`
}
