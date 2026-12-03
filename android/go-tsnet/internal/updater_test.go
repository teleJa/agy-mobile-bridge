package internal

import (
	"bytes"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func newTestUpdaterEngine(t *testing.T, handler http.Handler) (*Engine, string, string) {
	t.Helper()
	upstream := startTestTLSUpstream(t, handler)
	upstreamAddr := strings.TrimPrefix(upstream.URL, "https://")
	dir := t.TempDir()

	e := NewEngine()
	e.mu.Lock()
	e.filesDir = dir
	e.dialFn = dialToAddr(upstreamAddr)
	e.tlsConfig = &tls.Config{MinVersion: tls.VersionTLS12, InsecureSkipVerify: true}
	e.state.State = StateRunning
	e.state.BackendState = "Running"
	e.mu.Unlock()

	t.Cleanup(func() {
		e.CancelUpdate()
	})
	return e, dir, "https://mac.tail123.ts.net:8443"
}

func sha256Hex(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

func writeLatestResponse(w http.ResponseWriter, available bool, m *UpdateManifest) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	payload := map[string]any{
		"ok": true,
		"data": map[string]any{
			"available": available,
		},
	}
	if available && m != nil {
		payload["data"] = map[string]any{
			"available":    true,
			"manifest":     m,
			"downloadPath": "/api/app-update/apk",
		}
	}
	_ = json.NewEncoder(w).Encode(payload)
}

func waitForUpdatePhase(t *testing.T, e *Engine, timeout time.Duration, pred func(UpdateProgress) bool) UpdateProgress {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		prog := e.GetUpdateProgress()
		if pred(prog) {
			return prog
		}
		time.Sleep(10 * time.Millisecond)
	}
	prog := e.GetUpdateProgress()
	t.Fatalf("timed out waiting for update phase, last progress=%+v", prog)
	return prog
}

func TestCheckUpdateScenarios(t *testing.T) {
	apkBytes := bytes.Repeat([]byte("APKDATA-"), 2048)
	apkSha := sha256Hex(apkBytes)
	certSha := strings.Repeat("a", 64)

	manifest := UpdateManifest{
		SchemaVersion: 1,
		PackageName:   expectedAndroidPackageName,
		VersionCode:   5,
		VersionName:   "0.5.0",
		MinSdk:        29,
		ABI:           "arm64-v8a",
		SizeBytes:     int64(len(apkBytes)),
		Sha256:        apkSha,
		CertSha256:    certSha,
		PublishedAt:   "2026-12-03T16:40:00Z",
		Notes:         "修复连接稳定性 🚀",
		ApkFile:       "latest.apk",
	}

	available := true
	currentManifest := &manifest
	e, dir, target := newTestUpdaterEngine(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != updateLatestRoute {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		writeLatestResponse(w, available, currentManifest)
	}))

	t.Run("available and eligible update", func(t *testing.T) {
		available = true
		currentManifest = &manifest
		res, err := e.CheckUpdate(target, 4, 35)
		if err != nil {
			t.Fatalf("CheckUpdate failed: %v", err)
		}
		if !res.Available || !res.UpdateAvailable {
			t.Fatalf("got available=%t updateAvailable=%t, want both true", res.Available, res.UpdateAvailable)
		}
		if res.CurrentVersionCode != 4 || res.AlreadyDownloadedPath != "" {
			t.Fatalf("unexpected check result: %+v", res)
		}
		if res.Manifest == nil || res.Manifest.VersionCode != 5 || res.Manifest.VersionName != "0.5.0" {
			t.Fatalf("unexpected manifest: %+v", res.Manifest)
		}
	})

	t.Run("up to date when currentVersionCode >= manifest.VersionCode", func(t *testing.T) {
		res, err := e.CheckUpdate(target, 5, 35)
		if err != nil {
			t.Fatalf("CheckUpdate failed: %v", err)
		}
		if !res.Available || res.UpdateAvailable {
			t.Fatalf("got available=%t updateAvailable=%t, want true/false", res.Available, res.UpdateAvailable)
		}
	})

	t.Run("blocked by minSdk", func(t *testing.T) {
		res, err := e.CheckUpdate(target, 2, 28)
		if err != nil {
			t.Fatalf("CheckUpdate failed: %v", err)
		}
		if !res.Available || res.UpdateAvailable {
			t.Fatalf("got available=%t updateAvailable=%t, want true/false for minSdk=29 > sdk=28", res.Available, res.UpdateAvailable)
		}
	})

	t.Run("already downloaded apk detected when size and sha256 match", func(t *testing.T) {
		updatesDir := filepath.Join(dir, updatesSubdir)
		if err := os.MkdirAll(updatesDir, 0o700); err != nil {
			t.Fatal(err)
		}
		cachedPath := filepath.Join(updatesDir, "agy-mobile-5.apk")
		if err := os.WriteFile(cachedPath, apkBytes, 0o600); err != nil {
			t.Fatal(err)
		}

		res, err := e.CheckUpdate(target, 2, 35)
		if err != nil {
			t.Fatalf("CheckUpdate failed: %v", err)
		}
		if !res.UpdateAvailable || res.AlreadyDownloadedPath != cachedPath {
			t.Fatalf("AlreadyDownloadedPath = %q, want %q", res.AlreadyDownloadedPath, cachedPath)
		}

		// Corrupt cached APK must not be treated as already downloaded and should be removed.
		if err := os.WriteFile(cachedPath, []byte("corrupt"), 0o600); err != nil {
			t.Fatal(err)
		}
		res2, err := e.CheckUpdate(target, 2, 35)
		if err != nil {
			t.Fatalf("CheckUpdate corrupt cache failed: %v", err)
		}
		if res2.AlreadyDownloadedPath != "" {
			t.Fatalf("expected empty AlreadyDownloadedPath for corrupt APK, got %q", res2.AlreadyDownloadedPath)
		}
		if _, statErr := os.Stat(cachedPath); !os.IsNotExist(statErr) {
			t.Fatalf("expected corrupt cached APK to be deleted, statErr=%v", statErr)
		}
	})

	t.Run("no published update available", func(t *testing.T) {
		available = false
		currentManifest = nil
		res, err := e.CheckUpdate(target, 2, 35)
		if err != nil {
			t.Fatalf("CheckUpdate unavailable failed: %v", err)
		}
		if res.Available || res.UpdateAvailable || res.Manifest != nil {
			t.Fatalf("expected unavailable result, got %+v", res)
		}
	})

	t.Run("rejects wrong packageName in manifest", func(t *testing.T) {
		available = true
		bad := manifest
		bad.PackageName = "com.evil.other"
		currentManifest = &bad
		_, err := e.CheckUpdate(target, 1, 35)
		var engErr *EngineError
		if !errors.As(err, &engErr) || engErr.Code != "INVALID_MANIFEST" {
			t.Fatalf("expected INVALID_MANIFEST, got %v", err)
		}
	})

	t.Run("rejects non-tailnet target origin", func(t *testing.T) {
		_, err := e.CheckUpdate("https://evil.example.com", 1, 35)
		var engErr *EngineError
		if !errors.As(err, &engErr) || engErr.Code != "INVALID_TARGET" {
			t.Fatalf("expected INVALID_TARGET, got %v", err)
		}
	})
}

