# Agent Installation Guide (`agy-mobile-bridge`)

Concise, deterministic runbook for **Antigravity**, **Claude Code**, **Codex**, and other coding agents that can run local shell commands.

## Scope & Guardrails

- **Official Zero-CDP Plugin**: `agy-mobile-bridge` uses the official Antigravity **Plugin Sidecar + MCP App** architecture. It **never** requires `--remote-debugging-port`, CDP injection, Electron patching, or administrator privileges.
- **Never force-quit Antigravity**: Do not kill or restart the running Antigravity client (especially if you are executing inside it).
- **Never hand-edit `~/.gemini/config/config.json`**: Let Antigravity discover the plugin automatically from `~/.gemini/config/plugins/agy-mobile-bridge`.
- **Preserve all user state**: Never touch other installed plugins, accounts, conversations, or existing bridge data under `~/.gemini/antigravity/plugin_data/agy-mobile-bridge/` (paired devices, persisted default model, audit logs).
- **Trusted source only**: Install only from the user-specified local path or the official repository (`https://github.com/teleJa/agy-mobile-bridge`). Do not fabricate download URLs.

---

## 1. Prerequisites Check

Before installing, verify the desktop environment (report missing items clearly instead of guessing):

1. **Antigravity Desktop 2.0**: Installed and launched at least once.
2. **Node.js >= 20** (Node 22 recommended):
   - Required at runtime by the plugin Sidecar and MCP server (`node -v`).
   - When installing from a prebuilt Release ZIP (`agy-mobile-bridge-plugin-v*.zip`), `npm install` is skipped completely; when installing from a Git clone, both `node` (>= 20) and `npm` are needed to build `plugin/dist/`.
3. **Tailscale on Desktop**:
   - Tailscale installed and signed in on this desktop.
   - **MagicDNS** and **HTTPS Certificates** enabled in the Tailscale Admin Console (`https://login.tailscale.com/admin/dns`).
   - Optional quick check: `tailscale status --json` → confirm `CertDomains` is non-empty (if not signed in yet, you can still install the plugin first and remind the user to enable Tailscale HTTPS before clicking **Start Bridge**).
   - *Note*: The user's **Android phone does NOT need the Tailscale app** — the companion Android client embeds Go `tsnet` directly.

---

## 2. Step-by-Step Install or Upgrade

Upgrades use the exact same command as fresh installs. The unified installer stages into a temporary sibling directory, swaps atomically into `~/.gemini/config/plugins/agy-mobile-bridge`, and preserves `~/.gemini/antigravity/plugin_data/agy-mobile-bridge/`.

### Option A — Prebuilt Release ZIP (Preferred when available; zero `npm install`)

1. Check the latest release at `https://github.com/teleJa/agy-mobile-bridge/releases/latest` (or via `gh release view --repo teleJa/agy-mobile-bridge --json assets,tagName`) for an asset matching `agy-mobile-bridge-plugin-v*.zip`.
2. If that ZIP asset exists:
   - Download and extract it to a clean temporary working directory (e.g., `/tmp/agy-mobile-bridge-install` on macOS/Linux or `%TEMP%\agy-mobile-bridge-install` on Windows).
   - Confirm `plugin/plugin.json` exists with `"name": "agy-mobile-bridge"`.
   - Run the unified installer:
     - **macOS / Linux**: `sh ./install.sh`
     - **Windows (PowerShell)**: `powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1`
   - Because `plugin/dist/` is already included, the installer skips `npm install` and `npm run build` automatically.
   - Clean up the temporary extracted directory after verification.

### Option B — Clone from GitHub (or Local Checkout)

Use this path if the latest release does not yet include a prebuilt plugin ZIP, if the user asked to install from `main`, or if the user provided a local repository directory:

1. Clone into a temporary directory (unless the user gave an existing local directory):
   ```sh
   git clone --depth 1 https://github.com/teleJa/agy-mobile-bridge.git /tmp/agy-mobile-bridge-src
   cd /tmp/agy-mobile-bridge-src
   ```
2. Confirm `plugin/plugin.json` exists with `"name": "agy-mobile-bridge"`.
3. Run the unified installer:
   - **macOS / Linux**:
     ```sh
     sh ./install.sh
     ```
   - **Windows (PowerShell)**:
     ```powershell
     powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1
     ```
