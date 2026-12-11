import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync,
  cpSync,
  createWriteStream,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { basename, dirname, join, resolve, sep } from 'node:path';
import tls from 'node:tls';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  DATA_FILES,
  PLUGIN_GITHUB_REPO,
  PLUGIN_NAME,
} from '../shared/protocol.js';
import type {
  ControlSetUpdateSettingsRequest,
  PluginUpdateState,
  PluginUpdateStatus,
  UpdateChannel,
} from '../shared/types.js';
import {
  atomicWritePrivateFile,
  AuditLogger,
  ensurePrivateDir,
  timingSafeEqualString,
} from './auth.js';
import {
  DEFAULT_AUTO_CHECK_UPDATES,
  DEFAULT_AUTO_INSTALL_UPDATES,
  DEFAULT_UPDATE_CHANNEL,
} from './settings.js';

const execFileAsync = promisify(execFile);

export const UPDATE_CHECK_INTERVAL_MS = 12 * 60 * 60 * 1000;
export const UPDATE_STARTUP_DELAY_MS = 15 * 1000;
export const UPDATE_IDLE_RECHECK_MS = 10 * 60 * 1000;
export const UPDATE_FAIL_BACKOFF_MS = 6 * 60 * 60 * 1000;

export const MAX_PLUGIN_ZIP_BYTES = 50 * 1024 * 1024;
export const MAX_SHA256SUMS_BYTES = 64 * 1024;
export const MAX_ATOM_FEED_BYTES = 512 * 1024;
export const MAX_API_JSON_BYTES = 2 * 1024 * 1024;
export const MAX_RELEASE_NOTES_CHARS = 4000;
export const MAX_ASSET_REDIRECTS = 5;

const DEFAULT_FETCH_TIMEOUT_MS = 15_000;
const DOWNLOAD_FETCH_TIMEOUT_MS = 120_000;
const SCUTIL_CACHE_TTL_MS = 30_000;
const SCUTIL_TIMEOUT_MS = 1_000;

const MAX_ZIP_ENTRIES = 5_000;
const MAX_ZIP_UNCOMPRESSED_BYTES = 200 * 1024 * 1024;

const REQUIRED_PLUGIN_ARTIFACTS = [
  'mcp_config.json',
  'sidecars/bridge/sidecar.json',
  'dist/bridge-sidecar.mjs',
  'dist/mcp-server.mjs',
  'dist/desktop-ui/panel.html',
  'dist/mobile-ui/index.html',
] as const;

export const DEV_REPO_INSTALL_ERROR =
  '开发仓库目录不支持自动覆盖安装，请使用 npm run install-plugin';

// ---------------------------------------------------------------------------
// Pure Helpers (exported for unit tests)
// ---------------------------------------------------------------------------

export interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
  build?: string;
  normalized: string;
}

const SEMVER_RE =
  /^[vV]?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

export function parseSemver(v: string): ParsedSemver | null {
  if (typeof v !== 'string') {
    return null;
  }
  const trimmed = v.trim();
  const match = SEMVER_RE.exec(trimmed);
  if (!match) {
    return null;
  }

  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (
    !Number.isSafeInteger(major) ||
    !Number.isSafeInteger(minor) ||
    !Number.isSafeInteger(patch)
  ) {
    return null;
  }

  const prereleaseRaw = match[4];
  const prerelease = prereleaseRaw ? prereleaseRaw.split('.') : [];
  for (const id of prerelease) {
    if (id.length === 0) {
      return null;
    }
    if (/^\d+$/.test(id) && id.length > 1 && id.startsWith('0')) {
      return null;
    }
  }

  const build = match[5];
  const normalized = `${major}.${minor}.${patch}${prerelease.length > 0 ? `-${prerelease.join('.')}` : ''}`;

  return {
    major,
    minor,
    patch,
    prerelease,
    ...(build ? { build } : {}),
    normalized,
  };
}

export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) {
    throw new Error(`Invalid semver comparison: "${a}" vs "${b}"`);
  }

  if (pa.major !== pb.major) return pa.major < pb.major ? -1 : 1;
  if (pa.minor !== pb.minor) return pa.minor < pb.minor ? -1 : 1;
  if (pa.patch !== pb.patch) return pa.patch < pb.patch ? -1 : 1;

  const aPre = pa.prerelease;
  const bPre = pb.prerelease;
  if (aPre.length === 0 && bPre.length === 0) return 0;
  if (aPre.length === 0) return 1;
  if (bPre.length === 0) return -1;

  const len = Math.min(aPre.length, bPre.length);
  for (let i = 0; i < len; i += 1) {
    const idA = aPre[i]!;
    const idB = bPre[i]!;
    if (idA === idB) continue;

    const numA = /^\d+$/.test(idA);
    const numB = /^\d+$/.test(idB);
    if (numA && numB) {
      const nA = BigInt(idA);
      const nB = BigInt(idB);
      if (nA !== nB) return nA < nB ? -1 : 1;
      continue;
    }
    if (numA && !numB) return -1;
    if (!numA && numB) return 1;
    return idA < idB ? -1 : 1;
  }

  if (aPre.length === bPre.length) return 0;
  return aPre.length < bPre.length ? -1 : 1;
}

export function isSameMajorVersion(current: string, next: string): boolean {
  const a = parseSemver(current);
  const b = parseSemver(next);
  if (!a || !b) {
    return false;
  }
  return a.major === b.major;
}

function parseRepoSlug(repo: string): { owner: string; name: string } | null {
  if (typeof repo !== 'string') return null;
  const parts = repo.trim().split('/');
  if (parts.length !== 2) return null;
  const [owner, name] = parts;
  if (
    !owner ||
    !name ||
    owner === '.' ||
    owner === '..' ||
    name === '.' ||
    name === '..' ||
    !/^[A-Za-z0-9_.-]+$/.test(owner) ||
    !/^[A-Za-z0-9_.-]+$/.test(name)
  ) {
    return null;
  }
  return { owner, name };
}

function hasExplicitPortOrTraversal(rawUrl: string, parsed: URL): boolean {
  if (parsed.port !== '' || parsed.username !== '' || parsed.password !== '') {
    return true;
  }
  // Reject explicit port in authority even if it equals default 443.
  const schemeEnd = rawUrl.indexOf('://');
  if (schemeEnd !== -1) {
    const afterScheme = rawUrl.slice(schemeEnd + 3);
    const authorityEnd = afterScheme.search(/[/?#]/);
    const authority = authorityEnd === -1 ? afterScheme : afterScheme.slice(0, authorityEnd);
    if (authority.includes(':') || authority.includes('@')) {
      return true;
    }
  }
  if (rawUrl.includes('\\') || parsed.pathname.includes('\\') || parsed.pathname.includes('\0')) {
    return true;
  }
  // Check raw path segments before URL normalization.
  const rawPath = (() => {
    const idx = rawUrl.indexOf('://');
    if (idx === -1) return rawUrl;
    const rest = rawUrl.slice(idx + 3);
    const slashIdx = rest.indexOf('/');
    if (slashIdx === -1) return '/';
    const pathAndQuery = rest.slice(slashIdx);
    const endIdx = pathAndQuery.search(/[?#]/);
    return endIdx === -1 ? pathAndQuery : pathAndQuery.slice(0, endIdx);
  })();
  for (const seg of rawPath.split('/')) {
    if (seg === '..' || seg === '.') {
      return true;
    }
    try {
      const decoded = decodeURIComponent(seg);
      if (decoded === '..' || decoded === '.' || decoded.includes('/') || decoded.includes('\\') || decoded.includes('\0')) {
        return true;
      }
    } catch {
      return true;
    }
  }
  return false;
}

function isGithubUserContentHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  if (!lower.endsWith('.githubusercontent.com')) {
    return false;
  }
  const prefix = lower.slice(0, -'.githubusercontent.com'.length);
  if (!prefix) {
    return false;
  }
  return /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/.test(prefix);
}

export function isAllowedGitHubUrl(
  rawUrl: string,
  repo: string = PLUGIN_GITHUB_REPO,
): boolean {
  if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0) {
    return false;
  }
  const slug = parseRepoSlug(repo);
  if (!slug) {
    return false;
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:') {
    return false;
  }
  if (hasExplicitPortOrTraversal(rawUrl, parsed)) {
    return false;
  }

  const host = parsed.hostname.toLowerCase();
  const pathLower = parsed.pathname.toLowerCase();
  const repoLower = `${slug.owner}/${slug.name}`.toLowerCase();

  if (host === 'api.github.com') {
    const apiBase = `/repos/${repoLower}/releases`;
    return pathLower === apiBase || pathLower.startsWith(`${apiBase}/`);
  }

  if (host === 'github.com') {
    const webBase = `/${repoLower}/releases`;
    return (
      pathLower === webBase ||
      pathLower === `${webBase}.atom` ||
      pathLower.startsWith(`${webBase}/`)
    );
  }

  return false;
}

export function isAllowedAssetUrl(
  rawUrl: string,
  repo: string = PLUGIN_GITHUB_REPO,
): boolean {
  if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0) {
    return false;
  }
  const slug = parseRepoSlug(repo);
  if (!slug) {
    return false;
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:') {
    return false;
  }
  if (hasExplicitPortOrTraversal(rawUrl, parsed)) {
    return false;
  }

  const host = parsed.hostname.toLowerCase();
  const pathLower = parsed.pathname.toLowerCase();
  const repoLower = `${slug.owner}/${slug.name}`.toLowerCase();

  if (host === 'github.com') {
    const downloadPrefix = `/${repoLower}/releases/download/`;
    return pathLower.startsWith(downloadPrefix) && parsed.pathname.length > downloadPrefix.length;
  }

  if (isGithubUserContentHost(host)) {
    return parsed.pathname.length > 1;
  }

  return false;
}

export function parseSha256Sums(text: string, expectedFileName: string): string | null {
  if (
    typeof text !== 'string' ||
    typeof expectedFileName !== 'string' ||
    expectedFileName.trim().length === 0 ||
    expectedFileName.includes('/') ||
    expectedFileName.includes('\\')
  ) {
    return null;
  }

  const target = expectedFileName.trim();
  let matchedDigest: string | null = null;

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) {
      continue;
    }
    const m = /^([a-fA-F0-9]{64})[ \t]+\*?(.+)$/.exec(line);
    if (!m) {
      continue;
    }
    const digest = m[1]!.toLowerCase();
    const fileName = m[2]!.trim();
    if (fileName === target) {
      if (matchedDigest !== null && matchedDigest !== digest) {
        return null;
      }
      matchedDigest = digest;
    }
  }

  return matchedDigest;
}