func TestDownloadUpdateStreamingProgressAndVerification(t *testing.T) {
	apkBytes := bytes.Repeat([]byte("AGY-APK-CHUNK-0123456789"), 4096) // ~96 KiB
	apkSha := sha256Hex(apkBytes)
	manifest := UpdateManifest{
		SchemaVersion: 1,
		PackageName:   expectedAndroidPackageName,
		VersionCode:   3,
		VersionName:   "0.3.0",
		MinSdk:        26,
		ABI:           "arm64-v8a",
		SizeBytes:     int64(len(apkBytes)),
		Sha256:        apkSha,
		CertSha256:    strings.Repeat("b", 64),
		PublishedAt:   "2026-12-03T16:40:00Z",
		Notes:         "v0.3.0",
		ApkFile:       "latest.apk",
	}

	releaseSecondHalf := make(chan struct{})
	firstHalfSent := make(chan struct{})

	e, dir, target := newTestUpdaterEngine(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case updateLatestRoute:
			writeLatestResponse(w, true, &manifest)
		case updateAPKRoute:
			w.Header().Set("Content-Type", "application/vnd.android.package-archive")
			flusher, _ := w.(http.Flusher)
			mid := len(apkBytes) / 2
			_, _ = w.Write(apkBytes[:mid])
			if flusher != nil {
				flusher.Flush()
			}
			close(firstHalfSent)
			<-releaseSecondHalf
			_, _ = w.Write(apkBytes[mid:])
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))

	// Populate lastCheckedManifest so targetVersionName flows into UpdateProgress.
	if _, err := e.CheckUpdate(target, 2, 35); err != nil {
		t.Fatalf("CheckUpdate failed: %v", err)
	}

	// Pass uppercase SHA-256 to verify case-insensitive matching.
	initial, err := e.StartDownloadUpdate(target, 3, strings.ToUpper(apkSha), int64(len(apkBytes)))
	if err != nil {
		t.Fatalf("StartDownloadUpdate failed: %v", err)
	}
	if initial.Phase != UpdatePhaseDownloading || initial.TargetVersionName != "0.3.0" {
		t.Fatalf("unexpected initial progress: %+v", initial)
	}

	<-firstHalfSent
	midProg := waitForUpdatePhase(t, e, 2*time.Second, func(p UpdateProgress) bool {
		return p.Phase == UpdatePhaseDownloading && p.ReceivedBytes > 0
	})
	if midProg.Percent <= 0 || midProg.Percent >= 100 {
		t.Errorf("expected intermediate percent in (0,100), got %+v", midProg)
	}

	close(releaseSecondHalf)
	ready := waitForUpdatePhase(t, e, 5*time.Second, func(p UpdateProgress) bool {
		return p.Phase == UpdatePhaseReady || p.Phase == UpdatePhaseError
	})
	if ready.Phase != UpdatePhaseReady {
		t.Fatalf("expected phase=ready, got %+v", ready)
	}
	wantPath := filepath.Join(dir, updatesSubdir, "agy-mobile-3.apk")
	if ready.ApkPath != wantPath || ready.ReceivedBytes != int64(len(apkBytes)) || ready.Percent != 100 || ready.Sha256 != apkSha {
		t.Fatalf("unexpected ready progress: %+v", ready)
	}
	diskData, err := os.ReadFile(wantPath)
	if err != nil {
		t.Fatalf("read downloaded apk failed: %v", err)
	}
	if !bytes.Equal(diskData, apkBytes) {
		t.Fatalf("downloaded APK bytes mismatch")
	}
	if _, statErr := os.Stat(filepath.Join(dir, updatesSubdir, "download-3.part")); !os.IsNotExist(statErr) {
		t.Errorf("expected .part file removed after atomic rename, statErr=%v", statErr)
	}
}

