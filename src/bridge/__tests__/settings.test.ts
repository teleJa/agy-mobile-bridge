import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  DATA_FILES,
  DEFAULT_MODEL_ID,
  DEFAULT_PROJECT_MODE,
  ENV_ALLOW_LOOPBACK,
} from '../../shared/protocol.js';
import type { TransportInfo } from '../../shared/types.js';
import type { SessionBackend } from '../backends/types.js';
import { BridgeController } from '../index.js';
import type { TransportProvider, TransportStartOptions } from '../transport.js';
import {
  MAX_MODEL_ID_LENGTH,
  parseSettingsUpdate,
  parseUpdateSettings,
  SettingsValidationError,
  validateDefaultProjectMode,
  validateHttpsPort,
  validateModelId,
  validateUpdateChannel,
} from '../settings.js';

function createMinimalBackend(): SessionBackend {
  return {
    id: 'stub-backend',
    name: 'Stub Backend',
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
    async listProjects() {
      return [];
    },
    async listConversations() {
      return { conversations: [] };
    },
    async getConversation() {
      return null;
    },
    async getTranscript(conversationId) {
      return {
        conversationId,
        entries: [],
        runState: 'RUN_STATE_IDLE',
        totalCount: 0,
        hasMore: false,
      };
    },
    subscribeTranscript() {
      return () => {};
    },
    async createConversation() {
      throw new Error('not implemented');
    },
    async sendMessage() {
      throw new Error('not implemented');
    },
    async listArtifacts() {
      return [];
    },
    async readArtifact() {
      throw new Error('not implemented');
    },
    async readMedia() {
      throw new Error('not implemented');
    },
    async getGitDiff() {
      throw new Error('not implemented');
    },
  };
}

const mockDetectTailscale = async () => ({
  available: false,
  binaryPath: null,
  dnsName: null,
  nodeName: null,
  tailscaleIp: null,
  certDomains: [],
  error: 'test mode',
});