// ---------------------------------------------------------------------------
// Proxy-Aware HTTPS Fetcher (zero external deps)
// ---------------------------------------------------------------------------

export interface HttpRequestOptions {
  method?: 'GET' | 'HEAD';
  headers?: Record<string, string>;
  timeoutMs?: number;
  maxBytes?: number;
  downloadToPath?: string;
  signal?: AbortSignal;
}

export interface HttpFetchResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
  sha256?: string;
  bytesWritten?: number;
}

export type HttpFetcher = (
  url: string,
  options?: HttpRequestOptions,
) => Promise<HttpFetchResponse>;

export interface ProxyConfig {
  protocol: 'http:' | 'https:';
  host: string;
  port: number;
  authHeader?: string;
  exceptions?: string[];
}

export function isNoProxyHost(hostname: string, noProxyList?: string | string[]): boolean {
  if (!noProxyList) return false;
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const entries = Array.isArray(noProxyList)
    ? noProxyList
    : noProxyList.split(',');

  for (const rawEntry of entries) {
    const entry = rawEntry.trim().toLowerCase();
    if (!entry) continue;
    if (entry === '*') return true;
    // Strip optional :port only for [ipv6]:port or non-IPv6 host:port (preserve bare IPv6 like ::1)
    let withoutPort = entry;
    if (withoutPort.startsWith('[')) {
      const closeIdx = withoutPort.indexOf(']');
      if (closeIdx !== -1) {
        withoutPort = withoutPort.slice(1, closeIdx);
      }
    } else if (withoutPort.indexOf(':') === withoutPort.lastIndexOf(':')) {
      withoutPort = withoutPort.replace(/:\d+$/, '');
    }
    const clean = withoutPort.replace(/^\*\./, '.');
    if (clean.startsWith('.')) {
      if (host === clean.slice(1) || host.endsWith(clean)) {
        return true;
      }
    } else if (host === clean || host.endsWith(`.${clean}`)) {
      return true;
    }
  }
  return false;
}

