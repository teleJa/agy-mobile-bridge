# Security Policy

## Supported Versions

| Version | Supported |
| ------- | --------- |
| `0.3.x` | Yes       |
| `< 0.3` | No        |

## Threat Model & Security Guarantees

Antigravity Mobile Connect (`agy-mobile-bridge`) is designed to let a user remotely inspect and drive their own desktop Antigravity 2.0 session without exposing any service to the public internet, relying on third-party cloud relays, or patching the desktop Electron binary.

### 1. Private Mesh Transport & Default-Off Lifecycle

- **Tailscale WireGuard Private Mesh**: The bridge HTTP/WebSocket server binds exclusively to `127.0.0.1:<ephemeral>` and is exposed only through foreground **Tailscale Serve HTTPS** (`tailscale serve --https=8443 http://127.0.0.1:<port>`). Traffic stays inside your private Tailnet over end-to-end encrypted WireGuard + TLS; Tailscale Funnel and public internet exposure are never used.
- **Default-Off Bridge**: The plugin sidecar boots in `stopped` state with zero listening mobile ports and zero Tailscale Serve rules until you explicitly click **Start** in the desktop panel. Stopping the bridge or exiting Antigravity terminates the foreground `tailscale serve` child process and cleans up its listener.
- **Loopback Test Guard**: Plain HTTP loopback transport is disabled in production and can only be unlocked for local automated tests via `AGY_MOBILE_ALLOW_LOOPBACK=1`.

### 2. QR Pairing Hardening

- **Fragment-Only Secret Delivery**: Pairing codes are 32 bytes (256-bit) of CSPRNG randomness encoded as base64url and embedded in the URL fragment (`#c=<code_base64url>`). URL fragments are never sent to servers in HTTP requests, proxy logs, or `Referer` headers, and `/pair` clears the fragment immediately with `history.replaceState` prior to redemption.
- **Single-Use, Short-Lived & Rate-Limited**: The server stores only the `SHA-256` hash of the active pairing code in memory, enforces a **180-second TTL**, burns the code on first redemption, automatically burns it after **5 failed attempts**, and applies per-IP rate limiting (**5 attempts/minute**).
- **UI-Only Control Isolation**: The model-visible MCP tool (`open_mobile_connect`) never outputs `pairUrl` or `qrSvg`. Pairing secrets and bridge controls are exposed only through hidden UI-only MCP tools (`visibility: ["app"]`) communicating with the sidecar over `127.0.0.1` using a `0600` control token (`x-agy-bridge-control-token`).

### 3. Session, CSRF & Protocol Defenses

- **Hardened Session Cookies**: Paired mobile devices receive a 32-byte CSPRNG session token stored in an `HttpOnly; Secure; SameSite=Strict` cookie (`agy_mobile_session`). Only the `SHA-256` token hash is persisted on disk (`devices.json`), with a 24-hour idle TTL and a 7-day absolute TTL.
- **In-Memory CSRF Protection**: All mutating HTTP endpoints (`POST`, `PATCH`, `PUT`, `DELETE`) require an in-memory 24-byte `x-csrf-token` header bound to the authenticated session.
- **Host, Origin & CSP Enforcement**:
  - Strict `Host` validation rejects mismatched hosts with HTTP `421` to mitigate DNS Rebinding.
  - Strict `Origin` validation on HTTP requests and WebSocket upgrades rejects mismatched origins with HTTP `403` to mitigate CSRF and Cross-Site WebSocket Hijacking (CSWSH).
  - Responses include strict `Content-Security-Policy` (`default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; connect-src 'self' <wsUrl>; frame-ancestors 'none'`), `Referrer-Policy: no-referrer`, `X-Content-Type-Options: nosniff`, and `Cache-Control: no-store` for API responses.
- **Real-Time Controls & Read-Only Boundaries**:
  - Toggling **Read-Only Monitor Mode** from the desktop panel broadcasts immediately to connected devices and blocks all mutating API calls.
  - Revoking a single device or all devices immediately terminates active WebSocket connections with close code `4002`.
  - Artifact reads and `git diff` routes enforce canonical path and symlink containment checks (blocking path traversal and symlink escape) along with strict byte-size limits.

### 4. Local Storage & Sanitized Audit Logging

