---
name: mobile-connect
description: >-
  Open the Mobile Connect QR pairing panel, inspect bridge status or paired
  mobile devices, or start/stop the local Tailscale Serve mobile bridge for
  desktop Antigravity. Use when the user asks to connect their phone, show a
  QR code, check paired devices, or stop mobile access.
---

# Mobile Connect

Use the `agy-mobile-bridge_mobile` MCP server tools to open the desktop QR
pairing UI or inspect/control the local mobile bridge.

## Common actions

- **Open QR pairing panel (side pane or full page):** call the `open_mobile_connect`
  tool on the `agy-mobile-bridge_mobile` MCP server. In Antigravity App this
  opens the interactive Mobile Connect panel where the user can start/stop the
  bridge, scan the QR code, toggle Read-Only mode, and revoke paired devices.
- **Check bridge status:** call `open_mobile_connect` or the status tool and
  summarize whether the bridge is running, the Tailscale HTTPS URL (never print
  the one-time `#c=...` pairing secret in chat text!), Read-Only mode, and the
  number of paired/connected devices.
- **Security hygiene:** Never echo raw pairing codes, session cookies, CSRF
  tokens, or control tokens into chat output. Always direct the user to scan
  the QR code inside the interactive Mobile Connect panel.