describe('bridge settings validation & persistence', () => {
  it('validates model IDs and defaultProjectMode strictly', () => {
    assert.equal(validateModelId('pro'), 'pro');
    assert.equal(validateModelId('  flash_lite  '), 'flash_lite');
    assert.equal(validateModelId('claude-sonnet-5-5-high'), 'claude-sonnet-5-5-high');
    assert.equal(validateModelId('gemini:4.0_neon-xhigh'), 'gemini:4.0_neon-xhigh');
    assert.equal(validateModelId('a'.repeat(MAX_MODEL_ID_LENGTH)), 'a'.repeat(MAX_MODEL_ID_LENGTH));

    for (const invalid of [
      '',
      '   ',
      'a'.repeat(MAX_MODEL_ID_LENGTH + 1),
      'bad model',
      'models/pro',
      'pro;rm -rf',
      'pro\nflash',
      null,
      undefined,
      123,
      {},
    ]) {
      assert.equal(validateModelId(invalid), null, `Expected invalid model: ${String(invalid)}`);
    }

    assert.equal(validateDefaultProjectMode('remember_last'), 'remember_last');
    assert.equal(validateDefaultProjectMode('none'), 'none');
    assert.equal(validateDefaultProjectMode('last'), null);
    assert.equal(validateDefaultProjectMode(''), null);
    assert.equal(validateDefaultProjectMode(null), null);

    assert.equal(parseSettingsUpdate({}).ok, false);
    assert.equal(parseSettingsUpdate({ defaultModel: '' }).ok, false);
    assert.equal(parseSettingsUpdate({ defaultProjectMode: 'bogus' }).ok, false);
    assert.deepEqual(parseSettingsUpdate({ defaultModel: '  flash  ' }), {
      ok: true,
      data: { defaultModel: 'flash' },
    });
    assert.deepEqual(
      parseSettingsUpdate({ defaultModel: 'pro', defaultProjectMode: 'none' }),
      {
        ok: true,
        data: { defaultModel: 'pro', defaultProjectMode: 'none' },
      },
    );
  });

  it('migrates legacy settings.json without defaultModel/defaultProjectMode and persists updates with 0600 mode', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'agy-settings-test-'));
    const settingsPath = join(dataDir, DATA_FILES.SETTINGS);

    try {
      // Legacy settings.json only had version + readOnly.
      writeFileSync(
        settingsPath,
        JSON.stringify({ version: 1, readOnly: true }, null, 2),
        { mode: 0o600 },
      );

      const controller1 = new BridgeController({
        dataDir,
        backend: createMinimalBackend(),
        detectTailscaleFn: mockDetectTailscale,
      });

      const migratedStatus = await controller1.getStatus();
      assert.equal(migratedStatus.readOnly, true);
      assert.equal(migratedStatus.autoStart, false);
      assert.equal(migratedStatus.defaultModel, DEFAULT_MODEL_ID);
      assert.equal(migratedStatus.defaultProjectMode, DEFAULT_PROJECT_MODE);

      // Update defaultModel and defaultProjectMode via setDefaultModel.
      const updated = await controller1.setDefaultModel({
        defaultModel: 'gemini-4-neon-xhigh',
        defaultProjectMode: 'none',
      });
      assert.equal(updated.readOnly, true);
      assert.equal(updated.autoStart, false);
      assert.equal(updated.defaultModel, 'gemini-4-neon-xhigh');
      assert.equal(updated.defaultProjectMode, 'none');

      // Verify atomic 0600 persistence on disk.
      assert.equal(statSync(settingsPath).mode & 0o777, 0o600);
      const saved = JSON.parse(readFileSync(settingsPath, 'utf8')) as Record<string, unknown>;
      assert.deepEqual(saved, {
        version: 1,
        readOnly: true,
        autoStart: false,
        defaultModel: 'gemini-4-neon-xhigh',
        defaultProjectMode: 'none',
        updateChannel: 'stable',
        autoCheckUpdates: true,
        autoInstallUpdates: false,
      });

      // Rejects invalid inputs cleanly with SettingsValidationError.
      await assert.rejects(
        () => controller1.setDefaultModel({ defaultModel: 'bad model!' }),
        SettingsValidationError,
      );

      // Survives restart cleanly in a fresh BridgeController instance.
      const controller2 = new BridgeController({
        dataDir,
        backend: createMinimalBackend(),
        detectTailscaleFn: mockDetectTailscale,
      });
      const reloaded = await controller2.getStatus();
      assert.equal(reloaded.readOnly, true);
      assert.equal(reloaded.defaultModel, 'gemini-4-neon-xhigh');
      assert.equal(reloaded.defaultProjectMode, 'none');

      await controller1.dispose();
      await controller2.dispose();
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('falls back safely when settings.json contains invalid values or corrupt JSON', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'agy-settings-corrupt-'));
    const settingsPath = join(dataDir, DATA_FILES.SETTINGS);

    try {
      writeFileSync(
        settingsPath,
        JSON.stringify({
          version: 1,
          readOnly: false,
          defaultModel: 'invalid/model with spaces',
          defaultProjectMode: 'unknown_mode',
        }),
      );

      const controller1 = new BridgeController({
        dataDir,
        backend: createMinimalBackend(),
        detectTailscaleFn: mockDetectTailscale,
      });
      const s1 = await controller1.getStatus();
      assert.equal(s1.defaultModel, DEFAULT_MODEL_ID);
      assert.equal(s1.defaultProjectMode, DEFAULT_PROJECT_MODE);
      await controller1.dispose();

      writeFileSync(settingsPath, '{not valid json');
      const controller2 = new BridgeController({
        dataDir,
        backend: createMinimalBackend(),
        detectTailscaleFn: mockDetectTailscale,
      });
      const s2 = await controller2.getStatus();
      assert.equal(s2.readOnly, false);
      assert.equal(s2.autoStart, false);
      assert.equal(s2.defaultModel, DEFAULT_MODEL_ID);
      assert.equal(s2.defaultProjectMode, DEFAULT_PROJECT_MODE);
      await controller2.dispose();
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('persists autoStart on tailscale start, resumes on boot(), preserves on dispose(), clears on stop(), and honors explicit opt-out', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'agy-autostart-test-'));
    const makeFakeTailscaleTransport = (): TransportProvider => {
      let info: TransportInfo | null = null;
      return {
        mode: 'tailscale',
        async start(localPort: number): Promise<TransportInfo> {
          info = {
            mode: 'tailscale',
            origin: 'https://test-mac.tail.ts.net:8443',
            wsUrl: 'wss://test-mac.tail.ts.net:8443/ws',
            host: 'test-mac.tail.ts.net:8443',
            localPort,
            httpsPort: 8443,
            isHttps: true,
            tailscaleNode: 'test-mac',
            tailscaleIp: '100.64.0.10',
          };
          return info;
        },
        async stop(): Promise<void> {
          info = null;
        },
        getInfo(): TransportInfo | null {
          return info;
        },
      };
    };

    const availableTailscale = async () => ({
      available: true,
      binaryPath: '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
      dnsName: 'test-mac.tail.ts.net',
      nodeName: 'test-mac',
      tailscaleIp: '100.64.0.10',
      certDomains: ['test-mac.tail.ts.net'],
      error: null,
    });

    try {
      // 1. Fresh install starts with autoStart=false; boot() stays stopped.
      const c1 = new BridgeController({
        dataDir,
        backend: createMinimalBackend(),
        env: { ...process.env, [ENV_ALLOW_LOOPBACK]: '1' },
        detectTailscaleFn: availableTailscale,
        createTransportFn: (mode) =>
          mode === 'tailscale'
            ? makeFakeTailscaleTransport()
            : (() => {
                let info: TransportInfo | null = null;
                return {
                  mode: 'loopback',
                  async start(localPort: number) {
                    info = {
                      mode: 'loopback',
                      origin: `http://127.0.0.1:${localPort}`,
                      wsUrl: `ws://127.0.0.1:${localPort}/ws`,
                      host: `127.0.0.1:${localPort}`,
                      localPort,
                      isHttps: false,
                    };
                    return info;
                  },
                  async stop() {
                    info = null;
                  },
                  getInfo() {
                    return info;
                  },
                };
              })(),
      });
      assert.equal(await c1.boot(), false);
      assert.equal((await c1.getStatus()).autoStart, false);
      assert.equal((await c1.getStatus()).state, 'stopped');

      // 2. Starting in loopback mode must NOT enable autoStart.
      const loopStatus = await c1.start({ mode: 'loopback' });
      assert.equal(loopStatus.state, 'running');
      assert.equal(loopStatus.autoStart, false);

      // 3. Starting in tailscale mode automatically persists autoStart=true.
      const tsStatus = await c1.start({ mode: 'tailscale' });
      assert.equal(tsStatus.state, 'running');
      assert.equal(tsStatus.autoStart, true);

      // 4. Graceful dispose() (IDE quit / SIGINT) must preserve autoStart=true on disk.
      await c1.dispose();
      const savedAfterDispose = JSON.parse(
        readFileSync(join(dataDir, DATA_FILES.SETTINGS), 'utf8'),
      ) as Record<string, unknown>;
      assert.equal(savedAfterDispose.autoStart, true);

      // 5. Next sidecar boot automatically resumes Tailscale bridge.
      const c2 = new BridgeController({
        dataDir,
        backend: createMinimalBackend(),
        detectTailscaleFn: availableTailscale,
        createTransportFn: () => makeFakeTailscaleTransport(),
      });
      assert.equal(c2.isAutoStartEnabled(), true);
      assert.equal(await c2.boot(), true);
      const resumed = await c2.getStatus();
      assert.equal(resumed.state, 'running');
      assert.equal(resumed.autoStart, true);
      assert.equal(resumed.transport?.mode, 'tailscale');

      // 6. Explicit user setAutoStart(false) opts out; even subsequent tailscale start respects opt-out.
      const optedOut = await c2.setAutoStart(false);
      assert.equal(optedOut.autoStart, false);
      await c2.dispose();

      const c3 = new BridgeController({
        dataDir,
        backend: createMinimalBackend(),
        detectTailscaleFn: availableTailscale,
        createTransportFn: () => makeFakeTailscaleTransport(),
      });
      assert.equal(await c3.boot(), false);
      const startedWhileOptedOut = await c3.start({ mode: 'tailscale' });
      assert.equal(startedWhileOptedOut.autoStart, false);

      // Explicitly re-enabling autoStart turns it back on.
      const reEnabled = await c3.setAutoStart(true);
      assert.equal(reEnabled.autoStart, true);

      // 7. Explicit user stop() clears autoStart=false so bridge stays stopped across restarts.
      const stoppedByUser = await c3.stop();
      assert.equal(stoppedByUser.state, 'stopped');
      assert.equal(stoppedByUser.autoStart, false);
      await c3.dispose();

      const c4 = new BridgeController({
        dataDir,
        backend: createMinimalBackend(),
        detectTailscaleFn: availableTailscale,
        createTransportFn: () => makeFakeTailscaleTransport(),
      });
      assert.equal(await c4.boot(), false);
      assert.equal((await c4.getStatus()).state, 'stopped');

      // 8. Non-fatal boot() failure when Tailscale is offline: records lastError, keeps autoStart=true.
      await c4.setAutoStart(true);
      await c4.dispose();
      const c5 = new BridgeController({
        dataDir,
        backend: createMinimalBackend(),
        detectTailscaleFn: mockDetectTailscale,
        createTransportFn: () => ({
          mode: 'tailscale',
          async start() {
            throw new Error('Tailscale is not connected');
          },
          async stop() {},
          getInfo() {
            return null;
          },
        }),
      });
      assert.equal(await c5.boot(), false);
      const errStatus = await c5.getStatus();
      assert.equal(errStatus.state, 'error');
      assert.equal(errStatus.autoStart, true);
      assert.ok(errStatus.lastError && errStatus.lastError.includes('Tailscale'));
      await c5.dispose();
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('validates and persists resolved httpsPort in settings.json and passes preferredHttpsPort on restart', async () => {
    assert.equal(validateHttpsPort(1), 1);
    assert.equal(validateHttpsPort(8443), 8443);
    assert.equal(validateHttpsPort(8444), 8444);
    assert.equal(validateHttpsPort(65535), 65535);
    for (const bad of [0, -1, 65536, 8443.5, Number.NaN, '8443', null, undefined, {}]) {
      assert.equal(validateHttpsPort(bad), null, `Expected invalid port: ${String(bad)}`);
    }

    const dataDir = mkdtempSync(join(tmpdir(), 'agy-httpsport-test-'));
    const settingsPath = join(dataDir, DATA_FILES.SETTINGS);
    const receivedOptions: TransportStartOptions[] = [];

    const availableTailscale = async () => ({
      available: true,
      binaryPath: '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
      dnsName: 'test-mac.tail.ts.net',
      nodeName: 'test-mac',
      tailscaleIp: '100.64.0.10',
      certDomains: ['test-mac.tail.ts.net'],
      error: null,
    });

    const makeTransport = (fallbackPort: number): TransportProvider => {
      let info: TransportInfo | null = null;
      return {
        mode: 'tailscale',
        async start(localPort: number, options: TransportStartOptions = {}): Promise<TransportInfo> {
          receivedOptions.push({
            httpsPort: options.httpsPort,
            preferredHttpsPort: options.preferredHttpsPort,
          });
          const chosenPort = options.httpsPort ?? options.preferredHttpsPort ?? fallbackPort;
          info = {
            mode: 'tailscale',
            origin: `https://test-mac.tail.ts.net:${chosenPort}`,
            wsUrl: `wss://test-mac.tail.ts.net:${chosenPort}/ws`,
            host: `test-mac.tail.ts.net:${chosenPort}`,
            localPort,
            httpsPort: chosenPort,
            isHttps: true,
            tailscaleNode: 'test-mac',
            tailscaleIp: '100.64.0.10',
          };
          return info;
        },
        async stop() {
          info = null;
        },
        getInfo() {
          return info;
        },
      };
    };

    try {
      // 1. Corrupt/invalid httpsPort on disk is safely ignored.
      writeFileSync(
        settingsPath,
        JSON.stringify({ version: 1, readOnly: false, httpsPort: 99999 }),
        { mode: 0o600 },
      );

      const c1 = new BridgeController({
        dataDir,
        backend: createMinimalBackend(),
        detectTailscaleFn: availableTailscale,
        createTransportFn: () => makeTransport(8444),
      });

      const s1 = await c1.start({ mode: 'tailscale' });
      assert.equal(s1.transport?.httpsPort, 8444);
      assert.deepEqual(receivedOptions[0], {
        httpsPort: undefined,
        preferredHttpsPort: undefined,
      });

      // Calling start() again without explicit httpsPort does not restart the bridge.
      const s1Again = await c1.start({ mode: 'tailscale' });
      assert.equal(s1Again.transport?.httpsPort, 8444);
      assert.equal(receivedOptions.length, 1);

      const saved1 = JSON.parse(readFileSync(settingsPath, 'utf8')) as Record<string, unknown>;
      assert.equal(saved1.httpsPort, 8444);
      assert.equal(saved1.autoStart, true);
      await c1.dispose();

      // 2. Restart / boot passes preferredHttpsPort=8444 to transport.start().
      const c2 = new BridgeController({
        dataDir,
        backend: createMinimalBackend(),
        detectTailscaleFn: availableTailscale,
        createTransportFn: () => makeTransport(8443),
      });
      assert.equal(await c2.boot(), true);
      assert.deepEqual(receivedOptions[1], {
        httpsPort: undefined,
        preferredHttpsPort: 8444,
      });
      assert.equal((await c2.getStatus()).transport?.httpsPort, 8444);

      // 3. Explicit stop() preserves httpsPort on disk for future restarts.
      await c2.stop();
      const savedAfterStop = JSON.parse(readFileSync(settingsPath, 'utf8')) as Record<string, unknown>;
      assert.equal(savedAfterStop.httpsPort, 8444);
      assert.equal(savedAfterStop.autoStart, false);

      // 4. Explicit httpsPort override passes httpsPort (not preferredHttpsPort) and updates settings.json.
      const sExplicit = await c2.start({ mode: 'tailscale', httpsPort: 9443 });
      assert.equal(sExplicit.transport?.httpsPort, 9443);
      assert.deepEqual(receivedOptions[2], {
        httpsPort: 9443,
        preferredHttpsPort: undefined,
      });
      const savedExplicit = JSON.parse(readFileSync(settingsPath, 'utf8')) as Record<string, unknown>;
      assert.equal(savedExplicit.httpsPort, 9443);

      // 5. Invalid explicit httpsPort fails without stopping the running bridge.
      await assert.rejects(
        () => c2.start({ mode: 'tailscale', httpsPort: 70000 }),
        /Invalid Tailscale HTTPS port/i,
      );
      assert.equal((await c2.getStatus()).state, 'running');
      assert.equal((await c2.getStatus()).transport?.httpsPort, 9443);

      await c2.dispose();
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('validates and persists plugin update settings (updateChannel, autoCheckUpdates, autoInstallUpdates)', async () => {
    assert.equal(validateUpdateChannel('stable'), 'stable');
    assert.equal(validateUpdateChannel('beta'), 'beta');
    for (const bad of ['nightly', 'alpha', '', null, undefined, 123, {}]) {
      assert.equal(validateUpdateChannel(bad), null);
    }

    assert.equal(parseUpdateSettings({}).ok, false);
    assert.equal(parseUpdateSettings({ updateChannel: 'canary' }).ok, false);
    assert.equal(parseUpdateSettings({ autoCheckUpdates: 'true' }).ok, false);
    assert.equal(parseUpdateSettings({ autoInstallUpdates: 1 }).ok, false);
    assert.deepEqual(
      parseUpdateSettings({
        updateChannel: 'beta',
        autoCheckUpdates: false,
        autoInstallUpdates: true,
      }),
      {
        ok: true,
        data: {
          updateChannel: 'beta',
          autoCheckUpdates: false,
          autoInstallUpdates: true,
        },
      },
    );

    const dataDir = mkdtempSync(join(tmpdir(), 'agy-update-settings-test-'));
    try {
      const c1 = new BridgeController({
        dataDir,
        backend: createMinimalBackend(),
        detectTailscaleFn: mockDetectTailscale,
      });

      const initial = await c1.getStatus();
      assert.equal(initial.pluginUpdate.channel, 'stable');
      assert.equal(initial.pluginUpdate.autoCheck, true);
      assert.equal(initial.pluginUpdate.autoInstall, false);

      const updated = await c1.setUpdateSettings({
        updateChannel: 'beta',
        autoCheckUpdates: false,
        autoInstallUpdates: true,
      });
      assert.equal(updated.pluginUpdate.channel, 'beta');
      assert.equal(updated.pluginUpdate.autoCheck, false);
      assert.equal(updated.pluginUpdate.autoInstall, true);

      await assert.rejects(
        () => c1.setUpdateSettings({ updateChannel: 'nightly' as 'stable' }),
        SettingsValidationError,
      );

      await c1.dispose();

      // Reload in fresh BridgeController
      const c2 = new BridgeController({
        dataDir,
        backend: createMinimalBackend(),
        detectTailscaleFn: mockDetectTailscale,
      });
      const reloaded = await c2.getStatus();
      assert.equal(reloaded.pluginUpdate.channel, 'beta');
      assert.equal(reloaded.pluginUpdate.autoCheck, false);
      assert.equal(reloaded.pluginUpdate.autoInstall, true);
      await c2.dispose();
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
