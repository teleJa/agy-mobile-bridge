import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  DATA_FILES,
  ENV_ALLOW_LOOPBACK,
  MOBILE_ROUTES,
  SESSION_COOKIE_NAME,
} from '../../shared/protocol.js';
import type {
  AppUpdateLatestResponse,
  AppUpdateManifest,
  MobileApiResponse,
  TransportInfo,
} from '../../shared/types.js';
import { AuthManager } from '../auth.js';
import type { SessionBackend } from '../backends/types.js';
import { MobileHttpServer } from '../http-server.js';
import { BridgeController } from '../index.js';
import {
  APP_UPDATE_APK_MIME_TYPE,
  APP_UPDATE_DOWNLOAD_FILENAME,
  APP_UPDATE_MANIFEST_FILE,
  isSafeRelativeApkFile,
  parseAppUpdateManifest,
  resolvePublishedAppUpdate,
  toAppUpdateLatestResponse,
} from '../updates.js';

interface RawHttpBinaryResult {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}

function rawHttpBuffer(options: {
  port: number;
  method?: string;
  path: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<RawHttpBinaryResult> {
  return new Promise((resolve, reject) => {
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
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });
      },
    );
    req.on('error', reject);
    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

function sha256Hex(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

function makeManifest(
  apkBytes: Buffer,
  overrides: Partial<Record<keyof AppUpdateManifest, unknown>> = {},
): Record<string, unknown> {
  return {
    schemaVersion: 1,
    packageName: 'work.tbruce.agymobile',
    versionCode: 2,
    versionName: '0.2.0',
    minSdk: 26,
    abi: 'arm64-v8a',
    sizeBytes: apkBytes.length,
    sha256: sha256Hex(apkBytes),
    certSha256: 'a'.repeat(64),
    publishedAt: '2026-12-03T16:40:00Z',
    notes: 'In-app update support over tsnet.',
    apkFile: 'latest.apk',
    ...overrides,
  };
}

function publishFixture(
  dataDir: string,
  apkBytes: Buffer,
  manifestOverrides: Partial<Record<keyof AppUpdateManifest, unknown>> = {},
  options: { writeApk?: boolean; apkFileName?: string } = {},
): { updatesDir: string; manifest: Record<string, unknown>; apkPath: string } {
  const updatesDir = join(dataDir, DATA_FILES.UPDATES_DIR);
  mkdirSync(updatesDir, { recursive: true });
  const apkFileName = options.apkFileName ?? 'latest.apk';
  const apkPath = join(updatesDir, apkFileName);
  if (options.writeApk !== false) {
    writeFileSync(apkPath, apkBytes);
  }
  const manifest = makeManifest(apkBytes, manifestOverrides);
  writeFileSync(
    join(updatesDir, APP_UPDATE_MANIFEST_FILE),
    JSON.stringify(manifest, null, 2),
  );
  return { updatesDir, manifest, apkPath };
}

function createStubBackend(): SessionBackend {
  return {
    id: 'stub-backend',
    name: 'Stub Backend',
    capabilities: {
      listProjects: false,
      listConversations: false,
      readTranscript: false,
      liveStreaming: 'none',
      createConversation: false,
      sendMessage: false,
      cancelTurn: false,
      selectModelOnCreate: false,
      switchModelMidThread: false,
      readArtifacts: false,
      readGitDiff: false,
      toolApprovals: false,
      interactiveQuestions: false,
      uploadImage: false,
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
    async getTranscript(id) {
      return {
        conversationId: id,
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

describe('updates: manifest validation & strict updates/ containment', () => {
  it('returns unavailable when updates dir or manifest.json is missing', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'agy-updates-missing-'));
    try {
      const noDir = resolvePublishedAppUpdate(dataDir);
      assert.equal(noDir.status, 'unavailable');
      assert.equal(noDir.reason, 'missing_updates_dir');
      assert.deepEqual(toAppUpdateLatestResponse(noDir), { available: false });

      mkdirSync(join(dataDir, DATA_FILES.UPDATES_DIR), { recursive: true });
      const noManifest = resolvePublishedAppUpdate(dataDir);
      assert.equal(noManifest.status, 'unavailable');
      assert.equal(noManifest.reason, 'missing_manifest');
      assert.deepEqual(toAppUpdateLatestResponse(noManifest), { available: false });
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('resolves valid manifest + APK and normalizes hex digests to lowercase', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'agy-updates-valid-'));
    try {
      const apkBytes = Buffer.from('PK\x03\x04fake-apk-payload-v2');
      const expectedSha = sha256Hex(apkBytes);
      publishFixture(dataDir, apkBytes, {
        sha256: expectedSha.toUpperCase(),
        certSha256: 'ABCDEF'.repeat(10) + '1234',
      });

      const resolved = resolvePublishedAppUpdate(dataDir);
      assert.equal(resolved.status, 'available');
      assert.equal(resolved.sizeBytes, apkBytes.length);
      assert.equal(resolved.manifest.schemaVersion, 1);
      assert.equal(resolved.manifest.packageName, 'work.tbruce.agymobile');
      assert.equal(resolved.manifest.versionCode, 2);
      assert.equal(resolved.manifest.versionName, '0.2.0');
      assert.equal(resolved.manifest.sha256, expectedSha);
      assert.equal(resolved.manifest.certSha256, ('abcdef'.repeat(10) + '1234'));

      const latest = toAppUpdateLatestResponse(resolved);
      assert.equal(latest.available, true);
      if (latest.available) {
        assert.equal(latest.downloadPath, MOBILE_ROUTES.APP_UPDATE_APK);
        assert.deepEqual(latest.manifest, resolved.manifest);
      }
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('rejects path traversal, absolute paths, and symlink escapes in apkFile and manifest', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'agy-updates-traversal-'));
    try {
      const secretBytes = Buffer.from('secret-outside-updates-dir');
      const outsideFile = join(dataDir, 'outside.apk');
      writeFileSync(outsideFile, secretBytes);

      const badPaths = [
        '../outside.apk',
        'sub/../../outside.apk',
        outsideFile,
        '..\\outside.apk',
        './latest.apk',
        'latest.apk\0.txt',
        '',
      ];
      for (const badPath of badPaths) {
        assert.equal(isSafeRelativeApkFile(badPath), false, `expected unsafe: ${badPath}`);
      }

      for (const badPath of ['../outside.apk', 'sub/../../outside.apk', outsideFile, '..\\outside.apk']) {
        publishFixture(dataDir, secretBytes, { apkFile: badPath }, { writeApk: false });
        const res = resolvePublishedAppUpdate(dataDir);
        assert.equal(res.status, 'unavailable', `must reject apkFile=${badPath}`);
        assert.equal(res.reason, 'invalid_apk_path');
      }

      // Symlink inside updates/ pointing outside updates/ must fail realpathSync containment.
      const updatesDir = join(dataDir, DATA_FILES.UPDATES_DIR);
      const symlinkApk = join(updatesDir, 'escape-link.apk');
      symlinkSync(outsideFile, symlinkApk);
      publishFixture(
        dataDir,
        secretBytes,
        { apkFile: 'escape-link.apk' },
        { writeApk: false },
      );
      const symlinkRes = resolvePublishedAppUpdate(dataDir);
      assert.equal(symlinkRes.status, 'unavailable');
      assert.equal(symlinkRes.reason, 'invalid_apk_path');

      // Symlinked manifest.json pointing outside updates/ must also be rejected.
      const outsideManifest = join(dataDir, 'outside-manifest.json');
      writeFileSync(outsideManifest, JSON.stringify(makeManifest(secretBytes)));
      rmSync(join(updatesDir, APP_UPDATE_MANIFEST_FILE), { force: true });
      symlinkSync(outsideManifest, join(updatesDir, APP_UPDATE_MANIFEST_FILE));
      const manifestSymlinkRes = resolvePublishedAppUpdate(dataDir);
      assert.equal(manifestSymlinkRes.status, 'unavailable');
      assert.equal(manifestSymlinkRes.reason, 'invalid_manifest');
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('rejects missing APK, directories, size mismatches, and malformed manifests', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'agy-updates-invalid-'));
    try {
      const apkBytes = Buffer.from('0123456789abcdef');

      // Missing APK
      publishFixture(dataDir, apkBytes, {}, { writeApk: false });
      const missingApk = resolvePublishedAppUpdate(dataDir);
      assert.equal(missingApk.status, 'unavailable');
      assert.equal(missingApk.reason, 'missing_apk');

      // Size mismatch
      publishFixture(dataDir, apkBytes, { sizeBytes: apkBytes.length + 1 });
      const sizeMismatch = resolvePublishedAppUpdate(dataDir);
      assert.equal(sizeMismatch.status, 'unavailable');
      assert.equal(sizeMismatch.reason, 'size_mismatch');

      // Directory in place of APK file
      const updatesDir = join(dataDir, DATA_FILES.UPDATES_DIR);
      mkdirSync(join(updatesDir, 'dir-as-apk'), { recursive: true });
      publishFixture(
        dataDir,
        apkBytes,
        { apkFile: 'dir-as-apk' },
        { writeApk: false },
      );
      const dirRes = resolvePublishedAppUpdate(dataDir);
      assert.equal(dirRes.status, 'unavailable');
      assert.equal(dirRes.reason, 'not_a_file');

      // Schema validation checks
      assert.equal(parseAppUpdateManifest(makeManifest(apkBytes, { schemaVersion: 2 })).ok, false);
      assert.equal(parseAppUpdateManifest(makeManifest(apkBytes, { sha256: 'not-hex' })).ok, false);
      assert.equal(parseAppUpdateManifest(makeManifest(apkBytes, { certSha256: '1234' })).ok, false);
      assert.equal(parseAppUpdateManifest(makeManifest(apkBytes, { sizeBytes: 0 })).ok, false);
      assert.equal(parseAppUpdateManifest(makeManifest(apkBytes, { versionCode: 0 })).ok, false);
      assert.equal(parseAppUpdateManifest(makeManifest(apkBytes, { publishedAt: 'invalid-date' })).ok, false);

      // Corrupt JSON on disk
      writeFileSync(join(updatesDir, APP_UPDATE_MANIFEST_FILE), '{broken-json');
      const corrupt = resolvePublishedAppUpdate(dataDir);
      assert.equal(corrupt.status, 'unavailable');
      assert.equal(corrupt.reason, 'invalid_manifest');
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe('updates HTTP endpoints: auth, Host allowlist, streaming & safety', () => {
  it('enforces Host 421, Tailscale-user or session cookie auth vs 401, and streams APK with exact headers', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'agy-updates-http-'));
    const transportHost = 'macbook.tail1234.ts.net:8443';
    const transportOrigin = `https://${transportHost}`;
    const transport: TransportInfo = {
      mode: 'tailscale',
      origin: transportOrigin,
      wsUrl: `wss://${transportHost}/ws`,
      host: transportHost,
      localPort: 0,
      httpsPort: 8443,
      isHttps: true,
      tailscaleNode: 'macbook',
      tailscaleIp: '100.64.0.10',
    };

    const auth = new AuthManager({ dataDir });
    const server = new MobileHttpServer({
      backend: createStubBackend(),
      auth,
      getTransport: () => transport,
      isReadOnly: () => false,
      dataDir,
    });

    try {
      const port = await server.listen();
      transport.localPort = port;

      // 1. Wrong Host header -> 421 on both endpoints even with tailscale-user-login
      const wrongHostLatest = await rawHttpBuffer({
        port,
        path: MOBILE_ROUTES.APP_UPDATE_LATEST,
        headers: {
          Host: 'evil.example.com:8443',
          'tailscale-user-login': 'user@example.com',
        },
      });
      assert.equal(wrongHostLatest.status, 421);
      assert.equal(wrongHostLatest.headers['cache-control'], 'no-store');

      const wrongHostApk = await rawHttpBuffer({
        port,
        path: MOBILE_ROUTES.APP_UPDATE_APK,
        headers: {
          Host: 'evil.example.com:8443',
          'tailscale-user-login': 'user@example.com',
        },
      });
      assert.equal(wrongHostApk.status, 421);

      // 2. Unauthenticated in Tailscale mode -> 401 UNAUTHORIZED
      const unauthLatest = await rawHttpBuffer({
        port,
        path: MOBILE_ROUTES.APP_UPDATE_LATEST,
        headers: { Host: transportHost },
      });
      assert.equal(unauthLatest.status, 401);
      assert.equal(unauthLatest.headers['cache-control'], 'no-store');
      const unauthBody = JSON.parse(unauthLatest.body.toString('utf8')) as MobileApiResponse<unknown>;
      assert.equal(unauthBody.ok, false);
      if (!unauthBody.ok) {
        assert.equal(unauthBody.code, 'UNAUTHORIZED');
      }

      const blankTsHeader = await rawHttpBuffer({
        port,
        path: MOBILE_ROUTES.APP_UPDATE_LATEST,
        headers: { Host: transportHost, 'tailscale-user-login': '   ' },
      });
      assert.equal(blankTsHeader.status, 401);

      const badCookie = await rawHttpBuffer({
        port,
        path: MOBILE_ROUTES.APP_UPDATE_APK,
        headers: {
          Host: transportHost,
          Cookie: `${SESSION_COOKIE_NAME}=invalid-session-token-1234567890`,
        },
      });
      assert.equal(badCookie.status, 401);

      const unauthHeadApk = await rawHttpBuffer({
        port,
        method: 'HEAD',
        path: MOBILE_ROUTES.APP_UPDATE_APK,
        headers: { Host: transportHost },
      });
      assert.equal(unauthHeadApk.status, 401);
      assert.equal(unauthHeadApk.body.length, 0);

      // 3. Missing manifest with verified Tailscale peer -> latest 200 available=false, apk 404
      const tsHeaders = {
        Host: transportHost,
        'tailscale-user-login': 'user@example.com',
      };

      const missingLatestRes = await rawHttpBuffer({
        port,
        path: MOBILE_ROUTES.APP_UPDATE_LATEST,
        headers: tsHeaders,
      });
      assert.equal(missingLatestRes.status, 200);
      assert.equal(missingLatestRes.headers['cache-control'], 'no-store');
      const missingLatestJson = JSON.parse(
        missingLatestRes.body.toString('utf8'),
      ) as MobileApiResponse<AppUpdateLatestResponse>;
      assert.deepEqual(missingLatestJson, { ok: true, data: { available: false } });

      const missingApkGet = await rawHttpBuffer({
        port,
        path: MOBILE_ROUTES.APP_UPDATE_APK,
        headers: tsHeaders,
      });
      assert.equal(missingApkGet.status, 404);
      assert.equal(missingApkGet.headers['cache-control'], 'no-store');
      const missingApkJson = JSON.parse(missingApkGet.body.toString('utf8')) as MobileApiResponse<unknown>;
      assert.equal(missingApkJson.ok, false);
      if (!missingApkJson.ok) {
        assert.equal(missingApkJson.code, 'NOT_FOUND');
      }

      const missingApkHead = await rawHttpBuffer({
        port,
        method: 'HEAD',
        path: MOBILE_ROUTES.APP_UPDATE_APK,
        headers: tsHeaders,
      });
      assert.equal(missingApkHead.status, 404);
      assert.equal(missingApkHead.body.length, 0);

      // 4. Publish valid multi-chunk APK (256 KiB) + manifest -> verify latest, HEAD, and streamed GET
      const apkPayload = randomBytes(256 * 1024 + 137);
      const apkSha = sha256Hex(apkPayload);
      publishFixture(dataDir, apkPayload, {
        versionCode: 7,
        versionName: '0.7.0',
        notes: 'Added streaming updater.',
      });

      const validLatestRes = await rawHttpBuffer({
        port,
        path: MOBILE_ROUTES.APP_UPDATE_LATEST,
        headers: tsHeaders,
      });
      assert.equal(validLatestRes.status, 200);
      assert.equal(validLatestRes.headers['cache-control'], 'no-store');
      const validLatestJson = JSON.parse(
        validLatestRes.body.toString('utf8'),
      ) as MobileApiResponse<AppUpdateLatestResponse>;
      assert.equal(validLatestJson.ok, true);
      if (validLatestJson.ok) {
        assert.equal(validLatestJson.data.available, true);
        if (validLatestJson.data.available) {
          assert.equal(validLatestJson.data.downloadPath, MOBILE_ROUTES.APP_UPDATE_APK);
          assert.equal(validLatestJson.data.manifest.versionCode, 7);
          assert.equal(validLatestJson.data.manifest.versionName, '0.7.0');
          assert.equal(validLatestJson.data.manifest.sizeBytes, apkPayload.length);
          assert.equal(validLatestJson.data.manifest.sha256, apkSha);
        }
      }

      // HEAD /api/app-update/apk
      const apkHeadRes = await rawHttpBuffer({
        port,
        method: 'HEAD',
        path: MOBILE_ROUTES.APP_UPDATE_APK,
        headers: tsHeaders,
      });
      assert.equal(apkHeadRes.status, 200);
      assert.equal(apkHeadRes.body.length, 0);
      assert.equal(apkHeadRes.headers['content-type'], APP_UPDATE_APK_MIME_TYPE);
      assert.equal(apkHeadRes.headers['content-length'], String(apkPayload.length));
      assert.equal(
        apkHeadRes.headers['content-disposition'],
        `attachment; filename="${APP_UPDATE_DOWNLOAD_FILENAME}"`,
      );
      assert.equal(apkHeadRes.headers['x-apk-sha256'], apkSha);
      assert.equal(apkHeadRes.headers['x-apk-version-code'], '7');
      assert.equal(apkHeadRes.headers['cache-control'], 'no-store');

      // GET /api/app-update/apk (streamed)
      const apkGetRes = await rawHttpBuffer({
        port,
        method: 'GET',
        path: MOBILE_ROUTES.APP_UPDATE_APK,
        headers: tsHeaders,
      });
      assert.equal(apkGetRes.status, 200);
      assert.equal(apkGetRes.headers['content-type'], APP_UPDATE_APK_MIME_TYPE);
      assert.equal(apkGetRes.headers['content-length'], String(apkPayload.length));
      assert.equal(
        apkGetRes.headers['content-disposition'],
        `attachment; filename="${APP_UPDATE_DOWNLOAD_FILENAME}"`,
      );
      assert.equal(apkGetRes.headers['x-apk-sha256'], apkSha);
      assert.equal(apkGetRes.headers['x-apk-version-code'], '7');
      assert.equal(apkGetRes.headers['cache-control'], 'no-store');
      assert.equal(apkGetRes.body.length, apkPayload.length);
      assert.equal(sha256Hex(apkGetRes.body), apkSha);
      assert.equal(Buffer.compare(apkGetRes.body, apkPayload), 0);

      // 5. Session cookie auth WITHOUT tailscale-user-login header is also allowed
      const qr = auth.generatePairingQr(transportOrigin);
      const code = new URL(qr.pairUrl).hash.replace(/^#c=/, '');
      const redeemed = auth.redeemPairingCode({
        code,
        deviceName: 'Pixel Test',
        userAgent: 'AgyMobile/0.1',
        ip: '100.64.0.22',
        transport: 'tailscale',
        tailscaleUser: 'user@example.com',
      });
      assert.equal(redeemed.ok, true);
      if (!redeemed.ok) throw new Error('expected redeem success');

      const cookieOnlyLatest = await rawHttpBuffer({
        port,
        path: MOBILE_ROUTES.APP_UPDATE_LATEST,
        headers: {
          Host: transportHost,
          Cookie: `${SESSION_COOKIE_NAME}=${redeemed.sessionToken}`,
        },
      });
      assert.equal(cookieOnlyLatest.status, 200);
      const cookieLatestJson = JSON.parse(
        cookieOnlyLatest.body.toString('utf8'),
      ) as MobileApiResponse<AppUpdateLatestResponse>;
      assert.equal(cookieLatestJson.ok, true);
      if (cookieLatestJson.ok) {
        assert.equal(cookieLatestJson.data.available, true);
      }

      const cookieOnlyApk = await rawHttpBuffer({
        port,
        path: MOBILE_ROUTES.APP_UPDATE_APK,
        headers: {
          Host: transportHost,
          Cookie: `${SESSION_COOKIE_NAME}=${redeemed.sessionToken}`,
        },
      });
      assert.equal(cookieOnlyApk.status, 200);
      assert.equal(sha256Hex(cookieOnlyApk.body), apkSha);

      // 6. Disallowed methods -> 405
      const postLatest = await rawHttpBuffer({
        port,
        method: 'POST',
        path: MOBILE_ROUTES.APP_UPDATE_LATEST,
        headers: {
          ...tsHeaders,
          Origin: transportOrigin,
        },
      });
      assert.equal(postLatest.status, 405);

      // 7. Path traversal in apkFile rejected over HTTP (never leaks outside file)
      const outsideSecret = Buffer.from('super-secret-data-outside-updates');
      writeFileSync(join(dataDir, 'secret.apk'), outsideSecret);
      publishFixture(
        dataDir,
        outsideSecret,
        { apkFile: '../secret.apk' },
        { writeApk: false },
      );

      const traversalLatest = await rawHttpBuffer({
        port,
        path: MOBILE_ROUTES.APP_UPDATE_LATEST,
        headers: tsHeaders,
      });
      assert.equal(traversalLatest.status, 200);
      assert.deepEqual(
        JSON.parse(traversalLatest.body.toString('utf8')),
        { ok: true, data: { available: false } },
      );

      const traversalApk = await rawHttpBuffer({
        port,
        path: MOBILE_ROUTES.APP_UPDATE_APK,
        headers: tsHeaders,
      });
      assert.equal(traversalApk.status, 404);
      assert.equal(traversalApk.body.toString('utf8').includes('super-secret'), false);

      // 8. Size mismatch rejected over HTTP
      publishFixture(dataDir, apkPayload, { sizeBytes: apkPayload.length + 42 });
      const mismatchLatest = await rawHttpBuffer({
        port,
        path: MOBILE_ROUTES.APP_UPDATE_LATEST,
        headers: tsHeaders,
      });
      assert.equal(mismatchLatest.status, 200);
      assert.deepEqual(
        JSON.parse(mismatchLatest.body.toString('utf8')),
        { ok: true, data: { available: false } },
      );

      const mismatchApk = await rawHttpBuffer({
        port,
        path: MOBILE_ROUTES.APP_UPDATE_APK,
        headers: tsHeaders,
      });
      assert.equal(mismatchApk.status, 404);
    } finally {
      await server.closeAll();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('wires BridgeController dataDir into MobileHttpServer and allows loopback test mode', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'agy-updates-loopback-'));
    const controller = new BridgeController({
      dataDir,
      backend: createStubBackend(),
      env: { ...process.env, [ENV_ALLOW_LOOPBACK]: '1' },
      detectTailscaleFn: async () => ({
        available: false,
        binaryPath: null,
        dnsName: null,
        nodeName: null,
        tailscaleIp: null,
        certDomains: [],
        error: 'disabled in loopback test',
      }),
    });

    try {
      const status = await controller.start({ mode: 'loopback' });
      assert.ok(status.transport);
      const { localPort, host } = status.transport;

      const apkBytes = Buffer.from('PK\x03\x04loopback-apk-test');
      const apkSha = sha256Hex(apkBytes);
      publishFixture(dataDir, apkBytes, { versionCode: 3, versionName: '0.3.0' });

      // Wrong Host is still rejected with 421 in loopback mode
      const badHost = await rawHttpBuffer({
        port: localPort,
        path: MOBILE_ROUTES.APP_UPDATE_LATEST,
        headers: { Host: 'attacker.invalid' },
      });
      assert.equal(badHost.status, 421);

      // Loopback mode allows unauthenticated check & APK download with valid Host
      const latestRes = await rawHttpBuffer({
        port: localPort,
        path: MOBILE_ROUTES.APP_UPDATE_LATEST,
        headers: { Host: host },
      });
      assert.equal(latestRes.status, 200);
      const latestJson = JSON.parse(
        latestRes.body.toString('utf8'),
      ) as MobileApiResponse<AppUpdateLatestResponse>;
      assert.equal(latestJson.ok, true);
      if (latestJson.ok) {
        assert.equal(latestJson.data.available, true);
        if (latestJson.data.available) {
          assert.equal(latestJson.data.manifest.versionCode, 3);
        }
      }

      const apkRes = await rawHttpBuffer({
        port: localPort,
        path: MOBILE_ROUTES.APP_UPDATE_APK,
        headers: { Host: host },
      });
      assert.equal(apkRes.status, 200);
      assert.equal(apkRes.headers['x-apk-sha256'], apkSha);
      assert.equal(apkRes.headers['x-apk-version-code'], '3');
      assert.equal(Buffer.compare(apkRes.body, apkBytes), 0);
    } finally {
      await controller.dispose();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
