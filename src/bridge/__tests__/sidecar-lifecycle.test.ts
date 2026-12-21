import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { DATA_FILES, DEFAULT_MODEL_ID, DEFAULT_PROJECT_MODE } from '../../shared/protocol.js';
import type { BridgeStatus, ControlBridgeInfo } from '../../shared/types.js';
import {
  ControlApiServer,
  probeControlPeer,
  type BridgeControlHandler,
} from '../control-api.js';
import { waitForPrimarySlot } from '../index.js';

function createStubHandler(version = '0.8.1'): BridgeControlHandler {
  const status: BridgeStatus = {
    state: 'stopped',
    version,
    pid: process.pid,
    startedAt: null,
    readOnly: false,
    autoStart: true,
    defaultModel: DEFAULT_MODEL_ID,
    defaultProjectMode: DEFAULT_PROJECT_MODE,
    transport: null,
    pairing: null,
    devices: [],
    activeWsCount: 0,
    backend: {
      id: 'stub',
      name: 'Stub',
      lsAddress: null,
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
    tailscaleAvailable: false,
    tailscaleDnsName: null,
    tailscaleError: null,
    loopbackAllowed: false,
    lastError: null,
    pluginUpdate: {
      channel: 'stable',
      autoCheck: true,
      autoInstall: false,
      state: 'idle',
      currentVersion: version,
      canInstall: false,
    },
  };

  return {
    version,
    async getStatus() {
      return status;
    },
    async start() {
      return status;
    },
    async stop() {
      return status;
    },
    async regenerateQr() {
      return status;
    },
    async setReadOnly() {
      return status;
    },
    async setAutoStart() {
      return status;
    },
    async setDefaultModel() {
      return status;
    },
    async revokeDevices() {
      return status;
    },
    listDevices() {
      return [];
    },
    async setUpdateSettings() {
      return status;
    },
    async checkPluginUpdate() {
      return status;
    },
    async installPluginUpdate() {
      return status;
    },
  };
}

describe('sidecar control handle ownership & single-instance standby', () => {
  it('probeControlPeer detects active peer, ignores own PID by default, and rejects stale/missing handles', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'agy-peer-probe-'));
    const server = new ControlApiServer({
      dataDir,
      handler: createStubHandler(),
      ownershipCheckIntervalMs: 0,
    });

    try {
      assert.deepEqual(await probeControlPeer(dataDir), { alive: false });

      const info = await server.start();
      // By default ignorePid === process.pid so a process does not block itself.
      assert.deepEqual(await probeControlPeer(dataDir), { alive: false });

      // Simulating a second sidecar process (ignorePid: -1) sees the live peer.
      const peer = await probeControlPeer(dataDir, { ignorePid: -1 });
      assert.equal(peer.alive, true);
      if (peer.alive) {
        assert.equal(peer.info.pid, info.pid);
        assert.equal(peer.info.port, info.port);
      }

      // Dead PID handle is treated as not alive.
      writeFileSync(
        join(dataDir, DATA_FILES.CONTROL_INFO),
        JSON.stringify({ ...info, pid: 999_999_991 }),
        { mode: 0o600 },
      );
      assert.deepEqual(await probeControlPeer(dataDir, { ignorePid: -1 }), { alive: false });
    } finally {
      await server.stop();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('ensureControlFileOwned reclaims missing, corrupt, or dead-PID handles without clobbering another live PID', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'agy-handle-own-'));
    const controlPath = join(dataDir, DATA_FILES.CONTROL_INFO);
    const server = new ControlApiServer({
      dataDir,
      handler: createStubHandler(),
      ownershipCheckIntervalMs: 0,
    });

    try {
      const info = await server.start();
      // Already owned by this server.
      assert.equal(server.ensureControlFileOwned(), false);

      // Reclaims when deleted.
      unlinkSync(controlPath);
      assert.equal(server.ensureControlFileOwned(), true);
      assert.equal((JSON.parse(readFileSync(controlPath, 'utf8')) as ControlBridgeInfo).pid, info.pid);

      // Reclaims when corrupted.
      writeFileSync(controlPath, '{broken-json', { mode: 0o600 });
      assert.equal(server.ensureControlFileOwned(), true);
      assert.equal((JSON.parse(readFileSync(controlPath, 'utf8')) as ControlBridgeInfo).token, info.token);

      // Reclaims when overwritten by a dead PID.
      writeFileSync(
        controlPath,
        JSON.stringify({
          pid: 999_999_992,
          port: 12345,
          token: 'stale-token',
          startedAt: new Date().toISOString(),
          version: '0.7.0',
        }),
        { mode: 0o600 },
      );
      assert.equal(server.ensureControlFileOwned(), true);
      assert.equal((JSON.parse(readFileSync(controlPath, 'utf8')) as ControlBridgeInfo).token, info.token);

      // Does NOT overwrite a handle owned by another live PID (parent process).
      const liveOtherPid = process.ppid > 0 && process.ppid !== process.pid ? process.ppid : 1;
      writeFileSync(
        controlPath,
        JSON.stringify({
          pid: liveOtherPid,
          port: 12346,
          token: 'other-live-token',
          startedAt: new Date().toISOString(),
          version: '0.8.1',
        }),
        { mode: 0o600 },
      );
      assert.equal(server.ensureControlFileOwned(), false);
      assert.equal(
        (JSON.parse(readFileSync(controlPath, 'utf8')) as ControlBridgeInfo).token,
        'other-live-token',
      );
    } finally {
      await server.stop();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('waitForPrimarySlot stays in passive standby while primary is alive, promotes when released, and aborts cleanly', async () => {
    const fakePeer: ControlBridgeInfo = {
      pid: 4242,
      port: 55000,
      token: 'tok',
      startedAt: '2026-12-21T00:00:00.000Z',
      version: '0.8.1',
    };

    let probes = 0;
    let standbyAnnouncements = 0;
    const promoted = await waitForPrimarySlot('/tmp/unused', {
      pollIntervalMs: 15,
      probeFn: async () => {
        probes += 1;
        return probes <= 2 ? { alive: true, info: fakePeer } : { alive: false };
      },
      onStandby: (peer) => {
        standbyAnnouncements += 1;
        assert.equal(peer.pid, fakePeer.pid);
      },
    });
    assert.equal(promoted, true);
    assert.equal(probes, 3);
    assert.equal(standbyAnnouncements, 1);

    const abortController = new AbortController();
    const waitPromise = waitForPrimarySlot('/tmp/unused', {
      pollIntervalMs: 5_000,
      signal: abortController.signal,
      probeFn: async () => ({ alive: true, info: fakePeer }),
      onStandby: () => {
        abortController.abort();
      },
    });
    assert.equal(await waitPromise, false);
  });
});