func TestDownloadUpdateRejectsSha256AndSizeMismatch(t *testing.T) {
	apkBytes := []byte("0123456789abcdef-real-apk-payload")
	realSha := sha256Hex(apkBytes)
	wrongSha := strings.Repeat("0", 64)

	t.Run("sha256 mismatch", func(t *testing.T) {
		e, dir, target := newTestUpdaterEngine(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(apkBytes)
		}))

		if _, err := e.StartDownloadUpdate(target, 7, wrongSha, int64(len(apkBytes))); err != nil {
			t.Fatalf("StartDownloadUpdate failed: %v", err)
		}
		done := waitForUpdatePhase(t, e, 3*time.Second, func(p UpdateProgress) bool {
			return p.Phase == UpdatePhaseError || p.Phase == UpdatePhaseReady
		})
		if done.Phase != UpdatePhaseError || !strings.Contains(done.Error, "SHA-256") {
			t.Fatalf("expected SHA-256 error, got %+v", done)
		}
		if _, err := os.Stat(filepath.Join(dir, updatesSubdir, "download-7.part")); !os.IsNotExist(err) {
			t.Errorf("expected .part cleaned up on sha mismatch")
		}
		if _, err := os.Stat(filepath.Join(dir, updatesSubdir, "agy-mobile-7.apk")); !os.IsNotExist(err) {
			t.Errorf("expected final apk NOT created on sha mismatch")
		}
	})

	t.Run("size mismatch via Content-Length header fails fast", func(t *testing.T) {
		e, dir, target := newTestUpdaterEngine(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Length", "10")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(apkBytes[:10])
		}))

		if _, err := e.StartDownloadUpdate(target, 11, realSha, int64(len(apkBytes))); err != nil {
			t.Fatalf("StartDownloadUpdate failed: %v", err)
		}
		done := waitForUpdatePhase(t, e, 3*time.Second, func(p UpdateProgress) bool {
			return p.Phase == UpdatePhaseError || p.Phase == UpdatePhaseReady
		})
		if done.Phase != UpdatePhaseError || !strings.Contains(done.Error, "大小") {
			t.Fatalf("expected Content-Length size mismatch error, got %+v", done)
		}
		if _, err := os.Stat(filepath.Join(dir, updatesSubdir, "download-11.part")); !os.IsNotExist(err) {
			t.Errorf("expected no .part left on Content-Length mismatch")
		}
	})

	t.Run("size mismatch via chunked body", func(t *testing.T) {
		e, dir, target := newTestUpdaterEngine(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			flusher, _ := w.(http.Flusher)
			// Flush to force chunked transfer encoding (no Content-Length) so body size check is exercised.
			_, _ = w.Write(apkBytes[:10])
			if flusher != nil {
				flusher.Flush()
			}
		}))

		if _, err := e.StartDownloadUpdate(target, 8, realSha, int64(len(apkBytes))); err != nil {
			t.Fatalf("StartDownloadUpdate failed: %v", err)
		}
		done := waitForUpdatePhase(t, e, 3*time.Second, func(p UpdateProgress) bool {
			return p.Phase == UpdatePhaseError || p.Phase == UpdatePhaseReady
		})
		if done.Phase != UpdatePhaseError || !strings.Contains(done.Error, "大小") {
			t.Fatalf("expected size mismatch error, got %+v", done)
		}
		if _, err := os.Stat(filepath.Join(dir, updatesSubdir, "download-8.part")); !os.IsNotExist(err) {
			t.Errorf("expected .part cleaned up on size mismatch")
		}
		if _, err := os.Stat(filepath.Join(dir, updatesSubdir, "agy-mobile-8.apk")); !os.IsNotExist(err) {
			t.Errorf("expected final apk NOT created on size mismatch")
		}
	})

	t.Run("invalid arguments rejected synchronously", func(t *testing.T) {
		e, _, target := newTestUpdaterEngine(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {}))
		if _, err := e.StartDownloadUpdate(target, 0, realSha, 100); err == nil {
			t.Errorf("expected error for expectedVersionCode=0")
		}
		if _, err := e.StartDownloadUpdate(target, 2, "not-hex", 100); err == nil {
			t.Errorf("expected error for invalid sha256")
		}
		if _, err := e.StartDownloadUpdate(target, 2, realSha, 0); err == nil {
			t.Errorf("expected error for expectedSize=0")
		}
		if _, err := e.StartDownloadUpdate(target, 2, realSha, maxUpdateAPKBytes+1); err == nil {
			t.Errorf("expected error for expectedSize > 512MiB")
		}
	})
}

func TestDownloadUpdateCancellationCleansPartFile(t *testing.T) {
	firstChunk := bytes.Repeat([]byte("X"), 4096)
	totalSize := int64(len(firstChunk) * 4)
	firstChunkSent := make(chan struct{})

	e, dir, target := newTestUpdaterEngine(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		flusher, _ := w.(http.Flusher)
		_, _ = w.Write(firstChunk)
		if flusher != nil {
			flusher.Flush()
		}
		close(firstChunkSent)
		<-r.Context().Done()
	}))

	if _, err := e.StartDownloadUpdate(target, 9, strings.Repeat("c", 64), totalSize); err != nil {
		t.Fatalf("StartDownloadUpdate failed: %v", err)
	}

	<-firstChunkSent
	waitForUpdatePhase(t, e, 2*time.Second, func(p UpdateProgress) bool {
		return p.Phase == UpdatePhaseDownloading && p.ReceivedBytes >= int64(len(firstChunk))
	})

	cancelled := e.CancelUpdate()
	if cancelled.Phase != UpdatePhaseCancelled {
		t.Fatalf("CancelUpdate phase = %q, want cancelled (full=%+v)", cancelled.Phase, cancelled)
	}
	if _, err := os.Stat(filepath.Join(dir, updatesSubdir, "download-9.part")); !os.IsNotExist(err) {
		t.Errorf("expected download-9.part to be removed on cancel, err=%v", err)
	}
}

func TestUpdaterRejectsHTTPSDowngradeAndOffTailnetRedirects(t *testing.T) {
	redirectLocation := "http://mac.tail123.ts.net:8443/api/app-update/latest"
	e, _, target := newTestUpdaterEngine(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, redirectLocation, http.StatusFound)
	}))

	t.Run("CheckUpdate rejects HTTPS->HTTP downgrade redirect", func(t *testing.T) {
		redirectLocation = "http://mac.tail123.ts.net:8443/api/app-update/latest"
		_, err := e.CheckUpdate(target, 1, 35)
		if err == nil || !strings.Contains(err.Error(), "降级") {
			t.Fatalf("expected HTTPS downgrade redirect error, got: %v", err)
		}
	})

	t.Run("StartDownloadUpdate rejects HTTPS->HTTP downgrade redirect", func(t *testing.T) {
		redirectLocation = "http://mac.tail123.ts.net:8443/api/app-update/apk"
		if _, err := e.StartDownloadUpdate(target, 10, strings.Repeat("d", 64), 1024); err != nil {
			t.Fatalf("StartDownloadUpdate unexpected sync err: %v", err)
		}
		done := waitForUpdatePhase(t, e, 3*time.Second, func(p UpdateProgress) bool {
			return p.Phase == UpdatePhaseError || p.Phase == UpdatePhaseReady
		})
		if done.Phase != UpdatePhaseError || !strings.Contains(done.Error, "降级") {
			t.Fatalf("expected download HTTPS downgrade error, got: %+v", done)
		}
	})

	t.Run("CheckUpdate rejects off-tailnet HTTPS redirect", func(t *testing.T) {
		redirectLocation = "https://evil.example.com/api/app-update/latest"
		_, err := e.CheckUpdate(target, 1, 35)
		if err == nil || !strings.Contains(err.Error(), "非 Tailscale") {
			t.Fatalf("expected off-tailnet redirect error, got: %v", err)
		}
	})
}

