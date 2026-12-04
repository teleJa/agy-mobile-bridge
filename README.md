# Antigravity Mobile Connect (`agy-mobile-bridge`)

English | [简体中文](./README.zh-CN.md)

[![CI](https://github.com/teleJa/agy-mobile-bridge/actions/workflows/ci.yml/badge.svg)](https://github.com/teleJa/agy-mobile-bridge/actions/workflows/ci.yml)
[![Release APK](https://github.com/teleJa/agy-mobile-bridge/actions/workflows/release-apk.yml/badge.svg)](https://github.com/teleJa/agy-mobile-bridge/actions/workflows/release-apk.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Version](https://img.shields.io/badge/version-v0.4.0-brightgreen.svg)](https://github.com/teleJa/agy-mobile-bridge/releases)

Control desktop **Antigravity 2.0** directly from your **Android phone with embedded Go `tsnet`** (no external phone VPN app required) — or from any mobile browser on your Tailscale Tailnet. Scan a one-time QR code on your desktop to stream live conversations, thinking/tool steps, artifacts, and read-only Git diffs with **zero cloud relay**, **zero public internet exposure**, and **zero invasive Electron patching**.

---

## Demo

<p align="center">
  <img src="./docs/media/demo.gif" alt="Antigravity Mobile Connect Demo" width="100%" />
</p>

<p align="center">
  <a href="https://github.com/teleJa/agy-mobile-bridge/releases/download/v0.4.0/agy-mobile-connect-demo.mp4">▶ Watch / Download HD MP4 Demo (1280×720)</a>
</p>

---

## Screenshots

### Desktop Control Center (MCP App · Dark & Light)

| Dark Theme | Light Theme |
| :---: | :---: |
| <img src="./docs/media/desktop-panel-dark.png" alt="Desktop MCP App Panel — Dark Theme" width="100%" /> | <img src="./docs/media/desktop-panel-light.png" alt="Desktop MCP App Panel — Light Theme" width="100%" /> |

### Mobile Client (Android Embedded `tsnet` / Mobile PWA)

| Zero-Modal New Chat (Dark) | Active Chat & Steps (Light) | Workspace Git Diff Sheet (Dark) |
| :---: | :---: | :---: |
| <img src="./docs/media/mobile-home-dark.png" alt="Mobile Zero-Modal New Chat Canvas — Dark Theme" width="260" /> | <img src="./docs/media/mobile-chat-light.png" alt="Mobile Active Chat & Live Steps — Light Theme" width="260" /> | <img src="./docs/media/mobile-diff-dark.png" alt="Mobile Workspace Sheet Git Diff — Dark Theme" width="260" /> |

---

## Architecture

Antigravity Mobile Connect uses the official **Antigravity Plugin Sidecar + MCP App** architecture (pure Node.js >= 20, zero native Node addons) paired with an optional native **Android (`work.tbruce.agymobile`)** client that embeds Tailscale's user-space `tsnet` stack via Go `c-shared` JNI:

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/media/architecture-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="./docs/media/architecture-light.svg" />
    <img alt="Antigravity Mobile Connect Architecture" src="./docs/media/architecture-light.svg" width="100%" />
  </picture>
</p>

---

## Features

| Area | Capabilities |
| ---- | ------------ |
| **Desktop Control Panel** | Official MCP App embedded in **Plugins → Mobile Connect** (full-page) and conversation side pane (`+` menu). One-click Start/Stop, QR regeneration, **persisted Default Model selector** (live-synced to mobile over WebSocket), Read-Only Monitor Mode toggle, and instant per-device or global session revocation. |
| **Zero-VPN Android App** | Native Kotlin + Material 3 DayNight + WebView client (`work.tbruce.agymobile`) embedding Go `tsnet` (`libagytsnet.so`). Connects directly to your Tailnet without occupying Android's system VPN slot or requiring Google Play Services. |
| **Zero-Modal Mobile ChatUI** | Responsive ChatGPT/Claude-style mobile workspace (Android WebView or any Tailnet mobile browser): lands directly on a **zero-modal New Chat canvas** with project & model composer pills and starter cards, switches sessions via a **slide-over History Drawer**, and opens Artifacts & read-only `git diff` in an on-demand **Workspace Sheet**. |
| **Live Desktop Sync** | Start new conversations with your synced default or per-chat model, send follow-up instructions via `agentapi send-message`, stream incremental `transcript.jsonl` thinking/tool steps over WebSocket, preview Markdown/image artifacts, and inspect read-only `git diff` snapshots. |
| **In-App Auto-Update** | Checks [GitHub Releases](https://github.com/teleJa/agy-mobile-bridge/releases) directly over HTTPS (no `tsnet` login or paired desktop required), verifies the **Ed25519-signed `latest.json` manifest** + `SHA-256` + **APK signing-certificate pinning**, and installs via Android `PackageInstaller`. Optional self-hosted desktop bridge updates over `tsnet` remain supported as a fallback. |
| **Defense-in-Depth Security** | Default-off bridge, single-use 256-bit CSPRNG `#fragment` QR codes (180s TTL, 5-fail auto-burn), `HttpOnly; Secure; SameSite=Strict` cookies + in-memory `x-csrf-token`, strict `Host`/`Origin`/CSP checks, `0600` atomic storage, and sanitized `audit.jsonl`. See [SECURITY.md](./SECURITY.md). |

---

## Prerequisites

1. **Antigravity Desktop 2.0** (with the `agy` CLI available for plugin validation).
2. **Node.js >= 20** (Node 22 recommended).
3. **Tailscale** installed and signed in on your desktop with **MagicDNS** and **HTTPS Certificates** enabled in the Tailscale Admin Console.
   - Verify with `tailscale status --json` and confirm `CertDomains` is non-empty (e.g., `["my-mac.tail00000.ts.net"]`).
4. *(Optional, for building the Android APK locally)* **JDK 21**, **Go** (with `GOTOOLCHAIN=auto`), **Android SDK 35**, and **Android NDK 26** (`26.3.11579264`).

---

## Quick Start

### 1. Install the Desktop Plugin

```bash
git clone https://github.com/teleJa/agy-mobile-bridge.git
cd agy-mobile-bridge

npm install
npm run build
npm run install-plugin
```

1. Open **Antigravity Desktop** and navigate to **Plugins → Mobile Connect** in the left sidebar (or open it from any conversation's side panel).
2. Click **Start Bridge** to start the local loopback server behind private **Tailscale Serve HTTPS** and generate a one-time QR code.
3. Scan the QR code from the Android client below — or from any mobile browser on the same Tailnet.

### 2. Build or Install the Android App (Embedded `tsnet`)

Prebuilt `arm64-v8a` APKs (`agy-mobile-connect-v<version>-arm64.apk`), Ed25519-signed `latest.json` update manifests, and `SHA256SUMS.txt` are published automatically on [GitHub Releases](https://github.com/teleJa/agy-mobile-bridge/releases) for tagged `v*` releases.

#### Option A: Download from GitHub Releases (Recommended)

1. Download `agy-mobile-connect-v0.4.0-arm64.apk` from [GitHub Releases](https://github.com/teleJa/agy-mobile-bridge/releases) and install it on your Android 8.0+ (`arm64-v8a`) device.
2. Subsequent upgrades are delivered automatically inside the app from GitHub Releases (signed with Ed25519 + persistent APK certificate pinning — zero manual uninstall/reinstall).

#### Option B: Build Locally (macOS `arm64`/`x86_64` & Linux `x86_64`)

```bash
# Auto-detects ANDROID_HOME / NDK 26, compiles libagytsnet.so (arm64-v8a),
# verifies all 13/13 JNI exports, runs unit tests, and outputs the APK:
./android/scripts/build-local.sh
# Output: android/dist/agy-mobile-connect-debug.apk
```

Use `--install` to push directly over `adb`, or `--persistent-signing` to keep a stable signing certificate across upgrades (see [android/README.md](./android/README.md)).

#### Option C: Offload NDK / Gradle Build to a Remote SSH Host (Optional)

```bash
./android/scripts/build-remote.sh --host user@<remote-host>
# Or via environment variable:
REMOTE_HOST=user@<remote-host> ./android/scripts/build-remote.sh
```

On first launch of the Android app, tap **Start** and complete the one-time Tailscale browser sign-in to register the embedded `tsnet` node on your Tailnet, then scan the desktop QR code.

### 3. In-App Auto-Update (GitHub Releases + Ed25519 Signed Manifest)

**Primary mechanism (GitHub Releases, default):**
- On app start/resume (throttled to ≥ 15 min) or immediately via **Check for Updates** on the Status screen — even before signing in to Tailscale or scanning a desktop QR — the Android client queries `https://api.github.com/repos/teleJa/agy-mobile-bridge/releases/latest` directly over HTTPS.
- It downloads the release's `latest.json` envelope and verifies its **Ed25519 signature** against the pinned release public key (`android/scripts/release-public-key.txt`), confirms `tag_name == "v" + versionName`, confirms `certSha256` matches the pinned release signing certificate (`android/scripts/release-signing-cert-sha256.txt`), and restricts redirects strictly to trusted HTTPS GitHub CDN hosts (blocking HTTP downgrade).
- During download, Go streams the APK while verifying exact byte size and `SHA-256`; before committing to Android's `PackageInstaller`, Kotlin's `ApkVerifier` re-verifies on-disk `SHA-256`, `packageName`, strictly increasing `versionCode`, and **signing-certificate match** against the installed app.

**Optional fallback (self-hosted desktop bridge over `tsnet`):**
For custom local/fork builds without publishing a GitHub Release, you can still publish a persistently signed APK into `~/.gemini/antigravity/plugin_data/agy-mobile-bridge/updates/`:

```bash
./android/scripts/build-local.sh \
  --persistent-signing \
  --version-code 5 \
  --version-name 0.5.0 \
  --notes "Custom local build" \
  --publish
```

> `build-remote.sh` also accepts `--version-code`, `--version-name`, and `--notes`, and atomically publishes `latest.apk` + `manifest.json` locally by default (pass `--no-publish` to skip). When an explicit `https://<host>.ts.net...` target origin is passed to the native updater, it falls back to `GET /api/app-update/latest` and `GET /api/app-update/apk` over encrypted `tsnet`.

---

## Desktop Sync Boundaries & Extensibility

`agy-mobile-bridge` ships with `DesktopSyncBackend`, which integrates directly with the running Antigravity Desktop App without patching Electron:

- **Supported today**: workspace & conversation listing, creating new conversations, sending follow-up messages (`agentapi send-message`), live step/status streaming (`transcript.jsonl` inode + byte-offset tailing), Markdown & image artifact previews, and read-only project `git diff`.
- **Current Desktop RPC boundaries**: Antigravity Desktop's `ConversationService` does not yet expose official RPCs for cancelling an in-flight turn, switching models mid-conversation, or answering interactive `ask_question` cards remotely.
- **Extensible `SessionBackend` interface**: All backend operations live behind [`SessionBackend`](./src/bridge/backends/types.ts), designed so a future `AcpBackend` (for example, backed by `agy acp`) can unlock full interactive turn control without changing the transport, authentication, or mobile UI layers.

---

## Platform Compatibility

| Platform | Status | Notes |
| -------- | ------ | ----- |
| **macOS Desktop** | Verified | Tested end-to-end with `Tailscale.app`, Homebrew CLI, and Antigravity Desktop 2.0. |
| **Linux / Windows Desktop** | Experimental | Standard `tailscale` CLI lookup in `PATH` is implemented; community testing and PRs are welcome. |
| **Android Client** | Verified | `arm64-v8a`, Android 8.0+ (API 26–35), zero Google Play Services dependency. |
| **iOS / Mobile Browsers** | Supported | Works via the Mobile PWA when connected to your Tailscale Tailnet. |

---

## Documentation

- [Android Client Guide](./android/README.md) — embedded `tsnet` architecture, local/remote builds, persistent signing, and auto-update details
- [Desktop Plugin Overview](./plugin/README.md) — Antigravity plugin manifest, MCP App panel, and sidecar details
- [Security Policy](./SECURITY.md) — threat model, protocol hardening, and private vulnerability reporting
- [Contributing Guide](./CONTRIBUTING.md) — prerequisites, repo layout, running all 3 test suites, and PR conventions

---

## License

[MIT License](./LICENSE) — Copyright © 2026 [Bruce](https://t-bruce.work).
