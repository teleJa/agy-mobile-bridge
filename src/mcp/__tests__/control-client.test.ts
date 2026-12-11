import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import {
  CONTROL_AUTH_HEADER,
  CONTROL_ROUTES,
  DATA_FILES,
  DEFAULT_MODEL_ID,
  DEFAULT_PROJECT_MODE,
  MCP_TOOLS,
} from '../../shared/protocol.js';
import type { BridgeStatus, DefaultProjectMode } from '../../shared/types.js';
import { createBridgeControlClient, readControlBridgeInfo } from '../control-client.js';
import { createMobileConnectMcpServer } from '../server.js';

function makeSampleStatus(overrides: Partial<BridgeStatus> = {}): BridgeStatus {
  return {
    state: 'running',
    version: '0.7.0',
    pid: process.pid,
    startedAt: '2026-12-03T03:00:00Z',
    readOnly: false,
    autoStart: false,
    defaultModel: DEFAULT_MODEL_ID,
    defaultProjectMode: DEFAULT_PROJECT_MODE,
    transport: {
      mode: 'tailscale',
      origin: 'https://my-desktop.tail00000.ts.net:8443',
      wsUrl: 'wss://my-desktop.tail00000.ts.net:8443/ws',
      host: 'my-desktop.tail00000.ts.net:8443',
      localPort: 18443,
      httpsPort: 8443,
      isHttps: true,
      tailscaleNode: 'my-desktop',
      tailscaleIp: '100.64.0.10',
    },
    pairing: {
      pairUrl: 'https://my-desktop.tail00000.ts.net:8443/pair#c=secret_code_123',
      qrSvg: '<svg></svg>',
      createdAt: '2026-12-03T03:00:00Z',
      expiresAt: '2026-12-03T03:03:00Z',
      ttlSeconds: 180,
      burned: false,
      failedAttempts: 0,
    },
    devices: [],
    activeWsCount: 0,
    backend: {
      id: 'desktop-sync',
      name: 'Desktop Antigravity Sync',
      lsAddress: 'localhost:5387',
      capabilities: {
        listProjects: true,
        listConversations: true,
        readTranscript: true,
        liveStreaming: 'step',
        createConversation: true,
        sendMessage: true,
        cancelTurn: false,
        selectModelOnCreate: true,
        switchModelMidThread: false,
        readArtifacts: true,
        readGitDiff: true,
        toolApprovals: false,
        interactiveQuestions: false,
        uploadImage: true,
      },
    },
    tailscaleAvailable: true,
    tailscaleDnsName: 'my-desktop.tail00000.ts.net',
    tailscaleError: null,
    loopbackAllowed: false,
    lastError: null,
    pluginUpdate: {
      channel: 'stable',
      autoCheck: true,
      autoInstall: false,
      state: 'idle',
      currentVersion: '0.7.0',
      canInstall: false,
      lastError: null,
    },
    ...overrides,
  };
}