export function parseProxyUrl(raw: string): ProxyConfig | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const withScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)
    ? trimmed
    : `http://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return null;
  }
  const port = parsed.port ? Number(parsed.port) : parsed.protocol === 'https:' ? 443 : 80;
  const host = parsed.hostname.replace(/^\[|\]$/g, '');
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
    return null;
  }
  let authHeader: string | undefined;
  if (parsed.username || parsed.password) {
    const creds = `${decodeURIComponent(parsed.username)}:${decodeURIComponent(parsed.password)}`;
    authHeader = `Basic ${Buffer.from(creds, 'utf8').toString('base64')}`;
  }
  return {
    protocol: parsed.protocol,
    host,
    port,
    ...(authHeader ? { authHeader } : {}),
  };
}

export function parseScutilProxyOutput(stdout: string): ProxyConfig | null {
  const values: Record<string, string> = {};
  const exceptions: string[] = [];
  let inExceptions = false;

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith('ExceptionsList')) {
      if (!line.includes('}')) {
        inExceptions = true;
      }
      continue;
    }
    if (inExceptions) {
      if (line === '}') {
        inExceptions = false;
        continue;
      }
      const exMatch = /^\d+\s*:\s*(.+)$/.exec(line);
      if (exMatch && exMatch[1]) {
        exceptions.push(exMatch[1].trim());
      }
      continue;
    }
    const kv = /^([A-Za-z0-9_]+)\s*:\s*(.+)$/.exec(line);
    if (kv && kv[1] && kv[2]) {
      values[kv[1]] = kv[2].trim();
    }
  }

  const pick = (enableKey: string, hostKey: string, portKey: string): ProxyConfig | null => {
    if (values[enableKey] !== '1') return null;
    const host = values[hostKey]?.replace(/^\[|\]$/g, '');
    const port = Number(values[portKey]);
    if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
      return null;
    }
    return {
      protocol: 'http:',
      host,
      port,
      exceptions,
    };
  };

  return pick('HTTPSEnable', 'HTTPSProxy', 'HTTPSPort') ?? pick('HTTPEnable', 'HTTPProxy', 'HTTPPort');
}

let cachedScutilProxy: { proxy: ProxyConfig | null; atMs: number } | null = null;

async function detectDarwinSystemProxy(nowMs = Date.now()): Promise<ProxyConfig | null> {
  if (process.platform !== 'darwin') {
    return null;
  }
  if (cachedScutilProxy && nowMs - cachedScutilProxy.atMs < SCUTIL_CACHE_TTL_MS) {
    return cachedScutilProxy.proxy;
  }
  try {
    const { stdout } = await execFileAsync('scutil', ['--proxy'], {
      timeout: SCUTIL_TIMEOUT_MS,
      maxBuffer: 64 * 1024,
    });
    const proxy = parseScutilProxyOutput(stdout);
    cachedScutilProxy = { proxy, atMs: nowMs };
    return proxy;
  } catch {
    cachedScutilProxy = { proxy: null, atMs: nowMs };
    return null;
  }
}

export async function resolveProxyForUrl(
  targetUrl: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ProxyConfig | null> {
  let parsed: URL;
  try {
    parsed = new URL(targetUrl);
  } catch {
    return null;
  }
  const noProxy = env.NO_PROXY || env.no_proxy;
  if (isNoProxyHost(parsed.hostname, noProxy)) {
    return null;
  }

  const candidates = [
    env.https_proxy,
    env.HTTPS_PROXY,
    env.http_proxy,
    env.HTTP_PROXY,
    env.all_proxy,
    env.ALL_PROXY,
  ];
  for (const raw of candidates) {
    if (raw && raw.trim().length > 0) {
      const parsedProxy = parseProxyUrl(raw);
      if (parsedProxy) {
        return parsedProxy;
      }
    }
  }

  const darwinProxy = await detectDarwinSystemProxy();
  if (darwinProxy && !isNoProxyHost(parsed.hostname, darwinProxy.exceptions)) {
    return darwinProxy;
  }
  return null;
}

class RequestAbortedError extends Error {
  constructor(message = 'HTTP request aborted') {
    super(message);
    this.name = 'RequestAbortedError';
  }
}

function openProxyConnectTunnel(
  proxy: ProxyConfig,
  targetHost: string,
  targetPort: number,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<tls.TLSSocket> {
  return new Promise((resolvePromise, rejectPromise) => {
    if (signal?.aborted) {
      rejectPromise(new RequestAbortedError());
      return;
    }

    const hostAuthority = targetHost.includes(':')
      ? `[${targetHost}]:${targetPort}`
      : `${targetHost}:${targetPort}`;
    const connectHeaders: Record<string, string> = {
      Host: hostAuthority,
    };
    if (proxy.authHeader) {
      connectHeaders['Proxy-Authorization'] = proxy.authHeader;
    }

    const connectTimeoutMs = Math.min(timeoutMs, 10_000);
    const reqFn = proxy.protocol === 'https:' ? https.request : http.request;
    let settled = false;
    let tlsSocket: tls.TLSSocket | null = null;
    let rawSocket: import('node:net').Socket | null = null;
    let handshakeTimer: NodeJS.Timeout | null = null;

    const cleanupSignal = (): void => {
      if (handshakeTimer) {
        clearTimeout(handshakeTimer);
        handshakeTimer = null;
      }
      signal?.removeEventListener('abort', onAbort);
    };

    const fail = (err: Error): void => {
      if (settled) return;
      settled = true;
      cleanupSignal();
      req.destroy();
      if (tlsSocket) {
        tlsSocket.destroy();
      }
      if (rawSocket) {
        rawSocket.destroy();
      }
      rejectPromise(err);
    };

    const onAbort = (): void => {
      fail(new RequestAbortedError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    const req = reqFn({
      host: proxy.host,
      port: proxy.port,
      method: 'CONNECT',
      path: hostAuthority,
      headers: connectHeaders,
      timeout: connectTimeoutMs,
    });

    req.on('connect', (res, socket, head) => {
      rawSocket = socket;
      if (settled) {
        socket.destroy();
        return;
      }
      if (res.statusCode !== 200) {
        fail(new Error(`Proxy CONNECT failed with status ${res.statusCode ?? 0}`));
        return;
      }
      // Disarm the short CONNECT timeout before upgrading to TLS / streaming large downloads.
      socket.setTimeout(0);
      if (head && head.length > 0) {
        socket.unshift(head);
      }

      const upgraded = tls.connect({
        socket,
        servername: targetHost.replace(/^\[|\]$/g, ''),
      });
      tlsSocket = upgraded;

      const onTlsError = (err: Error): void => {
        fail(err);
      };
      const onTlsClose = (): void => {
        fail(new Error('Proxy TLS tunnel closed during handshake'));
      };
      const onSecureConnect = (): void => {
        if (settled) {
          upgraded.destroy();
          return;
        }
        settled = true;
        cleanupSignal();
        upgraded.off('error', onTlsError);
        upgraded.off('close', onTlsClose);
        resolvePromise(upgraded);
      };

      upgraded.once('error', onTlsError);
      upgraded.once('close', onTlsClose);
      upgraded.once('secureConnect', onSecureConnect);

      handshakeTimer = setTimeout(() => {
        fail(new Error('Proxy TLS handshake timeout'));
      }, connectTimeoutMs);
      handshakeTimer.unref?.();
    });

    req.on('timeout', () => {
      fail(new Error('Proxy CONNECT timeout'));
    });

    req.on('error', (err) => {
      fail(err);
    });

    req.end();
  });
}

class SizeLimitExceededError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SizeLimitExceededError';
  }
}

function executeHttpsRequest(
  targetUrl: URL,
  options: HttpRequestOptions,
  tlsSocket?: tls.TLSSocket,
): Promise<HttpFetchResponse> {
  const method = options.method ?? 'GET';
  const timeoutMs = options.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? MAX_API_JSON_BYTES;
  const downloadToPath = options.downloadToPath;
  const signal = options.signal;

  return new Promise((resolvePromise, rejectPromise) => {
    if (signal?.aborted) {
      tlsSocket?.destroy();
      rejectPromise(new RequestAbortedError());
      return;
    }

    let settled = false;
    let writeStream: ReturnType<typeof createWriteStream> | null = null;
    let partialWritten = false;
    let req: http.ClientRequest | null = null;

    const cleanupTunnel = (): void => {
      if (tlsSocket && !tlsSocket.destroyed) {
        tlsSocket.destroy();
      }
    };

    const cleanupSignal = (): void => {
      signal?.removeEventListener('abort', onAbort);
    };

    const finish = (response: HttpFetchResponse): void => {
      if (settled) return;
      settled = true;
      cleanupSignal();
      cleanupTunnel();
      resolvePromise(response);
    };

    const fail = (err: Error): void => {
      if (settled) return;
      settled = true;
      cleanupSignal();
      if (req && !req.destroyed) {
        req.destroy();
      }
      cleanupTunnel();
      if (writeStream) {
        writeStream.destroy();
        writeStream = null;
      }
      if (partialWritten && downloadToPath) {
        try {
          rmSync(downloadToPath, { force: true });
        } catch {
          // Best-effort cleanup of partial download file.
        }
      }
      rejectPromise(err);
    };

    const onAbort = (): void => {
      fail(new RequestAbortedError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    const mergedHeaders: Record<string, string> = {
      ...(options.headers ?? {}),
      ...(tlsSocket ? { Connection: 'close' } : {}),
    };

    const reqOptions: https.RequestOptions = {
      protocol: 'https:',
      hostname: targetUrl.hostname,
      port: targetUrl.port ? Number(targetUrl.port) : 443,
      path: `${targetUrl.pathname}${targetUrl.search}`,
      method,
      headers: mergedHeaders,
      timeout: timeoutMs,
      ...(tlsSocket
        ? {
            agent: false,
            createConnection: () => tlsSocket,
          }
        : {}),
    };

    req = https.request(reqOptions, (res) => {
      const status = res.statusCode ?? 0;
      const headers = res.headers as Record<string, string | string[] | undefined>;

      if (method === 'HEAD') {
        res.resume();
        res.on('end', () => {
          finish({ status, headers, body: Buffer.alloc(0) });
        });
        res.on('error', (err) => fail(err));
        return;
      }

      // Stream to file when downloadToPath is requested AND response is 200 OK.
      if (downloadToPath && status === 200) {
        const contentLenRaw = Array.isArray(headers['content-length'])
          ? headers['content-length'][0]
          : headers['content-length'];
        const declaredLen = contentLenRaw ? Number(contentLenRaw) : NaN;
        if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
          res.destroy();
          fail(new SizeLimitExceededError(`Response exceeds maximum size limit (${maxBytes} bytes)`));
          return;
        }

        const hash = createHash('sha256');
        let bytesWritten = 0;
        partialWritten = true;
        writeStream = createWriteStream(downloadToPath, { mode: 0o600 });

        writeStream.on('error', (err) => {
          res.destroy();
          fail(err);
        });

        res.on('data', (chunk: Buffer) => {
          if (settled) return;
          bytesWritten += chunk.length;
          if (bytesWritten > maxBytes) {
            res.destroy();
            fail(new SizeLimitExceededError(`Download exceeded maximum size limit (${maxBytes} bytes)`));
            return;
          }
          hash.update(chunk);
          if (writeStream && !writeStream.write(chunk)) {
            res.pause();
            writeStream.once('drain', () => res.resume());
          }
        });

        res.on('end', () => {
          if (settled) return;
          const ws = writeStream;
          if (!ws) return;
          ws.once('finish', () => {
            writeStream = null;
            finish({
              status,
              headers,
              body: Buffer.alloc(0),
              sha256: hash.digest('hex'),
              bytesWritten,
            });
          });
          ws.end();
        });

        res.on('error', (err) => fail(err));
        return;
      }

      // Buffer response in memory up to maxBytes.
      const chunks: Buffer[] = [];
      let total = 0;

      res.on('data', (chunk: Buffer) => {
        if (settled) return;
        total += chunk.length;
        if (total > maxBytes) {
          res.destroy();
          fail(new SizeLimitExceededError(`Response body exceeded maximum size limit (${maxBytes} bytes)`));
          return;
        }
        chunks.push(chunk);
      });

      res.on('end', () => {
        finish({
          status,
          headers,
          body: Buffer.concat(chunks),
        });
      });

      res.on('error', (err) => fail(err));
    });

    req.on('timeout', () => {
      fail(new Error(`HTTPS request timed out after ${timeoutMs}ms`));
    });

    req.on('error', (err) => {
      fail(err);
    });

    req.end();
  });
}

export function createProxyAwareFetcher(
  env: NodeJS.ProcessEnv = process.env,
): HttpFetcher {
  return async (rawUrl: string, options: HttpRequestOptions = {}): Promise<HttpFetchResponse> => {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') {
      throw new Error(`Refusing non-HTTPS URL: ${rawUrl}`);
    }
    if (options.signal?.aborted) {
      throw new RequestAbortedError();
    }

    const proxy = await resolveProxyForUrl(rawUrl, env);
    if (proxy) {
      let tunnel: tls.TLSSocket | null = null;
      try {
        const targetPort = parsed.port ? Number(parsed.port) : 443;
        tunnel = await openProxyConnectTunnel(
          proxy,
          parsed.hostname,
          targetPort,
          options.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS,
          options.signal,
        );
      } catch (err) {
        if (err instanceof RequestAbortedError) {
          throw err;
        }
        // Fall back gracefully to direct HTTPS if proxy connect fails.
        tunnel = null;
      }

      if (tunnel) {
        try {
          return await executeHttpsRequest(parsed, options, tunnel);
        } catch (err) {
          tunnel.destroy();
          if (err instanceof SizeLimitExceededError || err instanceof RequestAbortedError) {
            throw err;
          }
          // If proxied request failed at transport level, fall back to direct HTTPS once.
        }
      }
    }

    return executeHttpsRequest(parsed, options);
  };
}

// ---------------------------------------------------------------------------
// Check for Plugin Updates
// ---------------------------------------------------------------------------

interface GitHubReleaseAsset {
  name?: string;
  browser_download_url?: string;
}

interface GitHubReleasePayload {
  tag_name?: string;
  html_url?: string;
  body?: string | null;
  draft?: boolean;
  prerelease?: boolean;
  assets?: GitHubReleaseAsset[];
}

export interface CheckForPluginUpdateOptions {
  currentVersion: string;
  channel: UpdateChannel;
  repo?: string;
  fetcher?: HttpFetcher;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  signal?: AbortSignal;
}

export interface PluginUpdateCheckResult {
  state: PluginUpdateState;
  latestVersion?: string;
  releaseUrl?: string;
  releaseNotes?: string;
  prerelease?: boolean;
  canInstall: boolean;
  assetUrl?: string;
  sha256?: string;
  checkedAt: string;
  lastError: string | null;
}

function getHeader(
  headers: Record<string, string | string[] | undefined>,
  name: string,
): string | undefined {
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) {
      return Array.isArray(v) ? v[0] : v;
    }
  }
  return undefined;
}

function truncateReleaseNotes(raw: string | null | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.length <= MAX_RELEASE_NOTES_CHARS) return trimmed;
  return `${trimmed.slice(0, MAX_RELEASE_NOTES_CHARS - 3)}...`;
}

function isRedirectStatus(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

async function fetchAllowedAssetWithRedirects(
  initialUrl: string,
  repo: string,
  fetcher: HttpFetcher,
  options: Omit<HttpRequestOptions, 'method'>,
): Promise<HttpFetchResponse> {
  let currentUrl = initialUrl;
  for (let redirectCount = 0; redirectCount <= MAX_ASSET_REDIRECTS; redirectCount += 1) {
    if (!isAllowedAssetUrl(currentUrl, repo)) {
      throw new Error(`Blocked disallowed asset URL: ${currentUrl}`);
    }
    const res = await fetcher(currentUrl, {
      ...options,
      method: 'GET',
    });
    if (!isRedirectStatus(res.status)) {
      return res;
    }
    if (redirectCount >= MAX_ASSET_REDIRECTS) {
      throw new Error(`Too many redirects while fetching asset (max ${MAX_ASSET_REDIRECTS})`);
    }
    const location = getHeader(res.headers, 'location');
    if (!location) {
      throw new Error(`Redirect (${res.status}) missing Location header`);
    }
    const nextUrl = new URL(location, currentUrl).toString();
    if (!isAllowedAssetUrl(nextUrl, repo)) {
      throw new Error(`Blocked disallowed redirect target: ${nextUrl}`);
    }
    currentUrl = nextUrl;
  }
  throw new Error('Asset redirect loop exceeded');
}

function parseAtomFeedHighestTag(atomXml: string, repo: string): { tagName: string; version: string } | null {
  const slug = parseRepoSlug(repo);
  if (!slug) return null;

  const candidates = new Set<string>();
  // Extract tag names from release tag URLs: /<owner>/<repo>/releases/tag/<tag>
  const hrefRe = /releases\/tag\/([^"'<\s?#]+)/gi;
  let m: RegExpExecArray | null;
  while ((m = hrefRe.exec(atomXml)) !== null) {
    if (m[1]) {
      try {
        candidates.add(decodeURIComponent(m[1]));
      } catch {
        // ignore malformed percent encoding
      }
    }
  }

  // Also inspect <title> inside <entry> as fallback if href format differs
  const entryRe = /<entry\b[\s\S]*?<\/entry>/gi;
  while ((m = entryRe.exec(atomXml)) !== null) {
    const titleMatch = /<title[^>]*>([^<]+)<\/title>/i.exec(m[0]);
    if (titleMatch && titleMatch[1]) {
      candidates.add(titleMatch[1].trim());
    }
  }

  let best: { tagName: string; version: string } | null = null;
  for (const tagName of candidates) {
    const parsed = parseSemver(tagName);
    if (!parsed) continue;
    if (!best || compareSemver(parsed.normalized, best.version) > 0) {
      best = { tagName, version: parsed.normalized };
    }
  }
  return best;
}

async function resolveSha256ForAsset(
  sha256Url: string,
  expectedFileName: string,
  repo: string,
  fetcher: HttpFetcher,
  userAgent: string,
  signal?: AbortSignal,
): Promise<string | null> {
  if (!isAllowedAssetUrl(sha256Url, repo)) {
    return null;
  }
  try {
    const res = await fetchAllowedAssetWithRedirects(sha256Url, repo, fetcher, {
      headers: { 'User-Agent': userAgent },
      timeoutMs: DEFAULT_FETCH_TIMEOUT_MS,
      maxBytes: MAX_SHA256SUMS_BYTES,
      signal,
    });
    if (res.status !== 200) {
      return null;
    }
    return parseSha256Sums(res.body.toString('utf8'), expectedFileName);
  } catch {
    return null;
  }
}

export async function checkForPluginUpdate(
  options: CheckForPluginUpdateOptions,
): Promise<PluginUpdateCheckResult> {
  const repo = options.repo ?? PLUGIN_GITHUB_REPO;
  const nowFn = options.now ?? (() => Date.now());
  const checkedAt = new Date(nowFn()).toISOString();
  const fetcher = options.fetcher ?? createProxyAwareFetcher(options.env ?? process.env);
  const userAgent = `${PLUGIN_NAME}/${options.currentVersion}`;

  if (!parseSemver(options.currentVersion)) {
    return {
      state: 'error',
      canInstall: false,
      checkedAt,
      lastError: `当前插件版本号无效：${options.currentVersion}`,
    };
  }

  const apiUrl =
    options.channel === 'beta'
      ? `https://api.github.com/repos/${repo}/releases?per_page=10`
      : `https://api.github.com/repos/${repo}/releases/latest`;

  if (!isAllowedGitHubUrl(apiUrl, repo)) {
    return {
      state: 'error',
      canInstall: false,
      checkedAt,
      lastError: `非法更新源仓库配置：${repo}`,
    };
  }

  const apiHeaders: Record<string, string> = {
    'User-Agent': userAgent,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
  };

  let apiRes: HttpFetchResponse;
  try {
    apiRes = await fetcher(apiUrl, {
      method: 'GET',
      headers: apiHeaders,
      timeoutMs: DEFAULT_FETCH_TIMEOUT_MS,
      maxBytes: MAX_API_JSON_BYTES,
      signal: options.signal,
    });
  } catch (err) {
    return {
      state: 'error',
      canInstall: false,
      checkedAt,
      lastError: `检查更新网络请求失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }

  // Rate-limit fallback on HTTP 403 or 429
  if (apiRes.status === 403 || apiRes.status === 429) {
    return checkViaWebFallback({
      currentVersion: options.currentVersion,
      channel: options.channel,
      repo,
      fetcher,
      userAgent,
      checkedAt,
      signal: options.signal,
    });
  }

  if (apiRes.status === 404) {
    return {
      state: 'current',
      canInstall: false,
      checkedAt,
      lastError: null,
    };
  }

  if (apiRes.status !== 200) {
    return {
      state: 'error',
      canInstall: false,
      checkedAt,
      lastError: `GitHub Releases 接口返回 HTTP ${apiRes.status}`,
    };
  }

  let selectedRelease: GitHubReleasePayload | null = null;
  let selectedParsed: ParsedSemver | null = null;

  try {
    const parsedJson = JSON.parse(apiRes.body.toString('utf8')) as unknown;
    if (options.channel === 'beta') {
      if (!Array.isArray(parsedJson)) {
        throw new Error('Expected release array from GitHub API');
      }
      for (const item of parsedJson as GitHubReleasePayload[]) {
        if (!item || typeof item !== 'object' || item.draft) continue;
        if (typeof item.tag_name !== 'string') continue;
        const sv = parseSemver(item.tag_name);
        if (!sv) continue;
        if (!selectedParsed || compareSemver(sv.normalized, selectedParsed.normalized) > 0) {
          selectedRelease = item;
          selectedParsed = sv;
        }
      }
    } else {
      const item = parsedJson as GitHubReleasePayload;
      if (item && typeof item === 'object' && !item.draft && typeof item.tag_name === 'string') {
        const sv = parseSemver(item.tag_name);
        if (sv) {
          selectedRelease = item;
          selectedParsed = sv;
        }
      }
    }
  } catch (err) {
    return {
      state: 'error',
      canInstall: false,
      checkedAt,
      lastError: `解析 GitHub 发布元数据失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (!selectedRelease || !selectedParsed) {
    return {
      state: 'current',
      canInstall: false,
      checkedAt,
      lastError: null,
    };
  }

  const latestVersion = selectedParsed.normalized;
  const releaseUrlCandidate =
    typeof selectedRelease.html_url === 'string' && isAllowedGitHubUrl(selectedRelease.html_url, repo)
      ? selectedRelease.html_url
      : `https://github.com/${repo}/releases/tag/${encodeURIComponent(selectedRelease.tag_name ?? `v${latestVersion}`)}`;
  const releaseNotes = truncateReleaseNotes(selectedRelease.body);
  const prerelease = Boolean(selectedRelease.prerelease) || selectedParsed.prerelease.length > 0;

  if (compareSemver(latestVersion, options.currentVersion) <= 0) {
    return {
      state: 'current',
      latestVersion,
      releaseUrl: releaseUrlCandidate,
      releaseNotes,
      prerelease,
      canInstall: false,
      checkedAt,
      lastError: null,
    };
  }

  const expectedZipName = `${PLUGIN_NAME}-plugin-v${latestVersion}.zip`;
  const assets = Array.isArray(selectedRelease.assets) ? selectedRelease.assets : [];
  const zipAsset = assets.find((a) => a?.name === expectedZipName);
  const shaAsset = assets.find((a) => a?.name === 'SHA256SUMS.txt');

  const assetUrl =
    zipAsset?.browser_download_url && isAllowedAssetUrl(zipAsset.browser_download_url, repo)
      ? zipAsset.browser_download_url
      : undefined;

  let sha256: string | undefined;
  if (assetUrl && shaAsset?.browser_download_url && isAllowedAssetUrl(shaAsset.browser_download_url, repo)) {
    const verifiedHash = await resolveSha256ForAsset(
      shaAsset.browser_download_url,
      expectedZipName,
      repo,
      fetcher,
      userAgent,
      options.signal,
    );
    if (verifiedHash) {
      sha256 = verifiedHash;
    }
  }

  const canInstall = Boolean(assetUrl && sha256);

  return {
    state: 'available',
    latestVersion,
    releaseUrl: releaseUrlCandidate,
    releaseNotes,
    prerelease,
    canInstall,
    ...(canInstall ? { assetUrl, sha256 } : {}),
    checkedAt,
    lastError: null,
  };
}

async function checkViaWebFallback(params: {
  currentVersion: string;
  channel: UpdateChannel;
  repo: string;
  fetcher: HttpFetcher;
  userAgent: string;
  checkedAt: string;
  signal?: AbortSignal;
}): Promise<PluginUpdateCheckResult> {
  const { currentVersion, channel, repo, fetcher, userAgent, checkedAt, signal } = params;
  let tagName: string | null = null;
  let parsed: ParsedSemver | null = null;

  try {
    if (channel === 'stable') {
      const latestUrl = `https://github.com/${repo}/releases/latest`;
      const res = await fetcher(latestUrl, {
        method: 'HEAD',
        headers: { 'User-Agent': userAgent },
        timeoutMs: DEFAULT_FETCH_TIMEOUT_MS,
        maxBytes: 64 * 1024,
        signal,
      });
      if (!isRedirectStatus(res.status)) {
        return {
          state: 'rate_limited',
          canInstall: false,
          checkedAt,
          lastError: `GitHub API 触发限流，网页回退返回 HTTP ${res.status}`,
        };
      }
      const location = getHeader(res.headers, 'location');
      if (!location) {
        return {
          state: 'rate_limited',
          canInstall: false,
          checkedAt,
          lastError: 'GitHub API 触发限流，且网页重定向缺少 Location 头',
        };
      }
      const resolvedLocation = new URL(location, latestUrl).toString();
      if (!isAllowedGitHubUrl(resolvedLocation, repo)) {
        return {
          state: 'rate_limited',
          canInstall: false,
          checkedAt,
          lastError: 'GitHub API 触发限流，且回退跳转地址未通过安全校验',
        };
      }
      const tagMatch = /\/releases\/tag\/([^/?#]+)$/.exec(new URL(resolvedLocation).pathname);
      if (tagMatch && tagMatch[1]) {
        tagName = decodeURIComponent(tagMatch[1]);
        parsed = parseSemver(tagName);
      }
    } else {
      const atomUrl = `https://github.com/${repo}/releases.atom`;
      const res = await fetcher(atomUrl, {
        method: 'GET',
        headers: { 'User-Agent': userAgent },
        timeoutMs: DEFAULT_FETCH_TIMEOUT_MS,
        maxBytes: MAX_ATOM_FEED_BYTES,
        signal,
      });
      if (res.status !== 200) {
        return {
          state: 'rate_limited',
          canInstall: false,
          checkedAt,
          lastError: `GitHub API 触发限流，Atom 回退返回 HTTP ${res.status}`,
        };
      }
      const best = parseAtomFeedHighestTag(res.body.toString('utf8'), repo);
      if (best) {
        tagName = best.tagName;
        parsed = parseSemver(best.tagName);
      }
    }
  } catch (err) {
    return {
      state: 'rate_limited',
      canInstall: false,
      checkedAt,
      lastError: `GitHub API 触发限流，网页回退失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (!tagName || !parsed) {
    return {
      state: 'rate_limited',
      canInstall: false,
      checkedAt,
      lastError: 'GitHub API 触发限流，未能从回退页面解析有效版本号',
    };
  }

  const latestVersion = parsed.normalized;
  const releaseUrl = `https://github.com/${repo}/releases/tag/${encodeURIComponent(tagName)}`;
  const prerelease = parsed.prerelease.length > 0;

  if (compareSemver(latestVersion, currentVersion) <= 0) {
    return {
      state: 'current',
      latestVersion,
      releaseUrl,
      prerelease,
      canInstall: false,
      checkedAt,
      lastError: null,
    };
  }

  const expectedZipName = `${PLUGIN_NAME}-plugin-v${latestVersion}.zip`;
  const assetUrl = `https://github.com/${repo}/releases/download/${encodeURIComponent(tagName)}/${expectedZipName}`;
  const sha256Url = `https://github.com/${repo}/releases/download/${encodeURIComponent(tagName)}/SHA256SUMS.txt`;

  const sha256 = await resolveSha256ForAsset(
    sha256Url,
    expectedZipName,
    repo,
    fetcher,
    userAgent,
    signal,
  );
  const canInstall = Boolean(sha256 && isAllowedAssetUrl(assetUrl, repo));

  return {
    state: 'available',
    latestVersion,
    releaseUrl,
    prerelease,
    canInstall,
    ...(canInstall && sha256 ? { assetUrl, sha256 } : {}),
    checkedAt,
    lastError: null,
  };
}

// ---------------------------------------------------------------------------
// ZIP Safety Inspection + Atomic Hot-Install
// ---------------------------------------------------------------------------

/**
 * Inspects ZIP Central Directory entries before extraction to block zip-slip
 * paths and UNIX symlink entries before unzip writes anything to disk.
 */
function readExactSync(fd: number, buf: Buffer, position: number): void {
  let bytesReadTotal = 0;
  while (bytesReadTotal < buf.length) {
    const n = readSync(
      fd,
      buf,
      bytesReadTotal,
      buf.length - bytesReadTotal,
      position + bytesReadTotal,
    );
    if (n <= 0) {
      throw new Error('Unexpected EOF while reading ZIP archive');
    }
    bytesReadTotal += n;
  }
}

function assertSafeZipArchive(zipPath: string): void {
  const fileSize = statSync(zipPath).size;
  if (fileSize < 22) {
    throw new Error('Invalid ZIP archive: file too small');
  }

  const fd = openSync(zipPath, 'r');
  try {
    const tailLen = Math.min(fileSize, 65_557);
    const tailBuf = Buffer.allocUnsafe(tailLen);
    readExactSync(fd, tailBuf, fileSize - tailLen);

    // Find End of Central Directory signature 0x06054b50 from the end
    let eocdPos = -1;
    for (let i = tailLen - 22; i >= 0; i -= 1) {
      if (tailBuf.readUInt32LE(i) === 0x06054b50) {
        const commentLen = tailBuf.readUInt16LE(i + 20);
        if (i + 22 + commentLen === tailLen) {
          eocdPos = i;
          break;
        }
      }
    }

    if (eocdPos === -1) {
      throw new Error('Invalid ZIP archive: missing End of Central Directory');
    }

    const totalEntries = tailBuf.readUInt16LE(eocdPos + 10);
    const cdSize = tailBuf.readUInt32LE(eocdPos + 12);
    const cdOffset = tailBuf.readUInt32LE(eocdPos + 16);

    if (
      cdOffset === 0xffffffff ||
      cdSize === 0xffffffff ||
      totalEntries === 0xffff ||
      cdOffset + cdSize > fileSize
    ) {
      throw new Error('Unsupported or malformed ZIP central directory');
    }
    if (totalEntries > MAX_ZIP_ENTRIES) {
      throw new Error(`ZIP archive contains too many entries (${totalEntries} > ${MAX_ZIP_ENTRIES})`);
    }

    const cdBuf = Buffer.allocUnsafe(cdSize);
    readExactSync(fd, cdBuf, cdOffset);

    let offset = 0;
    let parsedEntries = 0;
    let totalUncompressedBytes = 0;
    while (offset + 46 <= cdBuf.length && parsedEntries < totalEntries) {
      const sig = cdBuf.readUInt32LE(offset);
      if (sig !== 0x02014b50) {
        throw new Error('Invalid ZIP central directory entry signature');
      }
      const versionMadeBy = cdBuf.readUInt16LE(offset + 4);
      const uncompressedSize = cdBuf.readUInt32LE(offset + 24);
      const nameLen = cdBuf.readUInt16LE(offset + 28);
      const extraLen = cdBuf.readUInt16LE(offset + 30);
      const commentLen = cdBuf.readUInt16LE(offset + 32);
      const externalAttr = cdBuf.readUInt32LE(offset + 38);

      totalUncompressedBytes += uncompressedSize;
      if (totalUncompressedBytes > MAX_ZIP_UNCOMPRESSED_BYTES) {
        throw new Error('ZIP archive uncompressed size exceeds safety limit');
      }

      const nameStart = offset + 46;
      const nameEnd = nameStart + nameLen;
      if (nameEnd > cdBuf.length) {
        throw new Error('Truncated ZIP entry filename');
      }

      const entryName = cdBuf.subarray(nameStart, nameEnd).toString('utf8');
      if (
        entryName.includes('\0') ||
        entryName.startsWith('/') ||
        entryName.startsWith('\\') ||
        /^[A-Za-z]:/.test(entryName)
      ) {
        throw new Error(`Unsafe ZIP entry path (absolute): ${entryName}`);
      }
      for (const seg of entryName.split(/[/\\]/)) {
        if (seg === '..') {
          throw new Error(`Unsafe ZIP entry path (zip-slip): ${entryName}`);
        }
      }

      // Check UNIX/macOS file mode bits for symlink (S_IFLNK = 0120000)
      const hostOs = versionMadeBy >>> 8;
      const unixMode = (externalAttr >>> 16) & 0o170000;
      if ((hostOs === 3 || hostOs === 19) && unixMode === 0o120000) {
        throw new Error(`Unsafe ZIP entry (symlink rejected): ${entryName}`);
      }

      offset = nameEnd + extraLen + commentLen;
      parsedEntries += 1;
    }

    if (parsedEntries !== totalEntries) {
      throw new Error('ZIP central directory entry count mismatch');
    }
  } finally {
    closeSync(fd);
  }
}

async function extractZipFile(zipPath: string, extractDir: string): Promise<void> {
  if (process.platform === 'win32') {
    await execFileAsync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        'Expand-Archive -LiteralPath $env:AGY_ZIP_SRC -DestinationPath $env:AGY_ZIP_DST -Force',
      ],
      {
        env: {
          ...process.env,
          AGY_ZIP_SRC: zipPath,
          AGY_ZIP_DST: extractDir,
        },
        timeout: 60_000,
        maxBuffer: 1024 * 1024,
      },
    );
    return;
  }

  await execFileAsync('unzip', ['-q', '-o', zipPath, '-d', extractDir], {
    timeout: 60_000,
    maxBuffer: 1024 * 1024,
  });
}

function assertExtractedTreeSafe(extractDir: string): void {
  const rootReal = realpathSync(extractDir);
  const rootPrefix = rootReal.endsWith(sep) ? rootReal : `${rootReal}${sep}`;

  const walk = (dir: string): void => {
    const entries = readdirSync(dir);
    for (const name of entries) {
      const fullPath = join(dir, name);
      const stat = lstatSync(fullPath);
      if (stat.isSymbolicLink()) {
        throw new Error(`Extracted archive contains forbidden symlink: ${fullPath}`);
      }
      const resolvedPath = resolve(fullPath);
      if (resolvedPath !== rootReal && !resolvedPath.startsWith(rootPrefix)) {
        throw new Error(`Extracted path escapes staging directory: ${fullPath}`);
      }
      if (stat.isDirectory()) {
        const realChild = realpathSync(fullPath);
        if (realChild !== rootReal && !realChild.startsWith(rootPrefix)) {
          throw new Error(`Extracted directory escapes staging directory: ${fullPath}`);
        }
        walk(fullPath);
      } else if (!stat.isFile()) {
        throw new Error(`Extracted archive contains unsupported file type: ${fullPath}`);
      }
    }
  };

  walk(rootReal);
}

function locatePluginPayloadRoot(extractDir: string): string {
  const directPluginSubdir = join(extractDir, 'plugin');
  if (existsSync(join(directPluginSubdir, 'plugin.json'))) {
    return directPluginSubdir;
  }
  if (existsSync(join(extractDir, 'plugin.json'))) {
    return extractDir;
  }

  // Support single wrapper top-level folder (<topDir>/plugin/plugin.json or <topDir>/plugin.json)
  const topEntries = readdirSync(extractDir).filter((n) => n !== '__MACOSX');
  if (topEntries.length === 1) {
    const onlyEntry = join(extractDir, topEntries[0]!);
    if (lstatSync(onlyEntry).isDirectory()) {
      const nestedPlugin = join(onlyEntry, 'plugin');
      if (existsSync(join(nestedPlugin, 'plugin.json'))) {
        return nestedPlugin;
      }
      if (existsSync(join(onlyEntry, 'plugin.json'))) {
        return onlyEntry;
      }
    }
  }

  throw new Error('插件压缩包中未找到有效的 plugin/plugin.json');
}

function validateExtractedPluginPayload(payloadDir: string, expectedVersion: string): void {
  const expectedParsed = parseSemver(expectedVersion);
  if (!expectedParsed) {
    throw new Error(`无效的目标版本号：${expectedVersion}`);
  }

  const manifestPath = join(payloadDir, 'plugin.json');
  if (!existsSync(manifestPath) || !lstatSync(manifestPath).isFile()) {
    throw new Error('解压后的插件包缺少 plugin.json');
  }

  let manifest: { name?: unknown; version?: unknown };
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
      name?: unknown;
      version?: unknown;
    };
  } catch {
    throw new Error('解压后的 plugin.json 格式无效');
  }

  if (manifest.name !== PLUGIN_NAME) {
    throw new Error(
      `plugin.json name 不匹配：期望 ${PLUGIN_NAME}，实际 ${String(manifest.name)}`,
    );
  }

  const manifestSemver =
    typeof manifest.version === 'string' ? parseSemver(manifest.version) : null;
  if (!manifestSemver || manifestSemver.normalized !== expectedParsed.normalized) {
    throw new Error(
      `plugin.json version 不匹配：期望 ${expectedParsed.normalized}，实际 ${String(manifest.version)}`,
    );
  }

  for (const relPath of REQUIRED_PLUGIN_ARTIFACTS) {
    const full = join(payloadDir, relPath);
    if (!existsSync(full)) {
      throw new Error(`插件包缺少必需构建产物：${relPath}`);
    }
    const st = lstatSync(full);
    if (!st.isFile() || st.size <= 0) {
      throw new Error(`插件包必需构建产物无效或为空：${relPath}`);
    }
  }
}

export function resolveInstalledPluginDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.AGY_MOBILE_PLUGIN_DIR?.trim();
  if (override) {
    return resolve(override);
  }
  return resolve(dirname(fileURLToPath(import.meta.url)), '..');
}

