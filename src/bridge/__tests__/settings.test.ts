import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  DATA_FILES,
  DEFAULT_MODEL_ID,
  DEFAULT_PROJECT_MODE,
} from '../../shared/protocol.js';
import type { SessionBackend } from '../backends/types.js';
import { BridgeController } from '../index.js';
import {
  MAX_MODEL_ID_LENGTH,
  parseSettingsUpdate,
  SettingsValidationError,
  validateDefaultProjectMode,
  validateModelId,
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
      assert.equal(migratedStatus.defaultModel, DEFAULT_MODEL_ID);
      assert.equal(migratedStatus.defaultProjectMode, DEFAULT_PROJECT_MODE);

      // Update defaultModel and defaultProjectMode via setDefaultModel.
      const updated = await controller1.setDefaultModel({
        defaultModel: 'gemini-4-neon-xhigh',
        defaultProjectMode: 'none',
      });
      assert.equal(updated.readOnly, true);
      assert.equal(updated.defaultModel, 'gemini-4-neon-xhigh');
      assert.equal(updated.defaultProjectMode, 'none');

      // Verify atomic 0600 persistence on disk.
      assert.equal(statSync(settingsPath).mode & 0o777, 0o600);
      const saved = JSON.parse(readFileSync(settingsPath, 'utf8')) as Record<string, unknown>;
      assert.deepEqual(saved, {
        version: 1,
        readOnly: true,
        defaultModel: 'gemini-4-neon-xhigh',
        defaultProjectMode: 'none',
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
      assert.equal(s2.defaultModel, DEFAULT_MODEL_ID);
      assert.equal(s2.defaultProjectMode, DEFAULT_PROJECT_MODE);
      await controller2.dispose();
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
