# Antigravity Mobile Connect — Android Client (`work.tbruce.agymobile`)

Native Android client (`v0.7.0`) embedding Tailscale's user-space Go `tsnet` network stack (`libagytsnet.so`). Connect to your desktop Antigravity Mobile Connect bridge by scanning a QR code — **no external Tailscale VPN app required** on the phone, and **no Google Play Services** dependency.

## Architecture

- **Application Layer (Kotlin + Material 3 DayNight + WebView)**:
  - `work.tbruce.agymobile.MainActivity`: Dual-mode single Activity:
    - **Node Status & Connect Screen**: Displays live `tsnet` state (`hostname`, `Tailscale IP`, `MagicDNS`, `Tailnet`), first-time Tailscale browser sign-in flow, QR scanner launch, **Multi-Desktop Saved List** (persisted up to 20 paired desktops with custom aliases, reachability pre-probing, rename/remove management, and automatic legacy single-target migration), manual pairing link input, live log viewer, start/stop `tsnet`, logout & node reset, always-available **Check for Updates** button, and in-app update status card.
    - **Desktop Workspace WebView**: Compact `44dp` native status bar (live status indicator, clickable desktop title opening a **1-Tap Desktop Switcher** bottom sheet that probes target reachability before switching and preserves per-desktop isolated session cookies, update badge, refresh / scan / status actions) above a full-screen WebView restricted strictly to the local loopback reverse-proxy origin (`http://agy-<hash>.localhost:<port>`). Supports **Mobile Image Upload** (1–4 images from gallery, camera capture, or clipboard paste with client-side resize, desktop `.user_uploaded/` persistence for `read_file` inspection, and tap-to-zoom lightbox). External links open in the system browser, and returning from background after >5s triggers network re-probing and wakes the WebSocket stream.
  - `work.tbruce.agymobile.web.WebFileChooserHelper`: Bridges WebView `<input type="file">` (`onShowFileChooser`) to Android's gallery picker (`ACTION_GET_CONTENT` / multi-select up to 4 images) and optional camera capture via a strictly scoped `FileProvider` (`cache/camera-uploads/` with automatic temp cleanup).
  - `work.tbruce.agymobile.service.TsnetForegroundService`: `connectedDevice` `START_STICKY` foreground service with a low-priority persistent notification displaying node status and a **Stop** action.
  - `work.tbruce.agymobile.qr.QrCaptureActivity`: Fully offline portrait QR scanner powered by `zxing-android-embedded` with distinct handling for temporary vs. permanent camera permission denial.
  - `work.tbruce.agymobile.tsnet.*`: Frozen JNI contract `TsnetNative` (13 symbols: 9 node/proxy controls + 4 auto-update APIs), testable `TsnetBridge` abstraction, strict QR payload pre-validation, JSON parser, and debounced `TsnetController`.
  - `work.tbruce.agymobile.update.*`: End-to-end in-app updater (`UpdateModels`, `ApkVerifier`, `UpdateInstallReceiver`, `AppUpdater`).
- **Native Networking Layer (`android/go-tsnet/` → `app/src/main/jniLibs/arm64-v8a/libagytsnet.so`)**:
  - Runs the user-space Tailscale node (`tsnet`), local loopback HTTP/WebSocket reverse proxy to the paired desktop HTTPS origin, and dual-source APK auto-updater (direct HTTPS GitHub Releases with Ed25519 manifest verification + optional `tsnet` desktop bridge fallback) without occupying Android's VPN slot.

## In-App Auto-Update (GitHub Releases Primary + Optional Desktop Bridge Fallback)

1. **Primary Update Source — GitHub Releases + Ed25519 Signed `latest.json`**:
   - On `MainActivity` start/resume (as soon as the native engine initializes `filesDir`, even in `needs_login` or before scanning any desktop QR), `AppUpdater` triggers a silent background check (throttled to ≥ 15 minutes). The Status screen's **Check for Updates** button is always clickable and bypasses throttling.
   - Passing `AppUpdater.GITHUB_UPDATE_SOURCE` (`""`) instructs the Go updater to fetch `https://api.github.com/repos/teleJa/agy-mobile-bridge/releases/latest` directly over HTTPS (TLS >= 1.2, no `tsnet` required), download the `latest.json` asset (<= 256 KiB), and **hard-verify its Ed25519 signature** against the pinned release public key (`android/scripts/release-public-key.txt`).
   - The Go updater also enforces `packageName == work.tbruce.agymobile`, `release.tag_name == "v" + manifest.versionName` (anti-replay/tag-mismatch protection), `certSha256` equality against the pinned release signing certificate (`android/scripts/release-signing-cert-sha256.txt`), and trusted HTTPS-only redirects (`api.github.com`, `github.com`, `*.github.com`, `*.githubusercontent.com` — no HTTP downgrade).
2. **Download & Dual Verification**:
   - Go streams the verified release APK into app-private `files/updates/`, verifying exact byte size and `SHA-256` on the fly before atomically renaming to `agy-mobile-<versionCode>.apk`. The UI polls deterministic progress every 300 ms and supports cancellation at any time.
   - Before installation, Kotlin's `ApkVerifier` recomputes the on-disk `SHA-256` and uses `PackageManager.getPackageArchiveInfo` to verify `packageName == work.tbruce.agymobile`, strictly increasing `versionCode`, and **matching signing certificate `SHA-256`** against both the manifest and the currently installed app.