function assertSafeTargetPluginDir(pluginDir: string, allowGitDirForTest: boolean): void {
  const resolved = resolve(pluginDir);
  if (dirname(resolved) === resolved) {
    throw new Error(`拒绝覆盖根目录：${resolved}`);
  }
  if (!existsSync(resolved) || !lstatSync(resolved).isDirectory()) {
    throw new Error(`未找到已安装的插件目录：${resolved}`);
  }

  if (!allowGitDirForTest) {
    if (existsSync(join(resolved, '.git')) || existsSync(join(dirname(resolved), '.git'))) {
      throw new Error(DEV_REPO_INSTALL_ERROR);
    }
  }

  const manifestPath = join(resolved, 'plugin.json');
  if (!existsSync(manifestPath)) {
    throw new Error(`目标插件目录缺少 plugin.json：${resolved}`);
  }
  let parsed: { name?: unknown };
  try {
    parsed = JSON.parse(readFileSync(manifestPath, 'utf8')) as { name?: unknown };
  } catch {
    throw new Error(`无法解析当前插件目录的 plugin.json：${resolved}`);
  }
  if (parsed.name !== PLUGIN_NAME) {
    throw new Error(`目标目录不是 ${PLUGIN_NAME} 插件目录`);
  }
}

export interface InstallPluginUpdateOptions {
  dataDir: string;
  expectedVersion: string;
  assetUrl: string;
  expectedSha256: string;
  repo?: string;
  pluginDir?: string;
  env?: NodeJS.ProcessEnv;
  fetcher?: HttpFetcher;
  now?: () => number;
  signal?: AbortSignal;
  allowGitDirForTest?: boolean;
  /** Test-only hook to simulate filesystem errors during atomic swap. */
  renameFn?: (oldPath: string, newPath: string) => void;
}