- All persistent bridge state (`bridge-control.json`, `devices.json`, `settings.json`, `audit.jsonl`, `updates/`) is stored under `~/.gemini/antigravity/plugin_data/agy-mobile-bridge/` using atomic temp-file swaps with `0600` file permissions (`0700` directory permissions).
- `audit.jsonl` (rotated at 5 MiB) records security-relevant lifecycle events without ever logging pairing codes, session cookies, CSRF tokens, or conversation content.

### 5. Android Client (`work.tbruce.agymobile`) Protections

- **Loopback-Only Cleartext**: `android/app/src/main/res/xml/network_security_config.xml` sets `cleartextTrafficPermitted="false"` globally and trusts system CAs only. Cleartext HTTP is permitted **solely** for loopback `localhost` (`*.localhost`) and `127.0.0.1` so the WebView can talk to the embedded Go `tsnet` reverse proxy; all upstream traffic to the desktop runs over encrypted WireGuard + TLS inside `tsnet`.
- **No Backup Leakage**: `android:allowBackup="false"`, `data_extraction_rules.xml`, and `backup_rules.xml` prevent cloud backup or ADB backup of Tailscale node keys, cookies, and app preferences.
- **WebView Hardening**: Third-party cookies, `file://`/`content://` access, and mixed content are disabled; external URLs are delegated to the system browser.
- **Cryptographically Verified In-App Updates (GitHub Releases + Ed25519 + Certificate Pinning)**:
  - **Primary Update Channel (GitHub Releases)**: By default, the Android client checks `https://api.github.com/repos/teleJa/agy-mobile-bridge/releases/latest` directly over HTTPS (TLS >= 1.2) and downloads the release's `latest.json` envelope (bounded to 256 KiB).
  - **Ed25519 Manifest Signature Pinning**: Before parsing or trusting any update metadata, the native Go engine verifies the detached Ed25519 signature over the raw `manifest` payload against the compile-time pinned release public key (`android/scripts/release-public-key.txt`). Any unsigned, invalid, or tampered manifest is hard-rejected.
  - **Anti-Replay, Redirect Allowlist & Signing-Cert Pinning**: The Go engine enforces `packageName == work.tbruce.agymobile`, `release.tag_name == "v" + manifest.versionName`, `manifest.certSha256` equality against the pinned release signing certificate (`android/scripts/release-signing-cert-sha256.txt`), and restricts all HTTP redirects strictly to trusted HTTPS GitHub CDN hosts (`api.github.com`, `github.com`, `*.github.com`, `*.githubusercontent.com` — blocking HTTP downgrade and credentialed redirects).
  - **Streaming Integrity & On-Device APK Verification**: Go verifies exact byte count and `SHA-256` during streaming download before atomically renaming the APK inside app-private storage. Before invoking Android's `PackageInstaller` Session API (`MODE_FULL_INSTALL`, non-exported `UpdateInstallReceiver`), Kotlin's `ApkVerifier` recomputes the on-disk `SHA-256` and verifies that `packageName` matches `work.tbruce.agymobile`, `versionCode` is strictly increasing, and the APK's **signing certificate `SHA-256` matches both the manifest and the currently installed application**.
  - **Optional Desktop Bridge Fallback**: When an explicit `https://<host>.ts.net...` desktop origin is supplied, updates are fetched strictly over the encrypted Tailnet (`GET /api/app-update/latest`, `GET /api/app-update/apk`) with the same streaming `SHA-256` and Kotlin `ApkVerifier` signing-certificate guarantees.

## Reporting a Vulnerability

Please **do not** report security vulnerabilities through public GitHub issues.

Instead, please report them privately via:

1. **GitHub Security Advisories** (preferred): [Open a private advisory](https://github.com/teleJa/agy-mobile-bridge/security/advisories/new)
2. **Maintainer contact**: Reach out to Bruce via [https://t-bruce.work](https://t-bruce.work)

Please include:
- Affected component (Desktop Bridge, MCP Panel, Mobile PWA, Go `tsnet`, or Android App) and version
- Clear reproduction steps or proof of concept
- Potential security impact and any suggested remediation

We aim to acknowledge reports within **72 hours** and coordinate disclosure once a fix is verified.
