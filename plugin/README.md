# Mobile Connect (`agy-mobile-bridge`)

Version `v0.7.0` — Connect your Android phone (with embedded `tsnet`, no external VPN app needed) or any Tailscale mobile browser to desktop **Antigravity 2.0** by scanning a one-time QR code over private **Tailscale Serve HTTPS**.

Repository: [https://github.com/teleJa/agy-mobile-bridge](https://github.com/teleJa/agy-mobile-bridge)

## Highlights

- **Desktop QR Control Panel (MCP App)**: Open **Mobile Connect** from **Plugins** in the left sidebar (full-page) or from any conversation side panel (`+` menu / Overview → Plugins) to start/stop the bridge, refresh pairing QR codes, select the persisted default model for new conversations (synced with mobile), toggle Read-Only monitor mode, and revoke paired devices immediately.
- **Private Tailscale Serve Transport**: Binds strictly to `127.0.0.1:<ephemeral>`, boots in `stopped` state by default, and exposes the bridge solely over your private Tailscale HTTPS endpoint (zero public internet exposure, zero cloud relay).
- **Direct QR Pairing with Silent Hardening**: Single-use 256-bit CSPRNG pairing code in URL `#fragment` (180s TTL, 5-attempt auto-burn, per-IP rate limiting), `HttpOnly; Secure; SameSite=Strict` session cookies, in-memory `x-csrf-token`, strict `Host`/`Origin`/CSP checks, `0600` atomic storage, and sanitized `audit.jsonl`.
- **Desktop App Sync & Zero-Modal Mobile ChatUI**: Land directly on a zero-modal New Chat canvas with project & model composer pills, switch sessions via a slide-over history drawer, stream live transcript steps over WebSocket, send follow-up instructions, and inspect Markdown/image artifacts & read-only `git diff` snapshots in an on-demand Workspace Sheet.
- **Desktop Plugin Auto-Update**: Built-in **About & Updates** card in the desktop MCP App panel supporting **Stable / Beta** update channels, automatic background checks every 12 hours, and optional idle `SHA-256`-verified atomic hot-install without restarting Antigravity (preserving all paired devices and settings).
- **Android In-App Auto-Update**: The companion Android client (`work.tbruce.agymobile`) checks [GitHub Releases](https://github.com/teleJa/agy-mobile-bridge/releases) by default with **Ed25519-signed `latest.json` verification**, `SHA-256` checks, and signing-certificate pinning; the desktop bridge also optionally hosts local APK updates (`latest.apk` + `manifest.json` under `~/.gemini/antigravity/plugin_data/agy-mobile-bridge/updates/`) over your private Tailnet as a self-hosted fallback.

## License

MIT — Copyright © 2026 [Bruce](https://t-bruce.work).
