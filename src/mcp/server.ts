import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  registerAppResource,
  registerAppTool,
  RESOURCE_MIME_TYPE,
} from '@modelcontextprotocol/ext-apps/server';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { renderSVG } from 'uqr';
import { z } from 'zod';
import {
  MCP_APP_RESOURCE_URI,
  MCP_TOOLS,
  PLUGIN_DISPLAY_NAME,
  PLUGIN_NAME,
} from '../shared/protocol.js';
import type { BridgeStatus, ControlApiResponse } from '../shared/types.js';
import { createBridgeControlClient, type BridgeControlClient } from './control-client.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SERVER_VERSION = '0.7.0';

function resolvePanelHtmlPath(): string {
  const override = process.env.AGY_MOBILE_DESKTOP_UI_HTML?.trim();
  if (override) return override;

  // Bundled runtime path: plugin/dist/mcp-server.mjs -> plugin/dist/desktop-ui/panel.html
  const adjacent = resolve(__dirname, 'desktop-ui', 'panel.html');
  if (existsSync(adjacent)) return adjacent;

  // Dev fallback from src/mcp/server.ts -> plugin/dist/desktop-ui/panel.html
  const fromSrc = resolve(__dirname, '..', '..', 'plugin', 'dist', 'desktop-ui', 'panel.html');
  return fromSrc;
}

function readPanelHtml(): string {
  const htmlPath = resolvePanelHtmlPath();
  if (!existsSync(htmlPath)) {
    return `<!doctype html><html><body style="font-family:system-ui;padding:16px"><h3>Mobile Connect UI missing</h3><p>Expected panel bundle at ${htmlPath}. Run <code>npm run build</code>.</p></body></html>`;
  }
  return readFileSync(htmlPath, 'utf8');
}

function ensureQrSvg(status: BridgeStatus): BridgeStatus {
  if (status.pairing && status.pairing.pairUrl && !status.pairing.qrSvg) {
    return {
      ...status,
      pairing: {
        ...status.pairing,
        qrSvg: renderSVG(status.pairing.pairUrl, { border: 2, ecc: 'M' }),
      },
    };
  }
  return status;
}

/**
 * Strips one-time QR secrets (`pairUrl`, `qrSvg`) when returning results from
 * model-visible tools (`open_mobile_connect`) so pairing codes NEVER enter
 * model context or conversation trajectories. The UI iframe immediately fetches
 * the live QR via the app-only tool `mobile_connect_get_status`.
 */
function sanitizeStatusForModelTool(status: BridgeStatus): BridgeStatus {
  return {
    ...status,
    pairing: status.pairing
      ? {
          ...status.pairing,
          pairUrl: '',
          qrSvg: '',
        }
      : null,
  };
}

function formatStatusText(res: ControlApiResponse<BridgeStatus>): string {
  if (!res.ok) {
    return `Mobile Connect 状态异常（${res.code ?? 'ERROR'}）：${res.error}`;
  }
  const s = res.data;
  const lines: string[] = [
    `${PLUGIN_DISPLAY_NAME} (${PLUGIN_NAME} v${s.version})`,
    `- 状态：${s.state}`,
    `- 只读模式：${s.readOnly ? '开启（仅监控）' : '关闭（可发送指令）'}`,
    `- 启动自动开启：${s.autoStart ? '开启' : '关闭'}`,
    `- 默认模型：${s.defaultModel}`,
    `- Tailscale：${
      s.tailscaleAvailable
        ? `可用 (${s.tailscaleDnsName ?? 'unknown'})`
        : `不可用 (${s.tailscaleError ?? '未检测到 Tailscale'})`
    }`,
  ];
  if (s.transport) {
    lines.push(`- 访问地址：${s.transport.origin}`);
  }
  const onlineCount = s.devices.filter((d) => d.connected).length;
  lines.push(`- 已配对设备：${s.devices.length} 台（当前在线 ${onlineCount} 台）`);
  if (s.pairing) {
    lines.push(
      s.pairing.burned
        ? '- 当前配对码：已使用或已失效，请在 Mobile Connect 面板中点击「刷新二维码」'
        : `- 当前配对码：有效至 ${s.pairing.expiresAt}（请在 Mobile Connect 面板中扫码）`,
    );
  }
  if (s.pluginUpdate) {
    const u = s.pluginUpdate;
    if (u.state === 'available' && u.latestVersion) {
      lines.push(`- 插件更新：发现新版本 v${u.latestVersion}（通道：${u.channel}）`);
    } else if (u.state === 'installed' && u.installedVersion) {
      lines.push(`- 插件更新：已安装 v${u.installedVersion}，重启 Antigravity 后生效`);
    }
  }
  if (s.lastError) {
    lines.push(`- 最近错误：${s.lastError}`);
  }
  return lines.join('\n');
}