export interface InstallPluginUpdateResult {
  installedVersion: string;
  installedAt: string;
  pluginDir: string;
}

export async function installPluginUpdate(
  options: InstallPluginUpdateOptions,
): Promise<InstallPluginUpdateResult> {
  const repo = options.repo ?? PLUGIN_GITHUB_REPO;
  const env = options.env ?? process.env;
  const nowFn = options.now ?? (() => Date.now());
  const fetcher = options.fetcher ?? createProxyAwareFetcher(env);
  const renameImpl = options.renameFn ?? renameSync;

  const parsedTarget = parseSemver(options.expectedVersion);
  if (!parsedTarget) {
    throw new Error(`无效的目标版本：${options.expectedVersion}`);
  }

  const normalizedExpectedSha = options.expectedSha256.trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(normalizedExpectedSha)) {
    throw new Error('缺少有效的 64 位 SHA-256 校验值');
  }

  if (!isAllowedAssetUrl(options.assetUrl, repo)) {
    throw new Error(`拒绝从非白名单地址下载插件包：${options.assetUrl}`);
  }

  const pluginDir = resolve(options.pluginDir ?? resolveInstalledPluginDir(env));
  assertSafeTargetPluginDir(pluginDir, Boolean(options.allowGitDirForTest));

  ensurePrivateDir(options.dataDir);
  const stagingRoot = join(options.dataDir, 'update-staging');
  ensurePrivateDir(stagingRoot);
  const runId = `${process.pid}-${randomBytes(6).toString('hex')}`;
  const stagingDir = join(stagingRoot, runId);
  const zipPath = join(stagingDir, 'plugin.zip');
  const extractDir = join(stagingDir, 'extracted');

  const parentDir = dirname(pluginDir);
  const pluginBase = basename(pluginDir);
  const nextDir = join(parentDir, `${pluginBase}.next.${runId}`);
  const backupDir = join(parentDir, `${pluginBase}.backup.${runId}`);

  let backedUp = false;
  let swapped = false;

  try {
    mkdirSync(extractDir, { recursive: true, mode: 0o700 });

    // 1. Download ZIP with verified redirects, 50 MiB limit, and incremental SHA-256
    const dlRes = await fetchAllowedAssetWithRedirects(options.assetUrl, repo, fetcher, {
      headers: { 'User-Agent': `${PLUGIN_NAME}/updater` },
      timeoutMs: DOWNLOAD_FETCH_TIMEOUT_MS,
      maxBytes: MAX_PLUGIN_ZIP_BYTES,
      downloadToPath: zipPath,
      signal: options.signal,
    });

    if (dlRes.status !== 200) {
      throw new Error(`下载插件包失败：HTTP ${dlRes.status}`);
    }

    let actualSha256: string;
    if (dlRes.sha256 && dlRes.bytesWritten !== undefined && existsSync(zipPath)) {
      if (dlRes.bytesWritten > MAX_PLUGIN_ZIP_BYTES) {
        throw new Error(`插件包大小超出 50 MiB 限制`);
      }
      actualSha256 = dlRes.sha256.toLowerCase();
    } else {
      // Support simple mocked HttpFetchers that return body Buffer in memory
      if (dlRes.body.length > MAX_PLUGIN_ZIP_BYTES) {
        throw new Error(`插件包大小超出 50 MiB 限制`);
      }
      actualSha256 = createHash('sha256').update(dlRes.body).digest('hex');
      const ws = createWriteStream(zipPath, { mode: 0o600 });
      await new Promise<void>((res, rej) => {
        ws.on('error', rej);
        ws.on('finish', () => res());
        ws.end(dlRes.body);
      });
    }

    if (!timingSafeEqualString(actualSha256, normalizedExpectedSha)) {
      throw new Error(
        `SHA-256 校验失败：期望 ${normalizedExpectedSha}，实际 ${actualSha256}`,
      );
    }

    // 2. Pre-validate ZIP central directory (blocks zip-slip & symlinks BEFORE unzip)
    assertSafeZipArchive(zipPath);

    // 3. Extract into staging directory (never shell)
    await extractZipFile(zipPath, extractDir);

    // 4. Post-extract recursive lstatSync & realpath verification
    assertExtractedTreeSafe(extractDir);

    // 5. Locate payload root & verify manifest + 4 required prebuilt artifacts
    const payloadRoot = locatePluginPayloadRoot(extractDir);
    validateExtractedPluginPayload(payloadRoot, parsedTarget.normalized);

    // 6. Stage into sibling directory on same filesystem & perform atomic swap + rollback
    rmSync(nextDir, { recursive: true, force: true });
    cpSync(payloadRoot, nextDir, { recursive: true, verbatimSymlinks: true });

    try {
      renameImpl(pluginDir, backupDir);
      backedUp = true;
      renameImpl(nextDir, pluginDir);
      swapped = true;
    } catch (swapErr) {
      if (backedUp && !swapped) {
        try {
          renameSync(backupDir, pluginDir);
        } catch (rollbackErr) {
          throw new Error(
            `原子替换失败（${swapErr instanceof Error ? swapErr.message : String(swapErr)}），回滚也失败（${rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr)}）`,
          );
        }
      }
      throw swapErr;
    }

    return {
      installedVersion: parsedTarget.normalized,
      installedAt: new Date(nowFn()).toISOString(),
      pluginDir,
    };
  } finally {
    try {
      rmSync(nextDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup.
    }
    if (swapped) {
      try {
        rmSync(backupDir, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup of backup after successful swap.
      }
    }
    try {
      rmSync(stagingDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup of staging dir.
    }
  }
}

// ---------------------------------------------------------------------------
// Stateful PluginUpdateManager (cache, concurrency mutex, scheduler, idle gate)
// ---------------------------------------------------------------------------

interface PersistedPluginUpdateState {
  version: 1;
  channel?: UpdateChannel;
  checkedAt?: string;
  latestVersion?: string;
  releaseUrl?: string;
  releaseNotes?: string;
  prerelease?: boolean;
  canInstall?: boolean;
  assetUrl?: string;
  sha256?: string;
  installedVersion?: string;
  installedAt?: string;
  lastFailedVersion?: string;
  lastFailedAt?: string;
}

export interface PluginUpdateManagerOptions {
  dataDir: string;
  currentVersion: string;
  channel?: UpdateChannel;
  autoCheck?: boolean;
  autoInstall?: boolean;
  repo?: string;
  pluginDir?: string;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  audit?: AuditLogger;
  fetcher?: HttpFetcher;
  isIdleFn?: () => Promise<boolean>;
  allowGitDirForTest?: boolean;
  renameFn?: (oldPath: string, newPath: string) => void;
  startupDelayMs?: number;
  checkIntervalMs?: number;
  idleRecheckMs?: number;
  failBackoffMs?: number;
}

export class PluginUpdateManager {
  private readonly dataDir: string;
  private readonly statePath: string;
  private readonly currentVersion: string;
  private readonly repo: string;
  private readonly pluginDir?: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly now: () => number;
  private readonly audit?: AuditLogger;
  private readonly fetcher?: HttpFetcher;
  private readonly isIdleFn: () => Promise<boolean>;
  private readonly allowGitDirForTest: boolean;
  private readonly renameFn?: (oldPath: string, newPath: string) => void;
  private readonly startupDelayMs: number;
  private readonly checkIntervalMs: number;
  private readonly idleRecheckMs: number;
  private readonly failBackoffMs: number;

  private channel: UpdateChannel;
  private autoCheck: boolean;
  private autoInstall: boolean;
  private state: PluginUpdateState = 'idle';
  private latestVersion?: string;
  private releaseUrl?: string;
  private releaseNotes?: string;
  private prerelease?: boolean;
  private canInstall = false;
  private assetUrl?: string;
  private sha256?: string;
  private checkedAt?: string;
  private installedVersion?: string;
  private installedAt?: string;
  private lastFailedVersion?: string;
  private lastFailedAt?: string;
  private lastError: string | null = null;

  private mutex: Promise<unknown> = Promise.resolve();
  private inFlightCheck: Promise<PluginUpdateStatus> | null = null;
  private inFlightInstall: Promise<PluginUpdateStatus> | null = null;
  private channelEpoch = 0;
  private readonly disposeController = new AbortController();

  private schedulerStarted = false;
  private disposed = false;
  private startupTimer: NodeJS.Timeout | null = null;
  private periodicTimer: NodeJS.Timeout | null = null;
  private idleRecheckTimer: NodeJS.Timeout | null = null;

  constructor(options: PluginUpdateManagerOptions) {
    this.dataDir = options.dataDir;
    ensurePrivateDir(this.dataDir);
    this.statePath = join(this.dataDir, DATA_FILES.PLUGIN_UPDATE_STATE);
    this.currentVersion = options.currentVersion;
    this.channel = options.channel ?? DEFAULT_UPDATE_CHANNEL;
    this.autoCheck = options.autoCheck ?? DEFAULT_AUTO_CHECK_UPDATES;
    this.autoInstall = options.autoInstall ?? DEFAULT_AUTO_INSTALL_UPDATES;
    this.repo = options.repo ?? PLUGIN_GITHUB_REPO;
    this.pluginDir = options.pluginDir;
    this.env = options.env ?? process.env;
    this.now = options.now ?? (() => Date.now());
    this.audit = options.audit;
    this.fetcher = options.fetcher;
    this.isIdleFn = options.isIdleFn ?? (async () => false);
    this.allowGitDirForTest = Boolean(options.allowGitDirForTest);
    this.renameFn = options.renameFn;
    this.startupDelayMs = options.startupDelayMs ?? UPDATE_STARTUP_DELAY_MS;
    this.checkIntervalMs = options.checkIntervalMs ?? UPDATE_CHECK_INTERVAL_MS;
    this.idleRecheckMs = options.idleRecheckMs ?? UPDATE_IDLE_RECHECK_MS;
    this.failBackoffMs = options.failBackoffMs ?? UPDATE_FAIL_BACKOFF_MS;

    this.loadState();
  }

  private loadState(): void {
    if (!existsSync(this.statePath)) {
      return;
    }
    try {
      const parsed = JSON.parse(
        readFileSync(this.statePath, 'utf8'),
      ) as Partial<PersistedPluginUpdateState>;
      if (!parsed || typeof parsed !== 'object') return;

      const sameChannel = !parsed.channel || parsed.channel === this.channel;
      if (sameChannel) {
        if (typeof parsed.checkedAt === 'string') this.checkedAt = parsed.checkedAt;
        if (typeof parsed.latestVersion === 'string' && parseSemver(parsed.latestVersion)) {
          this.latestVersion = parseSemver(parsed.latestVersion)!.normalized;
        }
        if (typeof parsed.releaseUrl === 'string' && isAllowedGitHubUrl(parsed.releaseUrl, this.repo)) {
          this.releaseUrl = parsed.releaseUrl;
        }
        if (typeof parsed.releaseNotes === 'string') {
          this.releaseNotes = truncateReleaseNotes(parsed.releaseNotes);
        }
        if (typeof parsed.prerelease === 'boolean') this.prerelease = parsed.prerelease;
        if (typeof parsed.assetUrl === 'string' && isAllowedAssetUrl(parsed.assetUrl, this.repo)) {
          this.assetUrl = parsed.assetUrl;
        }
        if (typeof parsed.sha256 === 'string' && /^[a-f0-9]{64}$/i.test(parsed.sha256)) {
          this.sha256 = parsed.sha256.toLowerCase();
        }
      }
      if (typeof parsed.installedVersion === 'string' && parseSemver(parsed.installedVersion)) {
        this.installedVersion = parseSemver(parsed.installedVersion)!.normalized;
      }
      if (typeof parsed.installedAt === 'string') this.installedAt = parsed.installedAt;
      if (typeof parsed.lastFailedVersion === 'string') {
        this.lastFailedVersion = parsed.lastFailedVersion;
      }
      if (typeof parsed.lastFailedAt === 'string') this.lastFailedAt = parsed.lastFailedAt;

      let stateNormalized = false;
      const validCurrent = Boolean(parseSemver(this.currentVersion));

      // Clear stale failure backoff for versions <= currentVersion
      if (
        this.lastFailedVersion &&
        validCurrent &&
        parseSemver(this.lastFailedVersion) &&
        compareSemver(this.lastFailedVersion, this.currentVersion) <= 0
      ) {
        this.lastFailedVersion = undefined;
        this.lastFailedAt = undefined;
        stateNormalized = true;
      }

      // Recompute live state against currentVersion
      if (
        this.installedVersion &&
        validCurrent &&
        compareSemver(this.installedVersion, this.currentVersion) > 0
      ) {
        this.state = 'installed';
        this.canInstall = false;
      } else {
        // Already running installed version or newer; clear stale pending-restart state
        if (
          this.installedVersion &&
          validCurrent &&
          compareSemver(this.installedVersion, this.currentVersion) <= 0
        ) {
          this.installedVersion = undefined;
          this.installedAt = undefined;
          stateNormalized = true;
        }
        if (
          this.latestVersion &&
          validCurrent &&
          compareSemver(this.latestVersion, this.currentVersion) > 0
        ) {
          this.state = 'available';
          this.canInstall = Boolean(parsed.canInstall && this.assetUrl && this.sha256);
        } else if (this.latestVersion) {
          this.state = 'current';
          this.canInstall = false;
          this.assetUrl = undefined;
          this.sha256 = undefined;
          if (parsed.canInstall) {
            stateNormalized = true;
          }
        } else {
          this.state = 'idle';
          this.canInstall = false;
        }
      }

      if (stateNormalized) {
        this.saveState();
      }
    } catch {
      // Ignore corrupt persisted state file.
    }
  }

  private saveState(): void {
    const payload: PersistedPluginUpdateState = {
      version: 1,
      channel: this.channel,
      ...(this.checkedAt ? { checkedAt: this.checkedAt } : {}),
      ...(this.latestVersion ? { latestVersion: this.latestVersion } : {}),
      ...(this.releaseUrl ? { releaseUrl: this.releaseUrl } : {}),
      ...(this.releaseNotes ? { releaseNotes: this.releaseNotes } : {}),
      ...(this.prerelease !== undefined ? { prerelease: this.prerelease } : {}),
      canInstall: this.canInstall,
      ...(this.assetUrl ? { assetUrl: this.assetUrl } : {}),
      ...(this.sha256 ? { sha256: this.sha256 } : {}),
      ...(this.installedVersion ? { installedVersion: this.installedVersion } : {}),
      ...(this.installedAt ? { installedAt: this.installedAt } : {}),
      ...(this.lastFailedVersion ? { lastFailedVersion: this.lastFailedVersion } : {}),
      ...(this.lastFailedAt ? { lastFailedAt: this.lastFailedAt } : {}),
    };
    try {
      atomicWritePrivateFile(this.statePath, JSON.stringify(payload, null, 2));
    } catch {
      // Persistence errors must not crash bridge status reporting.
    }
  }

  private runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.mutex.then(fn, fn);
    this.mutex = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  getStatus(): PluginUpdateStatus {
    return {
      channel: this.channel,
      autoCheck: this.autoCheck,
      autoInstall: this.autoInstall,
      state: this.state,
      currentVersion: this.currentVersion,
      ...(this.latestVersion ? { latestVersion: this.latestVersion } : {}),
      ...(this.releaseUrl ? { releaseUrl: this.releaseUrl } : {}),
      ...(this.releaseNotes ? { releaseNotes: this.releaseNotes } : {}),
      ...(this.prerelease !== undefined ? { prerelease: this.prerelease } : {}),
      canInstall: this.state === 'available' ? this.canInstall : false,
      ...(this.checkedAt ? { checkedAt: this.checkedAt } : {}),
      ...(this.installedVersion ? { installedVersion: this.installedVersion } : {}),
      ...(this.installedAt ? { installedAt: this.installedAt } : {}),
      lastError: this.lastError,
    };
  }

  updateSettings(patch: ControlSetUpdateSettingsRequest): PluginUpdateStatus {
    const prevChannel = this.channel;
    const prevAutoInstall = this.autoInstall;
    if (patch.updateChannel !== undefined) {
      this.channel = patch.updateChannel;
    }
    if (patch.autoCheckUpdates !== undefined) {
      this.autoCheck = patch.autoCheckUpdates;
    }
    if (patch.autoInstallUpdates !== undefined) {
      this.autoInstall = patch.autoInstallUpdates;
    }

    if (prevChannel !== this.channel) {
      this.channelEpoch += 1;
      // Allow a subsequent check() for the new channel without coalescing onto the old channel's check.
      this.inFlightCheck = null;
      // Clear cached release metadata from previous channel (preserve active install or pending-restart state).
      if (this.state !== 'installed' && this.state !== 'installing') {
        this.state = 'idle';
      }
      this.latestVersion = undefined;
      this.releaseUrl = undefined;
      this.releaseNotes = undefined;
      this.prerelease = undefined;
      this.canInstall = false;
      this.assetUrl = undefined;
      this.sha256 = undefined;
      this.checkedAt = undefined;
      this.lastError = null;
      this.clearIdleRecheckTimer();
      this.saveState();
    }

    if (!this.autoInstall) {
      this.clearIdleRecheckTimer();
    } else if (!prevAutoInstall && this.schedulerStarted && this.isEligibleForAutoInstall()) {
      void this.tryAutoInstallOrScheduleIdleRecheck();
    }

    return this.getStatus();
  }

  async check(options: { triggerAutoInstall?: boolean } = {}): Promise<PluginUpdateStatus> {
    if (this.inFlightCheck) {
      return this.inFlightCheck;
    }

    const startEpoch = this.channelEpoch;
    const promise = this.runExclusive(async (): Promise<PluginUpdateStatus> => {
      if (this.disposed || this.channelEpoch !== startEpoch) {
        return this.getStatus();
      }
      const prevState = this.state;
      const checkChannel = this.channel;
      this.state = 'checking';
      this.lastError = null;

      const result = await checkForPluginUpdate({
        currentVersion: this.currentVersion,
        channel: checkChannel,
        repo: this.repo,
        fetcher: this.fetcher,
        env: this.env,
        now: this.now,
        signal: this.disposeController.signal,
      });

      if (this.disposed || this.channelEpoch !== startEpoch) {
        // Channel was switched or manager disposed while check was in flight; discard stale result.
        return this.getStatus();
      }

      this.checkedAt = result.checkedAt;
      this.lastError = result.lastError;

      if (result.state === 'available' || result.state === 'current') {
        this.latestVersion = result.latestVersion;
        this.releaseUrl = result.releaseUrl;
        this.releaseNotes = result.releaseNotes;
        this.prerelease = result.prerelease;
        this.assetUrl = result.assetUrl;
        this.sha256 = result.sha256;

        // If this exact latestVersion was already installed awaiting restart, keep 'installed'
        if (
          this.installedVersion &&
          this.latestVersion &&
          compareSemver(this.installedVersion, this.latestVersion) >= 0 &&
          compareSemver(this.installedVersion, this.currentVersion) > 0
        ) {
          this.state = 'installed';
          this.canInstall = false;
        } else {
          this.state = result.state;
          this.canInstall = result.canInstall;
        }
      } else {
        // rate_limited or error: preserve previously discovered metadata & canInstall flag for restart recovery
        this.state = prevState === 'installed' ? 'installed' : result.state;
        if (prevState === 'installed') {
          this.canInstall = false;
        }
      }

      this.saveState();
      this.audit?.log('plugin_update_checked', {
        channel: checkChannel,
        state: this.state,
        currentVersion: this.currentVersion,
        latestVersion: this.latestVersion,
        canInstall: this.state === 'available' ? this.canInstall : false,
        lastError: this.lastError,
      });

      return this.getStatus();
    });

    this.inFlightCheck = promise;
    try {
      const status = await promise;
      if (options.triggerAutoInstall && !this.disposed && this.channelEpoch === startEpoch) {
        await this.tryAutoInstallOrScheduleIdleRecheck();
        return this.getStatus();
      }
      return status;
    } finally {
      if (this.inFlightCheck === promise) {
        this.inFlightCheck = null;
      }
    }
  }

  async install(): Promise<PluginUpdateStatus> {
    if (this.inFlightInstall) {
      return this.inFlightInstall;
    }

    const promise = this.runExclusive(async (): Promise<PluginUpdateStatus> => {
      if (this.disposed) {
        return this.getStatus();
      }

      if (this.state === 'installed' && this.installedVersion) {
        return this.getStatus();
      }

      if (!this.canInstall || !this.latestVersion || !this.assetUrl || !this.sha256) {
        this.state = 'error';
        this.lastError = '当前没有可安装的插件更新，请先检查更新';
        return this.getStatus();
      }

      const targetVersion = this.latestVersion;
      const targetUrl = this.assetUrl;
      const targetSha = this.sha256;

      this.state = 'installing';
      this.lastError = null;
      this.clearIdleRecheckTimer();

      try {
        const installed = await installPluginUpdate({
          dataDir: this.dataDir,
          expectedVersion: targetVersion,
          assetUrl: targetUrl,
          expectedSha256: targetSha,
          repo: this.repo,
          pluginDir: this.pluginDir,
          env: this.env,
          fetcher: this.fetcher,
          now: this.now,
          signal: this.disposeController.signal,
          allowGitDirForTest: this.allowGitDirForTest,
          renameFn: this.renameFn,
        });

        this.state = 'installed';
        this.installedVersion = installed.installedVersion;
        this.installedAt = installed.installedAt;
        this.canInstall = false;
        this.lastError = null;
        if (this.lastFailedVersion === installed.installedVersion) {
          this.lastFailedVersion = undefined;
          this.lastFailedAt = undefined;
        }
        this.saveState();
        this.audit?.log('plugin_update_installed', {
          fromVersion: this.currentVersion,
          installedVersion: installed.installedVersion,
          installedAt: installed.installedAt,
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.state = 'error';
        this.lastError = message;
        this.lastFailedVersion = targetVersion;
        this.lastFailedAt = new Date(this.now()).toISOString();
        this.saveState();
        this.audit?.log('plugin_update_install_failed', {
          targetVersion,
          error: message,
        });
      }

      return this.getStatus();
    });

    this.inFlightInstall = promise;
    try {
      return await promise;
    } finally {
      if (this.inFlightInstall === promise) {
        this.inFlightInstall = null;
      }
    }
  }

  private isInFailureBackoff(version: string): boolean {
    if (!this.lastFailedVersion || !this.lastFailedAt) {
      return false;
    }
    if (this.lastFailedVersion !== version) {
      return false;
    }
    const failedAtMs = Date.parse(this.lastFailedAt);
    if (!Number.isFinite(failedAtMs)) {
      return false;
    }
    return this.now() - failedAtMs < this.failBackoffMs;
  }

  isEligibleForAutoInstall(): boolean {
    if (!this.autoInstall) return false;
    if (this.state !== 'available') return false;
    if (!this.canInstall || !this.latestVersion || !this.assetUrl || !this.sha256) {
      return false;
    }
    if (!isSameMajorVersion(this.currentVersion, this.latestVersion)) {
      return false;
    }
    if (this.isInFailureBackoff(this.latestVersion)) {
      return false;
    }
    return true;
  }

  async tryAutoInstallOrScheduleIdleRecheck(): Promise<boolean> {
    if (this.disposed || !this.isEligibleForAutoInstall()) {
      this.clearIdleRecheckTimer();
      return false;
    }

    let idle = false;
    try {
      idle = await this.isIdleFn();
    } catch {
      idle = false;
    }

    if (this.disposed || !this.isEligibleForAutoInstall()) {
      this.clearIdleRecheckTimer();
      return false;
    }

    if (idle) {
      this.clearIdleRecheckTimer();
      const result = await this.install();
      return result.state === 'installed';
    }

    // Busy: schedule lightweight idle recheck timer
    this.scheduleIdleRecheck();
    return false;
  }

  private scheduleIdleRecheck(): void {
    if (this.disposed || this.idleRecheckTimer) {
      return;
    }
    this.idleRecheckTimer = setTimeout(() => {
      this.idleRecheckTimer = null;
      if (this.disposed) return;
      void this.tryAutoInstallOrScheduleIdleRecheck();
    }, this.idleRecheckMs);
    this.idleRecheckTimer.unref?.();
  }

  private clearIdleRecheckTimer(): void {
    if (this.idleRecheckTimer) {
      clearTimeout(this.idleRecheckTimer);
      this.idleRecheckTimer = null;
    }
  }

  private isCheckDue(): boolean {
    if (!this.checkedAt) return true;
    const checkedMs = Date.parse(this.checkedAt);
    if (!Number.isFinite(checkedMs)) return true;
    return this.now() - checkedMs >= this.checkIntervalMs;
  }

  startScheduler(): void {
    if (this.schedulerStarted || this.disposed) {
      return;
    }
    this.schedulerStarted = true;

    // 1. Startup delayed check (15s) only if autoCheck is enabled and stale (>= 12h)
    this.startupTimer = setTimeout(() => {
      this.startupTimer = null;
      if (this.disposed) return;
      if (this.autoCheck && this.isCheckDue()) {
        void this.check({ triggerAutoInstall: true });
      } else if (this.isEligibleForAutoInstall()) {
        void this.tryAutoInstallOrScheduleIdleRecheck();
      }
    }, this.startupDelayMs);
    this.startupTimer.unref?.();

    // 2. Periodic 12h check timer
    this.periodicTimer = setInterval(() => {
      if (this.disposed) return;
      if (this.autoCheck) {
        void this.check({ triggerAutoInstall: true });
      }
    }, this.checkIntervalMs);
    this.periodicTimer.unref?.();
  }

  dispose(): void {
    this.disposed = true;
    this.schedulerStarted = false;
    if (!this.disposeController.signal.aborted) {
      this.disposeController.abort();
    }
    if (this.startupTimer) {
      clearTimeout(this.startupTimer);
      this.startupTimer = null;
    }
    if (this.periodicTimer) {
      clearInterval(this.periodicTimer);
      this.periodicTimer = null;
    }
    this.clearIdleRecheckTimer();
  }
}