func TestCleanupUpdatesDirRemovesStalePartAndOlderAPKs(t *testing.T) {
	dir := t.TempDir()
	updatesDir := filepath.Join(dir, updatesSubdir)
	if err := os.MkdirAll(updatesDir, 0o700); err != nil {
		t.Fatal(err)
	}

	files := []string{
		"download-1.part",
		"download-4.part",
		"agy-mobile-1.apk",
		"agy-mobile-2.apk",
		"agy-mobile-4.apk",
	}
	for _, name := range files {
		if err := os.WriteFile(filepath.Join(updatesDir, name), []byte("dummy"), 0o600); err != nil {
			t.Fatal(err)
		}
	}

	// Engine.Start mode (keepMinVersionCode=0): removes all .part and keeps only highest vc (4).
	if err := cleanupUpdatesDir(dir, 0); err != nil {
		t.Fatalf("cleanupUpdatesDir(0) failed: %v", err)
	}
	for _, gone := range []string{"download-1.part", "download-4.part", "agy-mobile-1.apk", "agy-mobile-2.apk"} {
		if _, err := os.Stat(filepath.Join(updatesDir, gone)); !os.IsNotExist(err) {
			t.Errorf("expected %s deleted on startup cleanup", gone)
		}
	}
	if _, err := os.Stat(filepath.Join(updatesDir, "agy-mobile-4.apk")); err != nil {
		t.Errorf("expected newest agy-mobile-4.apk retained, err=%v", err)
	}

	// Starting download for vc=5 must clean older agy-mobile-4.apk and any stale .part.
	_ = os.WriteFile(filepath.Join(updatesDir, "download-5.part"), []byte("stale"), 0o600)
	if err := cleanupUpdatesDir(dir, 5); err != nil {
		t.Fatalf("cleanupUpdatesDir(5) failed: %v", err)
	}
	for _, gone := range []string{"download-5.part", "agy-mobile-4.apk"} {
		if _, err := os.Stat(filepath.Join(updatesDir, gone)); !os.IsNotExist(err) {
			t.Errorf("expected %s deleted when preparing vc=5", gone)
		}
	}
}

func newTestGitHubUpdaterEngine(
	t *testing.T,
	pubHex string,
	pinnedCert string,
	tsnetState string,
	handler http.Handler,
) (*Engine, string) {
	t.Helper()
	upstream := startTestTLSUpstream(t, handler)
	upstreamAddr := strings.TrimPrefix(upstream.URL, "https://")
	dir := t.TempDir()

	tr := &http.Transport{
		DialContext:        dialToAddr(upstreamAddr),
		TLSClientConfig:    &tls.Config{MinVersion: tls.VersionTLS12, InsecureSkipVerify: true},
		DisableCompression: true,
	}
	t.Cleanup(tr.CloseIdleConnections)

	e := NewEngine()
	e.mu.Lock()
	e.filesDir = dir
	// Intentionally leave dialFn nil and tsnet stopped/needs_login to prove
	// GitHub Releases updates do NOT require tsnet!
	e.dialFn = nil
	e.state.State = tsnetState
	e.state.BackendState = tsnetState
	e.githubUpdaterHTTPClient = &http.Client{Transport: tr}
	e.updatePublicKeyHex = pubHex
	e.pinnedCertSha256 = pinnedCert
	e.mu.Unlock()

	t.Cleanup(func() {
		e.CancelUpdate()
	})
	return e, dir
}

func makeSignedTestEnvelope(t *testing.T, priv ed25519.PrivateKey, manifest UpdateManifest) []byte {
	t.Helper()
	rawManifest, err := json.Marshal(manifest)
	if err != nil {
		t.Fatalf("marshal test manifest: %v", err)
	}
	sig := ed25519.Sign(priv, rawManifest)
	env := SignedUpdateEnvelope{
		SchemaVersion: 1,
		Algorithm:     "ed25519",
		Manifest:      base64.StdEncoding.EncodeToString(rawManifest),
		Signature:     base64.StdEncoding.EncodeToString(sig),
	}
	out, err := json.Marshal(env)
	if err != nil {
		t.Fatalf("marshal signed envelope: %v", err)
	}
	return out
}

func TestEmbeddedReleaseKeysMatchScriptsFiles(t *testing.T) {
	pubRaw, err := os.ReadFile(filepath.Join("..", "..", "scripts", "release-public-key.txt"))
	if err != nil {
		t.Fatalf("read release-public-key.txt: %v", err)
	}
	pubFromFile := strings.TrimSpace(string(pubRaw))
	if !isValidSHA256Hex(pubFromFile) || pubFromFile != strings.ToLower(pubFromFile) {
		t.Fatalf("release-public-key.txt is not 64 lowercase hex: %q", pubFromFile)
	}
	if DefaultUpdateEd25519PublicKeyHex != pubFromFile {
		t.Fatalf("DefaultUpdateEd25519PublicKeyHex=%q does not match release-public-key.txt=%q",
			DefaultUpdateEd25519PublicKeyHex, pubFromFile)
	}

	certRaw, err := os.ReadFile(filepath.Join("..", "..", "scripts", "release-signing-cert-sha256.txt"))
	if err != nil {
		t.Fatalf("read release-signing-cert-sha256.txt: %v", err)
	}
	certFromFile := strings.TrimSpace(string(certRaw))
	if !isValidSHA256Hex(certFromFile) || certFromFile != strings.ToLower(certFromFile) {
		t.Fatalf("release-signing-cert-sha256.txt is not 64 lowercase hex: %q", certFromFile)
	}
	if DefaultPinnedSigningCertSha256 != certFromFile {
		t.Fatalf("DefaultPinnedSigningCertSha256=%q does not match release-signing-cert-sha256.txt=%q",
			DefaultPinnedSigningCertSha256, certFromFile)
	}
}

