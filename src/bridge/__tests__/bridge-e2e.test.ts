import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer as createHttpServer, request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import { WebSocket } from 'ws';
import {
  CONTROL_AUTH_HEADER,
  CONTROL_ROUTES,
  CSRF_HEADER_NAME,
  DATA_FILES,
  DEFAULT_MODEL_ID,
  DEFAULT_PROJECT_MODE,
  ENV_ALLOW_LOOPBACK,
  MOBILE_MESSAGE_TITLE,
  MOBILE_ROUTES,
  mobileRouteHelpers,
  SECURITY,
  SESSION_COOKIE_NAME,
  UPLOAD_IMAGE_FILENAME_RE,
  WS_CLOSE_CODES,
  WS_PATH,
} from '../../shared/protocol.js';
import type {
  BridgeStatus,
  CancelTurnResponse,
  ControlApiResponse,
  ConversationQueueState,
  ConversationSummary,
  CreateConversationRequest,
  MobileApiResponse,
  MobileSettingsResponse,
  PairExchangeResponse,
  QueuedMessage,
  SessionMeResponse,
  TranscriptEntry,
  TranscriptPageResponse,
  UploadedImageInfo,
  WsServerEvent,
} from '../../shared/types.js';
import type {
  ListConversationsOptions,
  SessionBackend,
  TranscriptSubscriptionListener,
  TranscriptUpdateEvent,
} from '../backends/types.js';
import { createDesktopSyncBackend } from '../backends/desktop-sync.js';
import { ControlApiServer } from '../control-api.js';
import {
  mapBackendError,
  normalizeHostForComparison,
  normalizeOriginForComparison,
} from '../http-server.js';
import { BridgeController } from '../index.js';

interface RawHttpResult {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
  bodyBuffer: Buffer;
}

function rawHttp(options: {
  port: number;
  method?: string;
  path: string;
  headers?: Record<string, string>;
  body?: string | Buffer;
}): Promise<RawHttpResult> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port: options.port,
        method: options.method ?? 'GET',
        path: options.path,
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          if (settled) return;
          settled = true;
          const bodyBuffer = Buffer.concat(chunks);
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: bodyBuffer.toString('utf8'),
            bodyBuffer,
          });
        });
      },
    );
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

function createMockBackend() {
  const sentMessages: Array<{ conversationId: string; content: string; title?: string }> = [];
  const createdConversations: CreateConversationRequest[] = [];
  const listConversationsCalls: ListConversationsOptions[] = [];
  const listeners = new Map<string, Set<TranscriptSubscriptionListener>>();

  const sampleConv: ConversationSummary = {
    id: 'conv-1',
    projectId: 'proj-1',
    projectName: 'Demo Project',
    title: 'Smoke Test Chat',
    summary: 'Testing mobile sync',
    runState: 'RUN_STATE_IDLE',
    createTime: '2026-12-03T00:00:00Z',
    updateTime: '2026-12-03T00:01:00Z',
    archived: false,
    pinned: true,
    starred: false,
    tags: [],
  };

  const backend: SessionBackend = {
    id: 'mock-desktop-sync',
    name: 'Mock Desktop Sync',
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
      return [
        {
          id: 'proj-1',
          name: 'Demo Project',
          folders: [{ uri: 'file:///tmp/demo', path: '/tmp/demo', isGit: true }],
        },
      ];
    },
    async listConversations(options) {
      listConversationsCalls.push(options ?? {});
      return { conversations: [sampleConv] };
    },
    async getConversation(id) {
      return id === 'conv-1' ? sampleConv : null;
    },
    async getTranscript(id) {
      const entry: TranscriptEntry = {
        stepIndex: 0,
        type: 'USER_INPUT',
        source: 'USER_EXPLICIT',
        role: 'user',
        status: 'DONE',
        createdAt: '2026-12-03T00:00:00Z',
        content: 'Hello desktop',
      };
      return {
        conversationId: id,
        entries: [entry],
        runState: sampleConv.runState,
        totalCount: 1,
        hasMore: false,
      };
    },
    subscribeTranscript(conversationId, listener) {
      let set = listeners.get(conversationId);
      if (!set) {
        set = new Set();
        listeners.set(conversationId, set);
      }
      set.add(listener);
      return () => {
        set?.delete(listener);
      };
    },
    async createConversation(req) {
      createdConversations.push(req);
      return {
        ...sampleConv,
        id: `conv-created-${createdConversations.length}`,
        title: req.title ?? 'New Mobile Chat',
        summary: req.prompt,
      };
    },
    async sendMessage(conversationId, content, options) {
      sentMessages.push({ conversationId, content, title: options?.title });
      return {
        conversationId,
        delivered: true,
        sentAt: new Date().toISOString(),
      };
    },
    async listArtifacts() {
      return [
        {
          name: 'plan.md',
          relativePath: 'plan.md',
          sizeBytes: 12,
          updatedAt: '2026-12-03T00:00:00Z',
          mimeType: 'text/markdown',
          isMarkdown: true,
          isImage: false,
        },
      ];
    },
    async readArtifact(_id, relPath) {
      if (relPath.includes('..')) {
        const err = new Error('Path traversal denied');
        throw err;
      }
      return {
        artifact: {
          name: 'plan.md',
          relativePath: relPath,
          sizeBytes: 12,
          updatedAt: '2026-12-03T00:00:00Z',
          mimeType: 'text/markdown',
          isMarkdown: true,
          isImage: false,
        },
        content: '# Test Plan\n',
        encoding: 'utf8',
      };
    },
    async readMedia() {
      const err = new Error('Media file not found') as Error & { code: string };
      err.code = 'NOT_FOUND';
      throw err;
    },
    async getGitDiff(projectId) {
      if (projectId === 'outside-of-project') {
        throw new Error('Project not found: outside-of-project');
      }
      return {
        projectId,
        projectName: 'Demo Project',
        generatedAt: new Date().toISOString(),
        folders: [
          {
            folderPath: '/tmp/demo',
            branch: 'main',
            headCommit: 'abc1234',
            clean: false,
            files: [
              {
                path: 'README.md',
                status: 'M',
                staged: false,
                unstaged: true,
                untracked: false,
              },
            ],
            diff: '+hello\n',
            truncated: false,
          },
        ],
      };
    },
  };

  function emitTranscript(event: TranscriptUpdateEvent) {
    const set = listeners.get(event.conversationId);
    if (!set) return;
    for (const listener of set) {
      listener(event);
    }
  }

  return { backend, sentMessages, createdConversations, listConversationsCalls, emitTranscript };
}

function nextWsMessage(ws: WebSocket): Promise<WsServerEvent> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for WS message')), 4000);
    ws.once('message', (data) => {
      clearTimeout(timer);
      resolve(JSON.parse(data.toString('utf8')) as WsServerEvent);
    });
  });
}