describe('MCP control-client', () => {
  let tmpDataDir: string;
  let server: http.Server;
  const token = 'control-secret-token-xyz';
  let currentStatus = makeSampleStatus();

  before(async () => {
    tmpDataDir = mkdtempSync(join(tmpdir(), 'agy-mcp-ctrl-test-'));
    server = http.createServer((req, res) => {
      if (req.headers[CONTROL_AUTH_HEADER] !== token) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, code: 'UNAUTHORIZED', error: 'bad token' }));
        return;
      }
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const body = chunks.length
          ? (JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>)
          : {};
        if (req.url === CONTROL_ROUTES.STATUS && req.method === 'GET') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, data: currentStatus }));
          return;
        }
        if (req.url === CONTROL_ROUTES.SET_READ_ONLY && req.method === 'POST') {
          currentStatus = { ...currentStatus, readOnly: Boolean(body.readOnly) };
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, data: currentStatus }));
          return;
        }
        if (req.url === CONTROL_ROUTES.SET_AUTO_START && req.method === 'POST') {
          currentStatus = { ...currentStatus, autoStart: Boolean(body.autoStart) };
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, data: currentStatus }));
          return;
        }
        if (req.url === CONTROL_ROUTES.SET_DEFAULT_MODEL && req.method === 'POST') {
          if (
            typeof body.defaultModel === 'string' &&
            !/^[a-zA-Z0-9._:-]+$/.test(body.defaultModel.trim())
          ) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                ok: false,
                code: 'INVALID_REQUEST',
                error: 'Invalid defaultModel',
              }),
            );
            return;
          }
          currentStatus = {
            ...currentStatus,
            ...(typeof body.defaultModel === 'string'
              ? { defaultModel: body.defaultModel.trim() }
              : {}),
            ...(body.defaultProjectMode === 'remember_last' || body.defaultProjectMode === 'none'
              ? { defaultProjectMode: body.defaultProjectMode as DefaultProjectMode }
              : {}),
          };
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, data: currentStatus }));
          return;
        }
        if (req.url === CONTROL_ROUTES.STOP && req.method === 'POST') {
          currentStatus = { ...currentStatus, state: 'stopped', transport: null, pairing: null };
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, data: currentStatus }));
          return;
        }
        if (req.url === CONTROL_ROUTES.UPDATE_SETTINGS && req.method === 'POST') {
          if (
            body.updateChannel !== undefined &&
            body.updateChannel !== 'stable' &&
            body.updateChannel !== 'beta'
          ) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                ok: false,
                code: 'INVALID_REQUEST',
                error: 'Invalid updateChannel',
              }),
            );
            return;
          }
          currentStatus = {
            ...currentStatus,
            pluginUpdate: {
              ...currentStatus.pluginUpdate,
              ...(body.updateChannel === 'stable' || body.updateChannel === 'beta'
                ? { channel: body.updateChannel }
                : {}),
              ...(typeof body.autoCheckUpdates === 'boolean'
                ? { autoCheck: body.autoCheckUpdates }
                : {}),
              ...(typeof body.autoInstallUpdates === 'boolean'
                ? { autoInstall: body.autoInstallUpdates }
                : {}),
            },
          };
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, data: currentStatus }));
          return;
        }
        if (req.url === CONTROL_ROUTES.UPDATE_CHECK && req.method === 'POST') {
          currentStatus = {
            ...currentStatus,
            pluginUpdate: {
              ...currentStatus.pluginUpdate,
              state: 'available',
              latestVersion: '0.8.0',
              canInstall: true,
              checkedAt: '2026-12-11T07:00:00.000Z',
              lastError: null,
            },
          };
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, data: currentStatus }));
          return;
        }
        if (req.url === CONTROL_ROUTES.UPDATE_INSTALL && req.method === 'POST') {
          currentStatus = {
            ...currentStatus,
            pluginUpdate: {
              ...currentStatus.pluginUpdate,
              state: 'installed',
              installedVersion: '0.8.0',
              installedAt: '2026-12-11T07:01:00.000Z',
              canInstall: false,
              lastError: null,
            },
          };
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, data: currentStatus }));
          return;
        }
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'not found' }));
      });
    });
    await new Promise<void>((resolvePromise) => server.listen(0, '127.0.0.1', () => resolvePromise()));
  });

  after(async () => {
    await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()));
    rmSync(tmpDataDir, { recursive: true, force: true });
  });

  it('returns SIDECAR_NOT_RUNNING cleanly when bridge-control.json is absent', async () => {
    const client = createBridgeControlClient({ dataDir: tmpDataDir });
    const res = await client.getStatus();
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.code, 'SIDECAR_NOT_RUNNING');
    }
  });

  it('detects stale dead PID in bridge-control.json', () => {
    writeFileSync(
      join(tmpDataDir, DATA_FILES.CONTROL_INFO),
      JSON.stringify({ pid: 999999, port: 12345, token, startedAt: '', version: '0.7.0' }),
    );
    const info = readControlBridgeInfo(tmpDataDir);
    assert.equal(info.ok, false);
    if (!info.ok) {
      assert.equal(info.code, 'SIDECAR_NOT_RUNNING');
    }
  });

  it('authenticates and calls STATUS / SET_READ_ONLY / STOP over direct loopback', async () => {
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    writeFileSync(
      join(tmpDataDir, DATA_FILES.CONTROL_INFO),
      JSON.stringify({
        pid: process.pid,
        port: addr.port,
        token,
        startedAt: '2026-12-03T03:00:00Z',
        version: '0.7.0',
      }),
    );

    const client = createBridgeControlClient({ dataDir: tmpDataDir });
    const st = await client.getStatus();
    assert.equal(st.ok, true);
    if (st.ok) {
      assert.equal(st.data.state, 'running');
      assert.equal(st.data.readOnly, false);
    }

    const ro = await client.setReadOnly(true);
    assert.equal(ro.ok, true);
    if (ro.ok) {
      assert.equal(ro.data.readOnly, true);
    }

    const asOn = await client.setAutoStart(true);
    assert.equal(asOn.ok, true);
    if (asOn.ok) {
      assert.equal(asOn.data.autoStart, true);
    }

    const asOff = await client.setAutoStart(false);
    assert.equal(asOff.ok, true);
    if (asOff.ok) {
      assert.equal(asOff.data.autoStart, false);
    }

    const dm = await client.setDefaultModel({
      defaultModel: 'claude-sonnet-5-5-high',
      defaultProjectMode: 'none',
    });
    assert.equal(dm.ok, true);
    if (dm.ok) {
      assert.equal(dm.data.defaultModel, 'claude-sonnet-5-5-high');
      assert.equal(dm.data.defaultProjectMode, 'none');
    }

    const badDm = await client.setDefaultModel({ defaultModel: 'bad model!' });
    assert.equal(badDm.ok, false);
    if (!badDm.ok) {
      assert.equal(badDm.code, 'INVALID_REQUEST');
    }

    const updSettings = await client.setUpdateSettings({
      updateChannel: 'beta',
      autoCheckUpdates: false,
      autoInstallUpdates: true,
    });
    assert.equal(updSettings.ok, true);
    if (updSettings.ok) {
      assert.equal(updSettings.data.pluginUpdate.channel, 'beta');
      assert.equal(updSettings.data.pluginUpdate.autoCheck, false);
      assert.equal(updSettings.data.pluginUpdate.autoInstall, true);
    }

    const badUpd = await client.setUpdateSettings({
      updateChannel: 'nightly' as 'stable',
    });
    assert.equal(badUpd.ok, false);
    if (!badUpd.ok) {
      assert.equal(badUpd.code, 'INVALID_REQUEST');
    }

    const checked = await client.checkPluginUpdate();
    assert.equal(checked.ok, true);
    if (checked.ok) {
      assert.equal(checked.data.pluginUpdate.state, 'available');
      assert.equal(checked.data.pluginUpdate.latestVersion, '0.8.0');
      assert.equal(checked.data.pluginUpdate.canInstall, true);
    }

    const installed = await client.installPluginUpdate();
    assert.equal(installed.ok, true);
    if (installed.ok) {
      assert.equal(installed.data.pluginUpdate.state, 'installed');
      assert.equal(installed.data.pluginUpdate.installedVersion, '0.8.0');
      assert.equal(installed.data.pluginUpdate.canInstall, false);
    }

    const stopped = await client.stop();
    assert.equal(stopped.ok, true);
    if (stopped.ok) {
      assert.equal(stopped.data.state, 'stopped');
    }
  });

  it('registers the 3 plugin self-updater MCP tools as app-only on createMobileConnectMcpServer', () => {
    const client = createBridgeControlClient({ dataDir: tmpDataDir });
    const mcp = createMobileConnectMcpServer(client) as unknown as {
      _registeredTools?: Record<string, { _meta?: { ui?: { visibility?: string[] } } }>;
    };
    const tools = mcp._registeredTools ?? {};
    for (const toolName of [
      MCP_TOOLS.SET_UPDATE_SETTINGS,
      MCP_TOOLS.CHECK_PLUGIN_UPDATE,
      MCP_TOOLS.INSTALL_PLUGIN_UPDATE,
    ]) {
      assert.ok(tools[toolName], `Expected MCP tool ${toolName} to be registered`);
      assert.deepEqual(tools[toolName]?._meta?.ui?.visibility, ['app']);
    }
  });
});
