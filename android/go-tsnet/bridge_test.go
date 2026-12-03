package main

import (
	"encoding/json"
	"strings"
	"testing"

	"work.tbruce.agymobile/go-tsnet/internal"
)

func TestMarshalJNISafeJSONEscapesNonBMPAndPreservesChinese(t *testing.T) {
	input := map[string]string{
		"msg": "已连接 Antigravity 🚀 节点",
	}
	encoded := marshalJNISafeJSON(input)

	// Must not contain any raw 4-byte UTF-8 runes (> U+FFFF) so ART CheckJNI
	// NewStringUTF never aborts on Modified UTF-8 validation.
	for _, r := range encoded {
		if r > 0xFFFF {
			t.Fatalf("encoded JSON contains non-BMP rune U+%X: %s", r, encoded)
		}
	}
	if !strings.Contains(encoded, `\ud83d\ude80`) {
		t.Errorf("expected surrogate pair escape for rocket emoji, got: %s", encoded)
	}
	if !strings.Contains(encoded, "已连接") {
		t.Errorf("expected BMP Chinese characters preserved, got: %s", encoded)
	}

	// Standard JSON parser must round-trip the exact Unicode string verbatim.
	var decoded map[string]string
	if err := json.Unmarshal([]byte(encoded), &decoded); err != nil {
		t.Fatalf("json.Unmarshal failed: %v", err)
	}
	if decoded["msg"] != input["msg"] {
		t.Errorf("roundtrip msg = %q, want %q", decoded["msg"], input["msg"])
	}
}

func TestEnvelopeSchemasMatchContract(t *testing.T) {
	raw := apiGetState()
	var env struct {
		OK   bool                    `json:"ok"`
		Data internal.EngineSnapshot `json:"data"`
	}
	if err := json.Unmarshal([]byte(raw), &env); err != nil {
		t.Fatalf("unmarshal apiGetState failed: %v (raw=%s)", err, raw)
	}
	if !env.OK {
		t.Fatalf("apiGetState ok=false, want true")
	}

	// Verify every required JSON key is present on EngineSnapshot.
	var rawMap struct {
		Data map[string]any `json:"data"`
	}
	_ = json.Unmarshal([]byte(raw), &rawMap)
	for _, key := range []string{
		"state", "backendState", "hostname", "tailscaleIp", "dnsName",
		"tailnetName", "authUrl", "proxyOrigin", "targetOrigin", "targetHost", "lastError",
	} {
		if _, exists := rawMap.Data[key]; !exists {
			t.Errorf("EngineSnapshot JSON missing required key %q: %s", key, raw)
		}
	}

	// Verify error envelope shape on invalid QR.
	errRaw := apiConnectQr("http://evil.example")
	var errEnv struct {
		OK    bool   `json:"ok"`
		Error string `json:"error"`
		Code  string `json:"code"`
	}
	if err := json.Unmarshal([]byte(errRaw), &errEnv); err != nil {
		t.Fatalf("unmarshal error envelope failed: %v", err)
	}
	if errEnv.OK || errEnv.Code != "INVALID_QR" || errEnv.Error == "" {
		t.Errorf("unexpected error envelope: %+v", errEnv)
	}
}

