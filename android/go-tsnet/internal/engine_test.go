package internal

import (
	"context"
	"crypto/tls"
	"errors"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestAuthURLLogFallbackAndNeedsLoginGating(t *testing.T) {
	dir := t.TempDir()
	logPath := filepath.Join(dir, logFileName)

	logLines := strings.Join([]string{
		"2026-12-03T10:00:00Z agy-tsnet tsnet-user: To authenticate, visit: https://login.tailscale.com/a/OLDTOKEN111",
		"2026-12-03T10:01:00Z agy-tsnet tsnet: controlclient: map response",
		"2026-12-03T10:02:00Z agy-tsnet tsnet-user: To authenticate, visit: https://login.tailscale.com/a/NEWTOKEN999",
	}, "\n")
	if err := os.WriteFile(logPath, []byte(logLines), 0o600); err != nil {
		t.Fatal(err)
	}

	if got := ExtractAuthURLFromLog(logLines); got != "https://login.tailscale.com/a/NEWTOKEN999" {
		t.Fatalf("ExtractAuthURLFromLog = %q, want latest URL", got)
	}

	e := NewEngine()
	e.mu.Lock()
	e.logPath = logPath
	e.state.State = StateNeedsLogin
	e.state.BackendState = "NeedsLogin"
	e.state.AuthURL = ""
	e.mu.Unlock()

	// When state == needs_login and AuthURL is empty, fallback must populate newest URL.
	snap := e.Snapshot()
	if snap.AuthURL != "https://login.tailscale.com/a/NEWTOKEN999" {
		t.Errorf("needs_login fallback AuthURL = %q, want NEWTOKEN999", snap.AuthURL)
	}

	// When Status already provided an explicit AuthURL, do NOT overwrite with log tail.
	e.mu.Lock()
	e.state.AuthURL = "https://login.tailscale.com/a/EXPLICIT777"
	e.mu.Unlock()
	if snap = e.Snapshot(); snap.AuthURL != "https://login.tailscale.com/a/EXPLICIT777" {
		t.Errorf("explicit AuthURL = %q, want EXPLICIT777", snap.AuthURL)
	}

	// CRITICAL gating: once state transitions to running, stale URL in log MUST NOT surface!
	e.mu.Lock()
	e.state.State = StateRunning
	e.state.BackendState = "Running"
	e.state.AuthURL = ""
	e.mu.Unlock()
	if snap = e.Snapshot(); snap.AuthURL != "" {
		t.Errorf("running state leaked stale log AuthURL = %q, want empty", snap.AuthURL)
	}
}

func TestEngineConnectProbeDisconnectAndLogs(t *testing.T) {
	upstream := startTestTLSUpstream(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/health" {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"ok":true}`))
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	upstreamAddr := strings.TrimPrefix(upstream.URL, "https://")

	dir := t.TempDir()
	logPath := filepath.Join(dir, logFileName)
	_ = os.WriteFile(logPath, []byte("line1\nline2 中文日志\n"), 0o600)

	e := NewEngine()
	e.mu.Lock()
	e.filesDir = dir
	e.logPath = logPath
	e.portCands = []int{0}
	e.tlsConfig = &tls.Config{MinVersion: tls.VersionTLS12, InsecureSkipVerify: true}
	e.mu.Unlock()

	// ConnectQr before tsnet is running must fail cleanly with NOT_RUNNING.
	_, err := e.ConnectQr("https://mac.tail123.ts.net:8443/pair#c=AbCdEfGh12345678")
	var engErr *EngineError
	if !errors.As(err, &engErr) || engErr.Code != "NOT_RUNNING" {
		t.Fatalf("ConnectQr while stopped err=%v, want EngineError(NOT_RUNNING)", err)
	}

	// Simulate running tsnet node with injectable dialer.
	e.mu.Lock()
	e.dialFn = dialToAddr(upstreamAddr)
	e.state.State = StateRunning
	e.state.BackendState = "Running"
	e.state.TailscaleIP = "100.64.0.42"
	e.mu.Unlock()

	// Connect with QR pair code.
	res, err := e.ConnectQr("https://mac.tail123.ts.net:8443/pair#c=AbCdEfGh12345678")
	if err != nil {
		t.Fatalf("ConnectQr failed: %v", err)
	}
	if !res.HasPairCode {
		t.Errorf("HasPairCode = false, want true")
	}
	if res.TargetOrigin != "https://mac.tail123.ts.net:8443" || res.TargetHost != "mac.tail123.ts.net:8443" {
		t.Errorf("unexpected target: %+v", res)
	}
	if !strings.HasPrefix(res.ProxyURL, res.ProxyOrigin+"/pair#c=AbCdEfGh12345678") {
		t.Errorf("ProxyURL = %q, want prefix %q", res.ProxyURL, res.ProxyOrigin+"/pair#c=AbCdEfGh12345678")
	}

	// Reconnecting same bare origin reuses the exact same proxyOrigin!
	res2, err := e.ConnectQr("https://mac.tail123.ts.net:8443")
	if err != nil {
		t.Fatalf("ConnectQr bare origin failed: %v", err)
	}
	if res2.HasPairCode {
		t.Errorf("HasPairCode = true, want false")
	}
	if res2.ProxyOrigin != res.ProxyOrigin {
		t.Errorf("expected proxy reuse: got %q, want %q", res2.ProxyOrigin, res.ProxyOrigin)
	}
	if res2.ProxyURL != res2.ProxyOrigin+"/" {
		t.Errorf("bare ProxyURL = %q, want %q", res2.ProxyURL, res2.ProxyOrigin+"/")
	}

	// ProbeTarget reachable=true on 200 /health.
	probe, err := e.ProbeTarget("https://mac.tail123.ts.net:8443")
	if err != nil {
		t.Fatalf("ProbeTarget failed: %v", err)
	}
	if !probe.Reachable || probe.StatusCode != http.StatusOK || probe.Error != "" {
		t.Errorf("ProbeTarget = %+v, want Reachable=true StatusCode=200 Error=\"\"", probe)
	}

	// NotifyNetworkChanged must not crash and must preserve running state.
	snap := e.NotifyNetworkChanged()
	if snap.State != StateRunning || snap.ProxyOrigin != res.ProxyOrigin {
		t.Errorf("after NotifyNetworkChanged snap=%+v", snap)
	}

	// GetRecentLogs reads tail cleanly.
	logs, err := e.GetRecentLogs(1024)
	if err != nil || !strings.Contains(logs.Logs, "中文日志") {
		t.Errorf("GetRecentLogs = %+v err=%v", logs, err)
	}

	// DisconnectTarget clears proxy but keeps tsnet running.
	snap = e.DisconnectTarget()
	if snap.State != StateRunning || snap.ProxyOrigin != "" || snap.TargetOrigin != "" {
		t.Errorf("after DisconnectTarget snap=%+v", snap)
	}

	// ProbeTarget against failing dialer returns Reachable=false (no Go error).
	e.mu.Lock()
	e.dialFn = func(ctx context.Context, network, addr string) (net.Conn, error) {
		return nil, errors.New("dial timeout")
	}
	e.mu.Unlock()
	probeFail, err := e.ProbeTarget("https://mac.tail123.ts.net:8443")
	if err != nil {
		t.Fatalf("ProbeTarget unreachable should return result, not error: %v", err)
	}
	if probeFail.Reachable || probeFail.StatusCode != 0 || probeFail.Error != errMsgConnectTimeout {
		t.Errorf("ProbeTarget unreachable = %+v, want Reachable=false StatusCode=0 Error=%q", probeFail, errMsgConnectTimeout)
	}

	// LogoutAndReset wipes <filesDir>/tsnet cleanly.
	tsnetDir := filepath.Join(dir, "tsnet")
	_ = os.MkdirAll(tsnetDir, 0o700)
	marker := filepath.Join(tsnetDir, "tailscaled.state")
	_ = os.WriteFile(marker, []byte("secret-node-state"), 0o600)

	snap, err = e.LogoutAndReset()
	if err != nil {
		t.Fatalf("LogoutAndReset failed: %v", err)
	}
	if snap.State != StateStopped {
		t.Errorf("after LogoutAndReset state=%q, want stopped", snap.State)
	}
	if _, statErr := os.Stat(marker); !os.IsNotExist(statErr) {
		t.Errorf("expected tailscaled.state to be deleted on LogoutAndReset, statErr=%v", statErr)
	}
}

func TestCappedLogFileTrimsOnOverflow(t *testing.T) {
	path := filepath.Join(t.TempDir(), "test.log")
	lw, err := newCappedLogFile(path, 256, 96)
	if err != nil {
		t.Fatal(err)
	}
	defer lw.Close()

	for i := 0; i < 40; i++ {
		if _, err := lw.Write([]byte("0123456789abcdef\n")); err != nil {
			t.Fatal(err)
		}
	}
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if info.Size() > 256 {
		t.Errorf("capped log file size = %d, want <= 256", info.Size())
	}
}

func TestProbeTargetErrorClassification(t *testing.T) {
	t.Run("connection refused classifies as desktop bridge not started", func(t *testing.T) {
		e := NewEngine()
		e.mu.Lock()
		e.dialFn = func(ctx context.Context, network, addr string) (net.Conn, error) {
			return nil, errors.New("connect tcp 100.64.0.10:8443: connection was refused")
		}
		e.mu.Unlock()

		probe, err := e.ProbeTarget("https://mac.tail123.ts.net:8443")
		if err != nil {
			t.Fatalf("ProbeTarget returned unexpected Go error: %v", err)
		}
		if probe.Reachable || probe.StatusCode != 0 {
			t.Fatalf("probe = %+v, want Reachable=false StatusCode=0", probe)
		}
		if probe.Error != errMsgBridgeNotStarted {
			t.Errorf("probe.Error = %q, want %q", probe.Error, errMsgBridgeNotStarted)
		}
		if strings.Contains(probe.Error, "connect tcp") {
			t.Errorf("probe.Error should not expose raw dial string: %q", probe.Error)
		}
	})

	t.Run("non-2xx 502 health status populates actionable error", func(t *testing.T) {
		upstream := startTestTLSUpstream(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(http.StatusBadGateway)
		}))
		upstreamAddr := strings.TrimPrefix(upstream.URL, "https://")

		e := NewEngine()
		e.mu.Lock()
		e.dialFn = dialToAddr(upstreamAddr)
		e.tlsConfig = &tls.Config{MinVersion: tls.VersionTLS12, InsecureSkipVerify: true}
		e.mu.Unlock()

		probe, err := e.ProbeTarget("https://mac.tail123.ts.net:8443")
		if err != nil {
			t.Fatalf("ProbeTarget returned unexpected Go error: %v", err)
		}
		if probe.Reachable || probe.StatusCode != http.StatusBadGateway {
			t.Fatalf("probe = %+v, want Reachable=false StatusCode=502", probe)
		}
		if probe.Error != errMsgBridgeNotStarted {
			t.Errorf("probe.Error = %q, want %q", probe.Error, errMsgBridgeNotStarted)
		}
	})
}
