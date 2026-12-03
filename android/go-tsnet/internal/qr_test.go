package internal

import (
	"strings"
	"testing"
)

func TestParseQRValid(t *testing.T) {
	tests := []struct {
		name       string
		input      string
		wantOrigin string
		wantHost   string
		wantCode   string
		wantHas    bool
	}{
		{
			name:       "desktop qr pair url with port",
			input:      "https://my-desktop.tail00000.ts.net:8443/pair#c=AbCdEfGh12345678_-xyz987654321",
			wantOrigin: "https://my-desktop.tail00000.ts.net:8443",
			wantHost:   "my-desktop.tail00000.ts.net:8443",
			wantCode:   "AbCdEfGh12345678_-xyz987654321",
			wantHas:    true,
		},
		{
			name:       "desktop qr pair url uppercase host and default 443",
			input:      "  HTTPS://My-Mac.Tail123.TS.NET:443/pair/#c=ValidBase64Url_Code-1234  ",
			wantOrigin: "https://my-mac.tail123.ts.net",
			wantHost:   "my-mac.tail123.ts.net",
			wantCode:   "ValidBase64Url_Code-1234",
			wantHas:    true,
		},
		{
			name:       "bare saved target origin without slash",
			input:      "https://my-desktop.tail00000.ts.net:8443",
			wantOrigin: "https://my-desktop.tail00000.ts.net:8443",
			wantHost:   "my-desktop.tail00000.ts.net:8443",
			wantHas:    false,
		},
		{
			name:       "bare saved target origin with trailing slash",
			input:      "https://my-desktop.tail00000.ts.net:8443/",
			wantOrigin: "https://my-desktop.tail00000.ts.net:8443",
			wantHost:   "my-desktop.tail00000.ts.net:8443",
			wantHas:    false,
		},
		{
			name:       "tailscale ipv4 cgnat target",
			input:      "https://100.64.0.10:8443/pair#c=SecretCode_1234567890",
			wantOrigin: "https://100.64.0.10:8443",
			wantHost:   "100.64.0.10:8443",
			wantCode:   "SecretCode_1234567890",
			wantHas:    true,
		},
		{
			name:       "tailscale ipv6 ula target",
			input:      "https://[fd7a:115c:a1e0::1234]:8443",
			wantOrigin: "https://[fd7a:115c:a1e0::1234]:8443",
			wantHost:   "[fd7a:115c:a1e0::1234]:8443",
			wantHas:    false,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got, err := ParseQR(tc.input)
			if err != nil {
				t.Fatalf("ParseQR(%q) unexpected error: %v", tc.input, err)
			}
			if got.TargetOrigin != tc.wantOrigin {
				t.Errorf("TargetOrigin = %q, want %q", got.TargetOrigin, tc.wantOrigin)
			}
			if got.TargetHost != tc.wantHost {
				t.Errorf("TargetHost = %q, want %q", got.TargetHost, tc.wantHost)
			}
			if got.PairCode != tc.wantCode {
				t.Errorf("PairCode = %q, want %q", got.PairCode, tc.wantCode)
			}
			if got.HasPairCode != tc.wantHas {
				t.Errorf("HasPairCode = %v, want %v", got.HasPairCode, tc.wantHas)
			}
		})
	}
}

func TestParseQRReject(t *testing.T) {
	cases := []struct {
		name  string
		input string
	}{
		{"empty", ""},
		{"http scheme", "http://mac.tail123.ts.net:8443/pair#c=AbCdEfGh12345678"},
		{"public domain", "https://example.com:8443/pair#c=AbCdEfGh12345678"},
		{"ts.net spoofed suffix", "https://mac.ts.net.evil.com:8443/pair#c=AbCdEfGh12345678"},
		{"bare ts.net apex", "https://ts.net:8443"},
		{"lan ip", "https://192.168.1.10:8443"},
		{"loopback ip", "https://127.0.0.1:8443"},
		{"userinfo credentials", "https://user:pass@mac.tail123.ts.net:8443"},
		{"query params", "https://mac.tail123.ts.net:8443/pair?foo=bar#c=AbCdEfGh12345678"},
		{"pair missing code", "https://mac.tail123.ts.net:8443/pair"},
		{"pair short code", "https://mac.tail123.ts.net:8443/pair#c=abc"},
		{"pair illegal chars", "https://mac.tail123.ts.net:8443/pair#c=bad$code!value"},
		{"unexpected path", "https://mac.tail123.ts.net:8443/api/health"},
		{"fragment on root", "https://mac.tail123.ts.net:8443/#c=AbCdEfGh12345678"},
		{"port zero", "https://mac.tail123.ts.net:0"},
		{"port too large", "https://mac.tail123.ts.net:70000"},
		{"backslash", `https://mac.tail123.ts.net:8443\pair#c=AbCdEfGh12345678`},
		{"embedded newline", "https://mac.tail123.ts.net:8443/pair\n#c=AbCdEfGh12345678"},
		{"control char", "https://mac.tail123.ts.net:8443/pair\x00#c=AbCdEfGh12345678"},
		{"too long", "https://mac.tail123.ts.net:8443/pair#c=" + strings.Repeat("a", 2100)},
		{"not a url", "NOT-A-VALID-URL-1234"},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, err := ParseQR(tc.input)
			if err == nil {
				t.Fatalf("ParseQR(%q) unexpectedly succeeded: %+v", tc.input, got)
			}
		})
	}
}
