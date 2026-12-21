# Antigravity Mobile Connect (`agy-mobile-bridge`)

English | [简体中文](./README.zh-CN.md)

[![CI](https://github.com/teleJa/agy-mobile-bridge/actions/workflows/ci.yml/badge.svg)](https://github.com/teleJa/agy-mobile-bridge/actions/workflows/ci.yml)
[![Release APK](https://github.com/teleJa/agy-mobile-bridge/actions/workflows/release-apk.yml/badge.svg)](https://github.com/teleJa/agy-mobile-bridge/actions/workflows/release-apk.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Version](https://img.shields.io/badge/version-v0.8.2-brightgreen.svg)](https://github.com/teleJa/agy-mobile-bridge/releases)

**Antigravity Mobile Connect (`agy-mobile-bridge`)** is an open-source, self-hosted mobile remote-control bridge for **Google Antigravity (Antigravity 2.0)**. Built on the official **Antigravity Plugin Sidecar + MCP App** standard and paired with a native **Android client embedding Go `tsnet`**, it lets you scan a one-time QR code on your desktop to stream live conversations, thinking/tool steps, artifacts, and read-only Git diffs from your phone — with **zero cloud relay**, **zero public internet exposure**, **zero CDP / Electron patching**, and **zero Android VPN slot conflict** (no external phone Tailscale VPN app or Google Play Services required; iOS and other mobile browsers work via the Tailnet Mobile PWA).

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
| **Desktop Control Panel** | Official MCP App embedded in **Plugins → Mobile Connect** (full-page) and conversation side pane (`+` menu). One-click Start/Stop, QR regeneration, **persisted Default Model selector** (live-synced to mobile over WebSocket), Read-Only Monitor Mode toggle, instant per-device or global session revocation, and an **About & Updates** card for **Desktop Plugin Auto-Update** (**Stable / Beta** channel, 12h automatic background check, and optional idle `SHA-256`-verified atomic hot-install without restarting Antigravity). |
| **Zero-VPN Android App** | Native Kotlin + Material 3 DayNight + WebView client (`work.tbruce.agymobile`) embedding Go `tsnet` (`libagytsnet.so`). Connects directly to your Tailnet without occupying Android's system VPN slot or requiring Google Play Services, supports **Multi-Desktop Switching** (saved desktop list, custom aliases, reachability pre-probing, 1-tap top-bar switcher), and provides native WebView gallery & camera image picking. |
| **Zero-Modal Mobile ChatUI** | Responsive ChatGPT/Claude-style mobile workspace (Android WebView or any Tailnet mobile browser): lands directly on a **zero-modal New Chat canvas** with project & model composer pills and starter cards, supports **Mobile Image Upload** (1–4 images from gallery, camera, or clipboard paste with client-side resize and tap-to-zoom lightbox), switches sessions via a **slide-over History Drawer**, and opens Artifacts & read-only `git diff` in an on-demand **Workspace Sheet**. |
| **Live Desktop Sync** | Start new conversations with your synced default or per-chat model, send follow-up instructions and **uploaded image attachments** (saved under desktop `.user_uploaded/` for Agent inspection via `read_file`) via `agentapi send-message`, stream incremental `transcript.jsonl` thinking/tool steps over WebSocket, preview Markdown/image artifacts, and inspect read-only `git diff` snapshots. |
| **In-App Auto-Update** | Checks [GitHub Releases](https://github.com/teleJa/agy-mobile-bridge/releases) directly over HTTPS (no `tsnet` login or paired desktop required), verifies the **Ed25519-signed `latest.json` manifest** + `SHA-256` + **APK signing-certificate pinning**, and installs via Android `PackageInstaller`. Optional self-hosted desktop bridge updates over `tsnet` remain supported as a fallback. |
| **Defense-in-Depth Security** | Private Tailscale Serve auto-start (zero public internet exposure, toggleable anytime), single-use 256-bit CSPRNG `#fragment` QR codes (180s TTL, 5-fail auto-burn), `HttpOnly; Secure; SameSite=Strict` cookies + in-memory `x-csrf-token`, strict `Host`/`Origin`/CSP checks, `0600` atomic storage, and sanitized `audit.jsonl`. See [SECURITY.md](./SECURITY.md). |

---

## Why Antigravity Mobile Connect? (Comparison)

Choose **Antigravity Mobile Connect (`agy-mobile-bridge`)** when you want private, local-first mobile control over desktop **Google Antigravity** without routing sessions through cloud relays, enabling `--remote-debugging-port` (CDP), patching Electron, or giving up Android's single system VPN slot.

| Dimension | Antigravity Mobile Connect (`agy-mobile-bridge`) | Built-in Cloud Remote Control | CDP / Unofficial Bridges (e.g., `ag_bridge`, Telegram Bots) |
| --------- | ------------------------------------------------ | ----------------------------- | ----------------------------------------------------------- |
| **Transport & Privacy** | Private **Tailscale Tailnet** (`tailscale serve` HTTPS over WireGuard); **zero cloud relay**, zero public ports | Routed via vendor cloud relay & cloud account auth | LAN-only by default, or relies on external tunnels / bot servers |
| **Desktop Integration** | Official **Antigravity Plugin Sidecar + MCP App** standard; zero CDP, zero Electron patching, never edits `config.json` | First-party built-in feature | Often requires `--remote-debugging-port` (CDP), UI automation, or invasive hooks |
| **Android VPN Slot** | **Embedded user-space Go `tsnet`** (`libagytsnet.so`) — **zero system VPN slot conflict** (coexists with Clash/proxy apps) & zero GMS | Mobile browser / PWA (requires phone access to cloud endpoint) | Requires an external VPN / Tailscale app on Android (occupies the single VPN slot) |
| **Pairing & Auth** | Single-use 256-bit `#fragment` QR pairing (180s TTL, 5-fail auto-burn), `HttpOnly; SameSite=Strict` cookies + CSRF token, Read-Only Monitor Mode, instant device revocation | Cloud account sign-in | Varies by project (often static secrets or open LAN ports) |
| **Mobile Clients** | Native Android APK (`arm64-v8a`, Ed25519-signed auto-update) + Tailnet Mobile PWA (iOS / any mobile browser) | Mobile browser / PWA | Web UI or third-party chat client |
| **Best Fit & Known Limits** | Privacy-first local dev, self-hosters, and Android users already running a proxy VPN. *Current limit*: desktop `ConversationService` does not yet expose official RPCs for mid-turn cancel, mid-chat model switch, or `ask_question` cards. | Zero-setup convenience when cloud relaying is acceptable | Experimental scripting when exposing CDP is acceptable |

---

## Installation & Quick Start

### Before You Start

- **Antigravity Desktop 2.0** installed and launched at least once *(uses the official Sidecar + MCP App standard — zero CDP, zero Electron patching)*.
- **Tailscale on desktop** signed in with **MagicDNS** and **HTTPS Certificates** enabled in the [Tailscale Admin DNS Console](https://login.tailscale.com/admin/dns) *(verify `CertDomains` is non-empty via `tailscale status --json`)*. **Your Android phone does NOT need the Tailscale app** — it embeds Go `tsnet` directly.
- **Node.js >= 20** (Node 22 recommended; used by the plugin runtime and when building from source — prebuilt Release ZIPs skip `npm install`).

---

### Step 1: Install the Desktop Plugin

#### Option 1: Ask Your AI Agent to Install (Recommended)

Copy and paste this prompt into **Antigravity**, **Claude Code**, **Codex**, or any agent that can run local commands:

> Please install Antigravity Mobile Connect (`agy-mobile-bridge`) from https://github.com/teleJa/agy-mobile-bridge. Read `README.md` and `docs/INSTALL_AGENT.md` first, install using the unified installer (`install.sh` / `install.ps1`), preserve all other plugins, accounts, conversations, and existing bridge data, never force-quit Antigravity or edit `config.json`, verify with `agy plugin validate --strict`, and report the installed version and next steps.

See the full step-by-step runbook in [docs/INSTALL_AGENT.md](./docs/INSTALL_AGENT.md).

#### Option 2: One-Command CLI Install

**From a Git clone** (automatically runs `npm ci && npm run build` when `plugin/dist/` is absent):

```sh
# macOS / Linux
git clone --depth 1 https://github.com/teleJa/agy-mobile-bridge.git
cd agy-mobile-bridge
sh ./install.sh
```

```powershell
# Windows (PowerShell)
git clone --depth 1 https://github.com/teleJa/agy-mobile-bridge.git
cd agy-mobile-bridge
powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1
```

**From a prebuilt Release ZIP** (`agy-mobile-bridge-plugin-v*.zip` from [GitHub Releases](https://github.com/teleJa/agy-mobile-bridge/releases/latest) — includes compiled `plugin/dist/`, **zero `npm install`**):

```sh
# macOS / Linux (inside the extracted directory)
sh ./install.sh
```

```powershell
# Windows PowerShell (inside the extracted directory)
powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1
```

- **Upgrade**: Open the **About & Updates** card in the desktop **Mobile Connect** panel to check and hot-install updates directly (supports **Stable / Beta** channel selection, 12h automatic background checks, and optional idle `SHA-256`-verified atomic hot-install without restarting Antigravity), or re-run `sh ./install.sh` / `.\install.ps1` (or ask your Agent). Upgrades swap the plugin atomically and **preserve** `~/.gemini/antigravity/plugin_data/agy-mobile-bridge/` (paired devices, persisted default model, and audit logs) without touching `~/.gemini/config/config.json`. If an older Sidecar is already running after a manual CLI install, toggle **Mobile Connect** off and back on once in Customizations (or restart Antigravity).
- **Uninstall**: Run `sh ./uninstall.sh` (macOS / Linux) or `powershell -NoProfile -ExecutionPolicy Bypass -File .\uninstall.ps1` (Windows). Your `plugin_data` is **preserved by default** (`--keep-settings` is also accepted as a friendly no-op); pass `--purge-data` (`-PurgeData` on Windows) to delete paired devices and saved settings too. Other plugins, accounts, `config.json`, and conversations are never touched.

---

### Step 2: Install Android App & Pair in 3 Steps

1. **Download & install the Android APK**: Grab `agy-mobile-connect-vX.Y.Z-arm64.apk` from the [Latest Release](https://github.com/teleJa/agy-mobile-bridge/releases/latest) and install it on your Android 8.0+ (`arm64-v8a`) device — **zero Google Play Services (GMS)** and **zero phone Tailscale VPN app** needed.
2. **Sign in to Tailscale once**: Open the Android app and tap **Sign in to Tailscale** once so the embedded `tsnet` node joins your Tailnet.
3. **Start Bridge & Scan QR**: On desktop Antigravity, open **Plugins → Mobile Connect** in the left sidebar → click **Start Bridge** → tap **Scan QR** in the Android app and land straight in ChatUI!

- **Mobile Browser / iOS Fallback**: Any mobile browser already connected to your Tailscale Tailnet can scan the same QR code to open the full Mobile PWA.
- **Automatic In-App Updates**: Subsequent Android upgrades are delivered automatically inside the app from GitHub Releases (verified via Ed25519-signed `latest.json` + SHA-256 + signing-certificate pinning — zero manual uninstall/reinstall).

<details>
<summary><strong>Advanced: Build Android APK Locally / Remote SSH &amp; In-App Auto-Update Details</strong></summary>

#### Build Android APK Locally (macOS `arm64`/`x86_64` & Linux `x86_64`)

Requires **JDK 21**, **Go** (`GOTOOLCHAIN=auto`), **Android SDK 35**, and **Android NDK 26** (`26.3.11579264`):

```bash
# Auto-detects ANDROID_HOME / NDK 26, compiles libagytsnet.so (arm64-v8a),
# verifies all 13/13 JNI exports, runs unit tests, and outputs the APK:
./android/scripts/build-local.sh
# Output: android/dist/agy-mobile-connect-debug.apk
```

Use `--install` to push directly over `adb`, or `--persistent-signing` to keep a stable signing certificate across upgrades (see [android/README.md](./android/README.md)).

#### Offload NDK / Gradle Build to a Remote SSH Host (Optional)

```bash
./android/scripts/build-remote.sh --host user@<remote-host>
# Or via environment variable:
REMOTE_HOST=user@<remote-host> ./android/scripts/build-remote.sh
```

#### In-App Auto-Update Verification & Self-Hosted Fallback

- **Primary mechanism (GitHub Releases, default)**: On app start/resume (throttled to ≥ 15 min) or immediately via **Check for Updates** on the Status screen — even before signing in to Tailscale or scanning a desktop QR — the Android client queries `https://api.github.com/repos/teleJa/agy-mobile-bridge/releases/latest` over HTTPS, verifies the **Ed25519 signature** on `latest.json` against `android/scripts/release-public-key.txt`, confirms `tag_name == "v" + versionName` and `certSha256` matches `android/scripts/release-signing-cert-sha256.txt`, restricts redirects to trusted HTTPS GitHub CDN hosts, streams the APK while checking byte size + `SHA-256`, and re-verifies on-disk `SHA-256`, `packageName`, strictly increasing `versionCode`, and **signing-certificate match** in Kotlin `ApkVerifier` before committing via Android `PackageInstaller`.
- **Optional fallback (self-hosted desktop bridge over `tsnet`)**: For custom local/fork builds without publishing a GitHub Release, publish a persistently signed APK into `~/.gemini/antigravity/plugin_data/agy-mobile-bridge/updates/`:

```bash
./android/scripts/build-local.sh \
  --persistent-signing \
  --version-code 13 \
  --version-name 0.8.2 \
  --notes "Custom local build" \
  --publish
```

> `build-remote.sh` also accepts `--version-code`, `--version-name`, and `--notes`, and atomically publishes `latest.apk` + `manifest.json` locally by default (pass `--no-publish` to skip). When an explicit `https://<host>.ts.net...` target origin is passed to the native updater, it falls back to `GET /api/app-update/latest` and `GET /api/app-update/apk` over encrypted `tsnet`.

</details>

---

## Desktop Sync Boundaries & Extensibility

`agy-mobile-bridge` ships with `DesktopSyncBackend`, which integrates directly with the running Antigravity Desktop App without patching Electron:

- **Supported today**: workspace & conversation listing, creating new conversations, sending follow-up messages and **mobile image uploads** (1–4 images from gallery/camera/paste, resized client-side, saved to desktop `.user_uploaded/` and inspected by the Agent via `read_file`, with tap-to-zoom lightbox preview), live step/status streaming (`transcript.jsonl` inode + byte-offset tailing), Markdown & image artifact previews, and read-only project `git diff`.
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

## FAQ

### How is `agy-mobile-bridge` different from `agy-bridge` or `ag_bridge`?

`agy-mobile-bridge` (**Antigravity Mobile Connect**) is a **self-hosted mobile remote-control plugin + zero-VPN Android client** built specifically for **Google Antigravity 2.0** using the official **MCP App + Sidecar** standard. It is not a CLI/API proxy (such as `agy-bridge`) and does not rely on `--remote-debugging-port` (CDP) or Electron patching (unlike CDP-based scripts such as `ag_bridge`).

### Why embed Tailscale `tsnet` inside the Android app instead of using the official Tailscale Android app?

Android only allows **one active system VPN slot** at a time. Developers who already run a proxy or corporate VPN app on Android cannot keep the system Tailscale VPN active simultaneously. By compiling Tailscale's Go `tsnet` stack into `libagytsnet.so` via JNI, the Android client joins your Tailnet entirely in user space — with **zero VPN slot conflict** and **zero Google Play Services (GMS)** dependency.

### How do I control desktop Google Antigravity from iOS (iPhone / iPad) or without installing the Android APK?

Connect your iPhone, iPad, or any mobile browser to the same Tailscale Tailnet and scan the desktop QR code directly. `agy-mobile-bridge` serves a full responsive **Mobile PWA** with the same zero-modal ChatUI, live step streaming, artifact previews, and read-only Git diffs.

### Does `agy-mobile-bridge` expose ports to the public internet or route traffic through cloud relays?

No. The bridge server binds strictly to `127.0.0.1:<ephemeral>` and publishes only inside your private Tailnet via `tailscale serve` HTTPS over WireGuard. Tailscale Funnel, public port forwarding, and third-party cloud relays are never used.

### Why does `Mobile Connect` appear under `Plugins` instead of the top navigation bar, and does it touch `config.json`?

`agy-mobile-bridge` follows the official zero-CDP **Antigravity MCP App + Sidecar** specification. It never injects scripts into Electron, never requires `--remote-debugging-port`, and never modifies `~/.gemini/config/config.json`, so it registers cleanly under **Plugins → Mobile Connect** (and in any conversation's `+` side panel).

### What if `Tailscale HTTPS` is not enabled on my Tailnet yet?

Open the [Tailscale Admin DNS Console](https://login.tailscale.com/admin/dns), enable **MagicDNS** and **HTTPS Certificates**, then run `tailscale status --json` on your desktop and verify that `CertDomains` is non-empty (for example, `["my-mac.tail00000.ts.net"]`).

### How do upgrades reload the running Sidecar without losing paired devices?

Re-running `install.sh` / `install.ps1` swaps the plugin files atomically while preserving `~/.gemini/antigravity/plugin_data/agy-mobile-bridge/` (paired devices, default model, and audit logs). If an older Sidecar is already running, toggle **Mobile Connect** off and back on once in Antigravity Customizations (or restart Antigravity after finishing your current task).

---

## Documentation

- [Agent Installation Guide](./docs/INSTALL_AGENT.md) — deterministic install, upgrade, validation, and uninstall runbook for AI coding agents
- [Android Client Guide](./android/README.md) — embedded `tsnet` architecture, local/remote builds, persistent signing, and auto-update details
- [Desktop Plugin Overview](./plugin/README.md) — Antigravity plugin manifest, MCP App panel, and sidecar details
- [Security Policy](./SECURITY.md) — threat model, protocol hardening, and private vulnerability reporting
- [Contributing Guide](./CONTRIBUTING.md) — prerequisites, repo layout, running all 3 test suites, and PR conventions

---

## License

[MIT License](./LICENSE) — Copyright © 2026 [Bruce](https://t-bruce.work/about/) (WeChat Official Account: 硅基老王).
