# Antigravity Mobile Connect (`agy-mobile-bridge`)

[English](./README.md) | 简体中文

[![CI](https://github.com/teleJa/agy-mobile-bridge/actions/workflows/ci.yml/badge.svg)](https://github.com/teleJa/agy-mobile-bridge/actions/workflows/ci.yml)
[![Release APK](https://github.com/teleJa/agy-mobile-bridge/actions/workflows/release-apk.yml/badge.svg)](https://github.com/teleJa/agy-mobile-bridge/actions/workflows/release-apk.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Version](https://img.shields.io/badge/version-v0.8.1-brightgreen.svg)](https://github.com/teleJa/agy-mobile-bridge/releases)

**Antigravity Mobile Connect（`agy-mobile-bridge`）** 是一款面向 **Google Antigravity（Antigravity 2.0）** 的开源、自托管手机远程控制桥接工具。它基于官方 **Antigravity Plugin Sidecar + MCP App** 规范构建，配套内置用户态 Go `tsnet` 的原生 **Android 客户端**（不占用手机系统 VPN 槽位、免装外部 Tailscale App 与 Google Play 服务），也支持同一 Tailscale Tailnet 下的 iOS 及任意手机浏览器。桌面端一键扫码即可实时同步对话、思考与工具步骤、产出物与只读 Git Diff —— **零云端中转**、**零公网端口暴露**、**零 CDP / Electron 魔改**。

---

## 交互演示

<p align="center">
  <img src="./docs/media/demo.gif" alt="Antigravity Mobile Connect 交互演示" width="100%" />
</p>

<p align="center">
  <a href="https://github.com/teleJa/agy-mobile-bridge/releases/download/v0.4.0/agy-mobile-connect-demo.mp4">▶ 观看 / 下载高清 MP4 演示视频 (1280×720)</a>
</p>

---

## 界面预览

### 桌面端控制面板（MCP App · 深色 / 浅色主题）

| 深色主题 | 浅色主题 |
| :---: | :---: |
| <img src="./docs/media/desktop-panel-dark.png" alt="桌面端 MCP App 控制面板 — 深色主题" width="100%" /> | <img src="./docs/media/desktop-panel-light.png" alt="桌面端 MCP App 控制面板 — 浅色主题" width="100%" /> |

### 移动端客户端（Android 内置 `tsnet` / Mobile PWA）

| 零弹窗新建对话（深色） | 实时对话与步骤流（浅色） | 工作区 Git Diff 抽屉（深色） |
| :---: | :---: | :---: |
| <img src="./docs/media/mobile-home-dark.png" alt="移动端零弹窗新建对话画布 — 深色主题" width="260" /> | <img src="./docs/media/mobile-chat-light.png" alt="移动端实时对话与步骤流 — 浅色主题" width="260" /> | <img src="./docs/media/mobile-diff-dark.png" alt="移动端工作区 Git Diff 抽屉 — 深色主题" width="260" /> |

---

## 架构概览

项目采用官方合规的 **Antigravity Plugin Sidecar + MCP App** 架构（纯 Node.js >= 20、零原生 Node addon），并配套内置用户态 Go `tsnet`（`c-shared` JNI）的原生 **Android 客户端（`work.tbruce.agymobile`）**：

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/media/architecture-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="./docs/media/architecture-light.svg" />
    <img alt="Antigravity Mobile Connect 架构图" src="./docs/media/architecture-light.svg" width="100%" />
  </picture>
</p>

---

## 核心特性

| 模块 | 能力说明 |
| ---- | -------- |
| **桌面端控制面板** | 官方 MCP App 深度集成在左侧栏 **Plugins → Mobile Connect**（全宽视图）及对话右侧栏（`+` 菜单）。支持一键启停、刷新二维码、**持久化默认新建模型设置**（与手机端实时 WebSocket 双向同步）、切换只读监控模式、单设备/全部设备即时吊销，以及内置**关于与更新**卡片支持**桌面端插件自动更新**（**Stable / Beta** 更新通道、每 12 小时自动后台检查、可选空闲时 `SHA-256` 校验原子热安装，无需重启 Antigravity）。 |
| **免 VPN Android 客户端** | 原生 Kotlin + Material 3 DayNight + WebView 客户端（`work.tbruce.agymobile`），内置 Go `tsnet`（`libagytsnet.so`）与离线 ZXing 扫码器，不占用系统 VPN 通道、零 Google Play Services 依赖；支持**多桌面列表、自定义备注与顶栏一键切换**（切换前预探测在线状态，保留独立会话 Cookie），以及原生 WebView 相册选图与相机拍照上传。 |
| **零弹窗移动 ChatUI** | ChatGPT/Claude 风格现代移动端工作台（Android WebView 或同一 Tailnet 下任意手机浏览器）：打开即达**零弹窗新建对话画布**（底部集成项目与模型胶囊 + 快捷卡片），支持**移动端图片上传**（相册/相机/剪贴板粘贴 1–4 张图，客户端自动压缩缩放，支持对话内点击灯箱放大），通过**左侧滑出历史抽屉**切换分组对话，按需呼出**工作区底部抽屉**查阅产出物与只读 `git diff`。 |
| **桌面对话实时同步** | 使用桌面/手机同步的默认模型或临时指定模型发起新对话、通过 `agentapi send-message` 追加后续指令与**图片附件**（上传至桌面端 `.user_uploaded/` 目录并交由 Agent 通过 `read_file` 查看）、基于 `transcript.jsonl` 增量推送思考/工具步骤与运行状态、预览 Markdown/图片产出物并查看项目只读 `git diff`。 |
| **应用内自动更新** | 默认直连 [GitHub Releases](https://github.com/teleJa/agy-mobile-bridge/releases)（无需先登录 `tsnet` 或扫码配对桌面），对 `latest.json` 执行 **Ed25519 签名校验**、对 APK 执行双重 `SHA-256` 与**签名证书固定校验**，通过系统 `PackageInstaller` 平滑升级；同时保留经 `tsnet` 桌面端自托管更新作为可选回退通道。 |
| **纵深安全防线** | 私有 Tailscale Serve 自动启动（零公网暴露，支持随时开关或临时停止）、`#fragment` 单次 256-bit CSPRNG 二维码（180 秒过期 + 5 次失败自动熔断）、`HttpOnly; Secure; SameSite=Strict` Cookie + 内存态 `x-csrf-token`、严格 `Host`/`Origin`/CSP 校验、`0600` 原子持久化与脱敏 `audit.jsonl`。详见 [SECURITY.md](./SECURITY.md)。 |

---

## 为什么选择它？（方案对比）

如果你希望在手机上远程控制桌面端 **Google Antigravity**，但**不想让对话和代码走云端中转**、**不想开启 `--remote-debugging-port`（CDP）或魔改 Electron**，或者**安卓手机已经开着代理占用了唯一的系统 VPN 槽位**，`agy-mobile-bridge` 就是专为这些痛点设计的自托管方案。

| 对比维度 | Antigravity Mobile Connect（`agy-mobile-bridge`） | 官方云端 Remote Control | CDP / 第三方桥接脚本（如 `ag_bridge`、Telegram Bot） |
| -------- | ------------------------------------------------- | ----------------------- | ---------------------------------------------------- |
| **传输链路与隐私** | 私有 **Tailscale Tailnet**（`tailscale serve` + WireGuard 加密）；**零云端中转**、零公网端口暴露 | 经过厂商云端中转与云端账号鉴权 | 默认仅限局域网，公网使用通常需额外部署隧道或 Bot 服务 |
| **桌面端集成方式** | 官方 **Antigravity Plugin Sidecar + MCP App** 规范；零 CDP、零 Electron 魔改、绝不改 `config.json` | 官方内置能力 | 往往依赖 `--remote-debugging-port`（CDP）、UI 注入或非官方钩子 |
| **Android VPN 槽位** | **应用内嵌用户态 Go `tsnet`**（`libagytsnet.so`），**不占系统 VPN 槽位**（与代理/Clash 共存）且零 GMS 依赖 | 手机浏览器 / PWA（需手机侧可访问云端服务） | 需在手机端安装并常驻 Tailscale/VPN App（抢占安卓唯一 VPN 槽位） |
| **配对与安全机制** | 单次 256-bit `#fragment` 二维码（180s 过期 + 5 次熔断）、`HttpOnly; SameSite=Strict` Cookie + CSRF Token、只读监控模式、单设备即时吊销 | 云端账号体系登录 | 视具体项目而定（常见静态 Token 或局域网裸端口） |
| **移动端形态** | 原生 Android APK（`arm64-v8a`，支持 Ed25519 签名校验自动更新）+ Tailnet Mobile PWA（iOS / 任意浏览器） | 手机浏览器 / PWA | 网页或聊天工具（如 Telegram） |
| **适用人群与已知边界** | 重视代码隐私、习惯自托管、安卓机已有代理 VPN 的开发者。*当前边界*：桌面端 `ConversationService` 暂未开放远端中断 Turn、对话中切模型或回复 `ask_question` 卡片的官方 RPC。 | 追求零配置便捷体验且可接受云端中转的场景 | 接受暴露 CDP 端口的轻量脚本实验场景 |

---

## 安装与上手

### 前置条件

- **Antigravity Desktop 2.0**：已安装并至少启动过一次*（采用官方 Sidecar + MCP App 标准，零 CDP、零 Electron 魔改）*。
- **桌面端 Tailscale**：已登录，且在 [Tailscale Admin DNS 控制台](https://login.tailscale.com/admin/dns) 启用了 **MagicDNS** 与 **HTTPS Certificates***（可在终端执行 `tailscale status --json` 确认 `CertDomains` 非空）*。**Android 手机端无需安装或开启 Tailscale App** —— 客户端已内置 Go `tsnet`。
- **Node.js >= 20**（推荐 Node 22；用于插件运行时及源码构建 —— 使用预编译 Release ZIP 安装时完全跳过 `npm install`）。

---

### 第一步：安装桌面端插件

#### 方式一：发给 Agent 自动安装（推荐）

把下面这段话直接复制发给 **Antigravity**、**Claude Code**、**Codex** 或其他可执行本地命令的 Agent：

> 请帮我安装 Antigravity Mobile Connect（`agy-mobile-bridge`）：https://github.com/teleJa/agy-mobile-bridge 。先阅读 `README.md` 和 `docs/INSTALL_AGENT.md`，使用项目自带的统一安装脚本（`install.sh` / `install.ps1`）完成安装或覆盖升级。保留其他插件、账号、对话记录及已有配对数据，不要手动修改 `config.json`，也不要强制退出当前客户端。安装后执行 `agy plugin validate --strict` 校验并告诉我已安装版本号与后续步骤；如果是覆盖升级，最后提醒我开关一次插件生效。

完整步骤与校验规范见 [Agent 安装指南](./docs/INSTALL_AGENT.md)。

#### 方式二：命令行一键安装

**从 Git 仓库安装**（未找到 `plugin/dist/` 时自动执行 `npm ci && npm run build`）：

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

**从预编译 Release ZIP 安装**（从 [GitHub Releases](https://github.com/teleJa/agy-mobile-bridge/releases/latest) 下载 `agy-mobile-bridge-plugin-v*.zip` 并解压，内置编译产物 **免 `npm install`**）：

```sh
# macOS / Linux（在解压目录执行）
sh ./install.sh
```

```powershell
# Windows PowerShell（在解压目录执行）
powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1
```

- **覆盖升级**：可直接在桌面端 **Mobile Connect** 面板的**关于与更新**卡片中一键检查并热更新插件（支持 **Stable / Beta** 通道切换、每 12 小时自动检查，以及可选空闲时 `SHA-256` 校验原子热安装，无需重启 Antigravity），也可重新执行 `sh ./install.sh` 或 `.\install.ps1`（或直接发给 Agent 升级）。升级过程采用临时目录原子替换插件，**完整保留** `~/.gemini/antigravity/plugin_data/agy-mobile-bridge/`（已配对设备、默认模型偏好与审计日志），且绝不修改 `~/.gemini/config/config.json`。若通过命令行手动覆盖安装且旧版 Sidecar 已在运行，在 Antigravity 插件设置中关闭再开启一次 **Mobile Connect**（或重启 Antigravity）即可加载新版。
- **卸载**：执行 `sh ./uninstall.sh`（macOS / Linux）或 `powershell -NoProfile -ExecutionPolicy Bypass -File .\uninstall.ps1`（Windows）。**默认保留 `plugin_data`**（同时兼容 `--keep-settings` 参数作为友好无操作项）；如需连同已配对设备与配置一并清理，请显式追加 `--purge-data`（Windows 为 `-PurgeData`）。卸载不会影响其他插件、账号、`config.json` 或原生对话记录。

---

### 第二步：安装安卓 App 并 3 步扫码连接

1. **下载安装安卓 APK**：前往 [Latest Release](https://github.com/teleJa/agy-mobile-bridge/releases/latest) 下载 `agy-mobile-connect-vX.Y.Z-arm64.apk` 并安装到 Android 8.0+（`arm64-v8a`）手机 —— **免 Google Play 服务（GMS）**、**手机端免装 Tailscale VPN App**。
2. **首次登录 Tailscale**：打开安卓 App，点击一次 **Sign in to Tailscale** 完成授权，让内置 `tsnet` 节点接入你的 Tailnet。
3. **启动并扫码直连**：在桌面端 Antigravity 左侧栏进入 **Plugins → Mobile Connect** → 点击 **启动连接（Start Bridge）** → 在安卓 App 点击 **扫码连接（Scan QR）**，一步直达 ChatUI！

- **手机浏览器 / iOS 备选方案**：任意已接入同一 Tailscale Tailnet 的手机浏览器扫码同样可直接使用完整 Mobile PWA。
- **应用内自动更新**：后续安卓版本会在 App 内直接从 GitHub Releases 检查并覆盖升级（Ed25519 签名 `latest.json` + 双重 `SHA-256` + 签名证书固定校验，无需手动卸载重装）。

<details>
<summary><strong>进阶：本机 / 远端 SSH 构建 Android APK 与应用内更新机制详情</strong></summary>

#### 本机构建 Android APK（支持 macOS `arm64`/`x86_64` 与 Linux `x86_64`）

需预先准备 **JDK 21**、**Go**（`GOTOOLCHAIN=auto`）、**Android SDK 35** 与 **Android NDK 26**（`26.3.11579264`）：

```bash
# 自动检测 ANDROID_HOME 与 NDK 26，交叉编译 libagytsnet.so (arm64-v8a)，
# 校验全部 13/13 JNI 导出符号，运行单元测试并打包 APK：
./android/scripts/build-local.sh
# 产物位置：android/dist/agy-mobile-connect-debug.apk
```

可追加 `--install` 通过 `adb` 直接安装到已连接手机，或使用 `--persistent-signing` 启用持久化签名以便后续应用内覆盖升级（详见 [android/README.md](./android/README.md)）。

#### 通过 SSH 委托远端构建机编译（可选）

```bash
./android/scripts/build-remote.sh --host user@<remote-host>
# 或使用环境变量：
REMOTE_HOST=user@<remote-host> ./android/scripts/build-remote.sh
```

#### 应用内自动更新安全校验与自托管回退通道

- **默认主通道（GitHub Releases）**：应用启动或恢复前台时静默检查（15 分钟节流），或在状态页随时点击**检查更新**立即触发 —— **无需等待 Tailscale 登录或扫码配对桌面**。原生 Go 更新引擎直连 HTTPS 请求 `https://api.github.com/repos/teleJa/agy-mobile-bridge/releases/latest`，使用内置公钥（`android/scripts/release-public-key.txt`）对 `latest.json` 执行 **Ed25519 签名强校验**，校验 `tag_name == "v" + versionName` 与 `certSha256` 匹配固定发布证书指纹（`android/scripts/release-signing-cert-sha256.txt`），仅放行受信任的 GitHub HTTPS CDN 主机；下载阶段流式校验字节数与 `SHA-256`，安装前由 Kotlin `ApkVerifier` 复算磁盘 `SHA-256` 并核验 `packageName`、`versionCode` 严格递增及**签名证书一致**后通过系统 `PackageInstaller` 升级。
- **可选回退通道（经 `tsnet` 桌面端本地自托管）**：如需在本地或 Fork 仓库分发自定义构建，可将持久化签名的 APK 原子发布到 `~/.gemini/antigravity/plugin_data/agy-mobile-bridge/updates/`：

```bash
./android/scripts/build-local.sh \
  --persistent-signing \
  --version-code 12 \
  --version-name 0.8.1 \
  --notes "本地自定义构建" \
  --publish
```

> `build-remote.sh` 同样支持 `--version-code`、`--version-name` 与 `--notes`，并默认在拉回 APK 后原子发布本地 `latest.apk` 与 `manifest.json`（传入 `--no-publish` 可跳过）。当显式传入 `https://<host>.ts.net...` 桌面端地址时，原生更新引擎会回退到经加密 `tsnet` 请求 `GET /api/app-update/latest` 与 `GET /api/app-update/apk`。

</details>

---

## 桌面同步能力边界与 `SessionBackend` 扩展性

当前版本内置 `DesktopSyncBackend`，在不修改 Electron 客户端的前提下与桌面 Antigravity 协同工作：

- **当前已支持**：项目与桌面对话列表、新建对话、向已有桌面对话发送后续指令与**移动端图片上传**（相册/相机/剪贴板支持 1–4 张图、客户端自动压缩、桌面端落盘至 `.user_uploaded/` 并由 Agent 通过 `read_file` 读取、对话内点击全屏灯箱预览）、基于 `transcript.jsonl` 的步骤级实时同步、Markdown/图片产出物预览、项目只读 `git diff`。
- **桌面端 RPC 现状边界**：Antigravity 桌面端 `ConversationService` 暂未公开取消运行中 Turn、对话中切换模型或远程回复交互式 `ask_question` 卡片的官方 RPC。
- **可扩展架构**：全部后端读写能力抽象在 [`SessionBackend`](./src/bridge/backends/types.ts) 接口之后；未来可通过新增 `AcpBackend`（例如对接 `agy acp`）扩展全功能交互会话能力，无需改动传输层、鉴权层或移动端 UI。

---

## 平台兼容性

| 平台 | 状态 | 说明 |
| ---- | ---- | ---- |
| **macOS 桌面端** | 已验证 | 已完整验证 `Tailscale.app`、Homebrew CLI 与 Antigravity Desktop 2.0。 |
| **Linux / Windows 桌面端** | 实验性支持 | 已支持从 `PATH` 查找标准 `tailscale` CLI，欢迎社区实测与提交 PR。 |
| **Android 客户端** | 已验证 | `arm64-v8a`，Android 8.0+（API 26–35），无 Google Play Services 依赖。 |
| **iOS / 其他手机浏览器** | 支持 | 手机连接同一 Tailscale Tailnet 后可直接扫码使用 Mobile PWA。 |

---

## 常见问题（FAQ）

### `agy-mobile-bridge` 和 `agy-bridge`、`ag_bridge` 有什么区别？

`agy-mobile-bridge`（**Antigravity Mobile Connect**）是专为 **Google Antigravity 2.0** 打造的**开源自托管手机远程控制插件 + 免 VPN 安卓客户端**，基于官方 **MCP App + Sidecar** 标准构建。它不同于 CLI/API 转发工具（如 `agy-bridge`），也完全不依赖 `--remote-debugging-port`（CDP）或侵入式 Electron 魔改（不同于 `ag_bridge` 等 CDP 桥接方案）。

### 为什么要在 Android App 里内嵌 Go `tsnet`，而不是直接装官方 Tailscale App？

Android 系统同一时间**只允许开启一个系统级 VPN**。如果手机已经开着 Clash、代理工具或公司 VPN，就无法同时运行官方 Tailscale VPN。通过 Go `c-shared` JNI 将用户态 `tsnet`（`libagytsnet.so`）直接编进安卓客户端，App 可直连你的 Tailnet，**完全不占系统 VPN 槽位**，且**不依赖 Google Play 服务（GMS）**。

### iPhone / iPad（iOS）或不装 APK 能用吗？

可以。只要你的 iOS 或其他手机已接入同一 Tailscale Tailnet，用手机浏览器直接扫描桌面端二维码，即可打开完整的 **Mobile PWA**，同样支持零弹窗新建对话、实时思考/工具步骤流、产出物预览和只读 Git Diff。

### 需要公网 IP、路由器端口映射，或经过第三方云端中转吗？

全部不需要。桌面端桥接服务严格只监听 `127.0.0.1:<随机端口>`，并通过 `tailscale serve` 在私有 Tailnet 内以 WireGuard + HTTPS 加密暴露，绝不使用 Tailscale Funnel 或第三方云端中转。

### 为什么 `Mobile Connect` 出现在 `Plugins` 侧栏，而不是顶部导航栏？会改 `config.json` 吗？

项目严格遵循官方零 CDP 的 **Antigravity MCP App + Sidecar** 插件规范，不向 Electron 注入脚本、不需要 `--remote-debugging-port`、也绝不修改 `~/.gemini/config/config.json`，因此规范地注册在左侧栏 **Plugins → Mobile Connect**（以及任意对话右侧栏 `+` 菜单）中。

### 如果还没有开启 `Tailscale HTTPS` 怎么办？

打开 [Tailscale Admin DNS 控制台](https://login.tailscale.com/admin/dns)，启用 **MagicDNS** 与 **HTTPS Certificates**，随后在桌面端执行 `tailscale status --json` 确认 `CertDomains` 非空（例如 `["my-mac.tail00000.ts.net"]`）。

### 覆盖升级后如何让正在运行的 Sidecar 重新加载新版？会丢配对设备吗？

不会丢数据。重新执行 `install.sh` / `install.ps1` 会原子替换插件文件，同时完整保留 `~/.gemini/antigravity/plugin_data/agy-mobile-bridge/` 中的已配对设备、默认模型偏好与审计日志。如果升级前旧版 Sidecar 已在运行，在 Antigravity 插件自定义面板中关闭再开启一次 **Mobile Connect**（或在当前任务完成后重启 Antigravity）即可加载新版 Sidecar。

---

## 相关文档

- [Agent 安装指南](./docs/INSTALL_AGENT.md) — 面向 AI 编程 Agent 的标准安装、升级、校验与卸载手册
- [Android 客户端文档](./android/README.md) — 内置 `tsnet` 架构、本地/远端构建、持久化签名与自动更新说明
- [桌面端插件说明](./plugin/README.md) — 插件清单、MCP App 控制面板与 Sidecar 概览
- [安全策略](./SECURITY.md) — 威胁模型、纵深安全设计与私密漏洞上报方式
- [贡献指南](./CONTRIBUTING.md) — 开发环境依赖、目录结构、三套测试运行方式与 PR 规范

---

## 开源协议

[MIT License](./LICENSE) — Copyright © 2026 [Bruce（公众号「硅基老王」）](https://t-bruce.work/about/)。