func TestGitHubReleasesFullFlowWithoutTsnet(t *testing.T) {
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("generate ed25519 key: %v", err)
	}
	pubHex := hex.EncodeToString(pub)
	certSha := DefaultPinnedSigningCertSha256

	apkBytes := bytes.Repeat([]byte("GITHUB-RELEASE-APK-CHUNK-"), 4096)
	apkSha := sha256Hex(apkBytes)
	apkAssetName := "agy-mobile-connect-v0.3.0-arm64.apk"

	manifest := UpdateManifest{
		SchemaVersion: 1,
		PackageName:   expectedAndroidPackageName,
		VersionCode:   3,
		VersionName:   "0.3.0",
		MinSdk:        26,
		ABI:           "arm64-v8a",
		SizeBytes:     int64(len(apkBytes)),
		Sha256:        apkSha,
		CertSha256:    certSha,
		PublishedAt:   "2026-12-03T18:20:00Z",
		Notes:         "GitHub Releases Ed25519 自动更新 🚀",
		ApkFile:       apkAssetName,
	}
	signedEnvelope := makeSignedTestEnvelope(t, priv, manifest)

	var releaseHits atomic.Int32
	var gotAccept, gotUA atomic.Value
	releaseSecondHalf := make(chan struct{})
	firstHalfSent := make(chan struct{})
	var streamGateEnabled atomic.Bool

	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Host == "api.github.com" && r.URL.Path == "/repos/teleJa/agy-mobile-bridge/releases/latest":
			releaseHits.Add(1)
			gotAccept.Store(r.Header.Get("Accept"))
			gotUA.Store(r.Header.Get("User-Agent"))
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"id":       987654321,
				"tag_name": "v0.3.0",
				"body":     "GitHub release body",
				"assets": []map[string]any{
					{
						"id":                   101,
						"name":                 "latest.json",
						"size":                 len(signedEnvelope),
						"state":                "uploaded",
						"browser_download_url": "https://github.com/teleJa/agy-mobile-bridge/releases/download/v0.3.0/latest.json",
						"url":                  "https://api.github.com/repos/teleJa/agy-mobile-bridge/releases/assets/101",
					},
					{
						"id":                   102,
						"name":                 apkAssetName,
						"size":                 len(apkBytes),
						"state":                "uploaded",
						"browser_download_url": "https://github.com/teleJa/agy-mobile-bridge/releases/download/v0.3.0/" + apkAssetName,
						"url":                  "https://api.github.com/repos/teleJa/agy-mobile-bridge/releases/assets/102",
					},
				},
			})

		case r.Host == "github.com" && strings.HasSuffix(r.URL.Path, "/latest.json"):
			http.Redirect(w, r, "https://objects.githubusercontent.com/github-production-release-asset/latest.json?sig=ok", http.StatusFound)

		case r.Host == "objects.githubusercontent.com" && strings.HasSuffix(r.URL.Path, "/latest.json"):
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(signedEnvelope)

		case r.Host == "github.com" && strings.HasSuffix(r.URL.Path, "/"+apkAssetName):
			http.Redirect(w, r, "https://release-assets.githubusercontent.com/github-production-release-asset/"+apkAssetName+"?token=signed", http.StatusFound)

		case r.Host == "release-assets.githubusercontent.com" && strings.HasSuffix(r.URL.Path, "/"+apkAssetName):
			w.Header().Set("Content-Type", "application/vnd.android.package-archive")
			if streamGateEnabled.Load() {
				flusher, _ := w.(http.Flusher)
				mid := len(apkBytes) / 2
				_, _ = w.Write(apkBytes[:mid])
				if flusher != nil {
					flusher.Flush()
				}
				close(firstHalfSent)
				<-releaseSecondHalf
				_, _ = w.Write(apkBytes[mid:])
			} else {
				w.WriteHeader(http.StatusOK)
				_, _ = w.Write(apkBytes)
			}

		default:
			t.Errorf("unexpected mock GitHub request: host=%s path=%s", r.Host, r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
		}
	})

	// Test with tsnet completely stopped (StateStopped, dialFn == nil).
	e, dir := newTestGitHubUpdaterEngine(t, pubHex, certSha, StateStopped, handler)

	res, err := e.CheckUpdate("", 2, 35)
	if err != nil {
		t.Fatalf("CheckUpdate(\"\") without tsnet failed: %v", err)
	}
	if !res.Available || !res.UpdateAvailable || res.Manifest == nil {
		t.Fatalf("unexpected CheckUpdate result: %+v", res)
	}
	if res.Manifest.VersionCode != 3 || res.Manifest.VersionName != "0.3.0" || res.Manifest.ApkFile != apkAssetName {
		t.Fatalf("unexpected manifest: %+v", res.Manifest)
	}
	if gotAccept.Load() != "application/vnd.github+json" {
		t.Errorf("Accept header = %v, want application/vnd.github+json", gotAccept.Load())
	}
	if gotUA.Load() != githubUpdateUserAgent {
		t.Errorf("User-Agent header = %v, want %s", gotUA.Load(), githubUpdateUserAgent)
	}

	// Verify StartDownloadUpdate uses cached verified URL (no extra /releases/latest call)
	// and streams over trusted GitHub CDN redirect.
	hitsBeforeDownload := releaseHits.Load()
	streamGateEnabled.Store(true)
	initial, err := e.StartDownloadUpdate("", 3, apkSha, int64(len(apkBytes)))
	if err != nil {
		t.Fatalf("StartDownloadUpdate(\"\") failed: %v", err)
	}
	if initial.Phase != UpdatePhaseDownloading || initial.TargetVersionName != "0.3.0" {
		t.Fatalf("unexpected initial progress: %+v", initial)
	}

	<-firstHalfSent
	midProg := waitForUpdatePhase(t, e, 2*time.Second, func(p UpdateProgress) bool {
		return p.Phase == UpdatePhaseDownloading && p.ReceivedBytes > 0
	})
	if midProg.Percent <= 0 || midProg.Percent >= 100 {
		t.Errorf("expected intermediate percent in (0,100), got %+v", midProg)
	}

	close(releaseSecondHalf)
	ready := waitForUpdatePhase(t, e, 5*time.Second, func(p UpdateProgress) bool {
		return p.Phase == UpdatePhaseReady || p.Phase == UpdatePhaseError
	})
	if ready.Phase != UpdatePhaseReady {
		t.Fatalf("expected phase=ready, got %+v", ready)
	}
	if releaseHits.Load() != hitsBeforeDownload {
		t.Errorf("expected cached verified asset URL to avoid redundant /releases/latest fetch (before=%d after=%d)",
			hitsBeforeDownload, releaseHits.Load())
	}
	wantPath := filepath.Join(dir, updatesSubdir, "agy-mobile-3.apk")
	if ready.ApkPath != wantPath || ready.Sha256 != apkSha || ready.ReceivedBytes != int64(len(apkBytes)) {
		t.Fatalf("unexpected ready progress: %+v", ready)
	}
	diskBytes, err := os.ReadFile(wantPath)
	if err != nil || !bytes.Equal(diskBytes, apkBytes) {
		t.Fatalf("downloaded APK content mismatch, err=%v", err)
	}

	// Second check via "github" alias & explicit api.github.com URL while tsnet is needs_login
	// must detect AlreadyDownloadedPath!
	e.mu.Lock()
	e.state.State = StateNeedsLogin
	e.mu.Unlock()
	for _, src := range []string{"github", DefaultGitHubLatestReleaseURL} {
		res2, err := e.CheckUpdate(src, 2, 35)
		if err != nil {
			t.Fatalf("CheckUpdate(%q) in needs_login failed: %v", src, err)
		}
		if !res2.UpdateAvailable || res2.AlreadyDownloadedPath != wantPath {
			t.Fatalf("CheckUpdate(%q) AlreadyDownloadedPath=%q, want %q", src, res2.AlreadyDownloadedPath, wantPath)
		}
	}

	// Cold StartDownloadUpdate (clearing cache) must re-fetch & re-verify latest.json and succeed.
	streamGateEnabled.Store(false)
	e.updateMu.Lock()
	e.cachedGitHubAsset = nil
	e.lastCheckedManifest = nil
	e.updateMu.Unlock()
	_ = os.Remove(wantPath)

	hitsBeforeCold := releaseHits.Load()
	if _, err := e.StartDownloadUpdate("github", 3, apkSha, int64(len(apkBytes))); err != nil {
		t.Fatalf("cold StartDownloadUpdate failed: %v", err)
	}
	coldReady := waitForUpdatePhase(t, e, 5*time.Second, func(p UpdateProgress) bool {
		return p.Phase == UpdatePhaseReady || p.Phase == UpdatePhaseError
	})
	if coldReady.Phase != UpdatePhaseReady || coldReady.TargetVersionName != "0.3.0" {
		t.Fatalf("expected cold StartDownloadUpdate ready with TargetVersionName=0.3.0, got %+v", coldReady)
	}
	if releaseHits.Load() <= hitsBeforeCold {
		t.Errorf("expected cold StartDownloadUpdate to re-fetch & verify /releases/latest")
	}
}