func TestUpdaterBridgeEnvelopesAndJNISafety(t *testing.T) {
	// Progress envelope starts idle with all required frozen contract keys.
	progRaw := apiGetUpdateProgress()
	var progEnv struct {
		OK   bool           `json:"ok"`
		Data map[string]any `json:"data"`
	}
	if err := json.Unmarshal([]byte(progRaw), &progEnv); err != nil {
		t.Fatalf("unmarshal apiGetUpdateProgress failed: %v (raw=%s)", err, progRaw)
	}
	if !progEnv.OK || progEnv.Data["phase"] != internal.UpdatePhaseIdle {
		t.Fatalf("unexpected initial apiGetUpdateProgress: %s", progRaw)
	}
	for _, key := range []string{
		"phase", "targetVersionCode", "targetVersionName",
		"receivedBytes", "totalBytes", "percent", "apkPath", "sha256", "error",
	} {
		if _, exists := progEnv.Data[key]; !exists {
			t.Errorf("UpdateProgress JSON missing required key %q: %s", key, progRaw)
		}
	}

	// Cancel on idle must return valid ok envelope.
	cancelRaw := apiCancelUpdate()
	var cancelEnv struct {
		OK   bool                    `json:"ok"`
		Data internal.UpdateProgress `json:"data"`
	}
	if err := json.Unmarshal([]byte(cancelRaw), &cancelEnv); err != nil || !cancelEnv.OK {
		t.Fatalf("unexpected apiCancelUpdate response: %s (err=%v)", cancelRaw, err)
	}

	// Invalid target origin in apiCheckUpdate returns INVALID_TARGET error envelope.
	checkErrRaw := apiCheckUpdate("http://evil.example.com", 2, 35)
	var errEnv struct {
		OK    bool   `json:"ok"`
		Error string `json:"error"`
		Code  string `json:"code"`
	}
	if err := json.Unmarshal([]byte(checkErrRaw), &errEnv); err != nil {
		t.Fatalf("unmarshal apiCheckUpdate error failed: %v", err)
	}
	if errEnv.OK || errEnv.Code != "INVALID_TARGET" || errEnv.Error == "" {
		t.Errorf("unexpected apiCheckUpdate error envelope: %+v", errEnv)
	}

	// Invalid args in apiDownloadUpdate returns INVALID_ARGS error envelope
	// for both desktop fallback and default GitHub Releases source.
	for _, origin := range []string{"https://mac.tail123.ts.net:8443", "", "github"} {
		dlErrRaw := apiDownloadUpdate(origin, 0, "short", -1)
		if err := json.Unmarshal([]byte(dlErrRaw), &errEnv); err != nil {
			t.Fatalf("unmarshal apiDownloadUpdate(%q) error failed: %v", origin, err)
		}
		if errEnv.OK || errEnv.Code != "INVALID_ARGS" || errEnv.Error == "" {
			t.Errorf("unexpected apiDownloadUpdate(%q) error envelope: %+v", origin, errEnv)
		}
	}

	// UpdateCheckResult with emoji in notes must encode as JNI-safe UTF-16 surrogates.
	sampleCheck := encodeOK(internal.UpdateCheckResult{
		Available:             true,
		UpdateAvailable:       true,
		CurrentVersionCode:    2,
		AlreadyDownloadedPath: "",
		Manifest: &internal.UpdateManifest{
			SchemaVersion: 1,
			PackageName:   "work.tbruce.agymobile",
			VersionCode:   3,
			VersionName:   "0.3.0",
			MinSdk:        26,
			ABI:           "arm64-v8a",
			SizeBytes:     123456,
			Sha256:        strings.Repeat("a", 64),
			CertSha256:    strings.Repeat("b", 64),
			PublishedAt:   "2026-12-03T16:40:00Z",
			Notes:         "支持应用内自动更新 🎉",
			ApkFile:       "latest.apk",
		},
	})
	for _, r := range sampleCheck {
		if r > 0xFFFF {
			t.Fatalf("UpdateCheckResult JSON contains non-BMP rune U+%X: %s", r, sampleCheck)
		}
	}
	var roundTrip struct {
		OK   bool                       `json:"ok"`
		Data internal.UpdateCheckResult `json:"data"`
	}
	if err := json.Unmarshal([]byte(sampleCheck), &roundTrip); err != nil {
		t.Fatalf("round-trip UpdateCheckResult failed: %v", err)
	}
	if !roundTrip.OK || roundTrip.Data.Manifest == nil || roundTrip.Data.Manifest.Notes != "支持应用内自动更新 🎉" {
		t.Fatalf("unexpected UpdateCheckResult round-trip: %+v", roundTrip)
	}
}