describe('bridge end-to-end: Control API + Mobile HTTP/WS security + pairing + live push + revoke', () => {
  it('enforces Host/Origin/CSRF/ReadOnly and completes full pair -> API -> WS -> revoke -> stop lifecycle', async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'agy-mobile-e2e-'));
    const dataDir = join(tmpRoot, 'data');
    const mobileUiDir = join(tmpRoot, 'mobile-ui');
    mkdirSync(join(mobileUiDir, 'assets'), { recursive: true });
    writeFileSync(join(mobileUiDir, 'index.html'), '<!doctype html><html><body>PWA</body></html>');
    writeFileSync(join(mobileUiDir, 'assets', 'app.js'), 'console.log("ok");');

    const { backend, sentMessages, createdConversations, listConversationsCalls, emitTranscript } =
      createMockBackend();
    const controller = new BridgeController({
      dataDir,
      backend,
      mobileUiDir,
      env: { ...process.env, [ENV_ALLOW_LOOPBACK]: '1' },
      detectTailscaleFn: async () => ({
        available: true,
        binaryPath: '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
        dnsName: 'test-mac.tail.ts.net',
        nodeName: 'test-mac',
        tailscaleIp: '100.64.0.10',
        certDomains: ['test-mac.tail.ts.net'],
        error: null,
      }),
    });
    const controlApi = new ControlApiServer({ dataDir, handler: controller });

    try {
      const controlInfo = await controlApi.start();
      const controlFile = join(dataDir, DATA_FILES.CONTROL_INFO);
      assert.equal(existsSync(controlFile), true);
      assert.equal(statSync(controlFile).mode & 0o777, 0o600);

      // Control API rejects missing token (401) and bad Host (421).
      const unauthControl = await rawHttp({
        port: controlInfo.port,
        path: CONTROL_ROUTES.STATUS,
      });
      assert.equal(unauthControl.status, 401);

      const badHostControl = await rawHttp({
        port: controlInfo.port,
        path: CONTROL_ROUTES.STATUS,
        headers: {
          Host: 'evil.example.com',
          [CONTROL_AUTH_HEADER]: controlInfo.token,
        },
      });
      assert.equal(badHostControl.status, 421);

      // Boots in STOPPED state.
      const statusBefore = await rawHttp({
        port: controlInfo.port,
        path: CONTROL_ROUTES.STATUS,
        headers: { [CONTROL_AUTH_HEADER]: controlInfo.token },
      });
      assert.equal(statusBefore.status, 200);
      const statusBeforeJson = JSON.parse(statusBefore.body) as ControlApiResponse<BridgeStatus>;
      assert.equal(statusBeforeJson.ok, true);
      if (!statusBeforeJson.ok) return;
      assert.equal(statusBeforeJson.data.state, 'stopped');
      assert.equal(statusBeforeJson.data.pairing, null);
      assert.equal(statusBeforeJson.data.defaultModel, DEFAULT_MODEL_ID);
      assert.equal(statusBeforeJson.data.defaultProjectMode, DEFAULT_PROJECT_MODE);
      assert.equal(statusBeforeJson.data.pluginUpdate.channel, 'stable');
      assert.equal(statusBeforeJson.data.pluginUpdate.autoCheck, true);
      assert.equal(statusBeforeJson.data.pluginUpdate.autoInstall, false);
      assert.equal(statusBeforeJson.data.pluginUpdate.state, 'idle');

      // Start bridge in loopback test mode via Control API.
      const startRes = await rawHttp({
        port: controlInfo.port,
        method: 'POST',
        path: CONTROL_ROUTES.START,
        headers: {
          [CONTROL_AUTH_HEADER]: controlInfo.token,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ mode: 'loopback' }),
      });
      assert.equal(startRes.status, 200);
      const startJson = JSON.parse(startRes.body) as ControlApiResponse<BridgeStatus>;
      assert.equal(startJson.ok, true);
      if (!startJson.ok) return;
      assert.equal(startJson.data.state, 'running');
      assert.ok(startJson.data.transport);
      assert.ok(startJson.data.pairing);

      const { localPort, host, origin, wsUrl } = startJson.data.transport;
      const pairUrl = startJson.data.pairing.pairUrl;
      const pairCode = pairUrl.split('#c=')[1] ?? '';
      assert.ok(pairCode.length >= 40);

      // Mobile HTTP security checks: Host 421, Origin 403, minimal /health, CSP headers.
      const badHost = await rawHttp({
        port: localPort,
        path: MOBILE_ROUTES.HEALTH,
        headers: { Host: 'rebind.attacker.test' },
      });
      assert.equal(badHost.status, 421);

      const healthRes = await rawHttp({
        port: localPort,
        path: MOBILE_ROUTES.HEALTH,
        headers: { Host: host },
      });
      assert.equal(healthRes.status, 200);
      assert.deepEqual(JSON.parse(healthRes.body), { ok: true });
      assert.equal(healthRes.headers['referrer-policy'], 'no-referrer');
      assert.equal(healthRes.headers['x-content-type-options'], 'nosniff');
      assert.equal(healthRes.headers['cache-control'], 'no-store');
      assert.match(String(healthRes.headers['content-security-policy']), new RegExp(wsUrl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
      assert.equal(healthRes.headers['access-control-allow-origin'], undefined);

      // Static PWA serving & path traversal check.
      const pairPageRes = await rawHttp({
        port: localPort,
        path: MOBILE_ROUTES.PAIR_PAGE,
        headers: { Host: host },
      });
      assert.equal(pairPageRes.status, 200);
      assert.match(pairPageRes.body, /PWA/);
      assert.equal(pairPageRes.headers['cache-control'], 'no-store');

      const assetRes = await rawHttp({
        port: localPort,
        path: '/assets/app.js',
        headers: { Host: host },
      });
      assert.equal(assetRes.status, 200);
      assert.ok(assetRes.headers.etag);

      const traversalRes = await rawHttp({
        port: localPort,
        path: '/%2e%2e/%2e%2e/etc/passwd',
        headers: { Host: host },
      });
      assert.equal(traversalRes.status, 403);

      // POST /api/pair/exchange without Origin -> 403.
      const badOriginPair = await rawHttp({
        port: localPort,
        method: 'POST',
        path: MOBILE_ROUTES.PAIR_EXCHANGE,
        headers: {
          Host: host,
          Origin: 'https://evil.example',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ code: pairCode }),
      });
      assert.equal(badOriginPair.status, 403);

      // Unauthenticated GET /api/session/me -> 401.
      const unauthMe = await rawHttp({
        port: localPort,
        path: MOBILE_ROUTES.SESSION_ME,
        headers: { Host: host },
      });
      assert.equal(unauthMe.status, 401);

      // Genuine pairing redemption.
      const pairRes = await rawHttp({
        port: localPort,
        method: 'POST',
        path: MOBILE_ROUTES.PAIR_EXCHANGE,
        headers: {
          Host: host,
          Origin: origin,
          'Content-Type': 'application/json',
          'User-Agent': 'iPhone Safari Test',
          'Tailscale-User-Login': 'alice@github',
        },
        body: JSON.stringify({ code: pairCode, deviceName: 'Test Phone' }),
      });
      assert.equal(pairRes.status, 200);
      const setCookieRaw = pairRes.headers['set-cookie'];
      const setCookie = Array.isArray(setCookieRaw) ? setCookieRaw[0] ?? '' : setCookieRaw ?? '';
      assert.ok(setCookie.startsWith(`${SESSION_COOKIE_NAME}=`));
      assert.ok(setCookie.includes('HttpOnly'));
      assert.ok(setCookie.includes('SameSite=Strict'));
      const cookiePair = setCookie.split(';')[0] ?? '';

      const pairJson = JSON.parse(pairRes.body) as MobileApiResponse<PairExchangeResponse>;
      assert.equal(pairJson.ok, true);
      if (!pairJson.ok) return;
      const { csrfToken, device } = pairJson.data;
      assert.equal(device.tailscaleUser, 'alice@github');
      assert.equal(pairJson.data.defaultModel, DEFAULT_MODEL_ID);
      assert.equal(pairJson.data.defaultProjectMode, DEFAULT_PROJECT_MODE);

      // Single-use burn verified over HTTP.
      const replayRes = await rawHttp({
        port: localPort,
        method: 'POST',
        path: MOBILE_ROUTES.PAIR_EXCHANGE,
        headers: {
          Host: host,
          Origin: origin,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ code: pairCode }),
      });
      assert.equal(replayRes.status, 401);

      // Authenticated read endpoints.
      for (const apiPath of [
        MOBILE_ROUTES.SESSION_ME,
        MOBILE_ROUTES.PROJECTS,
        MOBILE_ROUTES.CONVERSATIONS,
        '/api/conversations/conv-1',
        '/api/conversations/conv-1/transcript',
        '/api/conversations/conv-1/artifacts',
        '/api/conversations/conv-1/artifacts/content?path=plan.md',
        '/api/projects/proj-1/git-diff',
      ]) {
        const res = await rawHttp({
          port: localPort,
          path: apiPath,
          headers: { Host: host, Cookie: cookiePair },
        });
        assert.equal(res.status, 200, `Expected 200 for ${apiPath}, got ${res.status}: ${res.body}`);
      }

      // Error classification over HTTP: "Project not found: outside-of-project" -> 404, path traversal -> 403.
      const missingProjRes = await rawHttp({
        port: localPort,
        path: '/api/projects/outside-of-project/git-diff',
        headers: { Host: host, Cookie: cookiePair },
      });
      assert.equal(missingProjRes.status, 404);
      assert.equal(JSON.parse(missingProjRes.body).code, 'NOT_FOUND');

      const artifactTraversalRes = await rawHttp({
        port: localPort,
        path: '/api/conversations/conv-1/artifacts/content?path=..%2Fsecret.txt',
        headers: { Host: host, Cookie: cookiePair },
      });
      assert.equal(artifactTraversalRes.status, 403);
      assert.equal(JSON.parse(artifactTraversalRes.body).code, 'FORBIDDEN');

      // Query forwarding & clamping on GET /api/conversations
      listConversationsCalls.length = 0;
      const filteredListRes = await rawHttp({
        port: localPort,
        path: '/api/conversations?projectId=%20proj-1%20&pageSize=250&pageToken=tok-9&includeArchived=true',
        headers: { Host: host, Cookie: cookiePair },
      });
      assert.equal(filteredListRes.status, 200);
      assert.deepEqual(listConversationsCalls[0], {
        projectId: 'proj-1',
        pageSize: 100,
        pageToken: 'tok-9',
        includeArchived: true,
      });

      listConversationsCalls.length = 0;
      const defaultListRes = await rawHttp({
        port: localPort,
        path: '/api/conversations?projectId=%20%20',
        headers: { Host: host, Cookie: cookiePair },
      });
      assert.equal(defaultListRes.status, 200);
      assert.deepEqual(listConversationsCalls[0], {
        projectId: undefined,
        pageSize: 50,
        pageToken: undefined,
        includeArchived: false,
      });

      // Mutating route WITHOUT CSRF header -> 403 INVALID_CSRF.
      const noCsrf = await rawHttp({
        port: localPort,
        method: 'POST',
        path: '/api/conversations/conv-1/messages',
        headers: {
          Host: host,
          Origin: origin,
          Cookie: cookiePair,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ content: 'No CSRF' }),
      });
      assert.equal(noCsrf.status, 403);
      assert.equal(JSON.parse(noCsrf.body).code, 'INVALID_CSRF');

      // Mutating route WITH CSRF header -> 200 and forwards MOBILE_MESSAGE_TITLE.
      const okSend = await rawHttp({
        port: localPort,
        method: 'POST',
        path: '/api/conversations/conv-1/messages',
        headers: {
          Host: host,
          Origin: origin,
          Cookie: cookiePair,
          [CSRF_HEADER_NAME]: csrfToken,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ content: 'Ping from phone' }),
      });
      assert.equal(okSend.status, 200);
      assert.equal(sentMessages.length, 1);
      assert.equal(sentMessages[0]?.content, 'Ping from phone');
      assert.equal(sentMessages[0]?.title, MOBILE_MESSAGE_TITLE);

      // WS rejects bad Origin (403) and missing cookie (401).
      await assert.rejects(
        () =>
          new Promise<void>((resolve, reject) => {
            const wsBad = new WebSocket(`ws://${host}${WS_PATH}`, {
              headers: { Origin: 'https://evil.example', Cookie: cookiePair },
            });
            wsBad.on('open', () => resolve());
            wsBad.on('unexpected-response', (_req, res) => {
              reject(new Error(`HTTP ${res.statusCode}`));
            });
          }),
        /HTTP 403/,
      );

      await assert.rejects(
        () =>
          new Promise<void>((resolve, reject) => {
            const wsNoAuth = new WebSocket(`ws://${host}${WS_PATH}`, {
              headers: { Origin: origin },
            });
            wsNoAuth.on('open', () => resolve());
            wsNoAuth.on('unexpected-response', (_req, res) => {
              reject(new Error(`HTTP ${res.statusCode}`));
            });
          }),
        /HTTP 401/,
      );

      // Connect legitimate WS -> hello -> ping/pong -> subscribe -> live push -> readOnly broadcast -> revoke 4002.
      const ws = new WebSocket(`ws://${host}${WS_PATH}`, {
        headers: { Origin: origin, Cookie: cookiePair },
      });
      const helloPromise = nextWsMessage(ws);
      await new Promise<void>((resolve, reject) => {
        ws.once('open', () => resolve());
        ws.once('error', reject);
      });
      const hello = await helloPromise;
      assert.equal(hello.type, 'hello');
      if (hello.type === 'hello') {
        assert.equal(hello.deviceId, device.deviceId);
        assert.equal(hello.readOnly, false);
        assert.equal(hello.defaultModel, DEFAULT_MODEL_ID);
        assert.equal(hello.defaultProjectMode, DEFAULT_PROJECT_MODE);
      }

      const pongPromise = nextWsMessage(ws);
      ws.send(JSON.stringify({ type: 'ping', ts: 12345 }));
      const pong = await pongPromise;
      assert.deepEqual(pong, { type: 'pong', ts: 12345 });

      ws.send(JSON.stringify({ type: 'subscribe', conversationId: 'conv-1', afterStepIndex: 0 }));
      await new Promise((r) => setTimeout(r, 30));

      const entriesPromise = nextWsMessage(ws);
      emitTranscript({
        conversationId: 'conv-1',
        runState: 'RUN_STATE_RUNNING',
        entries: [
          {
            stepIndex: 1,
            type: 'PLANNER_RESPONSE',
            source: 'MODEL',
            role: 'assistant',
            status: 'DONE',
            createdAt: new Date().toISOString(),
            content: 'Live reply from desktop!',
          },
        ],
      });
      const entriesEvent = await entriesPromise;
      assert.equal(entriesEvent.type, 'transcript_entries');
      if (entriesEvent.type === 'transcript_entries') {
        assert.equal(entriesEvent.entries[0]?.content, 'Live reply from desktop!');
      }

      // PATCH /api/settings without CSRF -> 403 INVALID_CSRF.
      const settingsNoCsrf = await rawHttp({
        port: localPort,
        method: 'PATCH',
        path: MOBILE_ROUTES.SETTINGS,
        headers: {
          Host: host,
          Origin: origin,
          Cookie: cookiePair,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ defaultModel: 'flash' }),
      });
      assert.equal(settingsNoCsrf.status, 403);
      assert.equal(JSON.parse(settingsNoCsrf.body).code, 'INVALID_CSRF');

      // PATCH /api/settings with invalid model ID -> 400 INVALID_REQUEST.
      const settingsBadModel = await rawHttp({
        port: localPort,
        method: 'PATCH',
        path: MOBILE_ROUTES.SETTINGS,
        headers: {
          Host: host,
          Origin: origin,
          Cookie: cookiePair,
          [CSRF_HEADER_NAME]: csrfToken,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ defaultModel: 'invalid model/id!' }),
      });
      assert.equal(settingsBadModel.status, 400);
      assert.equal(JSON.parse(settingsBadModel.body).code, 'INVALID_REQUEST');

      // PATCH /api/settings valid update -> 200, persists, broadcasts bridge_settings over WS.
      const mobileSettingsWsPromise = nextWsMessage(ws);
      const patchSettingsRes = await rawHttp({
        port: localPort,
        method: 'PATCH',
        path: MOBILE_ROUTES.SETTINGS,
        headers: {
          Host: host,
          Origin: origin,
          Cookie: cookiePair,
          [CSRF_HEADER_NAME]: csrfToken,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ defaultModel: 'flash', defaultProjectMode: 'none' }),
      });
      assert.equal(patchSettingsRes.status, 200);
      const patchSettingsJson = JSON.parse(
        patchSettingsRes.body,
      ) as MobileApiResponse<MobileSettingsResponse>;
      assert.deepEqual(patchSettingsJson, {
        ok: true,
        data: {
          readOnly: false,
          defaultModel: 'flash',
          defaultProjectMode: 'none',
        },
      });
      const mobileSettingsWs = await mobileSettingsWsPromise;
      assert.deepEqual(mobileSettingsWs, {
        type: 'bridge_settings',
        readOnly: false,
        defaultModel: 'flash',
        defaultProjectMode: 'none',
      });

      // GET /api/session/me reflects updated defaultModel & defaultProjectMode AND refreshes Set-Cookie.
      const meAfterSettings = await rawHttp({
        port: localPort,
        path: MOBILE_ROUTES.SESSION_ME,
        headers: { Host: host, Cookie: cookiePair },
      });
      assert.equal(meAfterSettings.status, 200);
      const refreshedCookieRaw = meAfterSettings.headers['set-cookie'];
      const refreshedCookie = Array.isArray(refreshedCookieRaw)
        ? refreshedCookieRaw[0] ?? ''
        : refreshedCookieRaw ?? '';
      assert.ok(refreshedCookie.startsWith(`${SESSION_COOKIE_NAME}=`));
      assert.ok(refreshedCookie.includes(`Max-Age=${90 * 24 * 60 * 60}`));
      const meAfterSettingsJson = JSON.parse(
        meAfterSettings.body,
      ) as MobileApiResponse<SessionMeResponse>;
      assert.equal(meAfterSettingsJson.ok, true);
      if (meAfterSettingsJson.ok) {
        assert.equal(meAfterSettingsJson.data.defaultModel, 'flash');
        assert.equal(meAfterSettingsJson.data.defaultProjectMode, 'none');
      }

      // Control API SET_AUTO_START validates input and persists boolean toggle.
      const badAutoStart = await rawHttp({
        port: controlInfo.port,
        method: 'POST',
        path: CONTROL_ROUTES.SET_AUTO_START,
        headers: {
          [CONTROL_AUTH_HEADER]: controlInfo.token,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ autoStart: 'yes' }),
      });
      assert.equal(badAutoStart.status, 400);
      assert.equal(JSON.parse(badAutoStart.body).code, 'INVALID_ARGUMENT');

      const setAutoStartTrue = await rawHttp({
        port: controlInfo.port,
        method: 'POST',
        path: CONTROL_ROUTES.SET_AUTO_START,
        headers: {
          [CONTROL_AUTH_HEADER]: controlInfo.token,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ autoStart: true }),
      });
      assert.equal(setAutoStartTrue.status, 200);
      const autoStartJson = JSON.parse(setAutoStartTrue.body) as ControlApiResponse<BridgeStatus>;
      assert.equal(autoStartJson.ok, true);
      if (autoStartJson.ok) {
        assert.equal(autoStartJson.data.autoStart, true);
      }

      // Control API SET_DEFAULT_MODEL -> updates settings, broadcasts bridge_settings, returns BridgeStatus.
      const controlSettingsWsPromise = nextWsMessage(ws);
      const controlSetModelRes = await rawHttp({
        port: controlInfo.port,
        method: 'POST',
        path: CONTROL_ROUTES.SET_DEFAULT_MODEL,
        headers: {
          [CONTROL_AUTH_HEADER]: controlInfo.token,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ defaultModel: 'claude-sonnet-5-5-high' }),
      });
      assert.equal(controlSetModelRes.status, 200);
      const controlSetModelJson = JSON.parse(
        controlSetModelRes.body,
      ) as ControlApiResponse<BridgeStatus>;
      assert.equal(controlSetModelJson.ok, true);
      if (controlSetModelJson.ok) {
        assert.equal(controlSetModelJson.data.defaultModel, 'claude-sonnet-5-5-high');
        assert.equal(controlSetModelJson.data.defaultProjectMode, 'none');
      }
      const controlSettingsWs = await controlSettingsWsPromise;
      assert.deepEqual(controlSettingsWs, {
        type: 'bridge_settings',
        readOnly: false,
        defaultModel: 'claude-sonnet-5-5-high',
        defaultProjectMode: 'none',
      });

      // Control API SET_DEFAULT_MODEL rejects invalid model ID with 400 INVALID_REQUEST.
      const controlBadModelRes = await rawHttp({
        port: controlInfo.port,
        method: 'POST',
        path: CONTROL_ROUTES.SET_DEFAULT_MODEL,
        headers: {
          [CONTROL_AUTH_HEADER]: controlInfo.token,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ defaultModel: '   ' }),
      });
      assert.equal(controlBadModelRes.status, 400);
      assert.equal(JSON.parse(controlBadModelRes.body).code, 'INVALID_REQUEST');

      // POST /api/conversations with omitted or whitespace model automatically uses persisted defaultModel.
      const createOmittedRes = await rawHttp({
        port: localPort,
        method: 'POST',
        path: MOBILE_ROUTES.CONVERSATIONS,
        headers: {
          Host: host,
          Origin: origin,
          Cookie: cookiePair,
          [CSRF_HEADER_NAME]: csrfToken,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ prompt: 'Use default model' }),
      });
      assert.equal(createOmittedRes.status, 201);
      assert.equal(createdConversations[0]?.model, 'claude-sonnet-5-5-high');

      const createBlankModelRes = await rawHttp({
        port: localPort,
        method: 'POST',
        path: MOBILE_ROUTES.CONVERSATIONS,
        headers: {
          Host: host,
          Origin: origin,
          Cookie: cookiePair,
          [CSRF_HEADER_NAME]: csrfToken,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ prompt: 'Whitespace model fallback', model: '   ' }),
      });
      assert.equal(createBlankModelRes.status, 201);
      assert.equal(createdConversations[1]?.model, 'claude-sonnet-5-5-high');

      const createExplicitModelRes = await rawHttp({
        port: localPort,
        method: 'POST',
        path: MOBILE_ROUTES.CONVERSATIONS,
        headers: {
          Host: host,
          Origin: origin,
          Cookie: cookiePair,
          [CSRF_HEADER_NAME]: csrfToken,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ prompt: 'Explicit model', model: 'flash_lite' }),
      });
      assert.equal(createExplicitModelRes.status, 201);
      assert.equal(createdConversations[2]?.model, 'flash_lite');

      // Toggle read-only via Control API -> WS broadcasts bridge_settings & mutating routes return 403 READ_ONLY.
      const roEventPromise = nextWsMessage(ws);
      const roRes = await rawHttp({
        port: controlInfo.port,
        method: 'POST',
        path: CONTROL_ROUTES.SET_READ_ONLY,
        headers: {
          [CONTROL_AUTH_HEADER]: controlInfo.token,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ readOnly: true }),
      });
      assert.equal(roRes.status, 200);
      const roEvent = await roEventPromise;
      assert.deepEqual(roEvent, {
        type: 'bridge_settings',
        readOnly: true,
        defaultModel: 'claude-sonnet-5-5-high',
        defaultProjectMode: 'none',
      });

      for (const reqSpec of [
        { method: 'PATCH', path: MOBILE_ROUTES.SETTINGS, body: { defaultModel: 'pro' } },
        { method: 'POST', path: MOBILE_ROUTES.CONVERSATIONS, body: { prompt: 'blocked' } },
        { method: 'PATCH', path: '/api/conversations/conv-1', body: { title: 'blocked' } },
        { method: 'POST', path: '/api/conversations/conv-1/messages', body: { content: 'blocked' } },
      ]) {
        const blockedRes = await rawHttp({
          port: localPort,
          method: reqSpec.method,
          path: reqSpec.path,
          headers: {
            Host: host,
            Origin: origin,
            Cookie: cookiePair,
            [CSRF_HEADER_NAME]: csrfToken,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(reqSpec.body),
        });
        assert.equal(blockedRes.status, 403);
        assert.equal(JSON.parse(blockedRes.body).code, 'READ_ONLY');
      }

      // Revoke device via Control API -> WS receives revoked + closes with 4002.
      const revokedMsgPromise = nextWsMessage(ws);
      const closeCodePromise = new Promise<number>((resolve) => {
        ws.once('close', (code) => resolve(code));
      });
      const revokeRes = await rawHttp({
        port: controlInfo.port,
        method: 'POST',
        path: CONTROL_ROUTES.REVOKE_DEVICE,
        headers: {
          [CONTROL_AUTH_HEADER]: controlInfo.token,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ deviceId: device.deviceId }),
      });
      assert.equal(revokeRes.status, 200);

      const revokedMsg = await revokedMsgPromise;
      assert.equal(revokedMsg.type, 'revoked');
      const closeCode = await closeCodePromise;
      assert.equal(closeCode, WS_CLOSE_CODES.REVOKED);

      // Revoked cookie immediately rejected with 401.
      const afterRevokeMe = await rawHttp({
        port: localPort,
        path: MOBILE_ROUTES.SESSION_ME,
        headers: { Host: host, Cookie: cookiePair },
      });
      assert.equal(afterRevokeMe.status, 401);

      // Stop bridge cleanly via Control API.
      const stopRes = await rawHttp({
        port: controlInfo.port,
        method: 'POST',
        path: CONTROL_ROUTES.STOP,
        headers: {
          [CONTROL_AUTH_HEADER]: controlInfo.token,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({}),
      });
      assert.equal(stopRes.status, 200);
      const stopJson = JSON.parse(stopRes.body) as ControlApiResponse<BridgeStatus>;
      assert.equal(stopJson.ok, true);
      if (stopJson.ok) {
        assert.equal(stopJson.data.state, 'stopped');
        assert.equal(stopJson.data.pairing, null);
      }

      // Verify audit log recorded events (including sanitized auth_rejected) without leaking secrets.
      const auditContent = readFileSync(join(dataDir, DATA_FILES.AUDIT_LOG), 'utf8');
      assert.ok(auditContent.includes('bridge_started'));
      assert.ok(auditContent.includes('pair_succeeded'));
      assert.ok(auditContent.includes('bridge_settings_changed'));
      assert.ok(auditContent.includes('auto_start_changed'));
      assert.ok(auditContent.includes('auth_rejected'));
      assert.ok(auditContent.includes('"reason":"invalid_host"'));
      assert.ok(auditContent.includes('"reason":"invalid_origin"'));
      assert.ok(auditContent.includes('"reason":"invalid_csrf"'));
      assert.ok(auditContent.includes('"reason":"unauthorized"'));
      assert.ok(auditContent.includes('device_revoked'));
      assert.ok(auditContent.includes('bridge_stopped'));
      assert.equal(auditContent.includes(pairCode), false);
      assert.equal(auditContent.includes(csrfToken), false);
      assert.equal(auditContent.includes(cookiePair.split('=')[1] ?? 'NEVER'), false);
    } finally {
      await controller.dispose();
      await controlApi.stop();
      assert.equal(existsSync(join(dataDir, DATA_FILES.CONTROL_INFO)), false);
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('maps "Project not found: outside-of-project" to 404 while keeping path traversal errors at 403', () => {
    const notFound = mapBackendError(new Error('Project not found: outside-of-project'));
    assert.equal(notFound.status, 404);
    assert.equal(notFound.code, 'NOT_FOUND');

    for (const msg of [
      'Path traversal denied',
      'Artifact path escapes conversation directory',
      'Artifact symlink escapes conversation directory',
      'Absolute artifact paths are not allowed',
      'Disallowed path segment in artifact path: ".system_generated"',
      'Resolved path is outside allowed directory',
      'Target lies outside brain dir',
    ]) {
      const forbidden = mapBackendError(new Error(msg));
      assert.equal(forbidden.status, 403, `Expected 403 for "${msg}"`);
      assert.equal(forbidden.code, 'FORBIDDEN');
    }
  });

  it('normalizes default :443 / :80 ports on Host & Origin comparisons while blocking injected paths', () => {
    assert.equal(
      normalizeHostForComparison('host.tail.ts.net:443', true),
      normalizeHostForComparison('host.tail.ts.net', true),
    );
    assert.equal(
      normalizeHostForComparison('host.tail.ts.net:8443', true),
      'host.tail.ts.net:8443',
    );
    assert.equal(
      normalizeOriginForComparison('https://host.tail.ts.net:443'),
      'https://host.tail.ts.net',
    );
    assert.equal(
      normalizeOriginForComparison('https://host.tail.ts.net:8443'),
      'https://host.tail.ts.net:8443',
    );
    assert.equal(normalizeOriginForComparison('https://host.tail.ts.net:443/evil'), null);
    assert.equal(normalizeOriginForComparison('null'), null);
  });

  it('streams local images via GET /api/conversations/:id/media and forwards projectId filtering end-to-end with DesktopSyncBackend', async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'agy-media-e2e-'));
    const dataDir = join(tmpRoot, 'data');
    const mobileUiDir = join(tmpRoot, 'mobile-ui');
    const appDataDir = join(tmpRoot, 'antigravity');
    const configDir = join(tmpRoot, 'config');
    const projectDir = join(tmpRoot, 'workspace-proj');
    const otherProjDir = join(tmpRoot, 'other-proj');
    const convId = 'conv-media-001';
    const subagentConvId = 'conv-subagent-002';
    const projId = 'proj-alpha-001';
    const otherProjId = 'proj-beta-002';
    const lsCsrf = 'ls-csrf-secret';

    mkdirSync(mobileUiDir, { recursive: true });
    writeFileSync(join(mobileUiDir, 'index.html'), '<!doctype html><html><body>PWA</body></html>');
    mkdirSync(join(configDir, 'projects'), { recursive: true });
    mkdirSync(join(appDataDir, 'brain', convId, 'scratch'), { recursive: true });
    mkdirSync(join(appDataDir, 'brain', convId, '.user_uploaded'), { recursive: true });
    mkdirSync(join(appDataDir, 'brain', convId, '.system_generated', 'logs'), { recursive: true });
    mkdirSync(join(appDataDir, 'brain', subagentConvId), { recursive: true });
    mkdirSync(join(projectDir, 'assets'), { recursive: true });
    mkdirSync(join(otherProjDir, 'assets'), { recursive: true });

    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x11, 0x22]);
    const webpBytes = Buffer.from('RIFF\x0c\x00\x00\x00WEBP');
    const svgText = '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>';
    const outsidePng = join(tmpRoot, 'outside.png');
    writeFileSync(outsidePng, pngBytes);
    writeFileSync(join(appDataDir, 'brain', convId, 'reply shot.png'), pngBytes);
    writeFileSync(join(appDataDir, 'brain', convId, 'scratch', 'draft.png'), pngBytes);
    writeFileSync(join(appDataDir, 'brain', convId, '.user_uploaded', 'upload.jpg'), Buffer.from([0xff, 0xd8, 0xff]));
    writeFileSync(join(appDataDir, 'brain', convId, 'notes.json'), '{"secret":true}');
    writeFileSync(join(appDataDir, 'brain', subagentConvId, 'worker.webp'), webpBytes);
    writeFileSync(join(projectDir, 'assets', 'arch.svg'), svgText);
    writeFileSync(join(projectDir, 'assets', 'code.ts'), 'export const secret = 1;');
    writeFileSync(join(otherProjDir, 'assets', 'other.png'), pngBytes);
    symlinkSync(outsidePng, join(appDataDir, 'brain', convId, 'symlink-escape.png'));

    writeFileSync(
      join(configDir, 'projects', `${projId}.json`),
      JSON.stringify({
        id: projId,
        name: 'Alpha Project',
        projectResources: {
          resources: [{ folderUri: pathToFileURL(projectDir).toString() }],
        },
      }),
    );
    writeFileSync(
      join(configDir, 'projects', `${otherProjId}.json`),
      JSON.stringify({
        id: otherProjId,
        name: 'Beta Project',
        projectResources: {
          resources: [{ folderUri: pathToFileURL(otherProjDir).toString() }],
        },
      }),
    );

    const lsServer = createHttpServer((req, res) => {
      if (req.headers['x-antigravity-csrf-token'] !== lsCsrf) {
        res.writeHead(403);
        res.end();
        return;
      }
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown>;
        if (req.url === '/product.v1.ConversationService/GetConversation') {
          if (body.conversationId === convId) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                id: convId,
                metadata: { projectId: projId, createTime: '2026-12-08T00:00:00Z' },
                annotations: { title: 'Media Conv' },
                state: { runState: 'RUN_STATE_IDLE', updateTime: '2026-12-08T00:01:00Z' },
              }),
            );
            return;
          }
          res.writeHead(404);
          res.end();
          return;
        }
        if (req.url === '/product.v1.ConversationService/ListConversations') {
          const items = [
            {
              id: convId,
              metadata: { projectId: projId, createTime: '2026-12-08T00:00:00Z' },
              annotations: { title: 'Alpha Chat' },
              state: { runState: 'RUN_STATE_IDLE', updateTime: '2026-12-08T00:01:00Z' },
            },
            {
              id: 'conv-beta-003',
              metadata: { projectId: otherProjId, createTime: '2026-12-08T00:00:00Z' },
              annotations: { title: 'Beta Chat' },
              state: { runState: 'RUN_STATE_IDLE', updateTime: '2026-12-08T00:02:00Z' },
            },
          ];
          const filtered =
            typeof body.projectId === 'string' && body.projectId
              ? items.filter((c) => c.metadata.projectId === body.projectId)
              : items;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ conversations: filtered, nextPageToken: 'next-tok' }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });

    await new Promise<void>((resolveListen) => lsServer.listen(0, '127.0.0.1', () => resolveListen()));
    const lsAddr = lsServer.address();
    assert.ok(lsAddr && typeof lsAddr === 'object');

    const backend = createDesktopSyncBackend({
      lsAddress: `127.0.0.1:${lsAddr.port}`,
      csrfToken: lsCsrf,
      appDataDir,
      configDir,
    });
    const controller = new BridgeController({
      dataDir,
      backend,
      mobileUiDir,
      env: { ...process.env, [ENV_ALLOW_LOOPBACK]: '1' },
      detectTailscaleFn: async () => ({
        available: false,
        binaryPath: null,
        dnsName: null,
        nodeName: null,
        tailscaleIp: null,
        certDomains: [],
        error: null,
      }),
    });

    try {
      const started = await controller.start({ mode: 'loopback' });
      assert.ok(started.transport);
      assert.ok(started.pairing);
      const { localPort, host, origin } = started.transport;
      const pairCode = started.pairing.pairUrl.split('#c=')[1] ?? '';

      const pairRes = await rawHttp({
        port: localPort,
        method: 'POST',
        path: MOBILE_ROUTES.PAIR_EXCHANGE,
        headers: { Host: host, Origin: origin, 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: pairCode }),
      });
      assert.equal(pairRes.status, 200);
      const setCookieRaw = pairRes.headers['set-cookie'];
      const cookiePair = (Array.isArray(setCookieRaw) ? setCookieRaw[0] ?? '' : setCookieRaw ?? '').split(';')[0] ?? '';

      // 1. Server-side project filtering over real HTTP -> DesktopSyncBackend -> mock LS
      const betaListRes = await rawHttp({
        port: localPort,
        path: `/api/conversations?projectId=${encodeURIComponent(otherProjId)}&pageSize=50`,
        headers: { Host: host, Cookie: cookiePair },
      });
      assert.equal(betaListRes.status, 200);
      const betaJson = JSON.parse(betaListRes.body) as MobileApiResponse<{
        conversations: ConversationSummary[];
        nextPageToken?: string;
      }>;
      assert.equal(betaJson.ok, true);
      if (betaJson.ok) {
        assert.equal(betaJson.data.conversations.length, 1);
        assert.equal(betaJson.data.conversations[0]?.id, 'conv-beta-003');
        assert.equal(betaJson.data.conversations[0]?.projectName, 'Beta Project');
        assert.equal(betaJson.data.nextPageToken, 'next-tok');
      }

      // 2. Unauthenticated media request -> 401; wrong Host -> 421
      const brainShotAbs = join(appDataDir, 'brain', convId, 'reply shot.png');
      const unauthMedia = await rawHttp({
        port: localPort,
        path: mobileRouteHelpers.conversationMedia(convId, brainShotAbs),
        headers: { Host: host },
      });
      assert.equal(unauthMedia.status, 401);

      const badHostMedia = await rawHttp({
        port: localPort,
        path: mobileRouteHelpers.conversationMedia(convId, brainShotAbs),
        headers: { Host: 'evil.example', Cookie: cookiePair },
      });
      assert.equal(badHostMedia.status, 421);

      // 3. file:// URI, absolute path, relative filename, subagent brain image -> 200 with exact bytes & headers
      for (const [label, src, expectedType, expectedBuf] of [
        ['file:// URI', pathToFileURL(brainShotAbs).toString(), 'image/png', pngBytes],
        ['absolute path', brainShotAbs, 'image/png', pngBytes],
        ['relative filename', 'reply shot.png', 'image/png', pngBytes],
        ['scratch relative', 'draft.png', 'image/png', pngBytes],
        ['user_uploaded relative', 'upload.jpg', 'image/jpeg', Buffer.from([0xff, 0xd8, 0xff])],
        [
          'subagent brain image',
          join(appDataDir, 'brain', subagentConvId, 'worker.webp'),
          'image/webp',
          webpBytes,
        ],
      ] as const) {
        const res = await rawHttp({
          port: localPort,
          path: mobileRouteHelpers.conversationMedia(convId, src),
          headers: { Host: host, Cookie: cookiePair },
        });
        assert.equal(res.status, 200, `Expected 200 for ${label}, got ${res.status}: ${res.body}`);
        assert.equal(res.headers['content-type'], expectedType);
        assert.equal(res.headers['content-length'], String(expectedBuf.length));
        assert.equal(res.headers['x-content-type-options'], 'nosniff');
        assert.equal(res.headers['cache-control'], 'private, max-age=300');
        assert.equal(res.headers['content-security-policy'], undefined);
        assert.deepEqual(res.bodyBuffer, expectedBuf);
      }

      // 4. HEAD request returns 200 with headers & empty body
      const headRes = await rawHttp({
        port: localPort,
        method: 'HEAD',
        path: mobileRouteHelpers.conversationMedia(convId, 'reply shot.png'),
        headers: { Host: host, Cookie: cookiePair },
      });
      assert.equal(headRes.status, 200);
      assert.equal(headRes.headers['content-type'], 'image/png');
      assert.equal(headRes.headers['content-length'], String(pngBytes.length));
      assert.equal(headRes.bodyBuffer.length, 0);

      // 5. Project folder SVG gets strict CSP sandbox header
      const svgRes = await rawHttp({
        port: localPort,
        path: mobileRouteHelpers.conversationMedia(convId, join(projectDir, 'assets', 'arch.svg')),
        headers: { Host: host, Cookie: cookiePair },
      });
      assert.equal(svgRes.status, 200);
      assert.equal(svgRes.headers['content-type'], 'image/svg+xml');
      assert.equal(svgRes.headers['content-security-policy'], "default-src 'none'; sandbox");
      assert.equal(svgRes.body, svgText);

      // 6. Security rejections -> 403 FORBIDDEN (traversal, symlink escape, non-image .ts/.json, other project)
      for (const [label, badSrc] of [
        ['relative traversal', '../outside.png'],
        ['deep traversal', '../../outside.png'],
        ['symlink escape', 'symlink-escape.png'],
        ['non-image json', 'notes.json'],
        ['non-image ts', join(projectDir, 'assets', 'code.ts')],
        ['other project image', join(otherProjDir, 'assets', 'other.png')],
      ] as const) {
        const res = await rawHttp({
          port: localPort,
          path: mobileRouteHelpers.conversationMedia(convId, badSrc),
          headers: { Host: host, Cookie: cookiePair },
        });
        assert.equal(res.status, 403, `Expected 403 for ${label}, got ${res.status}: ${res.body}`);
        assert.equal(JSON.parse(res.body).code, 'FORBIDDEN');
      }

      // 7. Missing image inside allowed dir -> 404 NOT_FOUND; missing src param -> 400 INVALID_QUERY
      const missingRes = await rawHttp({
        port: localPort,
        path: mobileRouteHelpers.conversationMedia(convId, 'missing.png'),
        headers: { Host: host, Cookie: cookiePair },
      });
      assert.equal(missingRes.status, 404);
      assert.equal(JSON.parse(missingRes.body).code, 'NOT_FOUND');

      const noSrcRes = await rawHttp({
        port: localPort,
        path: `/api/conversations/${encodeURIComponent(convId)}/media`,
        headers: { Host: host, Cookie: cookiePair },
      });
      assert.equal(noSrcRes.status, 400);
      assert.equal(JSON.parse(noSrcRes.body).code, 'INVALID_QUERY');
    } finally {
      await controller.dispose();
      await backend.dispose?.();
      await new Promise<void>((resolveClose) => lsServer.close(() => resolveClose()));
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('supports unmocked cross-layer mobile image upload, deferred prompt creation, message delivery, transcript parsing, media streaming, and security rejections', async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'agy-bridge-upload-e2e-'));
    const dataDir = join(tmpRoot, 'plugin-data');
    const mobileUiDir = join(tmpRoot, 'mobile-ui');
    const appDataDir = join(tmpRoot, 'app-data');
    const configDir = join(tmpRoot, 'config');
    const projectDir = join(tmpRoot, 'proj-alpha');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(mobileUiDir, { recursive: true });
    mkdirSync(join(configDir, 'projects'), { recursive: true });
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(join(mobileUiDir, 'index.html'), '<!doctype html><html><body>ok</body></html>');

    const projId = 'proj-upload-001';
    const createdConvId = 'conv-upload-e2e-001';
    const lsCsrf = 'ls-csrf-upload-e2e';
    const existingConvs = new Set<string>();
    const recordedCreateBodies: Array<Record<string, unknown>> = [];

    writeFileSync(
      join(configDir, 'projects', `${projId}.json`),
      JSON.stringify({
        id: projId,
        name: 'Upload Project',
        projectResources: {
          resources: [{ folderUri: pathToFileURL(projectDir).toString() }],
        },
      }),
    );

    // Fake agentapi that simulates real Antigravity writing USER_INPUT (with --as-user)
    // or legacy SYSTEM_MESSAGE into transcript.jsonl
    const fakeAgentApi = join(tmpRoot, 'fake-agentapi-e2e.mjs');
    const counterPath = join(tmpRoot, 'step-counter.txt');
    writeFileSync(counterPath, '0');
    writeFileSync(
      fakeAgentApi,
      [
        '#!/usr/bin/env node',
        "import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';",
        "import { join } from 'node:path';",
        'const args = process.argv.slice(2);',
        'const asUser = args.includes("--as-user");',
        'const titleIdx = args.indexOf("--title");',
        'if (asUser && titleIdx >= 0) {',
        '  process.stdout.write(JSON.stringify({ response: {}, error: "--title cannot be used with --as-user" }));',
        '  process.exit(1);',
        '}',
        'const title = titleIdx >= 0 ? args[titleIdx + 1] : "Mobile Connect";',
        'const convId = args[args.length - 2];',
        'const content = args[args.length - 1];',
        `const appDataDir = ${JSON.stringify(appDataDir)};`,
        `const counterPath = ${JSON.stringify(counterPath)};`,
        'const stepIndex = Number(readFileSync(counterPath, "utf8").trim() || "0");',
        'writeFileSync(counterPath, String(stepIndex + 1));',
        'const logsDir = join(appDataDir, "brain", convId, ".system_generated", "logs");',
        'mkdirSync(logsDir, { recursive: true });',
        'if (asUser) {',
        '  const userContent = `<USER_REQUEST>\\n${content}\\n</USER_REQUEST>`;',
        '  appendFileSync(join(logsDir, "transcript.jsonl"), JSON.stringify({ step_index: stepIndex, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: "2026-12-11T05:50:00Z", content: userContent }) + "\\n");',
        '} else {',
        '  const sysContent = `The following is a <SYSTEM_MESSAGE> not actually sent by the user.\\n\\n<SYSTEM_MESSAGE>\\n[Message] timestamp=2026-12-11T05:50:00Z sender=agy-mobile-bridge/bridge title=${title} priority=MESSAGE_PRIORITY_HIGH content=${content}\\n</SYSTEM_MESSAGE>`;',
        '  appendFileSync(join(logsDir, "transcript.jsonl"), JSON.stringify({ step_index: stepIndex, source: "SYSTEM", type: "SYSTEM_MESSAGE", status: "DONE", created_at: "2026-12-11T05:50:00Z", content: sysContent }) + "\\n");',
        '}',
        'process.stdout.write(JSON.stringify({ ok: true }));',
      ].join('\n'),
      { mode: 0o755 },
    );

    const lsServer = createHttpServer((req, res) => {
      if (req.headers['x-antigravity-csrf-token'] !== lsCsrf) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 'permission_denied', message: 'bad csrf' }));
        return;
      }
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<
          string,
          unknown
        >;
        if (req.url === '/product.v1.ConversationService/CreateConversation') {
          recordedCreateBodies.push(body);
          existingConvs.add(createdConvId);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              conversation: {
                id: createdConvId,
                metadata: {
                  projectId: (body.projectId as string) || 'outside-of-project',
                  createTime: '2026-12-11T05:49:00Z',
                },
                annotations: { title: (body.title as string) || 'Deferred Chat' },
                state: { runState: 'RUN_STATE_IDLE', updateTime: '2026-12-11T05:49:00Z' },
              },
            }),
          );
          return;
        }
        if (req.url === '/product.v1.ConversationService/GetConversation') {
          const requestedId = String(body.conversationId ?? '');
          if (!existingConvs.has(requestedId)) {
            res.writeHead(404, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ code: 'not_found', message: 'not found' }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              id: requestedId,
              metadata: { projectId: projId, createTime: '2026-12-11T05:49:00Z' },
              annotations: { title: 'Deferred Chat' },
              state: { runState: 'RUN_STATE_IDLE', updateTime: '2026-12-11T05:50:00Z' },
            }),
          );
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });

    await new Promise<void>((resolveListen) => lsServer.listen(0, '127.0.0.1', () => resolveListen()));
    const lsAddr = lsServer.address();
    assert.ok(lsAddr && typeof lsAddr === 'object');

    const backend = createDesktopSyncBackend({
      lsAddress: `127.0.0.1:${lsAddr.port}`,
      csrfToken: lsCsrf,
      agentApiExe: fakeAgentApi,
      appDataDir,
      configDir,
    });
    const controller = new BridgeController({
      dataDir,
      backend,
      mobileUiDir,
      env: { ...process.env, [ENV_ALLOW_LOOPBACK]: '1' },
      detectTailscaleFn: async () => ({
        available: false,
        binaryPath: null,
        dnsName: null,
        nodeName: null,
        tailscaleIp: null,
        certDomains: [],
        error: null,
      }),
    });

    // Valid minimal 1x1 PNG bytes
    const realPngBytes = Buffer.from(
      '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
      'hex',
    );

    try {
      const started = await controller.start({ mode: 'loopback' });
      assert.ok(started.transport);
      assert.ok(started.pairing);
      const { localPort, host, origin } = started.transport;
      const pairCode = started.pairing.pairUrl.split('#c=')[1] ?? '';

      const pairRes = await rawHttp({
        port: localPort,
        method: 'POST',
        path: MOBILE_ROUTES.PAIR_EXCHANGE,
        headers: { Host: host, Origin: origin, 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: pairCode }),
      });
      assert.equal(pairRes.status, 200);
      const pairBody = JSON.parse(pairRes.body) as MobileApiResponse<PairExchangeResponse>;
      assert.equal(pairBody.ok, true);
      const csrfToken = pairBody.ok ? pairBody.data.csrfToken : '';
      assert.equal(pairBody.ok ? pairBody.data.capabilities.uploadImage : false, true);
      const setCookieRaw = pairRes.headers['set-cookie'];
      const cookiePair =
        (Array.isArray(setCookieRaw) ? setCookieRaw[0] ?? '' : setCookieRaw ?? '').split(';')[0] ??
        '';

      // 1. Create empty conversation with deferInitialPrompt: true
      const createRes = await rawHttp({
        port: localPort,
        method: 'POST',
        path: MOBILE_ROUTES.CONVERSATIONS,
        headers: {
          Host: host,
          Origin: origin,
          Cookie: cookiePair,
          [CSRF_HEADER_NAME]: csrfToken,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          projectId: projId,
          model: 'flash',
          prompt: '',
          deferInitialPrompt: true,
        }),
      });
      assert.equal(createRes.status, 201, `Expected 201, got ${createRes.status}: ${createRes.body}`);
      const createJson = JSON.parse(createRes.body) as MobileApiResponse<ConversationSummary>;
      assert.equal(createJson.ok, true);
      assert.equal(createJson.ok ? createJson.data.id : '', createdConvId);
      assert.equal(recordedCreateBodies.length, 1);
      assert.equal('prompt' in recordedCreateBodies[0], false);

      // 2. Upload real PNG bytes to POST /api/conversations/:id/uploads
      const uploadRes = await rawHttp({
        port: localPort,
        method: 'POST',
        path: mobileRouteHelpers.conversationUploads(createdConvId),
        headers: {
          Host: host,
          Origin: origin,
          Cookie: cookiePair,
          [CSRF_HEADER_NAME]: csrfToken,
          'Content-Type': 'image/png',
          'Content-Length': String(realPngBytes.length),
          'X-File-Name': 'photo.png',
        },
        body: realPngBytes,
      });
      assert.equal(uploadRes.status, 201, `Expected 201, got ${uploadRes.status}: ${uploadRes.body}`);
      const uploadJson = JSON.parse(uploadRes.body) as MobileApiResponse<UploadedImageInfo>;
      assert.equal(uploadJson.ok, true);
      assert.ok(uploadJson.ok);
      assert.match(uploadJson.data.fileName, UPLOAD_IMAGE_FILENAME_RE);
      assert.equal(uploadJson.data.mimeType, 'image/png');
      assert.equal(uploadJson.data.sizeBytes, realPngBytes.length);
      assert.equal(
        uploadJson.data.mediaUrl,
        mobileRouteHelpers.conversationMedia(createdConvId, uploadJson.data.fileName),
      );

      // 3. Send message with text + attachment AND image-only message
      const sendTextRes = await rawHttp({
        port: localPort,
        method: 'POST',
        path: mobileRouteHelpers.conversationMessages(createdConvId),
        headers: {
          Host: host,
          Origin: origin,
          Cookie: cookiePair,
          [CSRF_HEADER_NAME]: csrfToken,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          content: '请帮我看看这张图',
          attachments: [uploadJson.data.fileName],
        }),
      });
      assert.equal(sendTextRes.status, 200, `Expected 200, got ${sendTextRes.status}: ${sendTextRes.body}`);

      const sendImageOnlyRes = await rawHttp({
        port: localPort,
        method: 'POST',
        path: mobileRouteHelpers.conversationMessages(createdConvId),
        headers: {
          Host: host,
          Origin: origin,
          Cookie: cookiePair,
          [CSRF_HEADER_NAME]: csrfToken,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          content: '',
          attachments: [uploadJson.data.fileName],
        }),
      });
      assert.equal(
        sendImageOnlyRes.status,
        200,
        `Expected 200, got ${sendImageOnlyRes.status}: ${sendImageOnlyRes.body}`,
      );

      // 4. GET transcript returns parsed images and stripped content
      const transcriptRes = await rawHttp({
        port: localPort,
        path: mobileRouteHelpers.conversationTranscript(createdConvId),
        headers: { Host: host, Cookie: cookiePair },
      });
      assert.equal(transcriptRes.status, 200);
      const transcriptJson = JSON.parse(
        transcriptRes.body,
      ) as MobileApiResponse<TranscriptPageResponse>;
      assert.equal(transcriptJson.ok, true);
      assert.ok(transcriptJson.ok);
      assert.equal(transcriptJson.data.entries.length, 2);

      const firstEntry = transcriptJson.data.entries[0];
      assert.equal(firstEntry.role, 'user');
      assert.equal(firstEntry.viaMobile, true);
      assert.equal(firstEntry.content, '请帮我看看这张图');
      assert.equal(firstEntry.images?.length, 1);
      assert.ok(firstEntry.images?.[0]?.src.endsWith(uploadJson.data.fileName));
      assert.ok(firstEntry.rawContent?.includes('<MOBILE_ATTACHED_IMAGES>'));

      const secondEntry = transcriptJson.data.entries[1];
      assert.equal(secondEntry.role, 'user');
      assert.equal(secondEntry.viaMobile, true);
      assert.equal(secondEntry.content, '');
      assert.equal(secondEntry.images?.length, 1);

      // 5. GET media via both transcript absolute path AND returned mediaUrl streams identical PNG bytes
      for (const mediaPath of [
        mobileRouteHelpers.conversationMedia(createdConvId, firstEntry.images![0].src),
        uploadJson.data.mediaUrl,
      ]) {
        const mediaRes = await rawHttp({
          port: localPort,
          path: mediaPath,
          headers: { Host: host, Cookie: cookiePair },
        });
        assert.equal(mediaRes.status, 200);
        assert.equal(mediaRes.headers['content-type'], 'image/png');
        assert.deepEqual(mediaRes.bodyBuffer, realPngBytes);
      }

      // 6. Verify audit log recorded image_uploaded & message_sent with attachmentCount
      const auditLines = readFileSync(join(dataDir, DATA_FILES.AUDIT_LOG), 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      assert.ok(
        auditLines.some(
          (ev) =>
            ev.event === 'image_uploaded' &&
            ev.conversationId === createdConvId &&
            ev.fileName === uploadJson.data.fileName &&
            ev.mimeType === 'image/png' &&
            ev.sizeBytes === realPngBytes.length,
        ),
        'Expected image_uploaded audit log entry',
      );
      assert.ok(
        auditLines.some(
          (ev) =>
            ev.event === 'message_sent' &&
            ev.conversationId === createdConvId &&
            ev.attachmentCount === 1,
        ),
        'Expected message_sent audit log entry with attachmentCount=1',
      );

      // 7. Negative E2E cases
      // 7a. Unauthenticated -> 401
      const unauthUpload = await rawHttp({
        port: localPort,
        method: 'POST',
        path: mobileRouteHelpers.conversationUploads(createdConvId),
        headers: {
          Host: host,
          Origin: origin,
          'Content-Type': 'image/png',
          'Content-Length': String(realPngBytes.length),
        },
        body: realPngBytes,
      });
      assert.equal(unauthUpload.status, 401);

      // 7b. Missing CSRF -> 403
      const noCsrfUpload = await rawHttp({
        port: localPort,
        method: 'POST',
        path: mobileRouteHelpers.conversationUploads(createdConvId),
        headers: {
          Host: host,
          Origin: origin,
          Cookie: cookiePair,
          'Content-Type': 'image/png',
          'Content-Length': String(realPngBytes.length),
        },
        body: realPngBytes,
      });
      assert.equal(noCsrfUpload.status, 403);
      assert.equal(JSON.parse(noCsrfUpload.body).code, 'INVALID_CSRF');

      // 7c. SVG -> 415 UNSUPPORTED_MEDIA_TYPE
      const svgPayload = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
      const svgUpload = await rawHttp({
        port: localPort,
        method: 'POST',
        path: mobileRouteHelpers.conversationUploads(createdConvId),
        headers: {
          Host: host,
          Origin: origin,
          Cookie: cookiePair,
          [CSRF_HEADER_NAME]: csrfToken,
          'Content-Type': 'image/svg+xml',
          'Content-Length': String(svgPayload.length),
        },
        body: svgPayload,
      });
      assert.equal(svgUpload.status, 415);
      assert.equal(JSON.parse(svgUpload.body).code, 'UNSUPPORTED_MEDIA_TYPE');

      // 7d. Spoofed PNG header (image/png with non-PNG body) -> 415 UNSUPPORTED_MEDIA_TYPE
      const spoofUpload = await rawHttp({
        port: localPort,
        method: 'POST',
        path: mobileRouteHelpers.conversationUploads(createdConvId),
        headers: {
          Host: host,
          Origin: origin,
          Cookie: cookiePair,
          [CSRF_HEADER_NAME]: csrfToken,
          'Content-Type': 'image/png',
          'Content-Length': String(svgPayload.length),
        },
        body: svgPayload,
      });
      assert.equal(spoofUpload.status, 415);
      assert.equal(JSON.parse(spoofUpload.body).code, 'UNSUPPORTED_MEDIA_TYPE');

      // 7e. Empty upload body -> 400 INVALID_ARGUMENT
      const emptyUpload = await rawHttp({
        port: localPort,
        method: 'POST',
        path: mobileRouteHelpers.conversationUploads(createdConvId),
        headers: {
          Host: host,
          Origin: origin,
          Cookie: cookiePair,
          [CSRF_HEADER_NAME]: csrfToken,
          'Content-Type': 'image/png',
          'Content-Length': '0',
        },
        body: Buffer.alloc(0),
      });
      assert.equal(emptyUpload.status, 400);
      assert.equal(JSON.parse(emptyUpload.body).code, 'INVALID_ARGUMENT');

      // 7f. >10 MiB payload (declared Content-Length, streaming chunked, AND real fetch()) -> 413 PAYLOAD_TOO_LARGE
      const oversizedHeaderUpload = await new Promise<RawHttpResult>((resolveReq, rejectReq) => {
        let settled = false;
        const req = httpRequest(
          {
            hostname: '127.0.0.1',
            port: localPort,
            method: 'POST',
            path: mobileRouteHelpers.conversationUploads(createdConvId),
            headers: {
              Host: host,
              Origin: origin,
              Cookie: cookiePair,
              [CSRF_HEADER_NAME]: csrfToken,
              'Content-Type': 'image/png',
              'Content-Length': String(SECURITY.MAX_UPLOAD_IMAGE_BYTES + 1),
            },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (c: Buffer) => chunks.push(c));
            res.on('end', () => {
              if (settled) return;
              settled = true;
              const bodyBuffer = Buffer.concat(chunks);
              req.destroy();
              resolveReq({
                status: res.statusCode ?? 0,
                headers: res.headers,
                body: bodyBuffer.toString('utf8'),
                bodyBuffer,
              });
            });
          },
        );
        req.on('error', (err) => {
          if (settled) return;
          settled = true;
          rejectReq(err);
        });
        // Flush headers + first bytes; server aborts immediately with 413 Connection: close
        req.write(Buffer.alloc(64));
      });
      assert.equal(oversizedHeaderUpload.status, 413);
      assert.equal(JSON.parse(oversizedHeaderUpload.body).code, 'PAYLOAD_TOO_LARGE');

      const oversizedStreamUpload = await new Promise<RawHttpResult>((resolveReq, rejectReq) => {
        let settled = false;
        let responseStarted = false;
        const req = httpRequest(
          {
            hostname: '127.0.0.1',
            port: localPort,
            method: 'POST',
            path: mobileRouteHelpers.conversationUploads(createdConvId),
            headers: {
              Host: host,
              Origin: origin,
              Cookie: cookiePair,
              [CSRF_HEADER_NAME]: csrfToken,
              'Content-Type': 'image/png',
              'Transfer-Encoding': 'chunked',
            },
          },
          (res) => {
            responseStarted = true;
            const chunks: Buffer[] = [];
            res.on('data', (c: Buffer) => chunks.push(c));
            res.on('end', () => {
              if (settled) return;
              settled = true;
              const bodyBuffer = Buffer.concat(chunks);
              req.destroy();
              resolveReq({
                status: res.statusCode ?? 0,
                headers: res.headers,
                body: bodyBuffer.toString('utf8'),
                bodyBuffer,
              });
            });
          },
        );
        req.on('error', (err) => {
          if (settled || responseStarted) return;
          settled = true;
          rejectReq(err);
        });
        // Stream 11 MiB in backpressure-aware chunks until server responds 413
        const chunk = Buffer.alloc(256 * 1024, 0x41);
        let written = 0;
        const totalChunks = 44;
        const writeNext = (): void => {
          while (written < totalChunks) {
            if (settled || responseStarted || req.destroyed) return;
            written += 1;
            const ok = req.write(chunk);
            if (!ok) {
              req.once('drain', writeNext);
              return;
            }
          }
          if (!settled && !responseStarted && !req.destroyed) {
            req.end();
          }
        };
        writeNext();
      });
      assert.equal(oversizedStreamUpload.status, 413);
      assert.equal(JSON.parse(oversizedStreamUpload.body).code, 'PAYLOAD_TOO_LARGE');

      // Real fetch() with >10 MiB body must receive clean HTTP 413 JSON (zero ECONNRESET/EPIPE)
      const fetchOversizedRes = await fetch(
        `${origin}${mobileRouteHelpers.conversationUploads(createdConvId)}`,
        {
          method: 'POST',
          headers: {
            Origin: origin,
            Cookie: cookiePair,
            [CSRF_HEADER_NAME]: csrfToken,
            'Content-Type': 'image/png',
          },
          body: Buffer.alloc(SECURITY.MAX_UPLOAD_IMAGE_BYTES + 64 * 1024, 0x42),
        },
      );
      assert.equal(fetchOversizedRes.status, 413);
      const fetchOversizedJson = (await fetchOversizedRes.json()) as { ok: boolean; code?: string };
      assert.equal(fetchOversizedJson.ok, false);
      assert.equal(fetchOversizedJson.code, 'PAYLOAD_TOO_LARGE');

      // 7g. Unknown conversation -> 404 NOT_FOUND and no orphan brain dir created
      const fakeConvId = 'conv-does-not-exist-404';
      const unknownConvUpload = await rawHttp({
        port: localPort,
        method: 'POST',
        path: mobileRouteHelpers.conversationUploads(fakeConvId),
        headers: {
          Host: host,
          Origin: origin,
          Cookie: cookiePair,
          [CSRF_HEADER_NAME]: csrfToken,
          'Content-Type': 'image/png',
          'Content-Length': String(realPngBytes.length),
        },
        body: realPngBytes,
      });
      assert.equal(unknownConvUpload.status, 404);
      assert.equal(JSON.parse(unknownConvUpload.body).code, 'NOT_FOUND');
      assert.equal(existsSync(join(appDataDir, 'brain', fakeConvId)), false);

      // 7g. Path traversal attachment -> 400 INVALID_ARGUMENT
      const traversalMsg = await rawHttp({
        port: localPort,
        method: 'POST',
        path: mobileRouteHelpers.conversationMessages(createdConvId),
        headers: {
          Host: host,
          Origin: origin,
          Cookie: cookiePair,
          [CSRF_HEADER_NAME]: csrfToken,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          content: 'sneaky',
          attachments: ['../outside.png'],
        }),
      });
      assert.equal(traversalMsg.status, 400);
      assert.equal(JSON.parse(traversalMsg.body).code, 'INVALID_ARGUMENT');

      // 7h. readOnly mode -> 403 READ_ONLY
      controller.setReadOnly(true);
      const roUpload = await rawHttp({
        port: localPort,
        method: 'POST',
        path: mobileRouteHelpers.conversationUploads(createdConvId),
        headers: {
          Host: host,
          Origin: origin,
          Cookie: cookiePair,
          [CSRF_HEADER_NAME]: csrfToken,
          'Content-Type': 'image/png',
          'Content-Length': String(realPngBytes.length),
        },
        body: realPngBytes,
      });
      assert.equal(roUpload.status, 403);
      assert.equal(JSON.parse(roUpload.body).code, 'READ_ONLY');
    } finally {
      await controller.dispose();
      await backend.dispose?.();
      await new Promise<void>((resolveClose) => lsServer.close(() => resolveClose()));
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('supports conversation queue CRUD, send-now, WS conversation_queue push, CSRF/read-only guards, and /cancel (unsupported & supported)', async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'agy-queue-e2e-'));
    const dataDir = join(tmpRoot, 'data');
    const mobileUiDir = join(tmpRoot, 'mobile-ui');
    mkdirSync(mobileUiDir, { recursive: true });
    writeFileSync(join(mobileUiDir, 'index.html'), '<!doctype html><title>test</title>');

    const mock = createMockBackend();
    const origGetConv = mock.backend.getConversation.bind(mock.backend);
    let currentRunState: ConversationSummary['runState'] = 'RUN_STATE_RUNNING';
    mock.backend.getConversation = async (id) => {
      const c = await origGetConv(id);
      return c ? { ...c, runState: currentRunState } : null;
    };

    const controller = new BridgeController({
      dataDir,
      backend: mock.backend,
      mobileUiDir,
      env: { ...process.env, [ENV_ALLOW_LOOPBACK]: '1' },
      disableAutoUpdateScheduler: true,
    });

    try {
      const status = await controller.start({ mode: 'loopback' });
      assert.ok(status.transport && status.pairing);
      const localPort = status.transport.localPort;
      const host = status.transport.host;
      const origin = status.transport.origin;
      const pairCode = new URL(status.pairing.pairUrl).hash.slice(3);

      const pairRes = await rawHttp({
        port: localPort,
        method: 'POST',
        path: MOBILE_ROUTES.PAIR_EXCHANGE,
        headers: { Host: host, Origin: origin, 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: pairCode, deviceName: 'Queue Phone' }),
      });
      assert.equal(pairRes.status, 200);
      const pairJson = JSON.parse(pairRes.body) as MobileApiResponse<PairExchangeResponse>;
      assert.equal(pairJson.ok, true);
      if (!pairJson.ok) return;
      const csrfToken = pairJson.data.csrfToken;
      const setCookie = pairRes.headers['set-cookie'];
      const cookiePair = (Array.isArray(setCookie) ? setCookie[0] : setCookie ?? '').split(';')[0] ?? '';

      const ws = new WebSocket(`${status.transport.wsUrl}`, {
        headers: { Host: host, Origin: origin, Cookie: cookiePair },
      });
      const queueEvents: Array<Extract<WsServerEvent, { type: 'conversation_queue' }>> = [];
      ws.on('message', (data) => {
        const evt = JSON.parse(data.toString('utf8')) as WsServerEvent;
        if (evt.type === 'conversation_queue') {
          queueEvents.push(evt);
        }
      });
      const helloPromise = nextWsMessage(ws);
      await new Promise<void>((resolve, reject) => {
        ws.once('open', () => resolve());
        ws.once('error', reject);
      });
      assert.equal((await helloPromise).type, 'hello');

      ws.send(JSON.stringify({ type: 'subscribe', conversationId: 'conv-1' }));
      await new Promise((resolve) => setTimeout(resolve, 60));
      assert.ok(queueEvents.length >= 1, 'Expected initial conversation_queue snapshot on subscribe');
      assert.equal(queueEvents[0]?.items.length, 0);

      // CSRF enforcement on POST /queue
      const noCsrfRes = await rawHttp({
        port: localPort,
        method: 'POST',
        path: mobileRouteHelpers.conversationQueue('conv-1'),
        headers: { Host: host, Origin: origin, Cookie: cookiePair, 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: 'blocked' }),
      });
      assert.equal(noCsrfRes.status, 403);
      assert.equal(JSON.parse(noCsrfRes.body).code, 'INVALID_CSRF');

      // Enqueue two items while RUNNING
      const authHeaders = {
        Host: host,
        Origin: origin,
        Cookie: cookiePair,
        [CSRF_HEADER_NAME]: csrfToken,
        'Content-Type': 'application/json',
      };
      const enq1 = await rawHttp({
        port: localPort,
        method: 'POST',
        path: mobileRouteHelpers.conversationQueue('conv-1'),
        headers: authHeaders,
        body: JSON.stringify({ content: 'queued alpha' }),
      });
      assert.equal(enq1.status, 201);
      const enq1Json = JSON.parse(enq1.body) as MobileApiResponse<{
        item: QueuedMessage;
        state: ConversationQueueState;
      }>;
      assert.equal(enq1Json.ok, true);
      if (!enq1Json.ok) return;

      const enq2 = await rawHttp({
        port: localPort,
        method: 'POST',
        path: mobileRouteHelpers.conversationQueue('conv-1'),
        headers: authHeaders,
        body: JSON.stringify({ content: 'queued beta' }),
      });
      assert.equal(enq2.status, 201);
      const enq2Json = JSON.parse(enq2.body) as MobileApiResponse<{
        item: QueuedMessage;
        state: ConversationQueueState;
      }>;
      assert.equal(enq2Json.ok, true);
      if (!enq2Json.ok) return;

      // Update item #1
      const patchRes = await rawHttp({
        port: localPort,
        method: 'PATCH',
        path: mobileRouteHelpers.conversationQueueItem('conv-1', enq1Json.data.item.id),
        headers: authHeaders,
        body: JSON.stringify({ content: 'queued alpha edited' }),
      });
      assert.equal(patchRes.status, 200);
      const patchJson = JSON.parse(patchRes.body) as MobileApiResponse<ConversationQueueState>;
      assert.equal(patchJson.ok, true);
      if (patchJson.ok) {
        assert.equal(patchJson.data.items[0]?.content, 'queued alpha edited');
      }

      // POST /cancel when cancelTurn: false -> 200 DESKTOP_CANCEL_UNSUPPORTED and pauses queue
      const cancelUnsupported = await rawHttp({
        port: localPort,
        method: 'POST',
        path: mobileRouteHelpers.conversationCancel('conv-1'),
        headers: authHeaders,
        body: JSON.stringify({}),
      });
      assert.equal(cancelUnsupported.status, 200);
      const cancelJson = JSON.parse(cancelUnsupported.body) as MobileApiResponse<CancelTurnResponse>;
      assert.equal(cancelJson.ok, true);
      if (cancelJson.ok) {
        assert.equal(cancelJson.data.cancelled, false);
        assert.equal(cancelJson.data.queuePaused, true);
        assert.equal(cancelJson.data.queuedCount, 2);
        assert.equal(cancelJson.data.reason, 'DESKTOP_CANCEL_UNSUPPORTED');
      }

      // Send item #2 immediately via send-now
      const sendNowRes = await rawHttp({
        port: localPort,
        method: 'POST',
        path: mobileRouteHelpers.conversationQueueSendNow('conv-1', enq2Json.data.item.id),
        headers: authHeaders,
        body: JSON.stringify({}),
      });
      assert.equal(sendNowRes.status, 200);
      assert.equal(mock.sentMessages.length, 1);
      assert.equal(mock.sentMessages[0]?.content, 'queued beta');

      // Delete item #1
      const delRes = await rawHttp({
        port: localPort,
        method: 'DELETE',
        path: mobileRouteHelpers.conversationQueueItem('conv-1', enq1Json.data.item.id),
        headers: authHeaders,
      });
      assert.equal(delRes.status, 200);
      const delJson = JSON.parse(delRes.body) as MobileApiResponse<ConversationQueueState>;
      assert.equal(delJson.ok, true);
      if (delJson.ok) {
        assert.equal(delJson.data.items.length, 0);
      }

      // Verify WS pushed conversation_queue updates
      await new Promise((resolve) => setTimeout(resolve, 60));
      assert.ok(queueEvents.some((e) => e.items.length === 2));
      assert.ok(queueEvents.some((e) => e.paused === true));

      // Read-only blocks queue and cancel mutations
      controller.setReadOnly(true);
      for (const reqSpec of [
        { method: 'POST', path: mobileRouteHelpers.conversationQueue('conv-1'), body: { content: 'ro' } },
        { method: 'PATCH', path: mobileRouteHelpers.conversationQueue('conv-1'), body: { paused: false } },
        { method: 'POST', path: mobileRouteHelpers.conversationCancel('conv-1'), body: {} },
      ]) {
        const roRes = await rawHttp({
          port: localPort,
          method: reqSpec.method,
          path: reqSpec.path,
          headers: authHeaders,
          body: JSON.stringify(reqSpec.body),
        });
        assert.equal(roRes.status, 403);
        assert.equal(JSON.parse(roRes.body).code, 'READ_ONLY');
      }

      ws.close();
      await controller.dispose();

      // Now verify POST /cancel when backend supports cancelTurn: true
      const tmpRoot2 = mkdtempSync(join(tmpdir(), 'agy-cancel-ok-'));
      const dataDir2 = join(tmpRoot2, 'data');
      const cancelledIds: string[] = [];
      const mock2 = createMockBackend();
      mock2.backend.capabilities.cancelTurn = true;
      mock2.backend.cancelTurn = async (id) => {
        cancelledIds.push(id);
      };
      const controller2 = new BridgeController({
        dataDir: dataDir2,
        backend: mock2.backend,
        mobileUiDir,
        env: { ...process.env, [ENV_ALLOW_LOOPBACK]: '1' },
        disableAutoUpdateScheduler: true,
      });
      try {
        const s2 = await controller2.start({ mode: 'loopback' });
        assert.ok(s2.transport && s2.pairing);
        const code2 = new URL(s2.pairing.pairUrl).hash.slice(3);
        const pr2 = await rawHttp({
          port: s2.transport.localPort,
          method: 'POST',
          path: MOBILE_ROUTES.PAIR_EXCHANGE,
          headers: {
            Host: s2.transport.host,
            Origin: s2.transport.origin,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ code: code2 }),
        });
        const pj2 = JSON.parse(pr2.body) as MobileApiResponse<PairExchangeResponse>;
        assert.equal(pj2.ok, true);
        if (!pj2.ok) return;
        const sc2 = pr2.headers['set-cookie'];
        const cp2 = (Array.isArray(sc2) ? sc2[0] : sc2 ?? '').split(';')[0] ?? '';

        const cRes = await rawHttp({
          port: s2.transport.localPort,
          method: 'POST',
          path: mobileRouteHelpers.conversationCancel('conv-1'),
          headers: {
            Host: s2.transport.host,
            Origin: s2.transport.origin,
            Cookie: cp2,
            [CSRF_HEADER_NAME]: pj2.data.csrfToken,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({}),
        });
        assert.equal(cRes.status, 200);
        const cj = JSON.parse(cRes.body) as MobileApiResponse<CancelTurnResponse>;
        assert.equal(cj.ok, true);
        if (cj.ok) {
          assert.equal(cj.data.cancelled, true);
          assert.equal(cj.data.runState, 'RUN_STATE_CANCELLING');
        }
        assert.deepEqual(cancelledIds, ['conv-1']);
      } finally {
        await controller2.dispose();
        rmSync(tmpRoot2, { recursive: true, force: true });
      }
    } finally {
      await controller.dispose();
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('pushes waitingForSubagents over WS and holds queued messages until active subagents finish (unmocked DesktopSyncBackend + MobileHttpServer)', async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'agy-bridge-subagent-e2e-'));
    const dataDir = join(tmpRoot, 'data');
    const mobileUiDir = join(tmpRoot, 'mobile-ui');
    const appDataDir = join(tmpRoot, 'antigravity');
    const configDir = join(tmpRoot, 'config');
    const parentId = 'e2e-parent-001';
    const childId = 'e2e-subagent-001';
    const projectId = 'proj-e2e-sub';
    const csrfToken = 'e2e-sub-ls-csrf';
    const sentMessagesFile = join(tmpRoot, 'sent-messages.jsonl');
    const fakeAgentApi = join(tmpRoot, 'fake-agentapi.mjs');

    mkdirSync(mobileUiDir, { recursive: true });
    mkdirSync(join(configDir, 'projects'), { recursive: true });
    mkdirSync(join(appDataDir, 'brain', parentId, '.system_generated', 'logs'), {
      recursive: true,
    });
    writeFileSync(join(mobileUiDir, 'index.html'), '<!doctype html><html><body>ok</body></html>');
    writeFileSync(
      join(configDir, 'projects', `${projectId}.json`),
      JSON.stringify({ id: projectId, name: 'Subagent E2E', projectResources: { resources: [] } }),
    );
    writeFileSync(
      join(appDataDir, 'brain', parentId, '.system_generated', 'logs', 'transcript.jsonl'),
      JSON.stringify({
        step_index: 0,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-25T10:00:00Z',
        content: `Created the following subagent:\n{\n  "conversationId": "${childId}"\n}`,
      }) + '\n',
    );
    writeFileSync(
      fakeAgentApi,
      `#!/usr/bin/env node\nimport { appendFileSync } from 'node:fs';\nconst args = process.argv.slice(2);\nappendFileSync(${JSON.stringify(sentMessagesFile)}, JSON.stringify({ id: args[args.length - 2], content: args[args.length - 1], asUser: args.includes('--as-user') }) + '\\n');\nprocess.stdout.write(JSON.stringify({ ok: true }));\n`,
      { mode: 0o755 },
    );

    const states = new Map<string, string>([
      [parentId, 'RUN_STATE_RUNNING'],
      [childId, 'RUN_STATE_RUNNING'],
    ]);

    const lsServer = createHttpServer((req, res) => {
      if (req.headers['x-antigravity-csrf-token'] !== csrfToken) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end('{}');
        return;
      }
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<
          string,
          unknown
        >;
        if (req.url === '/product.v1.ConversationService/ListConversations') {
          if (body.parentConversationId === parentId) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                conversations: [
                  {
                    id: childId,
                    metadata: {
                      createTime: '2026-12-25T10:00:00Z',
                      projectId,
                      parentConversationId: parentId,
                      rootConversationId: parentId,
                    },
                    annotations: {},
                    state: {
                      runState: states.get(childId),
                      updateTime: '2026-12-25T10:00:05Z',
                    },
                  },
                ],
              }),
            );
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              conversations: [
                {
                  id: parentId,
                  metadata: {
                    createTime: '2026-12-25T10:00:00Z',
                    projectId,
                    rootConversationId: parentId,
                  },
                  annotations: { title: 'Orchestrator' },
                  state: {
                    runState: states.get(parentId),
                    updateTime: '2026-12-25T10:00:05Z',
                  },
                },
              ],
            }),
          );
          return;
        }
        if (req.url === '/product.v1.ConversationService/GetConversation') {
          const cid = String(body.conversationId ?? '');
          if (cid === parentId) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                id: parentId,
                metadata: {
                  createTime: '2026-12-25T10:00:00Z',
                  projectId,
                  rootConversationId: parentId,
                },
                annotations: { title: 'Orchestrator' },
                state: {
                  runState: states.get(parentId),
                  updateTime: '2026-12-25T10:00:05Z',
                },
              }),
            );
            return;
          }
          if (cid === childId) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                id: childId,
                metadata: {
                  createTime: '2026-12-25T10:00:00Z',
                  projectId,
                  parentConversationId: parentId,
                  rootConversationId: parentId,
                },
                annotations: {},
                state: {
                  runState: states.get(childId),
                  updateTime: '2026-12-25T10:00:05Z',
                },
              }),
            );
            return;
          }
        }
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end('{}');
      });
    });

    await new Promise<void>((resolvePromise) => {
      lsServer.listen(0, '127.0.0.1', () => resolvePromise());
    });
    const lsAddr = lsServer.address();
    assert.ok(lsAddr && typeof lsAddr === 'object');

    const backend = createDesktopSyncBackend({
      lsAddress: `127.0.0.1:${lsAddr.port}`,
      csrfToken,
      agentApiExe: fakeAgentApi,
      appDataDir,
      configDir,
      runStatePollMs: 60,
      watchFallbackPollMs: 120,
      subagentCacheTtlMs: 5000,
    });

    const controller = new BridgeController({
      dataDir,
      backend,
      mobileUiDir,
      env: { ...process.env, [ENV_ALLOW_LOOPBACK]: '1' },
      disableAutoUpdateScheduler: true,
    });

    try {
      const status = await controller.start({ mode: 'loopback' });
      assert.ok(status.transport && status.pairing);
      const pairCode = new URL(status.pairing.pairUrl).hash.slice(3);

      const pairRes = await rawHttp({
        port: status.transport.localPort,
        method: 'POST',
        path: MOBILE_ROUTES.PAIR_EXCHANGE,
        headers: {
          Host: status.transport.host,
          Origin: status.transport.origin,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ code: pairCode }),
      });
      const pairJson = JSON.parse(pairRes.body) as MobileApiResponse<PairExchangeResponse>;
      assert.equal(pairJson.ok, true);
      if (!pairJson.ok) return;
      const setCookie = pairRes.headers['set-cookie'];
      const cookiePair = (Array.isArray(setCookie) ? setCookie[0] : setCookie ?? '').split(';')[0] ?? '';

      const wsEvents: WsServerEvent[] = [];
      const ws = new WebSocket(`ws://127.0.0.1:${status.transport.localPort}${WS_PATH}`, {
        headers: {
          Host: status.transport.host,
          Origin: status.transport.origin,
          Cookie: cookiePair,
        },
      });
      await new Promise<void>((resolvePromise, rejectPromise) => {
        ws.once('open', () => resolvePromise());
        ws.once('error', rejectPromise);
      });
      ws.on('message', (data) => {
        wsEvents.push(JSON.parse(data.toString()) as WsServerEvent);
      });
      ws.send(JSON.stringify({ type: 'subscribe', conversationId: parentId, afterStepIndex: 0 }));

      const waitUntil = (pred: () => boolean, timeoutMs = 2500) =>
        new Promise<void>((resolvePromise, rejectPromise) => {
          const start = Date.now();
          const timer = setInterval(() => {
            if (pred()) {
              clearInterval(timer);
              resolvePromise();
            } else if (Date.now() - start > timeoutMs) {
              clearInterval(timer);
              rejectPromise(new Error('Timed out waiting for WS condition'));
            }
          }, 25);
        });

      try {
        await waitUntil(() =>
          wsEvents.some(
            (e) =>
              e.type === 'conversation_state' &&
              e.conversationId === parentId &&
              e.runState === 'RUN_STATE_RUNNING' &&
              !e.waitingForSubagents,
          ),
        );

        // Main agent goes IDLE while subagent keeps running -> WS must emit waitingForSubagents=true
        states.set(parentId, 'RUN_STATE_IDLE');
        await waitUntil(() =>
          wsEvents.some(
            (e) =>
              e.type === 'conversation_state' &&
              e.conversationId === parentId &&
              e.runState === 'RUN_STATE_RUNNING' &&
              e.waitingForSubagents === true &&
              e.activeSubagentCount === 1,
          ),
        );

        // Enqueue a follow-up message while waiting for subagent -> must NOT drain prematurely
        const enqRes = await rawHttp({
          port: status.transport.localPort,
          method: 'POST',
          path: mobileRouteHelpers.conversationQueue(parentId),
          headers: {
            Host: status.transport.host,
            Origin: status.transport.origin,
            Cookie: cookiePair,
            [CSRF_HEADER_NAME]: pairJson.data.csrfToken,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ content: 'Follow-up after subagent finishes' }),
        });
        assert.equal(enqRes.status, 201);

        await new Promise((r) => setTimeout(r, 250));
        assert.equal(
          existsSync(sentMessagesFile),
          false,
          'Queued message must stay queued while subagent is still running',
        );

        // Subagent finishes -> WS emits RUN_STATE_IDLE and queued message drains automatically
        states.set(childId, 'RUN_STATE_IDLE');
        await waitUntil(() =>
          wsEvents.some(
            (e) =>
              e.type === 'conversation_state' &&
              e.conversationId === parentId &&
              e.runState === 'RUN_STATE_IDLE' &&
              !e.waitingForSubagents,
          ),
        );
        await waitUntil(() => existsSync(sentMessagesFile));

        const sentLines = readFileSync(sentMessagesFile, 'utf8')
          .trim()
          .split('\n')
          .map((l) => JSON.parse(l) as { id: string; content: string });
        assert.equal(sentLines.length, 1);
        assert.equal(sentLines[0].id, parentId);
        assert.equal(sentLines[0].content, 'Follow-up after subagent finishes');
      } finally {
        ws.close();
      }
    } finally {
      await controller.dispose();
      await new Promise<void>((resolvePromise) => lsServer.close(() => resolvePromise()));
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