4. Clean up `/tmp/agy-mobile-bridge-src` if you created it solely for installation.

> Useful installer flags: `--dry-run` (preview without changes), `--skip-build` (require prebuilt `plugin/dist/`), `--plugin-dir <path>` (override destination).

---

## 3. Verification & Reporting

After the installer exits with status `0`:

1. **Strict CLI Validation** (if `agy` is installed):
   ```sh
   agy plugin validate --strict ~/.gemini/config/plugins/agy-mobile-bridge
   ```
   (On Windows: `agy plugin validate --strict "$env:USERPROFILE\.gemini\config\plugins\agy-mobile-bridge"`.)
   Confirm **0 errors and 0 warnings**.
2. **Read Installed Version**: Read `"version"` from `~/.gemini/config/plugins/agy-mobile-bridge/plugin.json`.
3. **Antigravity Discovery Check** *(when running inside Antigravity with plugin discovery available)*:
   Run a filtered `GetAllPlugins` query for `agy-mobile-bridge` to confirm Antigravity sees the installed plugin.
4. **Report Clearly to the User**:
   - Installed version and target directory (`~/.gemini/config/plugins/agy-mobile-bridge`).
   - Validation status (`agy plugin validate --strict` result).
   - Direct management link in Antigravity: `[agy-mobile-bridge](customization://agy-mobile-bridge)`.
   - Where to open it: left sidebar **Plugins → Mobile Connect** (or conversation side panel `+` menu).
   - **Upgrade reload reminder**: If this was an upgrade over an already-running Sidecar, remind the user to toggle **Mobile Connect** off and back on once in Customizations (or restart Antigravity after finishing their current task) so the updated Sidecar reloads.

---

## 4. Quick Android Pairing Handoff

Share these 3 steps with the user once the desktop plugin is installed:

1. **Install Android APK**: Download `agy-mobile-connect-v<version>-arm64.apk` from [Latest Release](https://github.com/teleJa/agy-mobile-bridge/releases/latest) (Android 8.0+ `arm64-v8a`, zero Google Play Services, zero phone Tailscale VPN app required).
2. **One-time Tailscale Sign-in**: Open the Android app and tap **Sign in to Tailscale** once so the embedded `tsnet` node joins your Tailnet.
3. **Start & Scan QR**: In desktop Antigravity, open **Plugins → Mobile Connect** → click **Start Bridge** → tap **Scan QR** in the Android app (or scan with any mobile browser already on your Tailnet).

---

## 5. Uninstall

- **macOS / Linux**:
  ```sh
  sh ./uninstall.sh
  ```
- **Windows (PowerShell)**:
  ```powershell
  powershell -NoProfile -ExecutionPolicy Bypass -File .\uninstall.ps1
  ```

By default, uninstall removes `~/.gemini/config/plugins/agy-mobile-bridge` and **preserves** `~/.gemini/antigravity/plugin_data/agy-mobile-bridge/` (paired devices, default model preference, audit logs). Pass `--purge-data` (`-PurgeData` on Windows) to delete `plugin_data` as well. `--keep-settings` / `--keep-data` are also accepted as friendly no-ops. Other plugins, `config.json`, accounts, and conversations are never modified.

---

## Copyable Prompts

**English:**

> Please install Antigravity Mobile Connect (`agy-mobile-bridge`) from https://github.com/teleJa/agy-mobile-bridge. Read `README.md` and `docs/INSTALL_AGENT.md` first, install using the unified installer (`install.sh` / `install.ps1`), keep all other plugins, accounts, conversations, and existing bridge data intact, never force-quit Antigravity or edit `config.json`, verify with `agy plugin validate --strict`, and report the installed version and next steps.

**简体中文：**

> 请帮我安装 Antigravity Mobile Connect（`agy-mobile-bridge`）：https://github.com/teleJa/agy-mobile-bridge 。先阅读 `README.md` 和 `docs/INSTALL_AGENT.md`，使用项目自带的统一安装脚本（`install.sh` / `install.ps1`）完成安装或覆盖升级。保留其他插件、账号、对话记录及已有配对数据，不要手动修改 `config.json`，也不要强制退出当前客户端。安装后执行 `agy plugin validate --strict` 校验并告诉我已安装版本号与后续步骤；如果是覆盖升级，最后提醒我开关一次插件生效。