func TestGitHubReleasesSecurityRejections(t *testing.T) {
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("generate ed25519 key: %v", err)
	}
	_, otherPriv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("generate second ed25519 key: %v", err)
	}
	pubHex := hex.EncodeToString(pub)
	pinnedCert := strings.Repeat("c", 64)
	apkBytes := []byte("secure-apk-payload-0123456789")
	apkSha := sha256Hex(apkBytes)
	apkName := "agy-mobile-connect-v0.3.0-arm64.apk"

	baseManifest := UpdateManifest{
		SchemaVersion: 1,
		PackageName:   expectedAndroidPackageName,
		VersionCode:   3,
		VersionName:   "0.3.0",
		MinSdk:        26,
		ABI:           "arm64-v8a",
		SizeBytes:     int64(len(apkBytes)),
		Sha256:        apkSha,
		CertSha256:    pinnedCert,
		PublishedAt:   "2026-12-03T18:20:00Z",
		Notes:         "v0.3.0",
		ApkFile:       apkName,
	}

	makeReleaseHandler := func(
		releaseStatus int,
		tagName string,
		latestAssetURL string,
		apkAssetURL string,
		apkAssetSize int64,
		includeLatest bool,
		includeAPK bool,
		latestHandler func(w http.ResponseWriter, r *http.Request),
		apkHandler func(w http.ResponseWriter, r *http.Request),
	) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch {
			case r.Host == "api.github.com":
				if releaseStatus != http.StatusOK {
					w.WriteHeader(releaseStatus)
					return
				}
				var assets []map[string]any
				if includeLatest {
					assets = append(assets, map[string]any{
						"id":                   1,
						"name":                 "latest.json",
						"size":                 1024,
						"state":                "uploaded",
						"browser_download_url": latestAssetURL,
					})
				}
				if includeAPK {
					assets = append(assets, map[string]any{
						"id":                   2,
						"name":                 apkName,
						"size":                 apkAssetSize,
						"state":                "uploaded",
						"browser_download_url": apkAssetURL,
					})
				}
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(map[string]any{
					"id":       42,
					"tag_name": tagName,
					"assets":   assets,
				})
			case strings.HasSuffix(r.URL.Path, "/latest.json"):
				latestHandler(w, r)
			default:
				apkHandler(w, r)
			}
		})
	}

	defaultLatestURL := "https://github.com/teleJa/agy-mobile-bridge/releases/download/v0.3.0/latest.json"
	defaultAPKURL := "https://github.com/teleJa/agy-mobile-bridge/releases/download/v0.3.0/" + apkName
	validEnvelope := makeSignedTestEnvelope(t, priv, baseManifest)

	t.Run("rejects tampered manifest signature", func(t *testing.T) {
		var env SignedUpdateEnvelope
		_ = json.Unmarshal(validEnvelope, &env)
		rawManifest, _ := base64.StdEncoding.DecodeString(env.Manifest)
		tampered := bytes.Replace(rawManifest, []byte(`"versionCode":3`), []byte(`"versionCode":9`), 1)
		env.Manifest = base64.StdEncoding.EncodeToString(tampered)
		badEnvBytes, _ := json.Marshal(env)

		e, _ := newTestGitHubUpdaterEngine(t, pubHex, pinnedCert, StateStopped,
			makeReleaseHandler(http.StatusOK, "v0.3.0", defaultLatestURL, defaultAPKURL, int64(len(apkBytes)), true, true,
				func(w http.ResponseWriter, r *http.Request) { _, _ = w.Write(badEnvBytes) },
				func(w http.ResponseWriter, r *http.Request) { _, _ = w.Write(apkBytes) },
			))

		_, err := e.CheckUpdate("", 2, 35)
		var engErr *EngineError
		if !errors.As(err, &engErr) || engErr.Code != "INVALID_SIGNATURE" {
			t.Fatalf("expected INVALID_SIGNATURE, got %v", err)
		}
	})

	t.Run("rejects signature from untrusted key", func(t *testing.T) {
		wrongKeyEnv := makeSignedTestEnvelope(t, otherPriv, baseManifest)
		e, _ := newTestGitHubUpdaterEngine(t, pubHex, pinnedCert, StateStopped,
			makeReleaseHandler(http.StatusOK, "v0.3.0", defaultLatestURL, defaultAPKURL, int64(len(apkBytes)), true, true,
				func(w http.ResponseWriter, r *http.Request) { _, _ = w.Write(wrongKeyEnv) },
				func(w http.ResponseWriter, r *http.Request) { _, _ = w.Write(apkBytes) },
			))

		_, err := e.CheckUpdate("", 2, 35)
		var engErr *EngineError
		if !errors.As(err, &engErr) || engErr.Code != "INVALID_SIGNATURE" {
			t.Fatalf("expected INVALID_SIGNATURE, got %v", err)
		}
	})

	t.Run("rejects mismatched tag_name vs versionName", func(t *testing.T) {
		e, _ := newTestGitHubUpdaterEngine(t, pubHex, pinnedCert, StateStopped,
			makeReleaseHandler(http.StatusOK, "v0.4.0", defaultLatestURL, defaultAPKURL, int64(len(apkBytes)), true, true,
				func(w http.ResponseWriter, r *http.Request) { _, _ = w.Write(validEnvelope) },
				func(w http.ResponseWriter, r *http.Request) { _, _ = w.Write(apkBytes) },
			))

		_, err := e.CheckUpdate("", 2, 35)
		var engErr *EngineError
		if !errors.As(err, &engErr) || engErr.Code != "INVALID_MANIFEST" || !strings.Contains(engErr.Error(), "标签") {
			t.Fatalf("expected tag mismatch INVALID_MANIFEST, got %v", err)
		}
	})

	t.Run("rejects mismatched certSha256 vs pinned cert", func(t *testing.T) {
		wrongCertManifest := baseManifest
		wrongCertManifest.CertSha256 = strings.Repeat("f", 64)
		wrongCertEnv := makeSignedTestEnvelope(t, priv, wrongCertManifest)

		e, _ := newTestGitHubUpdaterEngine(t, pubHex, pinnedCert, StateStopped,
			makeReleaseHandler(http.StatusOK, "v0.3.0", defaultLatestURL, defaultAPKURL, int64(len(apkBytes)), true, true,
				func(w http.ResponseWriter, r *http.Request) { _, _ = w.Write(wrongCertEnv) },
				func(w http.ResponseWriter, r *http.Request) { _, _ = w.Write(apkBytes) },
			))

		_, err := e.CheckUpdate("", 2, 35)
		var engErr *EngineError
		if !errors.As(err, &engErr) || engErr.Code != "INVALID_MANIFEST" || !strings.Contains(engErr.Error(), "证书") {
			t.Fatalf("expected cert mismatch INVALID_MANIFEST, got %v", err)
		}
	})

	t.Run("rejects missing APK asset in release", func(t *testing.T) {
		e, _ := newTestGitHubUpdaterEngine(t, pubHex, pinnedCert, StateStopped,
			makeReleaseHandler(http.StatusOK, "v0.3.0", defaultLatestURL, defaultAPKURL, int64(len(apkBytes)), true, false,
				func(w http.ResponseWriter, r *http.Request) { _, _ = w.Write(validEnvelope) },
				func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusNotFound) },
			))

		_, err := e.CheckUpdate("", 2, 35)
		var engErr *EngineError
		if !errors.As(err, &engErr) || engErr.Code != "INVALID_MANIFEST" {
			t.Fatalf("expected missing APK INVALID_MANIFEST, got %v", err)
		}
	})

	t.Run("rejects untrusted redirect host on latest.json", func(t *testing.T) {
		e, _ := newTestGitHubUpdaterEngine(t, pubHex, pinnedCert, StateStopped,
			makeReleaseHandler(http.StatusOK, "v0.3.0", defaultLatestURL, defaultAPKURL, int64(len(apkBytes)), true, true,
				func(w http.ResponseWriter, r *http.Request) {
					http.Redirect(w, r, "https://evil.example.com/latest.json", http.StatusFound)
				},
				func(w http.ResponseWriter, r *http.Request) { _, _ = w.Write(apkBytes) },
			))

		_, err := e.CheckUpdate("", 2, 35)
		if err == nil || !strings.Contains(err.Error(), "不受信任") {
			t.Fatalf("expected untrusted host redirect error, got %v", err)
		}
	})

	t.Run("rejects HTTPS->HTTP downgrade redirect on latest.json", func(t *testing.T) {
		e, _ := newTestGitHubUpdaterEngine(t, pubHex, pinnedCert, StateStopped,
			makeReleaseHandler(http.StatusOK, "v0.3.0", defaultLatestURL, defaultAPKURL, int64(len(apkBytes)), true, true,
				func(w http.ResponseWriter, r *http.Request) {
					http.Redirect(w, r, "http://objects.githubusercontent.com/latest.json", http.StatusFound)
				},
				func(w http.ResponseWriter, r *http.Request) { _, _ = w.Write(apkBytes) },
			))

		_, err := e.CheckUpdate("", 2, 35)
		if err == nil || !strings.Contains(err.Error(), "降级") {
			t.Fatalf("expected HTTPS downgrade redirect error, got %v", err)
		}
	})

	t.Run("rejects untrusted redirect host and HTTPS->HTTP downgrade on APK download", func(t *testing.T) {
		for _, tc := range []struct {
			name     string
			redirect string
			wantSub  string
		}{
			{
				name:     "untrusted host",
				redirect: "https://evil.example.com/" + apkName,
				wantSub:  "不受信任",
			},
			{
				name:     "http downgrade",
				redirect: "http://release-assets.githubusercontent.com/" + apkName,
				wantSub:  "降级",
			},
		} {
			t.Run(tc.name, func(t *testing.T) {
				e, _ := newTestGitHubUpdaterEngine(t, pubHex, pinnedCert, StateStopped,
					makeReleaseHandler(http.StatusOK, "v0.3.0", defaultLatestURL, defaultAPKURL, int64(len(apkBytes)), true, true,
						func(w http.ResponseWriter, r *http.Request) { _, _ = w.Write(validEnvelope) },
						func(w http.ResponseWriter, r *http.Request) {
							http.Redirect(w, r, tc.redirect, http.StatusFound)
						},
					))

				if _, err := e.CheckUpdate("", 2, 35); err != nil {
					t.Fatalf("CheckUpdate setup failed: %v", err)
				}
				if _, err := e.StartDownloadUpdate("", 3, apkSha, int64(len(apkBytes))); err != nil {
					t.Fatalf("StartDownloadUpdate unexpected sync err: %v", err)
				}
				done := waitForUpdatePhase(t, e, 3*time.Second, func(p UpdateProgress) bool {
					return p.Phase == UpdatePhaseError || p.Phase == UpdatePhaseReady
				})
				if done.Phase != UpdatePhaseError || !strings.Contains(done.Error, tc.wantSub) {
					t.Fatalf("expected error containing %q, got %+v", tc.wantSub, done)
				}
			})
		}
	})

	t.Run("rejects untrusted browser_download_url directly in release JSON", func(t *testing.T) {
		e, _ := newTestGitHubUpdaterEngine(t, pubHex, pinnedCert, StateStopped,
			makeReleaseHandler(http.StatusOK, "v0.3.0", defaultLatestURL, "https://evil.example.com/"+apkName, int64(len(apkBytes)), true, true,
				func(w http.ResponseWriter, r *http.Request) { _, _ = w.Write(validEnvelope) },
				func(w http.ResponseWriter, r *http.Request) { _, _ = w.Write(apkBytes) },
			))
		_, err := e.CheckUpdate("", 2, 35)
		var engErr *EngineError
		if !errors.As(err, &engErr) || engErr.Code != "INVALID_MANIFEST" {
			t.Fatalf("expected INVALID_MANIFEST for untrusted APK browser_download_url, got %v", err)
		}
	})

	t.Run("404 or release without latest.json returns unavailable cleanly", func(t *testing.T) {
		e404, _ := newTestGitHubUpdaterEngine(t, pubHex, pinnedCert, StateStopped,
			makeReleaseHandler(http.StatusNotFound, "", "", "", 0, false, false, nil, nil))
		res404, err := e404.CheckUpdate("", 2, 35)
		if err != nil || res404.Available || res404.UpdateAvailable {
			t.Fatalf("expected clean unavailable on 404, got res=%+v err=%v", res404, err)
		}

		eNoLatest, _ := newTestGitHubUpdaterEngine(t, pubHex, pinnedCert, StateStopped,
			makeReleaseHandler(http.StatusOK, "v0.2.0", "", defaultAPKURL, int64(len(apkBytes)), false, true, nil, nil))
		resNoLatest, err := eNoLatest.CheckUpdate("", 2, 35)
		if err != nil || resNoLatest.Available || resNoLatest.UpdateAvailable {
			t.Fatalf("expected clean unavailable when latest.json absent, got res=%+v err=%v", resNoLatest, err)
		}
	})
}

