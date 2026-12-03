package internal

import (
	"context"
	"crypto/sha256"
	"crypto/tls"
	"encoding/json"
	"fmt"
	"log"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"strconv"
	"strings"
	"sync"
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
			w.Header().Set("Content-Type", "application/json; charset=utf-8")
			w.Header().Set("Cache-Control", "no-store")
			w.WriteHeader(http.StatusBadGateway)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"ok":    false,
				"code":  "UPSTREAM_UNREACHABLE",
				"error": "无法连接到桌面 Antigravity 桥接服务：" + proxyErr.Error(),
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
