# Antigravity Mobile Connect (`agy-mobile-bridge`)

[English](./README.md) | 简体中文

[![CI](https://github.com/teleJa/agy-mobile-bridge/actions/workflows/ci.yml/badge.svg)](https://github.com/teleJa/agy-mobile-bridge/actions/workflows/ci.yml)
[![Release APK](https://github.com/teleJa/agy-mobile-bridge/actions/workflows/release-apk.yml/badge.svg)](https://github.com/teleJa/agy-mobile-bridge/actions/workflows/release-apk.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Version](https://img.shields.io/badge/version-v0.4.0-brightgreen.svg)](https://github.com/teleJa/agy-mobile-bridge/releases)

通过内置 Go `tsnet` 的原生 **Android 客户端（手机端免安装/免常驻外部 VPN）**，或同一 Tailscale Tailnet 下的任意手机浏览器，直接扫码控制桌面端 **Antigravity 2.0**。实时同步桌面对话、思考与工具步骤、产出物与只读 Git Diff —— **零云端中转**、**零公网端口暴露**、**零侵入式 Electron 魔改**。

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
| **桌面端控制面板** | 官方 MCP App 深度集成在左侧栏 **Plugins → Mobile Connect**（全宽视图）及对话右侧栏（`+` 菜单）。支持一键启停、刷新二维码、**持久化默认新建模型设置**（与手机端实时 WebSocket 双向同步）、切换只读监控模式，以及单设备/全部设备即时吊销。 |
| **免 VPN Android 客户端** | 原生 Kotlin + Material 3 DayNight + WebView 客户端（`work.tbruce.agymobile`），内置 Go `tsnet`（`libagytsnet.so`）与离线 ZXing 扫码器，不占用系统 VPN 通道、零 Google Play Services 依赖。 |
| **零弹窗移动 ChatUI** | ChatGPT/Claude 风格现代移动端工作台（Android WebView 或同一 Tailnet 下任意手机浏览器）：打开即达**零弹窗新建对话画布**（底部集成项目与模型胶囊 + 快捷卡片），通过**左侧滑出历史抽屉**切换分组对话，按需呼出**工作区底部抽屉**查阅产出物与只读 `git diff`。 |
| **桌面对话实时同步** | 使用桌面/手机同步的默认模型或临时指定模型发起新对话、通过 `agentapi send-message` 追加后续指令、基于 `transcript.jsonl` 增量推送思考/工具步骤与运行状态、预览 Markdown/图片产出物并查看项目只读 `git diff`。 |
| **应用内自动更新** | 默认直连 [GitHub Releases](https://github.com/teleJa/agy-mobile-bridge/releases)（无需先登录 `tsnet` 或扫码配对桌面），对 `latest.json` 执行 **Ed25519 签名校验**、对 APK 执行双重 `SHA-256` 与**签名证书固定校验**，通过系统 `PackageInstaller` 平滑升级；同时保留经 `tsnet` 桌面端自托管更新作为可选回退通道。 |
| **纵深安全防线** | 默认关闭（未启动零端口暴露）、`#fragment` 单次 256-bit CSPRNG 二维码（180 秒过期 + 5 次失败自动熔断）、`HttpOnly; Secure; SameSite=Strict` Cookie + 内存态 `x-csrf-token`、严格 `Host`/`Origin`/CSP 校验、`0600` 原子持久化与脱敏 `audit.jsonl`。详见 [SECURITY.md](./SECURITY.md)。 |

---

## 前置要求

1. **Antigravity Desktop 2.0**（包含用于严格校验插件的 `agy` CLI）。
2. **Node.js >= 20**（推荐 Node 22）。
3. 桌面端已安装并登录 **Tailscale**，且在 Tailscale Admin Console 中启用了 **MagicDNS** 与 **HTTPS Certificates**。
   - 可在桌面终端执行 `tailscale status --json`，确认 `CertDomains` 非空（例如 `["my-mac.tail00000.ts.net"]`）。
4. *（可选，仅本地构建 Android APK 需要）* **JDK 21**、**Go**（配合 `GOTOOLCHAIN=auto`）、**Android SDK 35** 与 **Android NDK 26**（`26.3.11579264`）。

---

## 快速开始

### 1. 安装桌面端插件

```bash
git clone https://github.com/teleJa/agy-mobile-bridge.git
cd agy-mobile-bridge

npm install
npm run build
npm run install-plugin
```

1. 打开 **Antigravity Desktop**，在左侧栏进入 **Plugins → Mobile Connect**（或在任意对话的右侧栏打开）。
2. 点击 **启动连接（Start Bridge）**，插件会自动通过前台 **Tailscale Serve HTTPS** 暴露本地回环服务并生成一次性二维码。
3. 使用下方的 Android 客户端或同一 Tailnet 下的任意手机浏览器扫码即可直连。

### 2. 构建或安装 Android 客户端（内置 `tsnet`）

带 `v*` 标签的版本会在 [GitHub Releases](https://github.com/teleJa/agy-mobile-bridge/releases) 自动附带持久化签名的 `arm64-v8a` APK（`agy-mobile-connect-v<version>-arm64.apk`）、Ed25519 签名清单 `latest.json` 与 `SHA256SUMS.txt`。

#### 方式 A：直接从 GitHub Releases 下载安装（推荐）

1. 在 [GitHub Releases](https://github.com/teleJa/agy-mobile-bridge/releases) 下载 `agy-mobile-connect-v0.4.0-arm64.apk` 并安装到 Android 8.0+（`arm64-v8a`）设备。
2. 后续版本可在应用内直接从 GitHub Releases 自动检查并覆盖升级（同一持久化签名证书 + Ed25519 清单签名校验，无需卸载重装）。

#### 方式 B：本机构建（支持 macOS `arm64`/`x86_64` 与 Linux `x86_64`）

```bash
# 自动检测 ANDROID_HOME 与 NDK 26，交叉编译 libagytsnet.so (arm64-v8a)，
# 校验全部 13/13 JNI 导出符号，运行单元测试并打包 APK：
./android/scripts/build-local.sh
# 产物位置：android/dist/agy-mobile-connect-debug.apk
```

可追加 `--install` 通过 `adb` 直接安装到已连接手机，或使用 `--persistent-signing` 启用持久化签名以便后续应用内覆盖升级（详见 [android/README.md](./android/README.md)）。

#### 方式 C：通过 SSH 委托远端构建机编译（可选）

```bash
./android/scripts/build-remote.sh --host user@<remote-host>
# 或使用环境变量：
REMOTE_HOST=user@<remote-host> ./android/scripts/build-remote.sh
```

首次打开 Android 客户端时，点击启动并在浏览器中完成一次 Tailscale 登录授权即可将内置 `tsnet` 节点接入你的 Tailnet，随后扫码配对桌面端。

### 3. 应用内自动更新（GitHub Releases + Ed25519 签名校验）

**默认主通道（GitHub Releases）：**
- 应用启动或恢复前台时静默检查（15 分钟节流），或在状态页随时点击**检查更新**立即触发 —— **无需等待 Tailscale 登录或扫码配对桌面**。
- 原生 Go 更新引擎直连 HTTPS 请求 `https://api.github.com/repos/teleJa/agy-mobile-bridge/releases/latest`，拉取附件 `latest.json` 后使用内置公钥（`android/scripts/release-public-key.txt`）执行 **Ed25519 签名强校验**，校验 `tag_name == "v" + versionName`、校验 `certSha256` 匹配固定发布证书指纹（`android/scripts/release-signing-cert-sha256.txt`），且仅放行受信任的 GitHub HTTPS CDN 主机（禁止 HTTP 降级重定向）。
- 下载阶段在 Go 层流式校验精确字节数与 `SHA-256`；安装前由 Kotlin 层 `ApkVerifier` 复算磁盘 `SHA-256` 并核验 `packageName`、`versionCode` 严格递增及**签名证书与当前已安装应用一致**，最后通过系统 `PackageInstaller` Session API 完成升级。

**可选回退通道（经 `tsnet` 桌面端本地自托管）：**
如需在本地或 Fork 仓库分发自定义构建，仍可将使用同一持久化签名证书构建的 APK 原子发布到桌面端插件数据目录（`~/.gemini/antigravity/plugin_data/agy-mobile-bridge/updates/`）：

```bash
./android/scripts/build-local.sh \
  --persistent-signing \
  --version-code 5 \
  --version-name 0.5.0 \
  --notes "本地自定义构建" \
  --publish
```

> `build-remote.sh` 同样支持 `--version-code`、`--version-name` 与 `--notes`，并默认在拉回 APK 后原子发布本地 `latest.apk` 与 `manifest.json`（传入 `--no-publish` 可跳过）。当显式传入 `https://<host>.ts.net...` 桌面端地址时，原生更新引擎会回退到经加密 `tsnet` 请求 `GET /api/app-update/latest` 与 `GET /api/app-update/apk`。

---

## 桌面同步能力边界与 `SessionBackend` 扩展性

当前版本内置 `DesktopSyncBackend`，在不修改 Electron 客户端的前提下与桌面 Antigravity 协同工作：

- **当前已支持**：项目与桌面对话列表、新建对话、向已有桌面对话发送后续指令（`agentapi send-message`）、基于 `transcript.jsonl` 的步骤级实时同步、Markdown/图片产出物预览、项目只读 `git diff`。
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

## 相关文档

- [Android 客户端文档](./android/README.md) — 内置 `tsnet` 架构、本地/远端构建、持久化签名与自动更新说明
- [桌面端插件说明](./plugin/README.md) — 插件清单、MCP App 控制面板与 Sidecar 概览
- [安全策略](./SECURITY.md) — 威胁模型、纵深安全设计与私密漏洞上报方式
- [贡献指南](./CONTRIBUTING.md) — 开发环境依赖、目录结构、三套测试运行方式与 PR 规范

---

## 开源协议

[MIT License](./LICENSE) — Copyright © 2026 [Bruce](https://t-bruce.work)。