func TestSignReleaseManifestScriptInteroperatesWithGoVerifier(t *testing.T) {
	nodeBin, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node not installed in PATH")
	}

	scriptPath, err := filepath.Abs(filepath.Join("..", "..", "scripts", "sign-release-manifest.mjs"))
	if err != nil {
		t.Fatalf("resolve sign-release-manifest.mjs: %v", err)
	}

	seed := make([]byte, ed25519.SeedSize)
	if _, err := rand.Read(seed); err != nil {
		t.Fatalf("rand.Read seed: %v", err)
	}
	priv := ed25519.NewKeyFromSeed(seed)
	pub := priv.Public().(ed25519.PublicKey)
	pubHex := hex.EncodeToString(pub)
	seedB64 := base64.StdEncoding.EncodeToString(seed)
	certSha := strings.Repeat("d", 64)

	tmpDir := t.TempDir()
	apkName := "agy-mobile-connect-v0.3.0-arm64.apk"
	apkPath := filepath.Join(tmpDir, apkName)
	apkBytes := bytes.Repeat([]byte("DUMMY-SIGNED-APK-CONTENT-"), 512)
	if err := os.WriteFile(apkPath, apkBytes, 0o600); err != nil {
		t.Fatalf("write dummy apk: %v", err)
	}
	outPath := filepath.Join(tmpDir, "latest.json")

	// Sign using Node CLI (including leading dash & emoji in --notes).
	signCmd := exec.Command(nodeBin, scriptPath,
		"--apk", apkPath,
		"--apk-name", apkName,
		"--version-code", "3",
		"--version-name", "0.3.0",
		"--min-sdk", "26",
		"--abi", "arm64-v8a",
		"--cert-sha256", certSha,
		"--notes", "- 修复自动更新\n- 支持 GitHub Releases 🚀",
		"--public-key", pubHex,
		"--expected-cert-sha256", certSha,
		"--out", outPath,
	)
	signCmd.Env = append(os.Environ(), "UPDATE_ED25519_PRIVATE_KEY_B64="+seedB64)
	if out, err := signCmd.CombinedOutput(); err != nil {
		t.Fatalf("sign-release-manifest.mjs sign failed: %v\n%s", err, string(out))
	}

	// Verify with Node CLI --verify (NO private key env var!).
	verifyCmd := exec.Command(nodeBin, scriptPath,
		"--verify", outPath,
		"--apk", apkPath,
		"--public-key", pubHex,
		"--expected-cert-sha256", certSha,
	)
	verifyCmd.Env = []string{"PATH=" + os.Getenv("PATH")}
	if out, err := verifyCmd.CombinedOutput(); err != nil {
		t.Fatalf("sign-release-manifest.mjs --verify failed: %v\n%s", err, string(out))
	}

	// Cross-verify the exact Node-produced latest.json inside Go's verifySignedUpdateEnvelope!
	envelopeBytes, err := os.ReadFile(outPath)
	if err != nil {
		t.Fatalf("read latest.json: %v", err)
	}
	manifest, err := verifySignedUpdateEnvelope(envelopeBytes, pub, "v0.3.0", certSha)
	if err != nil {
		t.Fatalf("Go verifySignedUpdateEnvelope rejected Node-signed latest.json: %v", err)
	}
	if manifest.VersionCode != 3 || manifest.VersionName != "0.3.0" ||
		manifest.SizeBytes != int64(len(apkBytes)) ||
		manifest.Sha256 != sha256Hex(apkBytes) ||
		manifest.CertSha256 != certSha ||
		manifest.ApkFile != apkName ||
		manifest.Notes != "- 修复自动更新\n- 支持 GitHub Releases 🚀" {
		t.Fatalf("unexpected verified manifest from Node script: %+v", manifest)
	}

	// Tampered latest.json must fail BOTH Node --verify and Go verifySignedUpdateEnvelope.
	tamperedEnvPath := filepath.Join(tmpDir, "tampered-latest.json")
	var envObj SignedUpdateEnvelope
	if err := json.Unmarshal(envelopeBytes, &envObj); err != nil {
		t.Fatalf("unmarshal latest.json: %v", err)
	}
	sigBytes, _ := base64.StdEncoding.DecodeString(envObj.Signature)
	sigBytes[0] ^= 0xff
	envObj.Signature = base64.StdEncoding.EncodeToString(sigBytes)
	tamperedBytes, _ := json.Marshal(envObj)
	if err := os.WriteFile(tamperedEnvPath, tamperedBytes, 0o600); err != nil {
		t.Fatalf("write tampered latest.json: %v", err)
	}

	badVerifyCmd := exec.Command(nodeBin, scriptPath,
		"--verify", tamperedEnvPath,
		"--apk", apkPath,
		"--public-key", pubHex,
		"--expected-cert-sha256", certSha,
	)
	badVerifyCmd.Env = []string{"PATH=" + os.Getenv("PATH")}
	if out, err := badVerifyCmd.CombinedOutput(); err == nil {
		t.Fatalf("expected --verify to fail on tampered signature, got success:\n%s", string(out))
	}
	if _, err := verifySignedUpdateEnvelope(tamperedBytes, pub, "v0.3.0", certSha); err == nil {
		t.Fatalf("expected Go verifier to reject tampered signature")
	}

	// Tampered APK must fail Node --verify.
	tamperedAPKPath := filepath.Join(tmpDir, "tampered.apk")
	tamperedAPK := append([]byte(nil), apkBytes...)
	tamperedAPK[len(tamperedAPK)-1] ^= 0x01
	if err := os.WriteFile(tamperedAPKPath, tamperedAPK, 0o600); err != nil {
		t.Fatalf("write tampered apk: %v", err)
	}
	badAPKCmd := exec.Command(nodeBin, scriptPath,
		"--verify", outPath,
		"--apk", tamperedAPKPath,
		"--public-key", pubHex,
		"--expected-cert-sha256", certSha,
	)
	badAPKCmd.Env = []string{"PATH=" + os.Getenv("PATH")}
	if out, err := badAPKCmd.CombinedOutput(); err == nil {
		t.Fatalf("expected --verify to fail on tampered APK, got success:\n%s", string(out))
	}
}
