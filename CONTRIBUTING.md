# Contributing to Antigravity Mobile Connect

Thank you for your interest in contributing to **Antigravity Mobile Connect (`agy-mobile-bridge`)**!

## Prerequisites

Depending on which component(s) you are working on, install the following tools:

| Component | Requirements |
| --------- | ------------ |
| **Desktop Plugin & Mobile PWA** (`src/`, `plugin/`) | **Node.js >= 20** (CI runs Node 22) and `npm`; Antigravity Desktop App + `agy` CLI and Tailscale (MagicDNS + HTTPS Certificates enabled) for end-to-end testing |
| **Embedded Go `tsnet` Engine** (`android/go-tsnet/`) | **Go** with `GOTOOLCHAIN=auto` (Go 1.25+ recommended; `go.mod` targets `go 1.27.3` and auto-fetches the matching toolchain when `GOTOOLCHAIN=auto` is set) |
| **Android App Unit Tests & Lint** (`android/app/`) | **JDK 21** (e.g., Eclipse Temurin 21) and **Android SDK 35** (`platforms;android-35`, `build-tools;35.0.0`) — NDK is *not* required for JVM tests or Lint |
| **Full Android APK Build** (`libagytsnet.so` + APK) | Everything above **plus Android NDK 26** (`26.3.11579264`) |

## Repository Layout

```text
agy-mobile-bridge/
├── src/
│   ├── shared/              # Frozen protocol routes, constants, security defaults & types
│   ├── bridge/              # Node sidecar: HTTP/WS server, auth, Tailscale Serve transport,
│   │   └── backends/        #   update serving, and extensible SessionBackend (DesktopSyncBackend)
│   ├── mcp/                 # MCP Server + single-file React MCP App desktop control panel
│   └── mobile/              # Mobile PWA (React + Vite) served behind Tailscale Serve
├── plugin/                  # Antigravity plugin manifest, MCP config, sidecar config, skill & dist/
├── scripts/                 # Node build, test runner, and local plugin installer scripts
├── android/
│   ├── go-tsnet/            # Go user-space Tailscale (tsnet) reverse proxy, updater & 13-symbol JNI C bridge
│   ├── app/                 # Native Kotlin + Material 3 + WebView Android app (work.tbruce.agymobile)
│   └── scripts/             # Portable build-local.sh and generic SSH build-remote.sh scripts
└── .github/workflows/       # CI (ci.yml) and tagged APK release (release-apk.yml) workflows
```

## Running All 3 Test Suites

Before opening a pull request, run all applicable test suites (all three run automatically in CI):

### 1. Desktop Plugin & Mobile PWA (Node / TypeScript)

```bash
npm ci
npm run typecheck
npm test
npm run build
```

If the Antigravity `agy` CLI is installed locally, also run strict plugin validation:

```bash
npm run validate:plugin
```

> For automated local bridge E2E tests without Tailscale, the test harness uses `AGY_MOBILE_ALLOW_LOOPBACK=1` (never enabled in production).

### 2. Embedded Go `tsnet` Engine

```bash
cd android/go-tsnet
GOTOOLCHAIN=auto go test -race ./...
GOTOOLCHAIN=auto go vet ./...
GOTOOLCHAIN=auto GOOS=android GOARCH=arm64 CGO_ENABLED=0 go build ./internal/...
```

### 3. Android App (JVM Unit Tests & Lint)

```bash
cd android
./gradlew --no-daemon testDebugUnitTest lintDebug
```

## Building the Android APK Locally

Use the cross-platform local build script (supports macOS `arm64`/`x86_64` and Linux `x86_64`):

```bash
# Auto-detects ANDROID_HOME / NDK, compiles libagytsnet.so (arm64-v8a),
# verifies all 13/13 JNI exports, runs Gradle unit tests, and outputs the APK.
./android/scripts/build-local.sh
```

Output APK: `android/dist/agy-mobile-connect-debug.apk`.

Common options:

```bash
# Compile and verify libagytsnet.so JNI exports only
./android/scripts/build-local.sh --so-only

# Build with a persistent signing keystore (recommended so in-app updates keep the same cert)
# Uses AGY_KEYSTORE_* env vars if set, or creates ~/.agy-mobile-signing/agy-mobile-release.p12
./android/scripts/build-local.sh \
  --persistent-signing \
  --version-code 10 \
  --version-name 0.7.0 \
  --notes "Your release notes" \
  --publish

# Build and install directly to a connected Android device via adb
./android/scripts/build-local.sh --install
```

### Persistent Signing Environment Variables

To sign builds with your own keystore (instead of the default Android debug keystore):

```bash
export AGY_KEYSTORE_FILE="/path/to/your-keystore.p12"
export AGY_KEYSTORE_PASSWORD="..."
export AGY_KEY_ALIAS="..."
export AGY_KEY_PASSWORD="..."
```

> **Never commit** `.p12`, `.jks`, `.keystore`, `signing.env`, or `.env` files. They are ignored by `.gitignore`, and you should always verify `git status` before pushing.

## Architecture & Contract Guidelines

- **Shared Protocol (`src/shared/protocol.ts`)**: Keep route names, headers, WebSocket close codes, and security defaults synchronized across the bridge, MCP panel, mobile UI, and Android client.
- **Frozen JNI Contract (`android/go-tsnet/jni_bridge.c` & `TsnetNative.kt`)**: Any change to the 13 exported `Java_work_tbruce_agymobile_tsnet_TsnetNative_*` symbols must be updated in C, Go, Kotlin, `android/scripts/build-local.sh`, `android/scripts/build-remote.sh`, and `.github/workflows/release-apk.yml`.
- **Extensible Backends (`src/bridge/backends/types.ts`)**: New desktop session backends (for example, an `agy acp`-based backend) should implement `SessionBackend` cleanly without coupling to transport or authentication internals.

## Pull Request Guidelines

1. Fork the repository and create a topic branch from `main`.
2. Keep changes focused and atomic; add unit tests for new behavior or bug fixes.
3. Run all relevant test suites (`npm test`, `go test -race ./...`, `./gradlew testDebugUnitTest lintDebug`).
4. **Sanitize all test fixtures and docs**: Never include real private/Tailscale IPs, personal Tailnet domains, local usernames, absolute home paths, proxy ports, or real conversation data. Use RFC 6598/generic placeholders such as `my-mac.tail00000.ts.net`, `100.64.0.10`, and `/workspace/file.ts`.
5. Use clear, descriptive commit messages (Conventional Commits such as `feat:`, `fix:`, `docs:`, `chore:` are encouraged).
6. For security vulnerabilities, follow [SECURITY.md](./SECURITY.md) instead of opening a public PR or issue.
