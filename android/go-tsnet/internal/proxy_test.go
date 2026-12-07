package internal

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

func dialToAddr(targetAddr string) DialContextFunc {
	var d net.Dialer
	return func(ctx context.Context, network, _ string) (net.Conn, error) {
		return d.DialContext(ctx, network, targetAddr)
	}
}

func startTestTLSUpstream(t *testing.T, handler http.Handler) *httptest.Server {
	t.Helper()
	srv := httptest.NewUnstartedServer(handler)
	// Explicitly enable HTTP/2 on the upstream TLS server to prove our proxy
	// forces HTTP/1.1 via ForceAttemptHTTP2=false + non-nil empty TLSNextProto!
	srv.EnableHTTP2 = true
	srv.StartTLS()
	t.Cleanup(srv.Close)
	return srv
}

func testLoopbackClient(listenAddr string) *http.Client {
	var d net.Dialer
	return &http.Client{
		Transport: &http.Transport{
			DialContext: func(ctx context.Context, network, _ string) (net.Conn, error) {
				return d.DialContext(ctx, network, listenAddr)
			},
			DisableCompression: true,
		},
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
}

func TestLoopbackProxyHTTPRewritesAndSecurity(t *testing.T) {
	const (
		targetHost   = "my-desktop.tail00000.ts.net:8443"
		targetOrigin = "https://" + targetHost
	)

	var (
		gotHost     string
		gotOrigin   string
		gotXFF      string
		gotXFH      string
		gotXFP      string
		gotAE       string
		gotProtoMaj int
	)

	upstream := startTestTLSUpstream(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotHost = r.Host
		gotOrigin = r.Header.Get("Origin")
		gotXFF = r.Header.Get("X-Forwarded-For")
		gotXFH = r.Header.Get("X-Forwarded-Host")
		gotXFP = r.Header.Get("X-Forwarded-Proto")
		gotAE = r.Header.Get("Accept-Encoding")
		gotProtoMaj = r.ProtoMajor

		w.Header().Add("Set-Cookie", "agy_mobile_session=tok123; HttpOnly; SameSite=Strict; Path=/; Max-Age=604800; Secure")
		w.Header().Add("Set-Cookie", "other_cookie=val; secure; Path=/")
		w.Header().Set("Content-Security-Policy",
			"default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; connect-src 'self' wss://"+targetHost+"/ws https://"+targetHost+"; frame-ancestors 'none'")
		w.Header().Set("Location", targetOrigin+"/conversations")
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"ok":true}`))
	}))

	upstreamAddr := strings.TrimPrefix(upstream.URL, "https://")
	tlsCfg := upstream.Client().Transport.(*http.Transport).TLSClientConfig.Clone()
	tlsCfg.InsecureSkipVerify = true // httptest self-signed cert issued for 127.0.0.1, not *.ts.net

	proxy, err := StartLoopbackProxy(ProxyOptions{
		TargetOrigin:    targetOrigin,
		DialContext:     dialToAddr(upstreamAddr),
		TLSClientConfig: tlsCfg,
		PortCandidates:  []int{0}, // ephemeral port so parallel tests never collide
	})
	if err != nil {
		t.Fatalf("StartLoopbackProxy failed: %v", err)
	}
	defer proxy.Close()

	client := testLoopbackClient(proxy.ListenAddr())

	t.Run("valid request rewrites headers, cookies, csp, and location", func(t *testing.T) {
		req, err := http.NewRequest(http.MethodPost, proxy.ProxyOrigin()+"/api/pair/exchange", strings.NewReader(`{"code":"abc"}`))
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Origin", proxy.ProxyOrigin())
		req.Header.Set("Accept-Encoding", "gzip, br")
		req.Header.Set("X-Forwarded-For", "1.2.3.4")
		req.Header.Set("X-Forwarded-Host", "spoofed.example")
		req.Header.Set("X-Forwarded-Proto", "http")

		resp, err := client.Do(req)
		if err != nil {
			t.Fatalf("proxy request failed: %v", err)
		}
		defer resp.Body.Close()

		if resp.StatusCode != http.StatusOK {
			body, _ := io.ReadAll(resp.Body)
			t.Fatalf("status = %d, want 200; body=%s", resp.StatusCode, string(body))
		}

		// Upstream request assertions
		if gotProtoMaj != 1 {
			t.Errorf("upstream HTTP major version = %d, want 1 (HTTP/1.1 forced)", gotProtoMaj)
		}
		if gotHost != targetHost {
			t.Errorf("upstream Host = %q, want %q", gotHost, targetHost)
		}
		if gotOrigin != targetOrigin {
			t.Errorf("upstream Origin = %q, want %q", gotOrigin, targetOrigin)
		}
		if gotXFF != "" || gotXFH != "" || gotXFP != "" {
			t.Errorf("forwarding headers not stripped: XFF=%q XFH=%q XFP=%q", gotXFF, gotXFH, gotXFP)
		}
		if gotAE != "gzip, br" {
			t.Errorf("upstream Accept-Encoding = %q, want %q (DisableCompression)", gotAE, "gzip, br")
		}

		// Downstream response Set-Cookie assertions
		cookies := resp.Header.Values("Set-Cookie")
		if len(cookies) != 2 {
			t.Fatalf("Set-Cookie count = %d, want 2: %v", len(cookies), cookies)
		}
		wantCookie0 := "agy_mobile_session=tok123; HttpOnly; SameSite=Strict; Path=/; Max-Age=604800"
		if cookies[0] != wantCookie0 {
			t.Errorf("Set-Cookie[0] = %q, want %q", cookies[0], wantCookie0)
		}
		wantCookie1 := "other_cookie=val; Path=/"
		if cookies[1] != wantCookie1 {
			t.Errorf("Set-Cookie[1] = %q, want %q", cookies[1], wantCookie1)
		}

		// Downstream CSP assertions
		csp := resp.Header.Get("Content-Security-Policy")
		wantWS := "ws://" + proxy.ProxyHost() + "/ws"
		wantHTTP := proxy.ProxyOrigin()
		if !strings.Contains(csp, wantWS) {
			t.Errorf("CSP missing rewritten ws url %q: %q", wantWS, csp)
		}
		if !strings.Contains(csp, wantHTTP) {
			t.Errorf("CSP missing rewritten http origin %q: %q", wantHTTP, csp)
		}
		if strings.Contains(csp, targetHost) {
			t.Errorf("CSP still references upstream targetHost %q: %q", targetHost, csp)
		}

		// Downstream Location assertion
		if gotLoc := resp.Header.Get("Location"); gotLoc != proxy.ProxyOrigin()+"/conversations" {
			t.Errorf("Location = %q, want %q", gotLoc, proxy.ProxyOrigin()+"/conversations")
		}
	})

	t.Run("rejects mismatched Host with 421", func(t *testing.T) {
		req, _ := http.NewRequest(http.MethodGet, "http://"+proxy.ListenAddr()+"/health", nil)
		req.Host = "evil.localhost:19423"
		resp, err := client.Do(req)
		if err != nil {
			t.Fatalf("request failed: %v", err)
		}
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusMisdirectedRequest {
			t.Errorf("status = %d, want 421", resp.StatusCode)
		}
	})

	t.Run("rejects mismatched Origin with 403", func(t *testing.T) {
		req, _ := http.NewRequest(http.MethodPost, proxy.ProxyOrigin()+"/api/pair/exchange", nil)
		req.Header.Set("Origin", "http://evil.example")
		resp, err := client.Do(req)
		if err != nil {
			t.Fatalf("request failed: %v", err)
		}
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusForbidden {
			t.Errorf("status = %d, want 403", resp.StatusCode)
		}
	})
}

func TestLoopbackProxyWebSocketOverHTTP2CapableTLS(t *testing.T) {
	const (
		targetHost   = "my-desktop.tail00000.ts.net:8443"
		targetOrigin = "https://" + targetHost
	)

	upgrader := websocket.Upgrader{
		CheckOrigin: func(r *http.Request) bool {
			return r.Header.Get("Origin") == targetOrigin
		},
	}

	upstream := startTestTLSUpstream(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// Mirror desktop MobileHttpServer.handleUpgrade checks verbatim!
		if !strings.EqualFold(r.Host, targetHost) {
			http.Error(w, "bad host: "+r.Host, http.StatusMisdirectedRequest)
			return
		}
		if r.Header.Get("Origin") != targetOrigin {
			http.Error(w, "bad origin: "+r.Header.Get("Origin"), http.StatusForbidden)
			return
		}
		if !strings.Contains(r.Header.Get("Cookie"), "agy_mobile_session=ws_secret") {
			http.Error(w, "missing cookie", http.StatusUnauthorized)
			return
		}

		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			t.Logf("upstream upgrade error: %v", err)
			return
		}
		defer conn.Close()

		for {
			mt, msg, err := conn.ReadMessage()
			if err != nil {
				return
			}
			if err := conn.WriteMessage(mt, append([]byte("echo:"), msg...)); err != nil {
				return
			}
		}
	}))

	upstreamAddr := strings.TrimPrefix(upstream.URL, "https://")
	tlsCfg := &tls.Config{
		MinVersion:         tls.VersionTLS12,
		InsecureSkipVerify: true,
	}

	proxy, err := StartLoopbackProxy(ProxyOptions{
		TargetOrigin:    targetOrigin,
		DialContext:     dialToAddr(upstreamAddr),
		TLSClientConfig: tlsCfg,
		PortCandidates:  []int{0},
	})
	if err != nil {
		t.Fatalf("StartLoopbackProxy failed: %v", err)
	}
	defer proxy.Close()

	var d net.Dialer
	dialer := websocket.Dialer{
		HandshakeTimeout: 5 * time.Second,
		NetDialContext: func(ctx context.Context, network, _ string) (net.Conn, error) {
			return d.DialContext(ctx, network, proxy.ListenAddr())
		},
	}

	headers := http.Header{
		"Origin": []string{proxy.ProxyOrigin()},
		"Cookie": []string{"agy_mobile_session=ws_secret"},
	}

	wsURL := "ws://" + proxy.ProxyHost() + "/ws"
	conn, resp, err := dialer.Dial(wsURL, headers)
	if err != nil {
		status := 0
		if resp != nil {
			status = resp.StatusCode
		}
		t.Fatalf("WebSocket dial %s failed (status=%d): %v", wsURL, status, err)
	}
	defer conn.Close()

	if resp.StatusCode != http.StatusSwitchingProtocols {
		t.Fatalf("WS upgrade status = %d, want 101", resp.StatusCode)
	}

	for _, payload := range []string{`{"type":"ping","ts":1}`, `hello Antigravity 移动端`} {
		if err := conn.WriteMessage(websocket.TextMessage, []byte(payload)); err != nil {
			t.Fatalf("write failed: %v", err)
		}
		_ = conn.SetReadDeadline(time.Now().Add(3 * time.Second))
		_, got, err := conn.ReadMessage()
		if err != nil {
			t.Fatalf("read failed: %v", err)
		}
		want := "echo:" + payload
		if string(got) != want {
			t.Errorf("echo = %q, want %q", string(got), want)
		}
	}
}

func TestListenProxyPortCandidatesAndFallback(t *testing.T) {
	t.Run("retries busy port then advances to next candidate", func(t *testing.T) {
		var calls []string
		fakeListen := func(network, addr string) (net.Listener, error) {
			calls = append(calls, addr)
			if addr == "127.0.0.1:19423" {
				return nil, errors.New("address already in use")
			}
			return net.Listen("tcp4", "127.0.0.1:0")
		}
		ln, port, fixed, err := listenProxyPort(fakeListen, []int{19423, 19424}, 2, 0, func(time.Duration) {})
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		defer ln.Close()
		if !fixed || port != 19424 {
			t.Fatalf("got port=%d fixed=%v, want port=19424 fixed=true", port, fixed)
		}
		if len(calls) != 3 || calls[0] != "127.0.0.1:19423" || calls[1] != "127.0.0.1:19423" || calls[2] != "127.0.0.1:19424" {
			t.Errorf("unexpected listen call sequence: %v", calls)
		}
	})

	t.Run("falls back to ephemeral port when all candidates busy", func(t *testing.T) {
		fakeListen := func(network, addr string) (net.Listener, error) {
			if addr != "127.0.0.1:0" {
				return nil, errors.New("busy")
			}
			return net.Listen("tcp4", "127.0.0.1:0")
		}
		ln, port, fixed, err := listenProxyPort(fakeListen, []int{19423}, 1, 0, func(time.Duration) {})
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		defer ln.Close()
		if fixed || port <= 0 {
			t.Fatalf("got port=%d fixed=%v, want port>0 fixed=false", port, fixed)
		}
	})
}

func TestLoopbackProxyErrorHandlerContentNegotiationAndClassification(t *testing.T) {
	const (
		targetHost   = "desktop.tail00000.ts.net:8443"
		targetOrigin = "https://" + targetHost
	)

	proxy, err := StartLoopbackProxy(ProxyOptions{
		TargetOrigin: targetOrigin,
		DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
			return nil, errors.New("connect tcp 100.64.0.10:8443: connection was refused")
		},
		PortCandidates: []int{0},
	})
	if err != nil {
		t.Fatalf("StartLoopbackProxy failed: %v", err)
	}
	defer proxy.Close()

	client := testLoopbackClient(proxy.ListenAddr())

	t.Run("HTML document navigation returns sleek HTML 502 page", func(t *testing.T) {
		req, _ := http.NewRequest(http.MethodGet, proxy.ProxyOrigin()+"/", nil)
		req.Header.Set("Accept", "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8")
		resp, err := client.Do(req)
		if err != nil {
			t.Fatalf("request failed: %v", err)
		}
		defer resp.Body.Close()
		bodyBytes, _ := io.ReadAll(resp.Body)
		body := string(bodyBytes)

		if resp.StatusCode != http.StatusBadGateway {
			t.Fatalf("status = %d, want 502", resp.StatusCode)
		}
		if got := resp.Header.Get("X-Agy-Proxy-Error"); got != "UPSTREAM_UNREACHABLE" {
			t.Errorf("X-Agy-Proxy-Error = %q, want UPSTREAM_UNREACHABLE", got)
		}
		if ct := resp.Header.Get("Content-Type"); !strings.Contains(ct, "text/html") {
			t.Errorf("Content-Type = %q, want text/html", ct)
		}
		if cc := resp.Header.Get("Cache-Control"); cc != "no-store" {
			t.Errorf("Cache-Control = %q, want no-store", cc)
		}
		if !strings.Contains(body, "<!doctype html>") || !strings.Contains(body, "location.reload()") {
			t.Errorf("HTML body missing expected structure/retry button: %s", body)
		}
		if !strings.Contains(body, errMsgBridgeNotStarted) {
			t.Errorf("HTML body missing actionable Chinese message %q: %s", errMsgBridgeNotStarted, body)
		}
		if strings.Contains(body, "connect tcp 100.64.0.10") {
			t.Errorf("HTML body leaked raw Go dial error: %s", body)
		}
	})

	t.Run("API route always returns JSON 502 even if Accept includes text/html", func(t *testing.T) {
		req, _ := http.NewRequest(http.MethodGet, proxy.ProxyOrigin()+"/api/session/me", nil)
		req.Header.Set("Accept", "text/html, application/json")
		resp, err := client.Do(req)
		if err != nil {
			t.Fatalf("request failed: %v", err)
		}
		defer resp.Body.Close()

		if resp.StatusCode != http.StatusBadGateway {
			t.Fatalf("status = %d, want 502", resp.StatusCode)
		}
		if got := resp.Header.Get("X-Agy-Proxy-Error"); got != "UPSTREAM_UNREACHABLE" {
			t.Errorf("X-Agy-Proxy-Error = %q, want UPSTREAM_UNREACHABLE", got)
		}
		if ct := resp.Header.Get("Content-Type"); !strings.Contains(ct, "application/json") {
			t.Errorf("Content-Type = %q, want application/json", ct)
		}
		var payload struct {
			OK    bool   `json:"ok"`
			Code  string `json:"code"`
			Error string `json:"error"`
		}
		if err := json.NewDecoder(resp.Body).Decode(&payload); err != nil {
			t.Fatalf("decode JSON failed: %v", err)
		}
		if payload.OK || payload.Code != "UPSTREAM_UNREACHABLE" || payload.Error != errMsgBridgeNotStarted {
			t.Errorf("unexpected JSON payload: %+v", payload)
		}
	})

	t.Run("non-HTML non-API request returns JSON 502", func(t *testing.T) {
		req, _ := http.NewRequest(http.MethodGet, proxy.ProxyOrigin()+"/health", nil)
		req.Header.Set("Accept", "application/json")
		resp, err := client.Do(req)
		if err != nil {
			t.Fatalf("request failed: %v", err)
		}
		defer resp.Body.Close()

		if resp.StatusCode != http.StatusBadGateway {
			t.Fatalf("status = %d, want 502", resp.StatusCode)
		}
		if got := resp.Header.Get("X-Agy-Proxy-Error"); got != "UPSTREAM_UNREACHABLE" {
			t.Errorf("X-Agy-Proxy-Error = %q, want UPSTREAM_UNREACHABLE", got)
		}
		if ct := resp.Header.Get("Content-Type"); !strings.Contains(ct, "application/json") {
			t.Errorf("Content-Type = %q, want application/json", ct)
		}
	})
}

func TestClassifyUpstreamError(t *testing.T) {
	cases := []struct {
		name string
		err  error
		want string
	}{
		{"syscall ECONNREFUSED", syscall.ECONNREFUSED, errMsgBridgeNotStarted},
		{"netstack connection was refused", errors.New("connect tcp 100.64.0.10:8443: connection was refused"), errMsgBridgeNotStarted},
		{"standard connection refused", errors.New("dial tcp 100.64.0.1:8443: connection refused"), errMsgBridgeNotStarted},
		{"context deadline exceeded", context.DeadlineExceeded, errMsgConnectTimeout},
		{"io timeout", errors.New("dial tcp 100.64.0.1:8443: i/o timeout"), errMsgConnectTimeout},
		{"dns error", &net.DNSError{Err: "no such host", Name: "mac.tail.ts.net"}, errMsgDNSOrUnreachable},
		{"tls error", errors.New("tls: failed to verify certificate: x509: certificate has expired"), errMsgTLSFailure},
		{"unexpected eof", io.ErrUnexpectedEOF, errMsgConnInterrupted},
		{"unknown fallback", errors.New("weird internal error"), errMsgUpstreamGeneric},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := classifyUpstreamError(tc.err); got != tc.want {
				t.Errorf("classifyUpstreamError(%v) = %q, want %q", tc.err, got, tc.want)
			}
		})
	}
}
