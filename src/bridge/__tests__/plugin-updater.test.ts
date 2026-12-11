import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import {
  CONTROL_AUTH_HEADER,
  CONTROL_ROUTES,
  DATA_FILES,
  PLUGIN_GITHUB_REPO,
  PLUGIN_NAME,
} from '../../shared/protocol.js';
import type { BridgeStatus, ControlApiResponse, ConversationSummary } from '../../shared/types.js';
import type { SessionBackend } from '../backends/types.js';
import { ControlApiServer } from '../control-api.js';
import { BRIDGE_VERSION, BridgeController } from '../index.js';
import {
  checkForPluginUpdate,
  compareSemver,
  DEV_REPO_INSTALL_ERROR,
  installPluginUpdate,
  isAllowedAssetUrl,
  isAllowedGitHubUrl,
  isNoProxyHost,
  isSameMajorVersion,
  parseProxyUrl,
  parseScutilProxyOutput,
  parseSemver,
  parseSha256Sums,
  PluginUpdateManager,
  type HttpFetcher,
} from '../plugin-updater.js';

function sha256OfBuffer(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

function writePluginTree(
  pluginDir: string,
  version: string,
  options: { omitArtifact?: string; name?: string } = {},
): void {
  mkdirSync(join(pluginDir, 'dist', 'desktop-ui'), { recursive: true });
  mkdirSync(join(pluginDir, 'dist', 'mobile-ui'), { recursive: true });
  mkdirSync(join(pluginDir, 'sidecars', 'bridge'), { recursive: true });

  writeFileSync(
    join(pluginDir, 'plugin.json'),
    JSON.stringify(
      {
        name: options.name ?? PLUGIN_NAME,
        version,
      },
      null,
      2,
    ),
    'utf8',
  );
  writeFileSync(join(pluginDir, 'mcp_config.json'), '{"mcpServers":{}}', 'utf8');
  writeFileSync(join(pluginDir, 'sidecars', 'bridge', 'sidecar.json'), '{"id":"bridge"}', 'utf8');

  const artifacts: Record<string, string> = {
    'dist/bridge-sidecar.mjs': `// bridge-sidecar v${version}\nexport const v = "${version}";\n`,
    'dist/mcp-server.mjs': `// mcp-server v${version}\nexport const v = "${version}";\n`,
    'dist/desktop-ui/panel.html': `<!doctype html><html><body>panel v${version}</body></html>`,
    'dist/mobile-ui/index.html': `<!doctype html><html><body>mobile v${version}</body></html>`,
  };
  for (const [rel, content] of Object.entries(artifacts)) {
    if (options.omitArtifact === rel) continue;
    writeFileSync(join(pluginDir, rel), content, 'utf8');
  }
}

function buildRealPluginZip(
  version: string,
  options: { omitArtifact?: string; name?: string } = {},
): { zipBuffer: Buffer; sha256: string } {
  const workDir = mkdtempSync(join(tmpdir(), 'agy-zip-build-'));
  try {
    const stageDir = join(workDir, 'stage');
    const pluginDir = join(stageDir, 'plugin');
    writePluginTree(pluginDir, version, options);
    writeFileSync(join(stageDir, 'install.sh'), '#!/bin/sh\necho ok\n', 'utf8');

    const zipPath = join(workDir, `${PLUGIN_NAME}-plugin-v${version}.zip`);
    execFileSync('zip', ['-rq', zipPath, 'plugin', 'install.sh'], {
      cwd: stageDir,
    });
    const zipBuffer = readFileSync(zipPath);
    return { zipBuffer, sha256: sha256OfBuffer(zipBuffer) };
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

/**
 * Minimal pure-JS ZIP writer (STORE method) used in security tests to craft
 * archives with arbitrary entry names (e.g. `../../evil.txt`) or UNIX symlink
 * external attributes without depending on platform `zip` flags.
 */
function buildCraftedZip(
  entries: Array<{ name: string; content: string; isSymlink?: boolean }>,
): Buffer {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf: Buffer): number => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i += 1) {
      c = crcTable[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
    }
    return (c ^ 0xffffffff) >>> 0;
  };

  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const dataBuf = Buffer.from(entry.content, 'utf8');
    const crc = crc32(dataBuf);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(0, 8); // STORE
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(dataBuf.length, 18);
    localHeader.writeUInt32LE(dataBuf.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuf, dataBuf);

    const cdHeader = Buffer.alloc(46);
    cdHeader.writeUInt32LE(0x02014b50, 0);
    cdHeader.writeUInt16LE((3 << 8) | 20, 4); // UNIX host OS (3)
    cdHeader.writeUInt16LE(20, 6);
    cdHeader.writeUInt16LE(0, 8);
    cdHeader.writeUInt16LE(0, 10); // STORE
    cdHeader.writeUInt16LE(0, 12);
    cdHeader.writeUInt16LE(0, 14);
    cdHeader.writeUInt32LE(crc, 16);
    cdHeader.writeUInt32LE(dataBuf.length, 20);
    cdHeader.writeUInt32LE(dataBuf.length, 24);
    cdHeader.writeUInt16LE(nameBuf.length, 28);
    cdHeader.writeUInt16LE(0, 30);
    cdHeader.writeUInt16LE(0, 32);
    cdHeader.writeUInt16LE(0, 34);
    cdHeader.writeUInt16LE(0, 36);
    const unixMode = entry.isSymlink ? 0o120777 : 0o100644;
    cdHeader.writeUInt32LE((unixMode << 16) >>> 0, 38);
    cdHeader.writeUInt32LE(offset, 42);

    centralParts.push(cdHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + dataBuf.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

function createStubBackend(
  listConversationsImpl: () => Promise<{ conversations: ConversationSummary[] }>,
): SessionBackend {
  return {
    id: 'stub',
    name: 'Stub',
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
      return listConversationsImpl();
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

describe('plugin-updater pure helpers', () => {
  it('parses and compares semver strictly and checks major version compatibility', () => {
    assert.deepEqual(parseSemver('v0.6.0'), {
      major: 0,
      minor: 6,
      patch: 0,
      prerelease: [],
      normalized: '0.6.0',
    });
    assert.deepEqual(parseSemver('0.7.0-beta.1+exp.sha.5114f85'), {
      major: 0,
      minor: 7,
      patch: 0,
      prerelease: ['beta', '1'],
      build: 'exp.sha.5114f85',
      normalized: '0.7.0-beta.1',
    });

    for (const invalid of ['', '   ', '0.6', 'v01.0.0', '1.0.0-01', 'abc', '1.2.3.4']) {
      assert.equal(parseSemver(invalid), null, `Expected invalid semver: ${invalid}`);
    }

    assert.equal(compareSemver('v0.6.0', '0.6.0'), 0);
    assert.equal(compareSemver('0.7.0-beta.1', '0.7.0'), -1);
    assert.equal(compareSemver('0.7.0-beta.2', '0.7.0-beta.10'), -1);
    assert.equal(compareSemver('0.7.0-rc.1', '0.7.0-beta.9'), 1);
    assert.equal(compareSemver('0.7.0', '0.6.9'), 1);
    assert.equal(compareSemver('1.0.0', '0.99.99'), 1);
    assert.throws(() => compareSemver('bad', '0.6.0'));

    assert.equal(isSameMajorVersion('0.6.0', '0.7.0'), true);
    assert.equal(isSameMajorVersion('v0.6.0', '0.7.1-beta.1'), true);
    assert.equal(isSameMajorVersion('0.6.0', '1.0.0'), false);
    assert.equal(isSameMajorVersion('1.2.0', '2.0.0'), false);
    assert.equal(isSameMajorVersion('bad', '0.7.0'), false);
  });

  it('enforces strict HTTPS GitHub & asset URL allowlists', () => {
    assert.equal(
      isAllowedGitHubUrl(`https://api.github.com/repos/${PLUGIN_GITHUB_REPO}/releases/latest`),
      true,
    );
    assert.equal(
      isAllowedGitHubUrl(`https://github.com/${PLUGIN_GITHUB_REPO}/releases/latest`),
      true,
    );
    assert.equal(
      isAllowedGitHubUrl(`https://github.com/${PLUGIN_GITHUB_REPO}/releases.atom`),
      true,
    );
    assert.equal(
      isAllowedAssetUrl(
        `https://github.com/${PLUGIN_GITHUB_REPO}/releases/download/v0.7.0/agy-mobile-bridge-plugin-v0.7.0.zip`,
      ),
      true,
    );
    assert.equal(
      isAllowedAssetUrl(
        'https://objects.githubusercontent.com/github-production-release-asset-123/asset.zip?X-Amz-Algorithm=AWS4',
      ),
      true,
    );

    const rejectedAssetUrls = [
      `http://github.com/${PLUGIN_GITHUB_REPO}/releases/download/v0.7.0/a.zip`,
      `https://github.com:443/${PLUGIN_GITHUB_REPO}/releases/download/v0.7.0/a.zip`,
      `https://github.com:8443/${PLUGIN_GITHUB_REPO}/releases/download/v0.7.0/a.zip`,
      `https://user:pass@github.com/${PLUGIN_GITHUB_REPO}/releases/download/v0.7.0/a.zip`,
      `https://evil.com/${PLUGIN_GITHUB_REPO}/releases/download/v0.7.0/a.zip`,
      `https://github.com.evil.com/${PLUGIN_GITHUB_REPO}/releases/download/v0.7.0/a.zip`,
      'https://githubusercontent.com/some/asset.zip',
      `https://github.com/other/repo/releases/download/v0.7.0/a.zip`,
      `https://github.com/${PLUGIN_GITHUB_REPO}/releases/tag/v0.7.0`,
      `https://github.com/${PLUGIN_GITHUB_REPO}/releases/download/v0.7.0/../../other/repo/a.zip`,
      `https://github.com/${PLUGIN_GITHUB_REPO}/releases/download/%2e%2e/a.zip`,
      `https://objects.githubusercontent.com/foo\\bar.zip`,
    ];
    for (const url of rejectedAssetUrls) {
      assert.equal(isAllowedAssetUrl(url), false, `Expected rejected asset URL: ${url}`);
    }

    const rejectedGitHubUrls = [
      `http://api.github.com/repos/${PLUGIN_GITHUB_REPO}/releases/latest`,
      `https://api.github.com:443/repos/${PLUGIN_GITHUB_REPO}/releases/latest`,
      `https://user@api.github.com/repos/${PLUGIN_GITHUB_REPO}/releases/latest`,
      `https://api.github.com/repos/other/repo/releases/latest`,
      `https://evil.example/repos/${PLUGIN_GITHUB_REPO}/releases/latest`,
      `https://github.com/${PLUGIN_GITHUB_REPO}/releases/../archive/main.zip`,
    ];
    for (const url of rejectedGitHubUrls) {
      assert.equal(isAllowedGitHubUrl(url), false, `Expected rejected GitHub URL: ${url}`);
    }
  });

  it('parses SHA256SUMS.txt accurately (handles * prefix and CRLF)', () => {
    const hashA = 'a'.repeat(64);
    const hashB = 'B'.repeat(64);
    const sums = [
      '# generated by release workflow',
      `${hashA}  agy-mobile-connect-v0.7.0-arm64.apk`,
      `${hashB} *agy-mobile-bridge-plugin-v0.7.0.zip`,
      '',
    ].join('\r\n');

    assert.equal(
      parseSha256Sums(sums, 'agy-mobile-bridge-plugin-v0.7.0.zip'),
      'b'.repeat(64),
    );
    assert.equal(parseSha256Sums(sums, 'missing.zip'), null);
    assert.equal(parseSha256Sums(sums, '../agy-mobile-bridge-plugin-v0.7.0.zip'), null);

    // Conflicting entries for same filename must fail closed
    const conflicting = `${'a'.repeat(64)}  file.zip\n${'c'.repeat(64)}  file.zip\n`;
    assert.equal(parseSha256Sums(conflicting, 'file.zip'), null);
  });

  it('parses proxy URLs, NO_PROXY rules, and macOS scutil --proxy output', () => {
    const p1 = parseProxyUrl('http://127.0.0.1:8080');
    assert.deepEqual(p1, { protocol: 'http:', host: '127.0.0.1', port: 8080 });
    const p6 = parseProxyUrl('http://[::1]:3128');
    assert.deepEqual(p6, { protocol: 'http:', host: '::1', port: 3128 });
    assert.equal(parseProxyUrl('socks5://127.0.0.1:1080'), null);

    assert.equal(isNoProxyHost('localhost', 'localhost,127.0.0.1,::1,.internal.corp'), true);
    assert.equal(isNoProxyHost('::1', 'localhost,127.0.0.1,::1,.internal.corp'), true);
    assert.equal(isNoProxyHost('api.internal.corp', 'localhost,.internal.corp'), true);
    assert.equal(isNoProxyHost('api.github.com', 'localhost,.internal.corp'), false);

    const scutilSample = `
<dictionary> {
  ExceptionsList : <array> {
    0 : *.local
    1 : 169.254/16
  }
  HTTPEnable : 1
  HTTPPort : 8080
  HTTPProxy : 127.0.0.1
  HTTPSEnable : 1
  HTTPSPort : 8080
  HTTPSProxy : 127.0.0.1
}
`;
    const parsed = parseScutilProxyOutput(scutilSample);
    assert.deepEqual(parsed, {
      protocol: 'http:',
      host: '127.0.0.1',
      port: 8080,
      exceptions: ['*.local', '169.254/16'],
    });

    const scutilEmptyExceptions = `
<dictionary> {
  ExceptionsList : <array> { }
  HTTPEnable : 1
  HTTPPort : 3128
  HTTPProxy : 127.0.0.1
}
`;
    assert.deepEqual(parseScutilProxyOutput(scutilEmptyExceptions), {
      protocol: 'http:',
      host: '127.0.0.1',
      port: 3128,
      exceptions: [],
    });
  });
});

describe('checkForPluginUpdate channels & rate-limit fallbacks', () => {
  const zipHash = '1'.repeat(64);
  const zipName = `${PLUGIN_NAME}-plugin-v0.7.0.zip`;
  const betaZipName = `${PLUGIN_NAME}-plugin-v0.7.0-beta.2.zip`;
  const betaHash = '2'.repeat(64);

  it('parses stable release, verifies SHA256SUMS, and truncates long release notes', async () => {
    const longBody = 'x'.repeat(5000);
    const fetcher: HttpFetcher = async (url) => {
      if (url === `https://api.github.com/repos/${PLUGIN_GITHUB_REPO}/releases/latest`) {
        return {
          status: 200,
          headers: {},
          body: Buffer.from(
            JSON.stringify({
              tag_name: 'v0.7.0',
              html_url: `https://github.com/${PLUGIN_GITHUB_REPO}/releases/tag/v0.7.0`,
              body: longBody,
              draft: false,
              prerelease: false,
              assets: [
                {
                  name: zipName,
                  browser_download_url: `https://github.com/${PLUGIN_GITHUB_REPO}/releases/download/v0.7.0/${zipName}`,
                },
                {
                  name: 'SHA256SUMS.txt',
                  browser_download_url: `https://github.com/${PLUGIN_GITHUB_REPO}/releases/download/v0.7.0/SHA256SUMS.txt`,
                },
              ],
            }),
          ),
        };
      }
      if (url.endsWith('/SHA256SUMS.txt')) {
        return {
          status: 200,
          headers: {},
          body: Buffer.from(`${zipHash}  ${zipName}\n`),
        };
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const res = await checkForPluginUpdate({
      currentVersion: '0.6.0',
      channel: 'stable',
      fetcher,
    });
    assert.equal(res.state, 'available');
    assert.equal(res.latestVersion, '0.7.0');
    assert.equal(res.canInstall, true);
    assert.equal(res.sha256, zipHash);
    assert.equal(res.releaseNotes?.length, 4000);
    assert.equal(res.prerelease, false);
  });

  it('selects highest non-draft semver release on beta channel', async () => {
    const fetcher: HttpFetcher = async (url) => {
      if (url === `https://api.github.com/repos/${PLUGIN_GITHUB_REPO}/releases?per_page=10`) {
        return {
          status: 200,
          headers: {},
          body: Buffer.from(
            JSON.stringify([
              {
                tag_name: 'v0.8.0-draft.1',
                draft: true,
                prerelease: true,
                assets: [],
              },
              {
                tag_name: 'v0.7.0-beta.1',
                draft: false,
                prerelease: true,
                assets: [],
              },
              {
                tag_name: 'v0.7.0-beta.2',
                html_url: `https://github.com/${PLUGIN_GITHUB_REPO}/releases/tag/v0.7.0-beta.2`,
                body: 'Beta 2 notes',
                draft: false,
                prerelease: true,
                assets: [
                  {
                    name: betaZipName,
                    browser_download_url: `https://github.com/${PLUGIN_GITHUB_REPO}/releases/download/v0.7.0-beta.2/${betaZipName}`,
                  },
                  {
                    name: 'SHA256SUMS.txt',
                    browser_download_url: `https://github.com/${PLUGIN_GITHUB_REPO}/releases/download/v0.7.0-beta.2/SHA256SUMS.txt`,
                  },
                ],
              },
            ]),
          ),
        };
      }
      if (url.endsWith('/SHA256SUMS.txt')) {
        return {
          status: 200,
          headers: {},
          body: Buffer.from(`${betaHash}  ${betaZipName}\n`),
        };
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const res = await checkForPluginUpdate({
      currentVersion: '0.6.0',
      channel: 'beta',
      fetcher,
    });
    assert.equal(res.state, 'available');
    assert.equal(res.latestVersion, '0.7.0-beta.2');
    assert.equal(res.prerelease, true);
    assert.equal(res.canInstall, true);
    assert.equal(res.sha256, betaHash);
  });

  it('falls back to HEAD /releases/latest redirect on HTTP 403/429 for stable channel', async () => {
    const fetcher: HttpFetcher = async (url, opts) => {
      if (url.includes('api.github.com')) {
        return { status: 403, headers: {}, body: Buffer.from('rate limited') };
      }
      if (
        url === `https://github.com/${PLUGIN_GITHUB_REPO}/releases/latest` &&
        opts?.method === 'HEAD'
      ) {
        return {
          status: 302,
          headers: {
            location: `https://github.com/${PLUGIN_GITHUB_REPO}/releases/tag/v0.7.0`,
          },
          body: Buffer.alloc(0),
        };
      }
      if (url.endsWith('/v0.7.0/SHA256SUMS.txt')) {
        return {
          status: 200,
          headers: {},
          body: Buffer.from(`${zipHash}  ${zipName}\n`),
        };
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const res = await checkForPluginUpdate({
      currentVersion: '0.6.0',
      channel: 'stable',
      fetcher,
    });
    assert.equal(res.state, 'available');
    assert.equal(res.latestVersion, '0.7.0');
    assert.equal(res.canInstall, true);
    assert.equal(res.sha256, zipHash);
  });

  it('falls back to releases.atom on HTTP 429 for beta channel and reports rate_limited if fallback fails', async () => {
    const atomXml = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <entry>
    <link rel="alternate" type="text/html" href="https://github.com/${PLUGIN_GITHUB_REPO}/releases/tag/v0.7.0-beta.1"/>
    <title>v0.7.0-beta.1</title>
  </entry>
  <entry>
    <link rel="alternate" type="text/html" href="https://github.com/${PLUGIN_GITHUB_REPO}/releases/tag/v0.7.0-beta.2"/>
    <title>v0.7.0-beta.2</title>
  </entry>
</feed>`;

    const okFetcher: HttpFetcher = async (url) => {
      if (url.includes('api.github.com')) {
        return { status: 429, headers: {}, body: Buffer.from('too many requests') };
      }
      if (url === `https://github.com/${PLUGIN_GITHUB_REPO}/releases.atom`) {
        return { status: 200, headers: {}, body: Buffer.from(atomXml) };
      }
      if (url.endsWith('/v0.7.0-beta.2/SHA256SUMS.txt')) {
        return { status: 200, headers: {}, body: Buffer.from(`${betaHash}  ${betaZipName}\n`) };
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const okRes = await checkForPluginUpdate({
      currentVersion: '0.6.0',
      channel: 'beta',
      fetcher: okFetcher,
    });
    assert.equal(okRes.state, 'available');
    assert.equal(okRes.latestVersion, '0.7.0-beta.2');
    assert.equal(okRes.canInstall, true);

    const failFetcher: HttpFetcher = async () => ({
      status: 429,
      headers: {},
      body: Buffer.from('limited'),
    });
    const failRes = await checkForPluginUpdate({
      currentVersion: '0.6.0',
      channel: 'beta',
      fetcher: failFetcher,
    });
    assert.equal(failRes.state, 'rate_limited');
    assert.equal(failRes.canInstall, false);
    assert.ok(failRes.lastError);
  });
});

describe('installPluginUpdate real ZIP + SHA-256 + atomic swap & security guards', () => {
  it('downloads via verified redirect, checks real SHA-256, swaps atomically, and leaves dataDir untouched', async () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'agy-updater-e2e-'));
    const pluginDir = join(rootDir, 'installed-plugins', PLUGIN_NAME);
    const dataDir = join(rootDir, 'plugin-data');
    mkdirSync(dataDir, { recursive: true });

    try {
      writePluginTree(pluginDir, '0.6.0');
      // Seed user data files that MUST NOT be modified by updater
      const settingsContent = JSON.stringify({ version: 1, readOnly: true });
      const devicesContent = JSON.stringify({ version: 1, devices: [{ deviceId: 'dev-1' }] });
      const auditContent = '{"event":"boot"}\n';
      writeFileSync(join(dataDir, DATA_FILES.SETTINGS), settingsContent, 'utf8');
      writeFileSync(join(dataDir, DATA_FILES.DEVICES), devicesContent, 'utf8');
      writeFileSync(join(dataDir, DATA_FILES.AUDIT_LOG), auditContent, 'utf8');

      const { zipBuffer, sha256 } = buildRealPluginZip('0.7.0');
      const initialUrl = `https://github.com/${PLUGIN_GITHUB_REPO}/releases/download/v0.7.0/${PLUGIN_NAME}-plugin-v0.7.0.zip`;
      const cdnUrl = 'https://objects.githubusercontent.com/github-production-release-asset-1/plugin-0.7.0.zip';

      const fetcher: HttpFetcher = async (url) => {
        if (url === initialUrl) {
          return {
            status: 302,
            headers: { location: cdnUrl },
            body: Buffer.alloc(0),
          };
        }
        if (url === cdnUrl) {
          return {
            status: 200,
            headers: {},
            body: zipBuffer,
          };
        }
        throw new Error(`Unexpected URL: ${url}`);
      };

      const res = await installPluginUpdate({
        dataDir,
        pluginDir,
        expectedVersion: '0.7.0',
        assetUrl: initialUrl,
        expectedSha256: sha256,
        fetcher,
      });

      assert.equal(res.installedVersion, '0.7.0');
      assert.equal(res.pluginDir, pluginDir);

      // Verify upgraded manifest + all 4 dist artifacts
      const manifest = JSON.parse(readFileSync(join(pluginDir, 'plugin.json'), 'utf8')) as {
        name: string;
        version: string;
      };
      assert.equal(manifest.name, PLUGIN_NAME);
      assert.equal(manifest.version, '0.7.0');
      assert.ok(readFileSync(join(pluginDir, 'dist/bridge-sidecar.mjs'), 'utf8').includes('0.7.0'));
      assert.ok(readFileSync(join(pluginDir, 'dist/mcp-server.mjs'), 'utf8').includes('0.7.0'));
      assert.ok(readFileSync(join(pluginDir, 'dist/desktop-ui/panel.html'), 'utf8').includes('0.7.0'));
      assert.ok(readFileSync(join(pluginDir, 'dist/mobile-ui/index.html'), 'utf8').includes('0.7.0'));

      // Verify no lingering .next or .backup directories in parent dir or staging dirs
      const parentEntries = readdirSync(dirname(pluginDir));
      assert.deepEqual(parentEntries, [PLUGIN_NAME]);
      const stagingEntries = readdirSync(join(dataDir, 'update-staging'));
      assert.deepEqual(stagingEntries, []);

      // Verify user data files are completely untouched
      assert.equal(readFileSync(join(dataDir, DATA_FILES.SETTINGS), 'utf8'), settingsContent);
      assert.equal(readFileSync(join(dataDir, DATA_FILES.DEVICES), 'utf8'), devicesContent);
      assert.equal(readFileSync(join(dataDir, DATA_FILES.AUDIT_LOG), 'utf8'), auditContent);
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('rejects SHA-256 mismatch, zip-slip, symlinks, missing artifacts, rogue redirect, and .git checkout', async () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'agy-updater-neg-'));
    const pluginDir = join(rootDir, 'plugins', PLUGIN_NAME);
    const dataDir = join(rootDir, 'data');
    mkdirSync(dataDir, { recursive: true });
    writePluginTree(pluginDir, '0.6.0');

    const assetUrl = `https://github.com/${PLUGIN_GITHUB_REPO}/releases/download/v0.7.0/${PLUGIN_NAME}-plugin-v0.7.0.zip`;

    try {
      // 1. SHA-256 mismatch rejected before swap
      const { zipBuffer } = buildRealPluginZip('0.7.0');
      await assert.rejects(
        () =>
          installPluginUpdate({
            dataDir,
            pluginDir,
            expectedVersion: '0.7.0',
            assetUrl,
            expectedSha256: 'f'.repeat(64),
            fetcher: async () => ({ status: 200, headers: {}, body: zipBuffer }),
          }),
        /SHA-256/,
      );
      assert.equal(
        JSON.parse(readFileSync(join(pluginDir, 'plugin.json'), 'utf8')).version,
        '0.6.0',
      );

      // 2. Rogue redirect target rejected before download
      await assert.rejects(
        () =>
          installPluginUpdate({
            dataDir,
            pluginDir,
            expectedVersion: '0.7.0',
            assetUrl,
            expectedSha256: sha256OfBuffer(zipBuffer),
            fetcher: async () => ({
              status: 302,
              headers: { location: 'https://evil.example/plugin.zip' },
              body: Buffer.alloc(0),
            }),
          }),
        /disallowed redirect/i,
      );

      // 3. Zip-slip entry rejected before extraction
      const slipZip = buildCraftedZip([
        { name: '../../escaped-evil.txt', content: 'pwned' },
      ]);
      await assert.rejects(
        () =>
          installPluginUpdate({
            dataDir,
            pluginDir,
            expectedVersion: '0.7.0',
            assetUrl,
            expectedSha256: sha256OfBuffer(slipZip),
            fetcher: async () => ({ status: 200, headers: {}, body: slipZip }),
          }),
        /zip-slip/i,
      );
      assert.equal(existsSync(join(dataDir, 'escaped-evil.txt')), false);

      // 4. Symlink entry inside ZIP rejected before extraction
      const symlinkZip = buildCraftedZip([
        { name: 'plugin/evil-link', content: '/etc/passwd', isSymlink: true },
      ]);
      await assert.rejects(
        () =>
          installPluginUpdate({
            dataDir,
            pluginDir,
            expectedVersion: '0.7.0',
            assetUrl,
            expectedSha256: sha256OfBuffer(symlinkZip),
            fetcher: async () => ({ status: 200, headers: {}, body: symlinkZip }),
          }),
        /symlink/i,
      );

      // 5. Missing required dist artifact rejected before swap
      const incomplete = buildRealPluginZip('0.7.0', {
        omitArtifact: 'dist/mobile-ui/index.html',
      });
      await assert.rejects(
        () =>
          installPluginUpdate({
            dataDir,
            pluginDir,
            expectedVersion: '0.7.0',
            assetUrl,
            expectedSha256: incomplete.sha256,
            fetcher: async () => ({ status: 200, headers: {}, body: incomplete.zipBuffer }),
          }),
        /dist\/mobile-ui\/index\.html/,
      );

      // 6. Dev-repo .git guard refuses overwrite
      mkdirSync(join(dirname(pluginDir), '.git'), { recursive: true });
      await assert.rejects(
        () =>
          installPluginUpdate({
            dataDir,
            pluginDir,
            expectedVersion: '0.7.0',
            assetUrl,
            expectedSha256: sha256OfBuffer(zipBuffer),
            fetcher: async () => ({ status: 200, headers: {}, body: zipBuffer }),
          }),
        new RegExp(DEV_REPO_INSTALL_ERROR.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
      );
      rmSync(join(dirname(pluginDir), '.git'), { recursive: true, force: true });

      // Original plugin dir must remain v0.6.0 throughout all rejected attempts
      assert.equal(
        JSON.parse(readFileSync(join(pluginDir, 'plugin.json'), 'utf8')).version,
        '0.6.0',
      );
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('rolls back original pluginDir cleanly if step 2 of atomic swap fails', async () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'agy-updater-rollback-'));
    const pluginDir = join(rootDir, 'plugins', PLUGIN_NAME);
    const dataDir = join(rootDir, 'data');
    mkdirSync(dataDir, { recursive: true });

    try {
      writePluginTree(pluginDir, '0.6.0');
      const { zipBuffer, sha256 } = buildRealPluginZip('0.7.0');
      const assetUrl = `https://github.com/${PLUGIN_GITHUB_REPO}/releases/download/v0.7.0/${PLUGIN_NAME}-plugin-v0.7.0.zip`;

      let renameCall = 0;
      await assert.rejects(
        () =>
          installPluginUpdate({
            dataDir,
            pluginDir,
            expectedVersion: '0.7.0',
            assetUrl,
            expectedSha256: sha256,
            fetcher: async () => ({ status: 200, headers: {}, body: zipBuffer }),
            renameFn: (oldPath, newPath) => {
              renameCall += 1;
              if (renameCall === 2) {
                throw new Error('Simulated EIO on swap step 2');
              }
              renameSync(oldPath, newPath);
            },
          }),
        /Simulated EIO/,
      );

      // Original pluginDir must be completely restored at v0.6.0
      assert.equal(existsSync(pluginDir), true);
      assert.equal(
        JSON.parse(readFileSync(join(pluginDir, 'plugin.json'), 'utf8')).version,
        '0.6.0',
      );
      assert.ok(readFileSync(join(pluginDir, 'dist/bridge-sidecar.mjs'), 'utf8').includes('0.6.0'));
      assert.deepEqual(readdirSync(dirname(pluginDir)), [PLUGIN_NAME]);
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });
});

describe('PluginUpdateManager idle gate, major-version policy, concurrency & Control API integration', () => {
  function makeReleaseFetcher(version: string, zipBuffer: Buffer, sha256: string): {
    fetcher: HttpFetcher;
    getApiCallCount: () => number;
  } {
    let apiCalls = 0;
    const zipName = `${PLUGIN_NAME}-plugin-v${version}.zip`;
    const downloadUrl = `https://github.com/${PLUGIN_GITHUB_REPO}/releases/download/v${version}/${zipName}`;
    const shaUrl = `https://github.com/${PLUGIN_GITHUB_REPO}/releases/download/v${version}/SHA256SUMS.txt`;

    const fetcher: HttpFetcher = async (url) => {
      if (url.includes('/releases/latest')) {
        apiCalls += 1;
        await new Promise((r) => setTimeout(r, 15));
        return {
          status: 200,
          headers: {},
          body: Buffer.from(
            JSON.stringify({
              tag_name: `v${version}`,
              html_url: `https://github.com/${PLUGIN_GITHUB_REPO}/releases/tag/v${version}`,
              body: `Release ${version}`,
              draft: false,
              prerelease: false,
              assets: [
                { name: zipName, browser_download_url: downloadUrl },
                { name: 'SHA256SUMS.txt', browser_download_url: shaUrl },
              ],
            }),
          ),
        };
      }
      if (url === shaUrl) {
        return { status: 200, headers: {}, body: Buffer.from(`${sha256}  ${zipName}\n`) };
      }
      if (url === downloadUrl) {
        return { status: 200, headers: {}, body: zipBuffer };
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    return { fetcher, getApiCallCount: () => apiCalls };
  }

  it('deduplicates concurrent checks, persists state 0600, blocks auto-install when busy or major bump, and installs when idle + same major', async () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'agy-updater-mgr-'));
    const pluginDir = join(rootDir, 'plugins', PLUGIN_NAME);
    const dataDir = join(rootDir, 'data');
    mkdirSync(dataDir, { recursive: true });

    try {
      writePluginTree(pluginDir, '0.6.0');
      const { zipBuffer, sha256 } = buildRealPluginZip('0.7.0');
      const { fetcher, getApiCallCount } = makeReleaseFetcher('0.7.0', zipBuffer, sha256);

      let isIdle = false;
      const mgr = new PluginUpdateManager({
        dataDir,
        pluginDir,
        currentVersion: '0.6.0',
        autoCheck: true,
        autoInstall: true,
        fetcher,
        isIdleFn: async () => isIdle,
        idleRecheckMs: 50,
      });

      // Concurrent check() calls deduplicate into a single API request
      const [s1, s2] = await Promise.all([
        mgr.check({ triggerAutoInstall: true }),
        mgr.check({ triggerAutoInstall: true }),
      ]);
      assert.equal(getApiCallCount(), 1);
      assert.equal(s1.state, 'available');
      assert.equal(s2.state, 'available');
      assert.equal(s1.canInstall, true);

      // Verify state persisted with mode 0600
      const stateFile = join(dataDir, DATA_FILES.PLUGIN_UPDATE_STATE);
      assert.equal(statSync(stateFile).mode & 0o777, 0o600);

      // While busy, auto-install MUST NOT swap pluginDir
      assert.equal(
        JSON.parse(readFileSync(join(pluginDir, 'plugin.json'), 'utf8')).version,
        '0.6.0',
      );

      // Once idle, idle recheck triggers auto-install automatically
      isIdle = true;
      const deadline = Date.now() + 2000;
      while (mgr.getStatus().state !== 'installed' && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      const afterInstall = mgr.getStatus();
      assert.equal(afterInstall.state, 'installed');
      assert.equal(afterInstall.installedVersion, '0.7.0');
      assert.equal(afterInstall.canInstall, false);
      assert.equal(
        JSON.parse(readFileSync(join(pluginDir, 'plugin.json'), 'utf8')).version,
        '0.7.0',
      );

      mgr.dispose();

      // Reload manager with still-running 0.6.0 -> preserves 'installed' pending-restart state
      const reloadedBeforeRestart = new PluginUpdateManager({
        dataDir,
        pluginDir,
        currentVersion: '0.6.0',
        fetcher,
      });
      assert.equal(reloadedBeforeRestart.getStatus().state, 'installed');
      assert.equal(reloadedBeforeRestart.getStatus().installedVersion, '0.7.0');
      reloadedBeforeRestart.dispose();

      // Reload manager after restart on 0.7.0 -> clears pending-restart and shows 'current'
      const reloadedAfterRestart = new PluginUpdateManager({
        dataDir,
        pluginDir,
        currentVersion: '0.7.0',
        fetcher,
      });
      assert.equal(reloadedAfterRestart.getStatus().state, 'current');
      assert.equal(reloadedAfterRestart.getStatus().installedVersion, undefined);
      reloadedAfterRestart.dispose();
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('skips auto-install on major version bump (0.6.0 -> 1.0.0) even when idle', async () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'agy-updater-major-'));
    const pluginDir = join(rootDir, 'plugins', PLUGIN_NAME);
    const dataDir = join(rootDir, 'data');
    mkdirSync(dataDir, { recursive: true });

    try {
      writePluginTree(pluginDir, '0.6.0');
      const { zipBuffer, sha256 } = buildRealPluginZip('1.0.0');
      const { fetcher } = makeReleaseFetcher('1.0.0', zipBuffer, sha256);

      const mgr = new PluginUpdateManager({
        dataDir,
        pluginDir,
        currentVersion: '0.6.0',
        autoCheck: true,
        autoInstall: true,
        fetcher,
        isIdleFn: async () => true,
      });

      const status = await mgr.check({ triggerAutoInstall: true });
      assert.equal(status.state, 'available');
      assert.equal(status.latestVersion, '1.0.0');
      assert.equal(status.canInstall, true);
      assert.equal(mgr.isEligibleForAutoInstall(), false);
      // Disk must remain 0.6.0
      assert.equal(
        JSON.parse(readFileSync(join(pluginDir, 'plugin.json'), 'utf8')).version,
        '0.6.0',
      );
      mgr.dispose();
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('gates BridgeController idle checker on running/cancelling conversations and exposes Control API update routes', async () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'agy-updater-ctrl-'));
    const pluginDir = join(rootDir, 'plugins', PLUGIN_NAME);
    const dataDir = join(rootDir, 'data');
    mkdirSync(dataDir, { recursive: true });

    let activeRunState: ConversationSummary['runState'] = 'RUN_STATE_RUNNING';
    let shouldThrowListConversations = false;

    const backend = createStubBackend(async () => {
      if (shouldThrowListConversations) {
        throw new Error('LS disconnected');
      }
      return {
        conversations: [
          {
            id: 'conv-1',
            projectId: 'proj-1',
            title: 'Active task',
            summary: '',
            runState: activeRunState,
            createTime: '2026-12-11T00:00:00Z',
            updateTime: '2026-12-11T00:00:00Z',
            archived: false,
            pinned: false,
            starred: false,
            tags: [],
          },
        ],
      };
    });

    try {
      const parsedCurrent = parseSemver(BRIDGE_VERSION);
      assert.ok(parsedCurrent);
      const nextVersion = `${parsedCurrent.major}.${parsedCurrent.minor + 1}.0`;
      writePluginTree(pluginDir, BRIDGE_VERSION);
      const { zipBuffer, sha256 } = buildRealPluginZip(nextVersion);
      const { fetcher } = makeReleaseFetcher(nextVersion, zipBuffer, sha256);

      const controller = new BridgeController({
        dataDir,
        pluginDir,
        backend,
        pluginUpdateFetcher: fetcher,
        disableAutoUpdateScheduler: true,
        detectTailscaleFn: async () => ({
          available: false,
          binaryPath: null,
          dnsName: null,
          nodeName: null,
          tailscaleIp: null,
          certDomains: [],
          error: 'test',
        }),
      });
      const controlApi = new ControlApiServer({ dataDir, handler: controller });
      const info = await controlApi.start();

      const postControl = async (route: string, body: unknown = {}) => {
        const res = await fetch(`http://127.0.0.1:${info.port}${route}`, {
          method: 'POST',
          headers: {
            [CONTROL_AUTH_HEADER]: info.token,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(body),
        });
        return {
          status: res.status,
          json: (await res.json()) as ControlApiResponse<BridgeStatus>,
        };
      };

      try {
        // 1. Update settings via Control API
        const badSet = await postControl(CONTROL_ROUTES.UPDATE_SETTINGS, {});
        assert.equal(badSet.status, 400);
        assert.equal(badSet.json.ok, false);

        const goodSet = await postControl(CONTROL_ROUTES.UPDATE_SETTINGS, {
          autoInstallUpdates: true,
        });
        assert.equal(goodSet.status, 200);
        assert.equal(goodSet.json.ok, true);
        if (goodSet.json.ok) {
          assert.equal(goodSet.json.data.pluginUpdate.autoInstall, true);
        }

        // 2. Check update via Control API
        const checkRes = await postControl(CONTROL_ROUTES.UPDATE_CHECK);
        assert.equal(checkRes.status, 200);
        assert.equal(checkRes.json.ok, true);
        if (checkRes.json.ok) {
          assert.equal(checkRes.json.data.pluginUpdate.state, 'available');
          assert.equal(checkRes.json.data.pluginUpdate.latestVersion, nextVersion);
        }

        // 3. Running / cancelling / throwing listConversations MUST block idle auto-install
        assert.equal(await controller.pluginUpdater.tryAutoInstallOrScheduleIdleRecheck(), false);
        activeRunState = 'RUN_STATE_CANCELLING';
        assert.equal(await controller.pluginUpdater.tryAutoInstallOrScheduleIdleRecheck(), false);
        shouldThrowListConversations = true;
        assert.equal(await controller.pluginUpdater.tryAutoInstallOrScheduleIdleRecheck(), false);

        // 4. Manual install via Control API upgrades pluginDir on disk
        shouldThrowListConversations = false;
        activeRunState = 'RUN_STATE_IDLE';
        const installRes = await postControl(CONTROL_ROUTES.UPDATE_INSTALL);
        assert.equal(installRes.status, 200);
        assert.equal(installRes.json.ok, true);
        if (installRes.json.ok) {
          assert.equal(installRes.json.data.pluginUpdate.state, 'installed');
          assert.equal(installRes.json.data.pluginUpdate.installedVersion, nextVersion);
        }
        assert.equal(
          JSON.parse(readFileSync(join(pluginDir, 'plugin.json'), 'utf8')).version,
          nextVersion,
        );
      } finally {
        await controlApi.stop();
        await controller.dispose();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('enforces 6h failure backoff for auto-install after an install failure', async () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'agy-updater-backoff-'));
    const pluginDir = join(rootDir, 'plugins', PLUGIN_NAME);
    const dataDir = join(rootDir, 'data');
    mkdirSync(dataDir, { recursive: true });

    try {
      writePluginTree(pluginDir, '0.6.0');
      const { zipBuffer } = buildRealPluginZip('0.7.0');
      // Deliberately serve mismatched SHA-256 so install fails
      const { fetcher } = makeReleaseFetcher('0.7.0', zipBuffer, 'e'.repeat(64));

      let fakeNow = Date.parse('2026-12-11T00:00:00.000Z');
      const mgr = new PluginUpdateManager({
        dataDir,
        pluginDir,
        currentVersion: '0.6.0',
        autoCheck: true,
        autoInstall: true,
        fetcher,
        isIdleFn: async () => true,
        now: () => fakeNow,
      });

      const checked = await mgr.check({ triggerAutoInstall: true });
      assert.equal(checked.state, 'error');
      assert.ok(checked.lastError?.includes('SHA-256'));
      assert.equal(mgr.isEligibleForAutoInstall(), false);
      mgr.dispose();

      // Reload within 6h backoff window -> state restores to 'available' for manual retry,
      // but auto-install remains suppressed until backoff elapses.
      fakeNow += 3 * 60 * 60 * 1000;
      const mgrDuringBackoff = new PluginUpdateManager({
        dataDir,
        pluginDir,
        currentVersion: '0.6.0',
        autoCheck: true,
        autoInstall: true,
        fetcher,
        isIdleFn: async () => true,
        now: () => fakeNow,
      });
      assert.equal(mgrDuringBackoff.getStatus().state, 'available');
      assert.equal(mgrDuringBackoff.isEligibleForAutoInstall(), false);

      // Advance past 6h backoff window -> eligible for auto-install again
      fakeNow += 4 * 60 * 60 * 1000;
      assert.equal(mgrDuringBackoff.isEligibleForAutoInstall(), true);
      mgrDuringBackoff.dispose();
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('installs exact release-apk.yml ZIP layout cleanly without leaking non-plugin root files', async () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'agy-updater-ci-layout-'));
    const pluginDir = join(rootDir, 'plugins', PLUGIN_NAME);
    const dataDir = join(rootDir, 'data');
    const stageDir = join(rootDir, 'release-stage');
    mkdirSync(dataDir, { recursive: true });

    try {
      writePluginTree(pluginDir, '0.6.0');

      // Reproduce exact .github/workflows/release-apk.yml bundle layout
      const stagedPlugin = join(stageDir, 'plugin');
      writePluginTree(stagedPlugin, '0.7.1');
      mkdirSync(join(stagedPlugin, 'skills', 'mobile-connect'), { recursive: true });
      mkdirSync(join(stagedPlugin, 'assets'), { recursive: true });
      mkdirSync(join(stagedPlugin, 'dist', 'mobile-ui', 'assets'), { recursive: true });
      mkdirSync(join(stageDir, 'docs'), { recursive: true });

      writeFileSync(join(stagedPlugin, 'skills', 'mobile-connect', 'SKILL.md'), '# Mobile Connect Skill v0.7.1\n', 'utf8');
      writeFileSync(join(stagedPlugin, 'assets', 'logo.svg'), '<svg></svg>', 'utf8');
      writeFileSync(join(stagedPlugin, 'README.md'), '# Plugin v0.7.1\n', 'utf8');
      writeFileSync(join(stagedPlugin, 'dist', 'mobile-ui', 'assets', 'index.js'), 'console.log("0.7.1");', 'utf8');
      writeFileSync(join(stageDir, 'install.sh'), '#!/usr/bin/env bash\necho install\n', 'utf8');
      writeFileSync(join(stageDir, 'install.ps1'), 'Write-Host "install"\n', 'utf8');
      writeFileSync(join(stageDir, 'uninstall.sh'), '#!/usr/bin/env bash\necho uninstall\n', 'utf8');
      writeFileSync(join(stageDir, 'uninstall.ps1'), 'Write-Host "uninstall"\n', 'utf8');
      writeFileSync(join(stageDir, 'LICENSE'), 'MIT License\n', 'utf8');
      writeFileSync(join(stageDir, 'docs', 'INSTALL_AGENT.md'), '# Install Agent\n', 'utf8');

      const zipPath = join(rootDir, `${PLUGIN_NAME}-plugin-v0.7.1.zip`);
      execFileSync(
        'zip',
        ['-rq', zipPath, 'plugin', 'install.sh', 'install.ps1', 'uninstall.sh', 'uninstall.ps1', 'docs/INSTALL_AGENT.md', 'LICENSE'],
        { cwd: stageDir },
      );
      const zipBuffer = readFileSync(zipPath);
      const sha256 = sha256OfBuffer(zipBuffer);
      const assetUrl = `https://github.com/${PLUGIN_GITHUB_REPO}/releases/download/v0.7.1/${PLUGIN_NAME}-plugin-v0.7.1.zip`;

      const installed = await installPluginUpdate({
        dataDir,
        pluginDir,
        expectedVersion: '0.7.1',
        assetUrl,
        expectedSha256: sha256,
        fetcher: async () => ({ status: 200, headers: {}, body: zipBuffer }),
      });

      assert.equal(installed.installedVersion, '0.7.1');
      assert.equal(JSON.parse(readFileSync(join(pluginDir, 'plugin.json'), 'utf8')).version, '0.7.1');
      assert.equal(existsSync(join(pluginDir, 'mcp_config.json')), true);
      assert.equal(existsSync(join(pluginDir, 'sidecars', 'bridge', 'sidecar.json')), true);
      assert.equal(existsSync(join(pluginDir, 'skills', 'mobile-connect', 'SKILL.md')), true);
      assert.equal(existsSync(join(pluginDir, 'assets', 'logo.svg')), true);
      assert.equal(existsSync(join(pluginDir, 'dist', 'mobile-ui', 'assets', 'index.js')), true);
      // Root bundle helper scripts must NOT be copied into pluginDir
      assert.equal(existsSync(join(pluginDir, 'install.sh')), false);
      assert.equal(existsSync(join(pluginDir, 'LICENSE')), false);
      assert.equal(existsSync(join(pluginDir, 'docs')), false);
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('invalidates stale cached & in-flight checks on channel switch, normalizes upgraded state, and triggers idle check on autoInstall toggle', async () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'agy-updater-edges-'));
    const pluginDir = join(rootDir, 'plugins', PLUGIN_NAME);
    const dataDir = join(rootDir, 'data');
    mkdirSync(dataDir, { recursive: true });

    try {
      writePluginTree(pluginDir, '0.6.0');
      const { zipBuffer, sha256 } = buildRealPluginZip('0.7.0');
      const zipName = `${PLUGIN_NAME}-plugin-v0.7.0.zip`;
      const downloadUrl = `https://github.com/${PLUGIN_GITHUB_REPO}/releases/download/v0.7.0/${zipName}`;
      const shaUrl = `https://github.com/${PLUGIN_GITHUB_REPO}/releases/download/v0.7.0/SHA256SUMS.txt`;

      const gate: { release: (() => void) | null } = { release: null };
      let holdNextStableApi = false;
      let onStableApiEntered: (() => void) | null = null;
      let isIdle = false;
      let idleChecks = 0;

      const fetcher: HttpFetcher = async (url) => {
        if (url.includes('/releases/latest')) {
          if (holdNextStableApi) {
            await new Promise<void>((r) => {
              gate.release = r;
              onStableApiEntered?.();
              onStableApiEntered = null;
            });
          }
          return {
            status: 200,
            headers: {},
            body: Buffer.from(
              JSON.stringify({
                tag_name: 'v0.7.0',
                html_url: `https://github.com/${PLUGIN_GITHUB_REPO}/releases/tag/v0.7.0`,
                body: 'Stable 0.7.0',
                draft: false,
                prerelease: false,
                assets: [
                  { name: zipName, browser_download_url: downloadUrl },
                  { name: 'SHA256SUMS.txt', browser_download_url: shaUrl },
                ],
              }),
            ),
          };
        }
        if (url.includes('/releases?per_page=10')) {
          return {
            status: 200,
            headers: {},
            body: Buffer.from(
              JSON.stringify([
                {
                  tag_name: 'v0.7.1-beta.1',
                  html_url: `https://github.com/${PLUGIN_GITHUB_REPO}/releases/tag/v0.7.1-beta.1`,
                  body: 'Beta 0.7.1',
                  draft: false,
                  prerelease: true,
                  assets: [],
                },
              ]),
            ),
          };
        }
        if (url === shaUrl) {
          return { status: 200, headers: {}, body: Buffer.from(`${sha256}  ${zipName}\n`) };
        }
        if (url === downloadUrl) {
          return { status: 200, headers: {}, body: zipBuffer };
        }
        throw new Error(`Unexpected URL: ${url}`);
      };

      const mgr = new PluginUpdateManager({
        dataDir,
        pluginDir,
        currentVersion: '0.6.0',
        channel: 'stable',
        autoCheck: false,
        autoInstall: false,
        fetcher,
        isIdleFn: async () => {
          idleChecks += 1;
          return isIdle;
        },
        startupDelayMs: 60_000,
        checkIntervalMs: 60_000,
        idleRecheckMs: 40,
      });
      mgr.startScheduler();

      // 1. Check on stable -> available 0.7.0
      const stableStatus = await mgr.check();
      assert.equal(stableStatus.state, 'available');
      assert.equal(stableStatus.latestVersion, '0.7.0');
      assert.equal(stableStatus.canInstall, true);

      // 2. Toggle autoInstall false -> true while eligible update is already available -> runs idle check & schedules recheck
      mgr.updateSettings({ autoInstallUpdates: true });
      await new Promise((r) => setTimeout(r, 30));
      assert.ok(idleChecks >= 1, 'Expected idle check to run when autoInstall toggled on');
      assert.equal(mgr.getStatus().state, 'available');

      // Turn autoInstall back off -> clears idle recheck timer
      mgr.updateSettings({ autoInstallUpdates: false });

      // 3. Switch channel stable -> beta invalidates stale stable metadata immediately
      const switched = mgr.updateSettings({ updateChannel: 'beta' });
      assert.equal(switched.channel, 'beta');
      assert.equal(switched.state, 'idle');
      assert.equal(switched.latestVersion, undefined);
      assert.equal(switched.canInstall, false);

      // 4. Switch back to stable, start slow in-flight check, then switch channel to beta mid-flight -> stale stable result MUST NOT overwrite beta state
      mgr.updateSettings({ updateChannel: 'stable' });
      holdNextStableApi = true;
      const enteredStableApi = new Promise<void>((r) => {
        onStableApiEntered = r;
      });
      const inFlightPromise = mgr.check();
      await enteredStableApi;
      mgr.updateSettings({ updateChannel: 'beta' });
      gate.release?.();
      await inFlightPromise;
      assert.equal(mgr.getStatus().channel, 'beta');
      assert.equal(mgr.getStatus().state, 'idle');
      assert.equal(mgr.getStatus().latestVersion, undefined);

      // 5. Check on beta -> finds 0.7.1-beta.1, then reload manager configured as stable -> ignores beta persisted cache
      holdNextStableApi = false;
      const betaChecked = await mgr.check();
      assert.equal(betaChecked.state, 'available');
      assert.equal(betaChecked.latestVersion, '0.7.1-beta.1');
      mgr.dispose();

      const reloadedStable = new PluginUpdateManager({
        dataDir,
        pluginDir,
        currentVersion: '0.6.0',
        channel: 'stable',
        fetcher,
      });
      assert.equal(reloadedStable.getStatus().state, 'idle');
      assert.equal(reloadedStable.getStatus().latestVersion, undefined);
      reloadedStable.dispose();

      // 6. Persist stable 0.7.0 available state, then reload as already-upgraded v0.7.0 -> normalizes to 'current', canInstall=false
      const mgr06 = new PluginUpdateManager({
        dataDir,
        pluginDir,
        currentVersion: '0.6.0',
        channel: 'stable',
        fetcher,
      });
      await mgr06.check();
      assert.equal(mgr06.getStatus().state, 'available');
      assert.equal(mgr06.getStatus().canInstall, true);
      mgr06.dispose();

      const mgr07 = new PluginUpdateManager({
        dataDir,
        pluginDir,
        currentVersion: '0.7.0',
        channel: 'stable',
        fetcher,
      });
      assert.equal(mgr07.getStatus().state, 'current');
      assert.equal(mgr07.getStatus().canInstall, false);
      assert.equal(mgr07.getStatus().installedVersion, undefined);
      mgr07.dispose();
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });
});