function buildAppToolResult(
  res: ControlApiResponse<BridgeStatus>,
  options: { redactQrForModel?: boolean } = {},
) {
  if (!res.ok) {
    return {
      content: [{ type: 'text' as const, text: formatStatusText(res) }],
      structuredContent: {
        ok: false,
        code: res.code ?? 'CONTROL_ERROR',
        error: res.error,
      },
    };
  }

  const enriched = ensureQrSvg(res.data);
  const payloadStatus = options.redactQrForModel
    ? sanitizeStatusForModelTool(enriched)
    : enriched;

  return {
    content: [{ type: 'text' as const, text: formatStatusText(res) }],
    structuredContent: {
      ok: true,
      status: payloadStatus,
    },
  };
}

export function createMobileConnectMcpServer(
  controlClient: BridgeControlClient = createBridgeControlClient(),
): McpServer {
  const server = new McpServer(
    {
      name: PLUGIN_NAME,
      version: SERVER_VERSION,
    },
    {
      capabilities: {
        tools: {},
        resources: {},
      },
    },
  );

  // 1. Register the single-file MCP App UI HTML resource
  registerAppResource(
    server,
    'Mobile Connect Panel',
    MCP_APP_RESOURCE_URI,
    {
      description: 'Interactive QR code pairing, Tailscale status, and paired device management UI.',
      mimeType: RESOURCE_MIME_TYPE,
      _meta: {
        ui: {
          prefersBorder: false,
        },
      },
    },
    async () => ({
      contents: [
        {
          uri: MCP_APP_RESOURCE_URI,
          mimeType: RESOURCE_MIME_TYPE,
          text: readPanelHtml(),
        },
      ],
    }),
  );

  // 2. Model + App entrypoint tool (opens in both global sidebar & aux side pane)
  registerAppTool(
    server,
    MCP_TOOLS.OPEN_PANEL,
    {
      title: PLUGIN_DISPLAY_NAME,
      description:
        'Open the Mobile Connect interactive panel to show the QR code, start/stop the Tailscale Serve bridge, toggle Read-Only mode, or manage paired mobile devices.',
      inputSchema: {},
      _meta: {
        ui: {
          resourceUri: MCP_APP_RESOURCE_URI,
        },
        'com.google.antigravity/ui': {
          entrypoints: [
            { type: 'aux_pane', title: PLUGIN_DISPLAY_NAME },
            { type: 'global', title: PLUGIN_DISPLAY_NAME },
          ],
        },
      },
    },
    async () => {
      const res = await controlClient.getStatus();
      return buildAppToolResult(res, { redactQrForModel: true });
    },
  );

  // 3. App-only hidden control tools (invisible to the model; called by the UI iframe)
  const appOnlyMeta = { ui: { visibility: ['app' as const] } };

  registerAppTool(
    server,
    MCP_TOOLS.GET_STATUS,
    {
      title: 'Get Mobile Connect Status',
      description: 'Fetch current bridge status, live QR SVG, and paired devices.',
      inputSchema: {},
      _meta: appOnlyMeta,
    },
    async () => {
      const res = await controlClient.getStatus();
      return buildAppToolResult(res);
    },
  );

  registerAppTool(
    server,
    MCP_TOOLS.START_BRIDGE,
    {
      title: 'Start Mobile Connect Bridge',
      description: 'Start the local bridge over Tailscale Serve and generate a fresh QR code.',
      inputSchema: {
        mode: z.enum(['tailscale', 'loopback']).optional(),
        httpsPort: z.number().int().min(1).max(65535).optional(),
        readOnly: z.boolean().optional(),
      },
      _meta: appOnlyMeta,
    },
    async (args) => {
      const res = await controlClient.start(args);
      return buildAppToolResult(res);
    },
  );

  registerAppTool(
    server,
    MCP_TOOLS.STOP_BRIDGE,
    {
      title: 'Stop Mobile Connect Bridge',
      description: 'Stop Tailscale Serve and close all mobile HTTP/WebSocket connections.',
      inputSchema: {
        revokeAll: z.boolean().optional(),
      },
      _meta: appOnlyMeta,
    },
    async (args) => {
      const res = await controlClient.stop(args);
      return buildAppToolResult(res);
    },
  );

  registerAppTool(
    server,
    MCP_TOOLS.REGENERATE_QR,
    {
      title: 'Regenerate Pairing QR',
      description: 'Invalidate the previous pairing code and generate a new 180s QR code.',
      inputSchema: {},
      _meta: appOnlyMeta,
    },
    async () => {
      const res = await controlClient.regenerateQr();
      return buildAppToolResult(res);
    },
  );

  registerAppTool(
    server,
    MCP_TOOLS.SET_READ_ONLY,
    {
      title: 'Toggle Read-Only Mode',
      description: 'Enable or disable read-only monitoring mode for connected mobile devices.',
      inputSchema: {
        readOnly: z.boolean(),
      },
      _meta: appOnlyMeta,
    },
    async (args) => {
      const res = await controlClient.setReadOnly(args.readOnly);
      return buildAppToolResult(res);
    },
  );

  registerAppTool(
    server,
    MCP_TOOLS.SET_AUTO_START,
    {
      title: 'Toggle Auto-Start on Launch',
      description:
        'Enable or disable automatically resuming the Tailscale bridge when Antigravity starts.',
      inputSchema: {
        autoStart: z.boolean(),
      },
      _meta: appOnlyMeta,
    },
    async (args) => {
      const res = await controlClient.setAutoStart(args.autoStart);
      return buildAppToolResult(res);
    },
  );

  registerAppTool(
    server,
    MCP_TOOLS.SET_DEFAULT_MODEL,
    {
      title: 'Set Default New Conversation Model',
      description:
        'Update the persisted default model and/or default project mode for new mobile conversations.',
      inputSchema: {
        defaultModel: z
          .string()
          .trim()
          .min(1)
          .max(120)
          .regex(/^[a-zA-Z0-9._:-]+$/)
          .optional(),
        defaultProjectMode: z.enum(['remember_last', 'none']).optional(),
      },
      _meta: appOnlyMeta,
    },
    async (args) => {
      if (args.defaultModel === undefined && args.defaultProjectMode === undefined) {
        return buildAppToolResult({
          ok: false,
          code: 'INVALID_REQUEST',
          error: 'At least one of defaultModel or defaultProjectMode must be provided.',
        });
      }
      const res = await controlClient.setDefaultModel(args);
      return buildAppToolResult(res);
    },
  );

  registerAppTool(
    server,
    MCP_TOOLS.REVOKE_DEVICE,
    {
      title: 'Revoke Paired Device',
      description: 'Revoke one device by deviceId or revoke all paired devices immediately.',
      inputSchema: {
        deviceId: z.string().min(1).optional(),
        all: z.boolean().optional(),
      },
      _meta: appOnlyMeta,
    },
    async (args) => {
      const res = await controlClient.revokeDevice(args);
      return buildAppToolResult(res);
    },
  );

  registerAppTool(
    server,
    MCP_TOOLS.SET_UPDATE_SETTINGS,
    {
      title: 'Configure Plugin Update Settings',
      description:
        'Update desktop plugin auto-update channel (stable/beta), auto-check, and idle auto-install preferences.',
      inputSchema: {
        updateChannel: z.enum(['stable', 'beta']).optional(),
        autoCheckUpdates: z.boolean().optional(),
        autoInstallUpdates: z.boolean().optional(),
      },
      _meta: appOnlyMeta,
    },
    async (args) => {
      if (
        args.updateChannel === undefined &&
        args.autoCheckUpdates === undefined &&
        args.autoInstallUpdates === undefined
      ) {
        return buildAppToolResult({
          ok: false,
          code: 'INVALID_REQUEST',
          error:
            'At least one of updateChannel, autoCheckUpdates, or autoInstallUpdates must be provided.',
        });
      }
      const res = await controlClient.setUpdateSettings(args);
      return buildAppToolResult(res);
    },
  );

  registerAppTool(
    server,
    MCP_TOOLS.CHECK_PLUGIN_UPDATE,
    {
      title: 'Check Plugin Updates',
      description: 'Check GitHub Releases for a newer desktop plugin package and verify SHA256SUMS.',
      inputSchema: {},
      _meta: appOnlyMeta,
    },
    async () => {
      const res = await controlClient.checkPluginUpdate();
      return buildAppToolResult(res);
    },
  );

  registerAppTool(
    server,
    MCP_TOOLS.INSTALL_PLUGIN_UPDATE,
    {
      title: 'Install Plugin Update',
      description:
        'Download, SHA-256 verify, inspect, and atomically swap the desktop plugin package on disk.',
      inputSchema: {},
      _meta: appOnlyMeta,
    },
    async () => {
      const res = await controlClient.installPluginUpdate();
      return buildAppToolResult(res);
    },
  );

  return server;
}

async function main(): Promise<void> {
  const server = createMobileConnectMcpServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(`[${PLUGIN_NAME}] MCP server started (stdio)`);
}

// Run only when invoked directly as entrypoint (not when imported or bundled in tests)
const isEntry = (() => {
  if (process.execArgv.includes('--test') || process.env.NODE_TEST_CONTEXT) {
    return false;
  }
  const argvPath = process.argv[1];
  if (!argvPath) return false;
  try {
    const selfPath = realpathSync(fileURLToPath(import.meta.url));
    if (/\.test\.[cm]?[jt]s$/i.test(selfPath)) {
      return false;
    }
    return selfPath === realpathSync(resolve(argvPath));
  } catch {
    return false;
  }
})();

if (isEntry) {
  main().catch((err) => {
    console.error(`[${PLUGIN_NAME}] Fatal MCP server error:`, err);
    process.exit(1);
  });
}
