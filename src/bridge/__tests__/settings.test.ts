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
      assert.equal(migratedStatus.autoStart, true);
      assert.equal(migratedStatus.defaultModel, DEFAULT_MODEL_ID);
      assert.equal(migratedStatus.defaultProjectMode, DEFAULT_PROJECT_MODE);

      // Update defaultModel and defaultProjectMode via setDefaultModel.
      const updated = await controller1.setDefaultModel({
        defaultModel: 'gemini-4-neon-xhigh',
        defaultProjectMode: 'none',
      });
      assert.equal(updated.readOnly, true);
      assert.equal(updated.autoStart, true);
      assert.equal(updated.defaultModel, 'gemini-4-neon-xhigh');
      assert.equal(updated.defaultProjectMode, 'none');

      // Verify atomic 0600 persistence on disk.
      assert.equal(statSync(settingsPath).mode & 0o777, 0o600);
      const saved = JSON.parse(readFileSync(settingsPath, 'utf8')) as Record<string, unknown>;
      assert.deepEqual(saved, {
        version: 1,
        readOnly: true,
        autoStart: true,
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
      assert.equal(s2.autoStart, true);
      assert.equal(s2.defaultModel, DEFAULT_MODEL_ID);
      assert.equal(s2.defaultProjectMode, DEFAULT_PROJECT_MODE);
      await controller2.dispose();
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('defaults autoStart=true, keeps stop() temporary, respects setAutoStart(false), retries boot(), and auto-recovers on unexpected transport exit', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'agy-autostart-test-'));
    const waitFor = async (predicate: () => boolean | Promise<boolean>, timeoutMs = 1500): Promise<void> => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (await predicate()) {
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
      throw new Error(`Condition not met within ${timeoutMs}ms`);
    };

    const makeFakeTailscaleTransport = (
      hooks: {
        onStart?: (options: TransportStartOptions) => void;
        failTimes?: number;
      } = {},
    ): TransportProvider => {
      let info: TransportInfo | null = null;
      return {
        mode: 'tailscale',
        async start(localPort: number, options: TransportStartOptions = {}): Promise<TransportInfo> {
          if (hooks.failTimes && hooks.failTimes > 0) {
            hooks.failTimes -= 1;
            throw new Error('Tailscale temporarily unavailable');
          }
          hooks.onStart?.(options);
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

    const createdControllers: BridgeController[] = [];
    const track = (c: BridgeController): BridgeController => {
      createdControllers.push(c);
      return c;
    };

    try {
      // 1. Fresh install defaults to autoStart=true and boot() starts Tailscale automatically.
      const c1 = track(new BridgeController({
        dataDir,
        backend: createMinimalBackend(),
        env: { ...process.env, [ENV_ALLOW_LOOPBACK]: '1' },
        detectTailscaleFn: availableTailscale,
        autoRetryDelaysMs: [20, 40],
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
      }));
      assert.equal(c1.isAutoStartEnabled(), true);
      assert.equal(await c1.boot(), true);
      const booted = await c1.getStatus();
      assert.equal(booted.state, 'running');
      assert.equal(booted.autoStart, true);
      assert.equal(booted.transport?.mode, 'tailscale');

      // 2. Graceful dispose() preserves autoStart=true.
      await c1.dispose();
      const savedAfterDispose = JSON.parse(
        readFileSync(join(dataDir, DATA_FILES.SETTINGS), 'utf8'),
      ) as Record<string, unknown>;
      assert.equal(savedAfterDispose.autoStart, true);

      // 3. Manual stop() is temporary for this session only: keeps autoStart=true on disk.
      const c2 = track(new BridgeController({
        dataDir,
        backend: createMinimalBackend(),
        detectTailscaleFn: availableTailscale,
        autoRetryDelaysMs: [20, 40],
        createTransportFn: () => makeFakeTailscaleTransport(),
      }));
      assert.equal(await c2.boot(), true);
      const stoppedByUser = await c2.stop();
      assert.equal(stoppedByUser.state, 'stopped');
      assert.equal(stoppedByUser.autoStart, true);
      const savedAfterStop = JSON.parse(
        readFileSync(join(dataDir, DATA_FILES.SETTINGS), 'utf8'),
      ) as Record<string, unknown>;
      assert.equal(savedAfterStop.autoStart, true);
      await c2.dispose();

      // Next Antigravity launch still auto-starts after temporary stop().
      const c3 = track(new BridgeController({
        dataDir,
        backend: createMinimalBackend(),
        detectTailscaleFn: availableTailscale,
        autoRetryDelaysMs: [20, 40],
        createTransportFn: () => makeFakeTailscaleTransport(),
      }));
      assert.equal(c3.isAutoStartEnabled(), true);
      assert.equal(await c3.boot(), true);

      // 4. Explicit setAutoStart(false) persists opt-out; manual tailscale start respects it.
      const optedOut = await c3.setAutoStart(false);
      assert.equal(optedOut.autoStart, false);
      await c3.dispose();

      const c4 = track(new BridgeController({
        dataDir,
        backend: createMinimalBackend(),
        detectTailscaleFn: availableTailscale,
        autoRetryDelaysMs: [20, 40],
        createTransportFn: () => makeFakeTailscaleTransport(),
      }));
      assert.equal(await c4.boot(), false);
      assert.equal((await c4.getStatus()).state, 'stopped');
      const startedWhileOptedOut = await c4.start({ mode: 'tailscale' });
      assert.equal(startedWhileOptedOut.state, 'running');
      assert.equal(startedWhileOptedOut.autoStart, false);

      // 5. Unexpected transport exit while autoStart=false must NOT auto-recover.
      let c4UnexpectedExit: ((reason: string) => void) | undefined;
      await c4.dispose();
      const c4Exit = track(new BridgeController({
        dataDir,
        backend: createMinimalBackend(),
        detectTailscaleFn: availableTailscale,
        autoRetryDelaysMs: [20, 40],
        createTransportFn: () =>
          makeFakeTailscaleTransport({
            onStart: (opts) => {
              c4UnexpectedExit = opts.onUnexpectedExit;
            },
          }),
      }));
      await c4Exit.start({ mode: 'tailscale' });
      assert.ok(c4UnexpectedExit);
      c4UnexpectedExit('Tailscale exited');
      await waitFor(async () => (await c4Exit.getStatus()).state === 'error');
      await new Promise((resolve) => setTimeout(resolve, 90));
      assert.equal((await c4Exit.getStatus()).state, 'error');
      await c4Exit.dispose();

      // 6. boot() failure while Tailscale is temporarily offline retries in background and recovers.
      let tsOnline = false;
      const makeGatedTailscaleTransport = (): TransportProvider => {
        const inner = makeFakeTailscaleTransport();
        return {
          mode: 'tailscale',
          async start(localPort: number, options?: TransportStartOptions) {
            if (!tsOnline) {
              throw new Error('Tailscale is not connected');
            }
            return inner.start(localPort, options);
          },
          stop: () => inner.stop(),
          getInfo: () => inner.getInfo(),
        };
      };
      const c5 = track(new BridgeController({
        dataDir,
        backend: createMinimalBackend(),
        detectTailscaleFn: async () => (tsOnline ? availableTailscale() : mockDetectTailscale()),
        autoRetryDelaysMs: [25, 40],
        createTransportFn: () => makeGatedTailscaleTransport(),
      }));
      await c5.setAutoStart(true);
      assert.equal(await c5.boot(), false);
      const errStatus = await c5.getStatus();
      assert.equal(errStatus.state, 'error');
      assert.equal(errStatus.autoStart, true);
      assert.ok(errStatus.lastError && errStatus.lastError.includes('Tailscale'));

      tsOnline = true;
      await waitFor(async () => (await c5.getStatus()).state === 'running');
      assert.equal((await c5.getStatus()).transport?.mode, 'tailscale');

      // 7. Manual stop() cancels pending retry timer when Tailscale goes offline.
      await c5.dispose();
      tsOnline = false;
      const c6 = track(new BridgeController({
        dataDir,
        backend: createMinimalBackend(),
        detectTailscaleFn: async () => (tsOnline ? availableTailscale() : mockDetectTailscale()),
        autoRetryDelaysMs: [35, 50],
        createTransportFn: () => makeGatedTailscaleTransport(),
      }));
      assert.equal(await c6.boot(), false);
      await c6.stop();
      tsOnline = true;
      await new Promise((resolve) => setTimeout(resolve, 110));
      assert.equal((await c6.getStatus()).state, 'stopped');
      await c6.dispose();

      // 8. Unexpected transport exit while autoStart=true automatically recovers.
      let unexpectedExitCb: ((reason: string) => void) | undefined;
      let startCount = 0;
      const c7 = track(new BridgeController({
        dataDir,
        backend: createMinimalBackend(),
        detectTailscaleFn: availableTailscale,
        autoRetryDelaysMs: [25, 40],
        createTransportFn: () =>
          makeFakeTailscaleTransport({
            onStart: (opts) => {
              startCount += 1;
              unexpectedExitCb = opts.onUnexpectedExit;
            },
          }),
      }));
      assert.equal(await c7.boot(), true);
      assert.equal(startCount, 1);
      assert.ok(unexpectedExitCb);
      unexpectedExitCb('Tailscale restarted after sleep');
      await waitFor(() => startCount >= 2 && unexpectedExitCb !== undefined);
      await waitFor(async () => (await c7.getStatus()).state === 'running');
      assert.equal(startCount, 2);
      await c7.dispose();
    } finally {
      await Promise.all(createdControllers.map((c) => c.dispose().catch(() => undefined)));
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

      // 3. Explicit stop() preserves httpsPort and autoStart=true on disk for future restarts.
      await c2.stop();
      const savedAfterStop = JSON.parse(readFileSync(settingsPath, 'utf8')) as Record<string, unknown>;
      assert.equal(savedAfterStop.httpsPort, 8444);
      assert.equal(savedAfterStop.autoStart, true);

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