3. **Android 8+ Permission & `PackageInstaller` Session**:
   - Checks `canRequestPackageInstalls()`; if not granted, opens the system "Install unknown apps" screen (with OEM fallback to app details) and resumes automatically upon return.
   - Installs through Android's native `PackageInstaller` Session API (`MODE_FULL_INSTALL`, `USER_ACTION_REQUIRED`, non-exported `UpdateInstallReceiver`) without `FileProvider`.
4. **Optional Fallback — Self-Hosted Desktop Bridge over `tsnet`**:
   - When an explicit `https://<host>.ts.net...` desktop bridge origin is passed to `CheckUpdate` / `StartDownloadUpdate`, the Go updater falls back to `GET /api/app-update/latest` and `GET /api/app-update/apk` over encrypted `tsnet`.
5. **Unobtrusive WebView Badge**: While using the desktop workspace, an available update shows only a compact badge in the top native bar that links back to the update card.

## Versioning, Persistent Signing & Automated Releases

- Default version in `app/build.gradle.kts`: `versionCode = 10`, `versionName = "0.7.0"` (shown in the app footer as `v<versionName> (build <versionCode>)`).
- Override versions via Gradle properties without editing source files:

```bash
./gradlew --no-daemon assembleRelease -Pagymobile.versionCode=10 -Pagymobile.versionName=0.7.0
```

- **Persistent Signing & Release Keystore**: When all four environment variables are set (`AGY_KEYSTORE_FILE`, `AGY_KEYSTORE_PASSWORD`, `AGY_KEY_ALIAS`, `AGY_KEY_PASSWORD`), Gradle creates a `persistent` signing config applied to both `debug` and `release` build types (`isMinifyEnabled = false` so JNI, ZXing, and WebView reflection remain intact). Using the same signing certificate across builds guarantees seamless in-app upgrades without uninstalling. If unset, `debug` falls back to the standard local Android debug keystore.
- **GitHub Actions Release Pipeline (`.github/workflows/release-apk.yml`)**:
  - Pushing a `v*` tag verifies the tag matches `build.gradle.kts`'s default `versionName` (keeping `versionCode` strictly monotonic), compiles `libagytsnet.so` (`arm64-v8a`) and checks all **13/13** JNI exports, builds `assembleRelease` (when `ANDROID_KEYSTORE_B64` + `AGY_KEYSTORE_*` secrets are configured; otherwise falls back to `assembleDebug` cleanly on forks), verifies the APK signing cert matches `android/scripts/release-signing-cert-sha256.txt`, signs and self-verifies `latest.json` using `android/scripts/sign-release-manifest.mjs` (when `UPDATE_ED25519_PRIVATE_KEY_B64` is configured), generates `SHA256SUMS.txt`, and publishes `agy-mobile-connect-v<version>-arm64.apk`, `latest.json`, and `SHA256SUMS.txt` to GitHub Releases.
  - Anyone can verify a released `latest.json` and APK offline with zero secrets:

```bash
node android/scripts/sign-release-manifest.mjs \
  --verify latest.json \
  --apk agy-mobile-connect-v0.7.0-arm64.apk
```

## Security Hardening

- `android:allowBackup="false"` together with `data_extraction_rules.xml` and `backup_rules.xml` prevents cloud or ADB backup of embedded Tailscale node keys and app preferences.
- `network_security_config.xml` blocks cleartext traffic globally and trusts system CAs only; cleartext HTTP is allowed **strictly** for loopback `localhost` (`*.localhost`) and `127.0.0.1`.
- WebView disables third-party cookies, `file://` and `content://` access, and mixed content, and flushes cookies on backgrounding.

## Local Unit Tests & Lint (No NDK Required)

With **JDK 21** and **Android SDK 35** (`ANDROID_HOME` configured):

```bash
cd android
./gradlew --no-daemon testDebugUnitTest compileDebugKotlin lintDebug assembleRelease
```

Go `tsnet` engine tests (requires Go with `GOTOOLCHAIN=auto`):

```bash
cd android/go-tsnet
GOTOOLCHAIN=auto go test -race ./...
GOTOOLCHAIN=auto go vet ./...
```

## Full APK Builds (with `libagytsnet.so`)

### Local Cross-Platform Build (macOS & Linux)

Requires **JDK 21**, **Go** (`GOTOOLCHAIN=auto`), **Android SDK 35**, and **Android NDK 26** (`26.3.11579264`):

```bash
# Build libagytsnet.so (arm64-v8a), verify all 13/13 JNI exports, run unit tests, and build APK
./android/scripts/build-local.sh
# Output: android/dist/agy-mobile-connect-debug.apk
```

Common options:

```bash
# Build native .so and verify JNI exports only
./android/scripts/build-local.sh --so-only

# Build with persistent signing and publish update package to desktop bridge updates/ dir
./android/scripts/build-local.sh \
  --persistent-signing \
  --version-code 10 \
  --version-name 0.7.0 \
  --notes "Release notes" \
  --publish

# Install directly to a connected device via adb
./android/scripts/build-local.sh --install
```

### Optional Remote Build over SSH

To offload NDK and Gradle compilation to a separate macOS or Linux build host:

```bash
./android/scripts/build-remote.sh --host user@<remote-host>
# Or with env vars:
REMOTE_HOST=user@<remote-host> ./android/scripts/build-remote.sh \
  --version-code 10 \
  --version-name 0.7.0 \
  --notes "Release notes"
```

If your remote host requires an outbound HTTP proxy for Gradle/Go downloads, pass `REMOTE_PROXY_URL=http://<proxy-host>:<port>`. Pass `--no-publish` to skip updating `~/.gemini/antigravity/plugin_data/agy-mobile-bridge/updates/`.
