import {
  createReadStream,
  existsSync,
  fstatSync,
  readFileSync,
  realpathSync,
  statSync,
} from 'node:fs';
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import type { Duplex } from 'node:stream';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket, WebSocketServer } from 'ws';
import {
  CSRF_HEADER_NAME,
  DEFAULT_MODEL_ID,
  DEFAULT_PROJECT_MODE,
  MOBILE_MESSAGE_TITLE,
  MOBILE_ROUTES,
  SECURITY,
  UPLOAD_IMAGE_FILENAME_RE,
  WS_CLOSE_CODES,
  WS_HEARTBEAT_INTERVAL_MS,
  WS_MAX_CONNECTIONS,
  WS_MAX_PAYLOAD_BYTES,
  WS_PATH,
} from '../shared/protocol.js';
import type {
  CancelTurnResponse,
  ConversationQueueState,
  ConversationRunState,
  ConversationSummary,
  CreateConversationRequest,
  DefaultProjectMode,
  EnqueueMessageRequest,
  MobileApiResponse,
  MobileSettingsResponse,
  MobileUpdateSettingsRequest,
  PairExchangeRequest,
  PairExchangeResponse,
  SendMessageRequest,
  SessionMeResponse,
  TransportInfo,
  UpdateQueueControlRequest,
  UpdateQueuedMessageRequest,
  WsClientEvent,
  WsServerEvent,
} from '../shared/types.js';
import { ConversationQueueManager } from './queue.js';
import type {
  GetTranscriptOptions,
  ListConversationsOptions,
  SessionBackend,
} from './backends/types.js';
import {
  buildClearSessionCookie,
  buildSessionCookie,
  type AuthManager,
} from './auth.js';
import {
  parseSettingsUpdate,
  validateModelId,
} from './settings.js';
import {
  APP_UPDATE_APK_MIME_TYPE,
  APP_UPDATE_DOWNLOAD_FILENAME,
  resolveDefaultUpdatesDataDir,
  resolvePublishedAppUpdate,
  toAppUpdateLatestResponse,
} from './updates.js';

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};

const MUTATING_METHODS = new Set(['POST', 'PATCH', 'PUT', 'DELETE']);

type BackendWithOptionalUpdate = SessionBackend & {
  updateConversation?: (
    conversationId: string,
    patch: Record<string, unknown>,
  ) => Promise<ConversationSummary | null>;
};

interface ActiveWsClient {
  ws: WebSocket;
  deviceId: string;
  isAlive: boolean;
  subscriptions: Map<
    string,
    { unsubscribe: () => void; lastRunState: ConversationRunState | null }
  >;
}

export interface MobileHttpServerOptions {
  backend: SessionBackend;
  auth: AuthManager;
  getTransport: () => TransportInfo | null;
  isReadOnly: () => boolean;
  getDefaultModel?: () => string;
  getDefaultProjectMode?: () => DefaultProjectMode;
  onUpdateSettings?: (
    patch: MobileUpdateSettingsRequest,
    context: { deviceId: string },
  ) => Promise<MobileSettingsResponse>;
  dataDir?: string;
  mobileUiDir?: string;
  heartbeatIntervalMs?: number;
  queuePostSendGraceMs?: number;
}

class HttpRequestError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function resolveDefaultMobileUiDir(): string {
  if (process.env.AGY_MOBILE_UI_DIR) {
    return resolve(process.env.AGY_MOBILE_UI_DIR);
  }
  const moduleDir = dirname(fileURLToPath(import.meta.url));
  const bundledDir = resolve(moduleDir, 'mobile-ui');
  if (existsSync(bundledDir)) {
    return bundledDir;
  }
  return resolve(moduleDir, '../../plugin/dist/mobile-ui');
}

function getSingleHeader(
  req: IncomingMessage,
  name: string,
): string | undefined {
  const val = req.headers[name.toLowerCase()];
  if (Array.isArray(val)) {
    return val[0];
  }
  return typeof val === 'string' ? val : undefined;
}

function extractClientIp(req: IncomingMessage): string {
  const xff = getSingleHeader(req, 'x-forwarded-for');
  if (xff) {
    const first = xff.split(',')[0]?.trim();
    if (first && first.length > 0) {
      return first;
    }
  }
  return req.socket.remoteAddress ?? '127.0.0.1';
}

function extractTailscaleUser(req: IncomingMessage): string | undefined {
  const login = getSingleHeader(req, 'tailscale-user-login')?.trim();
  return login && login.length > 0 ? login : undefined;
}

export function normalizeHostForComparison(hostHeader: string, isHttps: boolean): string {
  const trimmed = hostHeader.trim().toLowerCase();
  if (isHttps && trimmed.endsWith(':443')) {
    return trimmed.slice(0, -4);
  }
  if (!isHttps && trimmed.endsWith(':80')) {
    return trimmed.slice(0, -3);
  }
  return trimmed;
}

export function normalizeOriginForComparison(originHeader: string): string | null {
  const trimmed = originHeader.trim();
  if (!/^https?:\/\/[^/\s?#]+$/i.test(trimmed)) {
    return null;
  }
  try {
    return new URL(trimmed).origin.toLowerCase();
  } catch {
    return null;
  }
}

function isMatchingTransportHost(hostHeader: string | undefined, transport: TransportInfo): boolean {
  if (!hostHeader) return false;
  return (
    normalizeHostForComparison(hostHeader, transport.isHttps) ===
    normalizeHostForComparison(transport.host, transport.isHttps)
  );
}

function isMatchingTransportOrigin(
  originHeader: string | undefined,
  transport: TransportInfo,
): boolean {
  if (!originHeader) return false;
  const normalizedReq = normalizeOriginForComparison(originHeader);
  const normalizedExpected = normalizeOriginForComparison(transport.origin);
  return normalizedReq !== null && normalizedExpected !== null && normalizedReq === normalizedExpected;
}

function buildSecurityHeaders(
  transport: TransportInfo | null,
  noStore: boolean,
): Record<string, string> {
  const connectSrc = transport ? `'self' ${transport.wsUrl}` : `'self' ws: wss:`;
  const headers: Record<string, string> = {
    'Content-Security-Policy':
      `default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; connect-src ${connectSrc}; frame-ancestors 'none'`,
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
  };
  if (noStore) {
    headers['Cache-Control'] = 'no-store';
  }
  return headers;
}

function sendJson<T>(
  res: ServerResponse,
  status: number,
  body: MobileApiResponse<T> | { ok: true },
  transport: TransportInfo | null,
  extraHeaders: Record<string, string> = {},
): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    ...buildSecurityHeaders(transport, true),
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(Buffer.byteLength(payload)),
    ...extraHeaders,
  });
  res.end(payload);
}

const EARLY_REJECT_LINGER_MS = 250;

/**
 * Sends a 413 JSON response cleanly while the client may still be transmitting
 * request body bytes, using nginx-style bounded lingering close:
 * - Resumes `req` to discard in-flight kernel-buffered bytes without buffering RAM
 * - Flushes the full HTTP 413 status + exact `Content-Length` + `Connection: close`
 *   immediately via `res.write(payload)` so clients (`fetch`, browsers, proxies)
 *   receive the complete JSON error body instead of a TCP RST (`ECONNRESET`/`EPIPE`)
 * - Finalizes and destroys the socket as soon as the client closes or after a short
 *   bounded linger timeout.
 */
function sendEarlyRejectLinger<T>(
  req: IncomingMessage,
  res: ServerResponse,
  status: number,
  body: MobileApiResponse<T>,
  transport: TransportInfo | null,
): void {
  const payload = JSON.stringify(body);
  const sock = req.socket;
  let closed = false;

  const finalize = (): void => {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    req.off('end', finalize);
    req.off('error', finalize);
    sock?.off('end', finalize);
    sock?.off('close', finalize);
    sock?.off('error', finalize);
    try {
      if (!res.writableEnded && !res.destroyed) {
        res.end();
      }
    } catch {
      // Ignore write-after-close races during teardown
    }
    if (sock && !sock.destroyed) {
      sock.destroy();
    }
  };

  const timer = setTimeout(finalize, EARLY_REJECT_LINGER_MS);
  timer.unref?.();

  req.once('end', finalize);
  req.once('error', finalize);
  sock?.once('end', finalize);
  sock?.once('close', finalize);
  sock?.once('error', finalize);

  // Discard remaining incoming body bytes without buffering in JS memory.
  req.resume();

  try {
    res.writeHead(status, {
      ...buildSecurityHeaders(transport, true),
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': String(Buffer.byteLength(payload)),
      Connection: 'close',
    });
    res.write(payload);
  } catch {
    finalize();
  }
}

function rejectUpgrade(socket: Duplex, status: number, reason: string): void {
  try {
    socket.write(
      `HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
    );
  } catch {
    // ignore write failure
  }
  socket.destroy();
}

async function readJsonBody(
  req: IncomingMessage,
  maxBytes: number,
): Promise<Record<string, unknown>> {
  return new Promise((resolveBody, rejectBody) => {
    let total = 0;
    const chunks: Buffer[] = [];
    let settled = false;

    const cleanup = (): void => {
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
    };

    const finishErr = (err: Error): void => {
      if (settled) return;
      settled = true;
      chunks.length = 0;
      cleanup();
      rejectBody(err);
    };

    const onData = (chunk: Buffer): void => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        req.pause();
        finishErr(
          new HttpRequestError(
            413,
            'PAYLOAD_TOO_LARGE',
            `Request body exceeds limit of ${maxBytes} bytes.`,
          ),
        );
        return;
      }
      chunks.push(chunk);
    };

    const onEnd = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      if (total === 0) {
        chunks.length = 0;
        resolveBody({});
        return;
      }
      try {
        const raw = Buffer.concat(chunks, total).toString('utf8');
        chunks.length = 0;
        const parsed = JSON.parse(raw) as unknown;
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          rejectBody(
            new HttpRequestError(400, 'INVALID_JSON', 'Request body must be a JSON object.'),
          );
          return;
        }
        resolveBody(parsed as Record<string, unknown>);
      } catch {
        chunks.length = 0;
        rejectBody(
          new HttpRequestError(400, 'INVALID_JSON', 'Malformed JSON request body.'),
        );
      }
    };

    const onError = (err: Error): void => {
      finishErr(err);
    };

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
  });
}

async function readBinaryBody(
  req: IncomingMessage,
  maxBytes: number,
): Promise<Buffer> {
  const contentLengthHeader = getSingleHeader(req, 'content-length');
  if (contentLengthHeader !== undefined) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      req.pause();
      throw new HttpRequestError(
        413,
        'PAYLOAD_TOO_LARGE',
        `Upload body exceeds limit of ${maxBytes} bytes.`,
      );
    }
  }

  return new Promise((resolveBody, rejectBody) => {
    let total = 0;
    const chunks: Buffer[] = [];
    let settled = false;

    const cleanup = (): void => {
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
    };

    const finishErr = (err: Error): void => {
      if (settled) return;
      settled = true;
      chunks.length = 0;
      cleanup();
      rejectBody(err);
    };

    const onData = (chunk: Buffer): void => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        req.pause();
        finishErr(
          new HttpRequestError(
            413,
            'PAYLOAD_TOO_LARGE',
            `Upload body exceeds limit of ${maxBytes} bytes.`,
          ),
        );
        return;
      }
      chunks.push(chunk);
    };

    const onEnd = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      if (total === 0) {
        chunks.length = 0;
        rejectBody(
          new HttpRequestError(400, 'INVALID_ARGUMENT', 'Upload body cannot be empty.'),
        );
        return;
      }
      const combined = Buffer.concat(chunks, total);
      chunks.length = 0;
      resolveBody(combined);
    };

    const onError = (err: Error): void => {
      finishErr(err);
    };

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
  });
}

function sanitizeHeaderFileName(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  let cleaned = raw.trim();
  try {
    if (cleaned.includes('%')) {
      cleaned = decodeURIComponent(cleaned);
    }
  } catch {
    // Keep original trimmed value if percent-decoding fails
  }
  cleaned = cleaned
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f/\\]+/g, '_')
    .replace(/^\.+/, '')
    .trim()
    .slice(0, 128);
  return cleaned.length > 0 ? cleaned : undefined;
}

function safeDecodeSegment(raw: string): string {
  try {
    const decoded = decodeURIComponent(raw);
    if (!decoded || decoded.includes('\0') || decoded.includes('/') || decoded.includes('\\')) {
      throw new HttpRequestError(400, 'INVALID_PARAM', 'Invalid path parameter.');
    }
    return decoded;
  } catch (err) {
    if (err instanceof HttpRequestError) throw err;
    throw new HttpRequestError(400, 'INVALID_PARAM', 'Malformed URL encoding.');
  }
}

function parseOptionalInt(
  raw: string | null,
  min: number,
  max: number,
): number | undefined {
  if (raw === null || raw.trim() === '') return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n)) {
    throw new HttpRequestError(400, 'INVALID_QUERY', `Invalid integer parameter: ${raw}`);
  }
  return Math.max(min, Math.min(max, n));
}

export function mapBackendError(err: unknown): HttpRequestError {
  if (err instanceof HttpRequestError) {
    return err;
  }
  const message = err instanceof Error ? err.message : String(err);
  const name = err instanceof Error ? err.name : '';
  const code =
    typeof err === 'object' && err !== null && 'code' in err
      ? String((err as { code?: unknown }).code ?? '')
      : '';
  const lower = message.toLowerCase();

  // Explicit structured error codes take precedence over message heuristics.
  if (code === 'UNSUPPORTED_MEDIA_TYPE' || name === 'UnsupportedMediaTypeError') {
    return new HttpRequestError(415, 'UNSUPPORTED_MEDIA_TYPE', message);
  }
  if (code === 'PAYLOAD_TOO_LARGE') {
    return new HttpRequestError(413, 'PAYLOAD_TOO_LARGE', message);
  }
  if (code === 'READ_ONLY') {
    return new HttpRequestError(403, 'READ_ONLY', message);
  }
  if (code === 'FORBIDDEN' || code === 'EACCES') {
    return new HttpRequestError(403, 'FORBIDDEN', message);
  }
  if (code === 'ENOENT' || code === 'NOT_FOUND') {
    return new HttpRequestError(404, 'NOT_FOUND', message);
  }
  if (code === 'INVALID_ARGUMENT') {
    return new HttpRequestError(400, 'INVALID_ARGUMENT', message);
  }
  if (code === 'INVALID_REQUEST') {
    return new HttpRequestError(400, 'INVALID_REQUEST', message);
  }
  if (code === 'QUEUE_FULL' || code === 'ITEM_IN_FLIGHT' || code === 'CONFLICT') {
    return new HttpRequestError(409, code, message);
  }

  // Fallback message heuristics for legacy uncoded backend errors.
  if (
    lower.includes('path traversal') ||
    lower.includes('escapes') ||
    lower.includes('disallowed path') ||
    lower.includes('paths are not allowed') ||
    lower.includes('outside allowed') ||
    lower.includes('outside brain') ||
    lower.includes('outside conversation')
  ) {
    return new HttpRequestError(403, 'FORBIDDEN', message);
  }
  if (lower.includes('not found')) {
    return new HttpRequestError(404, 'NOT_FOUND', message);
  }
  if (lower.includes('too large') || lower.includes('exceeds')) {
    return new HttpRequestError(413, 'PAYLOAD_TOO_LARGE', message);
  }
  if (lower.includes('invalid')) {
    return new HttpRequestError(400, 'BAD_REQUEST', message);
  }
  return new HttpRequestError(500, 'INTERNAL_ERROR', message || 'Internal server error');
}

export class MobileHttpServer {
  private readonly backend: BackendWithOptionalUpdate;
  private readonly auth: AuthManager;
  private readonly getTransport: () => TransportInfo | null;
  private readonly isReadOnly: () => boolean;
  private readonly getDefaultModel: () => string;
  private readonly getDefaultProjectMode: () => DefaultProjectMode;
  private readonly onUpdateSettings?: (
    patch: MobileUpdateSettingsRequest,
    context: { deviceId: string },
  ) => Promise<MobileSettingsResponse>;
  private readonly dataDir: string;
  private readonly mobileUiDir: string;
  private readonly heartbeatIntervalMs: number;

  private readonly server: Server;
  private readonly wss: WebSocketServer;
  private readonly queueManager: ConversationQueueManager;
  private readonly clients = new Map<WebSocket, ActiveWsClient>();
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private localPort: number | null = null;

  constructor(options: MobileHttpServerOptions) {
    this.backend = options.backend;
    this.auth = options.auth;
    this.getTransport = options.getTransport;
    this.isReadOnly = options.isReadOnly;
    this.getDefaultModel = options.getDefaultModel ?? (() => DEFAULT_MODEL_ID);
    this.getDefaultProjectMode = options.getDefaultProjectMode ?? (() => DEFAULT_PROJECT_MODE);
    this.onUpdateSettings = options.onUpdateSettings;
    this.dataDir = options.dataDir
      ? resolve(options.dataDir)
      : resolveDefaultUpdatesDataDir();
    this.mobileUiDir = options.mobileUiDir
      ? resolve(options.mobileUiDir)
      : resolveDefaultMobileUiDir();
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? WS_HEARTBEAT_INTERVAL_MS;
    this.queueManager = new ConversationQueueManager({
      backend: this.backend,
      isReadOnly: () => this.isReadOnly(),
      onChange: (state) => this.broadcastQueueState(state),
      postSendGraceMs: options.queuePostSendGraceMs,
    });

    this.wss = new WebSocketServer({
      noServer: true,
      maxPayload: WS_MAX_PAYLOAD_BYTES,
    });

    this.server = createServer((req, res) => {
      void this.handleHttpRequest(req, res).catch((err) => {
        const mapped = mapBackendError(err);
        if (!res.headersSent) {
          if (mapped.status === 413 && !req.complete) {
            sendEarlyRejectLinger(
              req,
              res,
              mapped.status,
              { ok: false, error: mapped.message, code: mapped.code },
              this.getTransport(),
            );
          } else {
            sendJson(
              res,
              mapped.status,
              { ok: false, error: mapped.message, code: mapped.code },
              this.getTransport(),
              mapped.status === 413 ? { Connection: 'close' } : {},
            );
          }
        } else {
          res.end();
        }
      });
    });

    this.server.on('upgrade', (req, socket, head) => {
      this.handleUpgrade(req, socket, head);
    });
  }

  async listen(): Promise<number> {
    if (this.localPort !== null) {
      return this.localPort;
    }
    await new Promise<void>((resolveListen, rejectListen) => {
      this.server.once('error', rejectListen);
      this.server.listen(0, '127.0.0.1', () => {
        this.server.off('error', rejectListen);
        resolveListen();
      });
    });

    const address = this.server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Failed to obtain local TCP port for MobileHttpServer');
    }
    this.localPort = address.port;
    this.startHeartbeat();
    return this.localPort;
  }

  getLocalPort(): number | null {
    return this.localPort;
  }

  getActiveWsCount(): number {
    return this.clients.size;
  }

  getConnectedDeviceCounts(): Map<string, number> {
    const counts = new Map<string, number>();
    for (const client of this.clients.values()) {
      counts.set(client.deviceId, (counts.get(client.deviceId) ?? 0) + 1);
    }
    return counts;
  }

  hasPendingQueues(): boolean {
    return this.queueManager.hasPendingQueues();
  }

  broadcastQueueState(state: ConversationQueueState): void {
    const payload = JSON.stringify({
      type: 'conversation_queue',
      conversationId: state.conversationId,
      items: state.items,
      paused: state.paused,
      lastError: state.lastError ?? null,
    } satisfies WsServerEvent);
    for (const client of this.clients.values()) {
      if (
        client.ws.readyState === WebSocket.OPEN &&
        client.subscriptions.has(state.conversationId)
      ) {
        try {
          client.ws.send(payload);
        } catch {
          // ignore send errors on closing sockets
        }
      }
    }
  }

  broadcastBridgeSettings(settings: MobileSettingsResponse): void {
    const payload = JSON.stringify({
      type: 'bridge_settings',
      readOnly: settings.readOnly,
      defaultModel: settings.defaultModel,
      defaultProjectMode: settings.defaultProjectMode,
    } satisfies WsServerEvent);
    for (const client of this.clients.values()) {
      if (client.ws.readyState === WebSocket.OPEN) {
        try {
          client.ws.send(payload);
        } catch {
          // ignore send errors on closing sockets
        }
      }
    }
  }

  disconnectDevices(deviceIds: string[], reason = 'Device revoked'): void {
    if (deviceIds.length === 0) return;
    const idSet = new Set(deviceIds);
    const eventPayload = JSON.stringify({
      type: 'revoked',
      reason,
    } satisfies WsServerEvent);

    for (const client of this.clients.values()) {
      if (!idSet.has(client.deviceId)) continue;
      this.cleanupClientSubscriptions(client);
      try {
        if (client.ws.readyState === WebSocket.OPEN) {
          client.ws.send(eventPayload);
        }
      } catch {
        // ignore
      }
      try {
        client.ws.close(WS_CLOSE_CODES.REVOKED, reason.slice(0, 120));
      } catch {
        client.ws.terminate();
      }
    }
  }

  async closeAll(
    closeCode: number = WS_CLOSE_CODES.BRIDGE_STOPPING,
    reason = 'Bridge stopping',
  ): Promise<void> {
    this.queueManager.dispose();
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }

    for (const client of this.clients.values()) {
      this.cleanupClientSubscriptions(client);
      try {
        client.ws.close(closeCode, reason.slice(0, 120));
      } catch {
        client.ws.terminate();
      }
    }
    this.clients.clear();

    await new Promise<void>((resolveWss) => {
      this.wss.close(() => resolveWss());
    });

    if (this.localPort !== null) {
      this.localPort = null;
      await new Promise<void>((resolveClose) => {
        this.server.close(() => resolveClose());
        this.server.closeAllConnections?.();
      });
    }
  }

  private startHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
    }
    this.heartbeatTimer = setInterval(() => {
      for (const client of this.clients.values()) {
        if (!client.isAlive) {
          this.cleanupClientSubscriptions(client);
          client.ws.terminate();
          this.clients.delete(client.ws);
          continue;
        }
        client.isAlive = false;
        try {
          client.ws.ping();
        } catch {
          client.ws.terminate();
        }
      }
    }, this.heartbeatIntervalMs);
    this.heartbeatTimer.unref?.();
  }

  private cleanupClientSubscriptions(client: ActiveWsClient): void {
    for (const sub of client.subscriptions.values()) {
      try {
        sub.unsubscribe();
      } catch {
        // ignore
      }
    }
    client.subscriptions.clear();
  }

  private sendWsEvent(ws: WebSocket, event: WsServerEvent): void {
    if (ws.readyState !== WebSocket.OPEN) return;
    try {
      ws.send(JSON.stringify(event));
    } catch {
      // ignore closed socket
    }
  }

  private handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    const transport = this.getTransport();
    if (!transport) {
      rejectUpgrade(socket, 503, 'Service Unavailable');
      return;
    }

    const clientIp = extractClientIp(req);
    const tailscaleUser = extractTailscaleUser(req);

    const hostHeader = getSingleHeader(req, 'host');
    if (!isMatchingTransportHost(hostHeader, transport)) {
      this.auth.audit.log('auth_rejected', {
        status: 421,
        reason: 'invalid_host',
        method: 'WS_UPGRADE',
        path: (req.url ?? '/').split('?')[0] ?? '/',
        ip: clientIp,
        transport: transport.mode,
        tailscaleUser,
      });
      rejectUpgrade(socket, 421, 'Misdirected Request');
      return;
    }

    let pathname: string;
    try {
      pathname = new URL(req.url ?? '/', transport.origin).pathname;
    } catch {
      rejectUpgrade(socket, 400, 'Bad Request');
      return;
    }

    if (pathname !== WS_PATH) {
      rejectUpgrade(socket, 404, 'Not Found');
      return;
    }

    const originHeader = getSingleHeader(req, 'origin');
    if (!isMatchingTransportOrigin(originHeader, transport)) {
      this.auth.audit.log('auth_rejected', {
        status: 403,
        reason: 'invalid_origin',
        method: 'WS_UPGRADE',
        path: pathname,
        ip: clientIp,
        transport: transport.mode,
        tailscaleUser,
        hasOrigin: Boolean(originHeader),
      });
      rejectUpgrade(socket, 403, 'Forbidden');
      return;
    }

    const cookieHeader = getSingleHeader(req, 'cookie');
    const session = this.auth.authenticateCookieHeader(cookieHeader, {
      ip: clientIp,
      transport: transport.mode,
      tailscaleUser,
      connectedCounts: this.getConnectedDeviceCounts(),
    });

    if (!session) {
      this.auth.audit.log('auth_rejected', {
        status: 401,
        reason: 'unauthorized',
        method: 'WS_UPGRADE',
        path: pathname,
        ip: clientIp,
        transport: transport.mode,
        tailscaleUser,
        hasCookie: Boolean(cookieHeader),
      });
      rejectUpgrade(socket, 401, 'Unauthorized');
      return;
    }

    this.wss.handleUpgrade(req, socket, head, (ws) => {
      if (this.clients.size >= WS_MAX_CONNECTIONS) {
        ws.close(WS_CLOSE_CODES.TOO_MANY_CONNECTIONS, 'Too many connections');
        return;
      }

      const client: ActiveWsClient = {
        ws,
        deviceId: session.device.deviceId,
        isAlive: true,
        subscriptions: new Map(),
      };
      this.clients.set(ws, client);

      this.auth.audit.log('ws_connected', {
        deviceId: client.deviceId,
        ip: clientIp,
        tailscaleUser,
        activeWsCount: this.clients.size,
      });

      this.sendWsEvent(ws, {
        type: 'hello',
        deviceId: client.deviceId,
        readOnly: this.isReadOnly(),
        defaultModel: this.getDefaultModel(),
        defaultProjectMode: this.getDefaultProjectMode(),
        capabilities: this.backend.capabilities,
        serverTime: new Date().toISOString(),
      });

      ws.on('pong', () => {
        client.isAlive = true;
        this.auth.touchDevice(client.deviceId);
      });

      ws.on('message', (data) => {
        client.isAlive = true;
        this.auth.touchDevice(client.deviceId);
        this.handleWsMessage(client, data);
      });

      ws.on('close', () => {
        this.cleanupClientSubscriptions(client);
        this.clients.delete(ws);
        this.auth.audit.log('ws_disconnected', {
          deviceId: client.deviceId,
          activeWsCount: this.clients.size,
        });
      });

      ws.on('error', () => {
        this.cleanupClientSubscriptions(client);
        this.clients.delete(ws);
      });
    });
  }

  private handleWsMessage(client: ActiveWsClient, raw: unknown): void {
    let parsed: unknown;
    try {
      const text =
        typeof raw === 'string'
          ? raw
          : Buffer.isBuffer(raw)
            ? raw.toString('utf8')
            : Array.isArray(raw)
              ? Buffer.concat(raw as Buffer[]).toString('utf8')
              : raw instanceof ArrayBuffer
                ? Buffer.from(raw).toString('utf8')
                : String(raw);
      parsed = JSON.parse(text);
    } catch {
      this.sendWsEvent(client.ws, {
        type: 'error',
        code: 'BAD_MESSAGE',
        message: 'Invalid JSON WebSocket message.',
      });
      return;
    }

    if (!parsed || typeof parsed !== 'object' || !('type' in parsed)) {
      this.sendWsEvent(client.ws, {
        type: 'error',
        code: 'BAD_MESSAGE',
        message: 'WebSocket message must include a type field.',
      });
      return;
    }

    const msg = parsed as Partial<WsClientEvent>;
    switch (msg.type) {
      case 'ping': {
        this.sendWsEvent(client.ws, {
          type: 'pong',
          ts: typeof msg.ts === 'number' ? msg.ts : Date.now(),
        });
        return;
      }

      case 'subscribe': {
        const conversationId =
          typeof msg.conversationId === 'string' ? msg.conversationId.trim() : '';
        if (!conversationId) {
          this.sendWsEvent(client.ws, {
            type: 'error',
            code: 'INVALID_CONVERSATION_ID',
            message: 'subscribe requires a non-empty conversationId.',
          });
          return;
        }
        const afterStepIndex =
          typeof msg.afterStepIndex === 'number' && Number.isInteger(msg.afterStepIndex)
            ? msg.afterStepIndex
            : undefined;

        const existing = client.subscriptions.get(conversationId);
        if (existing) {
          existing.unsubscribe();
          client.subscriptions.delete(conversationId);
        }

        const subRecord: {
          unsubscribe: () => void;
          lastRunState: ConversationRunState | null;
          lastActiveSubagentCount: number;
          lastWaitingForSubagents: boolean;
        } = {
          unsubscribe: () => {},
          lastRunState: null,
          lastActiveSubagentCount: 0,
          lastWaitingForSubagents: false,
        };

        try {
          const unsub = this.backend.subscribeTranscript(
            conversationId,
            (event) => {
              const hasEntries = event.entries.length > 0 || event.reset === true;
              const nextSubagentCount = event.activeSubagentCount ?? 0;
              const nextWaitingForSubagents = Boolean(event.waitingForSubagents);

              if (hasEntries) {
                this.sendWsEvent(client.ws, {
                  type: 'transcript_entries',
                  conversationId: event.conversationId,
                  entries: event.entries,
                  runState: event.runState,
                  ...(nextSubagentCount > 0 ? { activeSubagentCount: nextSubagentCount } : {}),
                  ...(nextWaitingForSubagents ? { waitingForSubagents: true } : {}),
                  ...(event.reset ? { reset: true } : {}),
                });
              }

              const stateChanged =
                subRecord.lastRunState !== null &&
                (subRecord.lastRunState !== event.runState ||
                  subRecord.lastActiveSubagentCount !== nextSubagentCount ||
                  subRecord.lastWaitingForSubagents !== nextWaitingForSubagents);
              const isPureStateEvent = !hasEntries;

              if (stateChanged || isPureStateEvent) {
                this.sendWsEvent(client.ws, {
                  type: 'conversation_state',
                  conversationId: event.conversationId,
                  runState: event.runState,
                  ...(nextSubagentCount > 0 ? { activeSubagentCount: nextSubagentCount } : {}),
                  ...(nextWaitingForSubagents ? { waitingForSubagents: true } : {}),
                  updateTime: new Date().toISOString(),
                });
              }
              subRecord.lastRunState = event.runState;
              subRecord.lastActiveSubagentCount = nextSubagentCount;
              subRecord.lastWaitingForSubagents = nextWaitingForSubagents;
            },
            { afterStepIndex },
          );
          subRecord.unsubscribe = unsub;
          client.subscriptions.set(conversationId, subRecord);
          const queueSnapshot = this.queueManager.getState(conversationId);
          this.sendWsEvent(client.ws, {
            type: 'conversation_queue',
            conversationId: queueSnapshot.conversationId,
            items: queueSnapshot.items,
            paused: queueSnapshot.paused,
            lastError: queueSnapshot.lastError ?? null,
          });
        } catch (err) {
          this.sendWsEvent(client.ws, {
            type: 'error',
            code: 'SUBSCRIBE_FAILED',
            message: err instanceof Error ? err.message : String(err),
            conversationId,
          });
        }
        return;
      }

      case 'unsubscribe': {
        const conversationId =
          typeof msg.conversationId === 'string' ? msg.conversationId.trim() : '';
        const existing = client.subscriptions.get(conversationId);
        if (existing) {
          existing.unsubscribe();
          client.subscriptions.delete(conversationId);
        }
        return;
      }

      default: {
        this.sendWsEvent(client.ws, {
          type: 'error',
          code: 'UNKNOWN_MESSAGE_TYPE',
          message: 'Unsupported WebSocket client event type.',
        });
      }
    }
  }

  private async handleHttpRequest(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const transport = this.getTransport();
    if (!transport) {
      sendJson(
        res,
        503,
        { ok: false, error: 'Bridge transport is not ready', code: 'NOT_READY' },
        null,
      );
      return;
    }

    const method = (req.method ?? 'GET').toUpperCase();
    const rawPathOnly = (req.url ?? '/').split('?')[0] ?? '/';
    const clientIp = extractClientIp(req);
    const tailscaleUser = extractTailscaleUser(req);

    // 1. Strict Host allowlist (blocks DNS rebinding on every route; normalizes :443 on HTTPS).
    const hostHeader = getSingleHeader(req, 'host');
    if (!isMatchingTransportHost(hostHeader, transport)) {
      this.auth.audit.log('auth_rejected', {
        status: 421,
        reason: 'invalid_host',
        method,
        path: rawPathOnly,
        ip: clientIp,
        transport: transport.mode,
        tailscaleUser,
      });
      sendJson(
        res,
        421,
        { ok: false, error: 'Invalid Host header', code: 'INVALID_HOST' },
        transport,
      );
      return;
    }

    if (method === 'OPTIONS') {
      res.writeHead(405, {
        ...buildSecurityHeaders(transport, true),
        Allow: 'GET, HEAD, POST, PATCH, DELETE',
      });
      res.end();
      return;
    }

    // 2. Strict Origin exact-match on all mutating HTTP methods (blocks CSRF; normalizes :443).
    if (MUTATING_METHODS.has(method)) {
      const originHeader = getSingleHeader(req, 'origin');
      if (!isMatchingTransportOrigin(originHeader, transport)) {
        this.auth.audit.log('auth_rejected', {
          status: 403,
          reason: 'invalid_origin',
          method,
          path: rawPathOnly,
          ip: clientIp,
          transport: transport.mode,
          tailscaleUser,
          hasOrigin: Boolean(originHeader),
        });
        sendJson(
          res,
          403,
          { ok: false, error: 'Invalid Origin header', code: 'INVALID_ORIGIN' },
          transport,
        );
        return;
      }
    }

    let url: URL;
    try {
      url = new URL(req.url ?? '/', transport.origin);
    } catch {
      sendJson(
        res,
        400,
        { ok: false, error: 'Malformed request URL', code: 'BAD_REQUEST' },
        transport,
      );
      return;
    }

    const pathname = url.pathname;

    // 3. Minimal health check (unauthenticated, zero metadata leak).
    if (method === 'GET' && pathname === MOBILE_ROUTES.HEALTH) {
      sendJson(res, 200, { ok: true }, transport);
      return;
    }

    // 4. Direct QR pairing redemption (public, rate-limited, Host+Origin checked).
    if (method === 'POST' && pathname === MOBILE_ROUTES.PAIR_EXCHANGE) {
      const body = (await readJsonBody(
        req,
        SECURITY.MAX_HTTP_BODY_BYTES,
      )) as Partial<PairExchangeRequest>;
      const result = this.auth.redeemPairingCode({
        code: typeof body.code === 'string' ? body.code : '',
        deviceName: typeof body.deviceName === 'string' ? body.deviceName : undefined,
        userAgent: getSingleHeader(req, 'user-agent') ?? '',
        ip: extractClientIp(req),
        transport: transport.mode,
        tailscaleUser: extractTailscaleUser(req),
      });

      if (!result.ok) {
        sendJson(
          res,
          result.status,
          { ok: false, error: result.error, code: result.code },
          transport,
        );
        return;
      }

      const payload: PairExchangeResponse = {
        device: result.device,
        csrfToken: result.csrfToken,
        readOnly: this.isReadOnly(),
        defaultModel: this.getDefaultModel(),
        defaultProjectMode: this.getDefaultProjectMode(),
        transport: transport.mode,
        capabilities: this.backend.capabilities,
      };
      sendJson(
        res,
        200,
        { ok: true, data: payload },
        transport,
        { 'Set-Cookie': buildSessionCookie(result.sessionToken, transport.isHttps) },
      );
      return;
    }

    // 4b. Built-in Android APK update endpoints (session cookie OR verified Tailscale peer / loopback test mode).
    if (
      pathname === MOBILE_ROUTES.APP_UPDATE_LATEST ||
      pathname === MOBILE_ROUTES.APP_UPDATE_APK
    ) {
      await this.handleAppUpdateRequest(req, res, method, pathname, transport);
      return;
    }

    // 5. All other /api/* routes require valid session cookie (+ CSRF on mutations).
    if (pathname.startsWith('/api/')) {
      await this.handleAuthenticatedApi(req, res, method, url, transport);
      return;
    }

    // 6. Static Mobile PWA + SPA fallback for GET / HEAD.
    if (method === 'GET' || method === 'HEAD') {
      const rawPathPart = (req.url ?? '/').split('?')[0] ?? '/';
      if (/(?:^|\/)(?:\.\.|%2e%2e)(?:\/|$)/i.test(rawPathPart) || rawPathPart.includes('\\')) {
        res.writeHead(403, buildSecurityHeaders(transport, true));
        res.end();
        return;
      }
      this.serveStaticPwa(req, res, method, pathname, transport);
      return;
    }

    sendJson(
      res,
      405,
      { ok: false, error: 'Method not allowed', code: 'METHOD_NOT_ALLOWED' },
      transport,
    );
  }

  private async handleAppUpdateRequest(
    req: IncomingMessage,
    res: ServerResponse,
    method: string,
    pathname: string,
    transport: TransportInfo,
  ): Promise<void> {
    const clientIp = extractClientIp(req);
    const tailscaleUser = extractTailscaleUser(req);
    const session = this.auth.authenticateCookieHeader(getSingleHeader(req, 'cookie'), {
      ip: clientIp,
      transport: transport.mode,
      tailscaleUser,
      connectedCounts: this.getConnectedDeviceCounts(),
    });

    const isVerifiedTailscalePeer =
      transport.mode === 'tailscale' && Boolean(tailscaleUser);
    const isLoopbackMode = transport.mode === 'loopback';

    if (!session && !isVerifiedTailscalePeer && !isLoopbackMode) {
      this.auth.audit.log('auth_rejected', {
        status: 401,
        reason: 'unauthorized',
        method,
        path: pathname,
        ip: clientIp,
        transport: transport.mode,
        tailscaleUser,
        hasCookie: Boolean(getSingleHeader(req, 'cookie')),
      });
      if (method === 'HEAD') {
        res.writeHead(401, {
          ...buildSecurityHeaders(transport, true),
          'Content-Type': 'application/json; charset=utf-8',
        });
        res.end();
        return;
      }
      sendJson(
        res,
        401,
        { ok: false, error: 'Unauthorized', code: 'UNAUTHORIZED' },
        transport,
      );
      return;
    }

    if (pathname === MOBILE_ROUTES.APP_UPDATE_LATEST) {
      if (method !== 'GET') {
        if (method === 'HEAD') {
          res.writeHead(405, {
            ...buildSecurityHeaders(transport, true),
            Allow: 'GET',
          });
          res.end();
          return;
        }
        sendJson(
          res,
          405,
          { ok: false, error: 'Method not allowed', code: 'METHOD_NOT_ALLOWED' },
          transport,
          { Allow: 'GET' },
        );
        return;
      }

      const resolved = resolvePublishedAppUpdate(this.dataDir);
      const data = toAppUpdateLatestResponse(resolved);
      sendJson(res, 200, { ok: true, data }, transport);
      return;
    }

    // MOBILE_ROUTES.APP_UPDATE_APK (GET and HEAD)
    if (method !== 'GET' && method !== 'HEAD') {
      sendJson(
        res,
        405,
        { ok: false, error: 'Method not allowed', code: 'METHOD_NOT_ALLOWED' },
        transport,
        { Allow: 'GET, HEAD' },
      );
      return;
    }

    const resolved = resolvePublishedAppUpdate(this.dataDir);
    if (resolved.status !== 'available') {
      if (method === 'HEAD') {
        res.writeHead(404, {
          ...buildSecurityHeaders(transport, true),
          'Content-Type': 'application/json; charset=utf-8',
        });
        res.end();
        return;
      }
      sendJson(
        res,
        404,
        { ok: false, error: 'App update not available', code: 'NOT_FOUND' },
        transport,
      );
      return;
    }

    const apkHeaders: Record<string, string> = {
      ...buildSecurityHeaders(transport, true),
      'Content-Type': APP_UPDATE_APK_MIME_TYPE,
      'Content-Length': String(resolved.sizeBytes),
      'Content-Disposition': `attachment; filename="${APP_UPDATE_DOWNLOAD_FILENAME}"`,
      'X-Apk-Sha256': resolved.manifest.sha256,
      'X-Apk-Version-Code': String(resolved.manifest.versionCode),
      'Cache-Control': 'no-store',
    };

    if (method === 'HEAD') {
      res.writeHead(200, apkHeaders);
      res.end();
      return;
    }

    const stream = createReadStream(resolved.apkPath);
    await new Promise<void>((resolveStream) => {
      let settled = false;
      const done = (): void => {
        if (settled) return;
        settled = true;
        resolveStream();
      };

      stream.once('open', (fd) => {
        try {
          const fdStat = fstatSync(fd);
          if (!fdStat.isFile() || fdStat.size !== resolved.sizeBytes) {
            stream.destroy();
            if (!res.headersSent) {
              sendJson(
                res,
                404,
                { ok: false, error: 'App update not available', code: 'NOT_FOUND' },
                transport,
              );
            }
            done();
            return;
          }
        } catch {
          stream.destroy();
          if (!res.headersSent) {
            sendJson(
              res,
              404,
              { ok: false, error: 'App update not available', code: 'NOT_FOUND' },
              transport,
            );
          }
          done();
          return;
        }

        if (res.writableEnded || res.destroyed) {
          stream.destroy();
          done();
          return;
        }
        res.writeHead(200, apkHeaders);
        stream.pipe(res);
      });

      stream.on('error', () => {
        stream.destroy();
        if (!res.headersSent) {
          sendJson(
            res,
            404,
            { ok: false, error: 'App update not available', code: 'NOT_FOUND' },
            transport,
          );
        } else if (!res.destroyed) {
          res.destroy();
        }
        done();
      });

      res.on('close', () => {
        if (!stream.destroyed) {
          stream.destroy();
        }
        done();
      });

      res.on('finish', () => {
        done();
      });
    });
  }

  private async handleAuthenticatedApi(
    req: IncomingMessage,
    res: ServerResponse,
    method: string,
    url: URL,
    transport: TransportInfo,
  ): Promise<void> {
    const pathname = url.pathname;
    const clientIp = extractClientIp(req);
    const tailscaleUser = extractTailscaleUser(req);
    const cookieHeader = getSingleHeader(req, 'cookie');
    const isSessionMe = method === 'GET' && pathname === MOBILE_ROUTES.SESSION_ME;
    const session = this.auth.authenticateCookieHeader(cookieHeader, {
      ip: clientIp,
      transport: transport.mode,
      tailscaleUser,
      connectedCounts: this.getConnectedDeviceCounts(),
      forceSlideExpiry: isSessionMe,
    });

    if (!session) {
      this.auth.audit.log('auth_rejected', {
        status: 401,
        reason: 'unauthorized',
        method,
        path: pathname,
        ip: clientIp,
        transport: transport.mode,
        tailscaleUser,
        hasCookie: Boolean(cookieHeader),
      });
      sendJson(
        res,
        401,
        { ok: false, error: 'Unauthorized', code: 'UNAUTHORIZED' },
        transport,
      );
      return;
    }

    if (MUTATING_METHODS.has(method)) {
      const providedCsrf = getSingleHeader(req, CSRF_HEADER_NAME);
      if (!this.auth.verifyCsrfToken(session.device.deviceId, providedCsrf)) {
        this.auth.audit.log('auth_rejected', {
          status: 403,
          reason: 'invalid_csrf',
          method,
          path: pathname,
          deviceId: session.device.deviceId,
          ip: clientIp,
          transport: transport.mode,
          tailscaleUser,
        });
        sendJson(
          res,
          403,
          { ok: false, error: 'Invalid CSRF token', code: 'INVALID_CSRF' },
          transport,
        );
        return;
      }
    }

    if (isSessionMe) {
      const data: SessionMeResponse = {
        device: session.device,
        csrfToken: session.csrfToken,
        readOnly: this.isReadOnly(),
        defaultModel: this.getDefaultModel(),
        defaultProjectMode: this.getDefaultProjectMode(),
        transport: transport.mode,
        capabilities: this.backend.capabilities,
      };
      sendJson(res, 200, { ok: true, data }, transport, {
        'Set-Cookie': buildSessionCookie(session.sessionToken, transport.isHttps),
      });
      return;
    }

    if (method === 'GET' && pathname === MOBILE_ROUTES.SETTINGS) {
      const data: MobileSettingsResponse = {
        readOnly: this.isReadOnly(),
        defaultModel: this.getDefaultModel(),
        defaultProjectMode: this.getDefaultProjectMode(),
      };
      sendJson(res, 200, { ok: true, data }, transport);
      return;
    }

    if (method === 'PATCH' && pathname === MOBILE_ROUTES.SETTINGS) {
      if (this.isReadOnly()) {
        sendJson(
          res,
          403,
          { ok: false, error: 'Bridge is in read-only mode', code: 'READ_ONLY' },
          transport,
        );
        return;
      }
      const body = await readJsonBody(req, SECURITY.MAX_HTTP_BODY_BYTES);
      const parsed = parseSettingsUpdate(body);
      if (!parsed.ok) {
        sendJson(
          res,
          400,
          { ok: false, error: parsed.error, code: 'INVALID_REQUEST' },
          transport,
        );
        return;
      }
      if (!this.onUpdateSettings) {
        sendJson(
          res,
          501,
          {
            ok: false,
            error: 'Updating bridge settings is not configured',
            code: 'NOT_IMPLEMENTED',
          },
          transport,
        );
        return;
      }
      const updated = await this.onUpdateSettings(parsed.data, {
        deviceId: session.device.deviceId,
      });
      sendJson(res, 200, { ok: true, data: updated }, transport);
      return;
    }

    if (method === 'POST' && pathname === MOBILE_ROUTES.SESSION_LOGOUT) {
      const revoked = this.auth.revokeDevice(session.device.deviceId, 'mobile_logout');
      this.disconnectDevices(revoked, 'Logged out');
      sendJson(
        res,
        200,
        { ok: true, data: { loggedOut: true } },
        transport,
        { 'Set-Cookie': buildClearSessionCookie(transport.isHttps) },
      );
      return;
    }

    if (method === 'GET' && pathname === MOBILE_ROUTES.PROJECTS) {
      const projects = await this.backend.listProjects();
      sendJson(res, 200, { ok: true, data: projects }, transport);
      return;
    }

    if (method === 'GET' && pathname === MOBILE_ROUTES.CONVERSATIONS) {
      const rawProjectId = url.searchParams.get('projectId')?.trim();
      const rawPageToken = url.searchParams.get('pageToken')?.trim();
      const opts: ListConversationsOptions = {
        projectId: rawProjectId ? rawProjectId : undefined,
        pageSize: parseOptionalInt(url.searchParams.get('pageSize'), 1, 100) ?? 50,
        pageToken: rawPageToken ? rawPageToken : undefined,
        includeArchived:
          url.searchParams.get('includeArchived') === 'true' ||
          url.searchParams.get('includeArchived') === '1',
      };
      const result = await this.backend.listConversations(opts);
      sendJson(res, 200, { ok: true, data: result }, transport);
      return;
    }

    if (method === 'POST' && pathname === MOBILE_ROUTES.CONVERSATIONS) {
      if (this.isReadOnly()) {
        sendJson(
          res,
          403,
          { ok: false, error: 'Bridge is in read-only mode', code: 'READ_ONLY' },
          transport,
        );
        return;
      }
      const body = (await readJsonBody(
        req,
        SECURITY.MAX_HTTP_BODY_BYTES,
      )) as Partial<CreateConversationRequest>;
      const deferInitialPrompt = body.deferInitialPrompt === true;
      const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
      if (!prompt && !deferInitialPrompt) {
        sendJson(
          res,
          400,
          { ok: false, error: 'prompt is required', code: 'INVALID_ARGUMENT' },
          transport,
        );
        return;
      }
      let resolvedModel: string;
      if (body.model === undefined || body.model === null) {
        resolvedModel = this.getDefaultModel();
      } else if (typeof body.model === 'string') {
        const trimmedModel = body.model.trim();
        if (trimmedModel.length === 0) {
          resolvedModel = this.getDefaultModel();
        } else {
          const validModel = validateModelId(trimmedModel);
          if (!validModel) {
            sendJson(
              res,
              400,
              {
                ok: false,
                error:
                  'Invalid model: must be a non-empty string (1..120 chars) matching /^[a-zA-Z0-9._:-]+$/.',
                code: 'INVALID_REQUEST',
              },
              transport,
            );
            return;
          }
          resolvedModel = validModel;
        }
      } else {
        sendJson(
          res,
          400,
          { ok: false, error: 'model must be a string', code: 'INVALID_REQUEST' },
          transport,
        );
        return;
      }

      const created = await this.backend.createConversation({
        prompt,
        projectId: typeof body.projectId === 'string' ? body.projectId : undefined,
        title: typeof body.title === 'string' ? body.title : undefined,
        model: resolvedModel,
        deferInitialPrompt,
      });
      this.auth.audit.log('conversation_created', {
        deviceId: session.device.deviceId,
        conversationId: created.id,
        projectId: created.projectId,
        model: resolvedModel,
      });
      sendJson(res, 201, { ok: true, data: created }, transport);
      return;
    }

    // Queue & cancel routes under /api/conversations/:id/...
    const cancelMatch = pathname.match(/^\/api\/conversations\/([^/]+)\/cancel$/);
    if (cancelMatch && method === 'POST') {
      if (this.isReadOnly()) {
        sendJson(
          res,
          403,
          { ok: false, error: 'Bridge is in read-only mode', code: 'READ_ONLY' },
          transport,
        );
        return;
      }
      const conversationId = safeDecodeSegment(cancelMatch[1] ?? '');
      const queueState = this.queueManager.pauseForStop(conversationId);
      const queuedCount = queueState.items.length;
      const queuePaused = queuedCount > 0 && queueState.paused;

      if (this.backend.capabilities.cancelTurn && this.backend.cancelTurn) {
        await this.backend.cancelTurn(conversationId);
        this.auth.audit.log('turn_cancelled', {
          deviceId: session.device.deviceId,
          conversationId,
          queuePaused,
          queuedCount,
        });
        const data: CancelTurnResponse = {
          conversationId,
          cancelled: true,
          runState: 'RUN_STATE_CANCELLING',
          queuePaused,
          queuedCount,
        };
        sendJson(res, 200, { ok: true, data }, transport);
        return;
      }

      const conv = await this.backend.getConversation(conversationId).catch(() => null);
      this.auth.audit.log('turn_cancel_unsupported', {
        deviceId: session.device.deviceId,
        conversationId,
        queuePaused,
        queuedCount,
      });
      const data: CancelTurnResponse = {
        conversationId,
        cancelled: false,
        runState: conv?.runState ?? 'RUN_STATE_UNKNOWN',
        queuePaused,
        queuedCount,
        reason: 'DESKTOP_CANCEL_UNSUPPORTED',
      };
      sendJson(res, 200, { ok: true, data }, transport);
      return;
    }

    const queueSendNowMatch = pathname.match(
      /^\/api\/conversations\/([^/]+)\/queue\/([^/]+)\/send-now$/,
    );
    if (queueSendNowMatch && method === 'POST') {
      if (this.isReadOnly()) {
        sendJson(
          res,
          403,
          { ok: false, error: 'Bridge is in read-only mode', code: 'READ_ONLY' },
          transport,
        );
        return;
      }
      const conversationId = safeDecodeSegment(queueSendNowMatch[1] ?? '');
      const itemId = safeDecodeSegment(queueSendNowMatch[2] ?? '');
      const result = await this.queueManager.sendNow(conversationId, itemId);
      this.auth.audit.log('queued_message_sent_now', {
        deviceId: session.device.deviceId,
        conversationId,
        itemId,
      });
      sendJson(res, 200, { ok: true, data: result }, transport);
      return;
    }

    const queueItemMatch = pathname.match(
      /^\/api\/conversations\/([^/]+)\/queue\/([^/]+)$/,
    );
    if (queueItemMatch) {
      const conversationId = safeDecodeSegment(queueItemMatch[1] ?? '');
      const itemId = safeDecodeSegment(queueItemMatch[2] ?? '');

      if (method === 'PATCH') {
        if (this.isReadOnly()) {
          sendJson(
            res,
            403,
            { ok: false, error: 'Bridge is in read-only mode', code: 'READ_ONLY' },
            transport,
          );
          return;
        }
        const body = (await readJsonBody(
          req,
          SECURITY.MAX_HTTP_BODY_BYTES,
        )) as Partial<UpdateQueuedMessageRequest>;
        const state = this.queueManager.updateItem(conversationId, itemId, {
          content: typeof body.content === 'string' ? body.content : '',
          ...(body.attachments !== undefined ? { attachments: body.attachments } : {}),
        });
        this.auth.audit.log('queued_message_updated', {
          deviceId: session.device.deviceId,
          conversationId,
          itemId,
        });
        sendJson(res, 200, { ok: true, data: state }, transport);
        return;
      }

      if (method === 'DELETE') {
        if (this.isReadOnly()) {
          sendJson(
            res,
            403,
            { ok: false, error: 'Bridge is in read-only mode', code: 'READ_ONLY' },
            transport,
          );
          return;
        }
        const state = this.queueManager.deleteItem(conversationId, itemId);
        this.auth.audit.log('queued_message_deleted', {
          deviceId: session.device.deviceId,
          conversationId,
          itemId,
        });
        sendJson(res, 200, { ok: true, data: state }, transport);
        return;
      }
    }

    const queueMatch = pathname.match(/^\/api\/conversations\/([^/]+)\/queue$/);
    if (queueMatch) {
      const conversationId = safeDecodeSegment(queueMatch[1] ?? '');

      if (method === 'GET') {
        const state = this.queueManager.getState(conversationId);
        sendJson(res, 200, { ok: true, data: state }, transport);
        return;
      }

      if (method === 'POST') {
        if (this.isReadOnly()) {
          sendJson(
            res,
            403,
            { ok: false, error: 'Bridge is in read-only mode', code: 'READ_ONLY' },
            transport,
          );
          return;
        }
        const body = (await readJsonBody(
          req,
          SECURITY.MAX_HTTP_BODY_BYTES,
        )) as Partial<EnqueueMessageRequest>;
        const result = await this.queueManager.enqueue(conversationId, {
          content: typeof body.content === 'string' ? body.content : '',
          ...(body.attachments !== undefined ? { attachments: body.attachments } : {}),
        });
        this.auth.audit.log('message_queued', {
          deviceId: session.device.deviceId,
          conversationId,
          itemId: result.item.id,
          contentLength: result.item.content.length,
          attachmentCount: result.item.attachments?.length ?? 0,
        });
        sendJson(res, 201, { ok: true, data: result }, transport);
        return;
      }

      if (method === 'PATCH') {
        if (this.isReadOnly()) {
          sendJson(
            res,
            403,
            { ok: false, error: 'Bridge is in read-only mode', code: 'READ_ONLY' },
            transport,
          );
          return;
        }
        const body = (await readJsonBody(
          req,
          SECURITY.MAX_HTTP_BODY_BYTES,
        )) as Partial<UpdateQueueControlRequest>;
        if (typeof body.paused !== 'boolean') {
          sendJson(
            res,
            400,
            { ok: false, error: 'paused boolean is required', code: 'INVALID_ARGUMENT' },
            transport,
          );
          return;
        }
        const state = this.queueManager.setPaused(conversationId, body.paused);
        this.auth.audit.log('queue_control_updated', {
          deviceId: session.device.deviceId,
          conversationId,
          paused: body.paused,
        });
        sendJson(res, 200, { ok: true, data: state }, transport);
        return;
      }
    }

    // Dynamic routes under /api/conversations/:id/...
    const convMatch = pathname.match(
      /^\/api\/conversations\/([^/]+)(?:\/(transcript|messages|media|uploads|artifacts(?:\/content)?))?$/,
    );
    if (convMatch) {
      const conversationId = safeDecodeSegment(convMatch[1] ?? '');
      const subResource = convMatch[2] ?? '';

      if (!subResource && method === 'GET') {
        const conv = await this.backend.getConversation(conversationId);
        if (!conv) {
          sendJson(
            res,
            404,
            { ok: false, error: 'Conversation not found', code: 'NOT_FOUND' },
            transport,
          );
          return;
        }
        sendJson(res, 200, { ok: true, data: conv }, transport);
        return;
      }

      if (!subResource && method === 'PATCH') {
        if (this.isReadOnly()) {
          sendJson(
            res,
            403,
            { ok: false, error: 'Bridge is in read-only mode', code: 'READ_ONLY' },
            transport,
          );
          return;
        }
        const patch = await readJsonBody(req, SECURITY.MAX_HTTP_BODY_BYTES);
        if (!this.backend.updateConversation) {
          sendJson(
            res,
            501,
            {
              ok: false,
              error: 'Updating conversation metadata is not supported by this backend',
              code: 'NOT_IMPLEMENTED',
            },
            transport,
          );
          return;
        }
        const updated = await this.backend.updateConversation(conversationId, patch);
        if (!updated) {
          sendJson(
            res,
            404,
            { ok: false, error: 'Conversation not found', code: 'NOT_FOUND' },
            transport,
          );
          return;
        }
        this.auth.audit.log('conversation_updated', {
          deviceId: session.device.deviceId,
          conversationId,
        });
        sendJson(res, 200, { ok: true, data: updated }, transport);
        return;
      }

      if (subResource === 'transcript' && method === 'GET') {
        const opts: GetTranscriptOptions = {
          afterStepIndex: parseOptionalInt(
            url.searchParams.get('afterStepIndex'),
            -1,
            1_000_000,
          ),
          beforeStepIndex: parseOptionalInt(
            url.searchParams.get('beforeStepIndex'),
            0,
            1_000_000,
          ),
          limit: parseOptionalInt(url.searchParams.get('limit'), 1, 500),
        };
        const page = await this.backend.getTranscript(conversationId, opts);
        sendJson(res, 200, { ok: true, data: page }, transport);
        return;
      }

      if (subResource === 'uploads' && method === 'POST') {
        if (this.isReadOnly()) {
          sendJson(
            res,
            403,
            { ok: false, error: 'Bridge is in read-only mode', code: 'READ_ONLY' },
            transport,
          );
          return;
        }
        if (!this.backend.uploadMedia) {
          sendJson(
            res,
            501,
            {
              ok: false,
              error: 'Image upload is not supported by this backend',
              code: 'NOT_IMPLEMENTED',
            },
            transport,
          );
          return;
        }
        const buffer = await readBinaryBody(req, SECURITY.MAX_UPLOAD_IMAGE_BYTES);
        const safeHeaderName = sanitizeHeaderFileName(
          getSingleHeader(req, 'x-file-name') ?? getSingleHeader(req, 'x-upload-filename'),
        );
        const uploadedInfo = await this.backend.uploadMedia(conversationId, buffer, {
          contentType: getSingleHeader(req, 'content-type'),
          originalName: safeHeaderName,
        });
        this.auth.audit.log('image_uploaded', {
          deviceId: session.device.deviceId,
          conversationId,
          fileName: uploadedInfo.fileName,
          mimeType: uploadedInfo.mimeType,
          sizeBytes: uploadedInfo.sizeBytes,
        });
        sendJson(res, 201, { ok: true, data: uploadedInfo }, transport);
        return;
      }

      if (subResource === 'messages' && method === 'POST') {
        if (this.isReadOnly()) {
          sendJson(
            res,
            403,
            { ok: false, error: 'Bridge is in read-only mode', code: 'READ_ONLY' },
            transport,
          );
          return;
        }
        const body = (await readJsonBody(
          req,
          SECURITY.MAX_HTTP_BODY_BYTES,
        )) as Partial<SendMessageRequest>;
        const content = typeof body.content === 'string' ? body.content.trim() : '';

        let attachments: string[] | undefined;
        if (body.attachments !== undefined) {
          if (!Array.isArray(body.attachments)) {
            sendJson(
              res,
              400,
              { ok: false, error: 'attachments must be an array', code: 'INVALID_ARGUMENT' },
              transport,
            );
            return;
          }
          if (body.attachments.length > SECURITY.MAX_ATTACHMENTS_PER_MESSAGE) {
            sendJson(
              res,
              400,
              {
                ok: false,
                error: `At most ${SECURITY.MAX_ATTACHMENTS_PER_MESSAGE} attachments are allowed per message`,
                code: 'INVALID_ARGUMENT',
              },
              transport,
            );
            return;
          }
          const validated: string[] = [];
          for (const item of body.attachments) {
            if (typeof item !== 'string' || !UPLOAD_IMAGE_FILENAME_RE.test(item)) {
              sendJson(
                res,
                400,
                { ok: false, error: 'Invalid attachment file name', code: 'INVALID_ARGUMENT' },
                transport,
              );
              return;
            }
            validated.push(item);
          }
          if (validated.length > 0) {
            attachments = validated;
          }
        }

        const attachmentCount = attachments?.length ?? 0;
        if (content.length === 0 && attachmentCount === 0) {
          sendJson(
            res,
            400,
            { ok: false, error: 'content or attachments is required', code: 'INVALID_ARGUMENT' },
            transport,
          );
          return;
        }
        const result = await this.backend.sendMessage(conversationId, content, {
          title: MOBILE_MESSAGE_TITLE,
          ...(attachments ? { attachments } : {}),
        });
        this.auth.audit.log('message_sent', {
          deviceId: session.device.deviceId,
          conversationId,
          contentLength: content.length,
          attachmentCount,
        });
        sendJson(res, 200, { ok: true, data: result }, transport);
        return;
      }

      if (subResource === 'artifacts' && method === 'GET') {
        const artifacts = await this.backend.listArtifacts(conversationId);
        sendJson(res, 200, { ok: true, data: artifacts }, transport);
        return;
      }

      if (subResource === 'artifacts/content' && method === 'GET') {
        const relPath = url.searchParams.get('path')?.trim() ?? '';
        if (!relPath) {
          sendJson(
            res,
            400,
            { ok: false, error: 'path query parameter is required', code: 'INVALID_QUERY' },
            transport,
          );
          return;
        }
        const artifact = await this.backend.readArtifact(conversationId, relPath);
        sendJson(res, 200, { ok: true, data: artifact }, transport);
        return;
      }

      if (subResource === 'media' && (method === 'GET' || method === 'HEAD')) {
        const src = url.searchParams.get('src')?.trim() ?? '';
        if (!src) {
          sendJson(
            res,
            400,
            { ok: false, error: 'src query parameter is required', code: 'INVALID_QUERY' },
            transport,
          );
          return;
        }
        const media = await this.backend.readMedia(conversationId, src);
        if (media.sizeBytes > SECURITY.MAX_MEDIA_BYTES) {
          throw new HttpRequestError(
            413,
            'PAYLOAD_TOO_LARGE',
            `Media file exceeds maximum size of ${SECURITY.MAX_MEDIA_BYTES} bytes`,
          );
        }

        const isSvg =
          media.mimeType === 'image/svg+xml' ||
          extname(media.fileName).toLowerCase() === '.svg';
        const mediaHeaders: Record<string, string> = {
          'Referrer-Policy': 'no-referrer',
          'X-Content-Type-Options': 'nosniff',
          'Content-Type': media.mimeType,
          'Content-Length': String(media.sizeBytes),
          'Cache-Control': 'private, max-age=300',
        };
        if (isSvg) {
          mediaHeaders['Content-Security-Policy'] = "default-src 'none'; sandbox";
        }

        if (method === 'HEAD') {
          res.writeHead(200, mediaHeaders);
          res.end();
          return;
        }

        const stream = createReadStream(media.filePath);
        await new Promise<void>((resolveStream) => {
          let settled = false;
          const done = (): void => {
            if (settled) return;
            settled = true;
            resolveStream();
          };

          stream.once('open', (fd) => {
            try {
              const fdStat = fstatSync(fd);
              if (!fdStat.isFile()) {
                stream.destroy();
                if (!res.headersSent) {
                  sendJson(
                    res,
                    403,
                    { ok: false, error: 'Media path is not a regular file', code: 'FORBIDDEN' },
                    transport,
                  );
                }
                done();
                return;
              }
              if (fdStat.size > SECURITY.MAX_MEDIA_BYTES) {
                stream.destroy();
                if (!res.headersSent) {
                  sendJson(
                    res,
                    413,
                    {
                      ok: false,
                      error: `Media file exceeds maximum size of ${SECURITY.MAX_MEDIA_BYTES} bytes`,
                      code: 'PAYLOAD_TOO_LARGE',
                    },
                    transport,
                  );
                }
                done();
                return;
              }
              mediaHeaders['Content-Length'] = String(fdStat.size);
            } catch {
              stream.destroy();
              if (!res.headersSent) {
                sendJson(
                  res,
                  404,
                  { ok: false, error: 'Media file not found', code: 'NOT_FOUND' },
                  transport,
                );
              }
              done();
              return;
            }

            if (res.writableEnded || res.destroyed) {
              stream.destroy();
              done();
              return;
            }
            res.writeHead(200, mediaHeaders);
            stream.pipe(res);
          });

          stream.on('error', () => {
            stream.destroy();
            if (!res.headersSent) {
              sendJson(
                res,
                404,
                { ok: false, error: 'Media file not found', code: 'NOT_FOUND' },
                transport,
              );
            } else if (!res.destroyed) {
              res.destroy();
            }
            done();
          });

          res.on('close', () => {
            if (!stream.destroyed) {
              stream.destroy();
            }
            done();
          });

          res.on('finish', () => {
            done();
          });
        });
        return;
      }
    }

    // Dynamic route /api/projects/:id/git-diff
    const gitDiffMatch = pathname.match(/^\/api\/projects\/([^/]+)\/git-diff$/);
    if (gitDiffMatch && method === 'GET') {
      const projectId = safeDecodeSegment(gitDiffMatch[1] ?? '');
      const diff = await this.backend.getGitDiff(projectId);
      sendJson(res, 200, { ok: true, data: diff }, transport);
      return;
    }

    sendJson(
      res,
      404,
      { ok: false, error: 'API route not found', code: 'NOT_FOUND' },
      transport,
    );
  }

  private serveStaticPwa(
    req: IncomingMessage,
    res: ServerResponse,
    method: string,
    pathname: string,
    transport: TransportInfo,
  ): void {
    if (!existsSync(this.mobileUiDir)) {
      res.writeHead(503, {
        ...buildSecurityHeaders(transport, true),
        'Content-Type': 'text/plain; charset=utf-8',
      });
      res.end('Mobile UI bundle not found.');
      return;
    }

    let rootReal: string;
    try {
      rootReal = realpathSync(this.mobileUiDir);
    } catch {
      res.writeHead(503, {
        ...buildSecurityHeaders(transport, true),
        'Content-Type': 'text/plain; charset=utf-8',
      });
      res.end('Mobile UI directory unavailable.');
      return;
    }

    let decodedPath: string;
    try {
      decodedPath = decodeURIComponent(pathname);
    } catch {
      res.writeHead(400, buildSecurityHeaders(transport, true));
      res.end();
      return;
    }

    if (decodedPath.includes('\0')) {
      res.writeHead(400, buildSecurityHeaders(transport, true));
      res.end();
      return;
    }

    const isPairRoute = decodedPath === MOBILE_ROUTES.PAIR_PAGE || decodedPath.startsWith(`${MOBILE_ROUTES.PAIR_PAGE}/`);
    const relativeReq = decodedPath === '/' || isPairRoute
      ? 'index.html'
      : decodedPath.replace(/^\/+/, '');

    let candidatePath = resolve(rootReal, relativeReq);
    let useSpaFallback = false;

    if (candidatePath !== rootReal && !candidatePath.startsWith(rootReal + sep)) {
      res.writeHead(403, buildSecurityHeaders(transport, true));
      res.end();
      return;
    }

    if (!existsSync(candidatePath) || statSync(candidatePath).isDirectory()) {
      // Missing explicit asset under /assets/ should 404, not serve index.html.
      if (relativeReq.startsWith('assets/') || extname(relativeReq) !== '') {
        res.writeHead(404, buildSecurityHeaders(transport, true));
        res.end('Not found');
        return;
      }
      candidatePath = join(rootReal, 'index.html');
      useSpaFallback = true;
    }

    if (!existsSync(candidatePath)) {
      res.writeHead(503, {
        ...buildSecurityHeaders(transport, true),
        'Content-Type': 'text/plain; charset=utf-8',
      });
      res.end('Mobile UI index.html missing.');
      return;
    }

    let fileReal: string;
    try {
      fileReal = realpathSync(candidatePath);
    } catch {
      res.writeHead(404, buildSecurityHeaders(transport, true));
      res.end('Not found');
      return;
    }

    if (!fileReal.startsWith(rootReal + sep)) {
      res.writeHead(403, buildSecurityHeaders(transport, true));
      res.end();
      return;
    }

    const stat = statSync(fileReal);
    const ext = extname(fileReal).toLowerCase();
    const contentType = MIME_TYPES[ext] ?? 'application/octet-stream';
    const isHtml = ext === '.html' || useSpaFallback || isPairRoute;
    const etag = `W/"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;

    const securityHeaders = buildSecurityHeaders(transport, isHtml);
    if (!isHtml) {
      securityHeaders['Cache-Control'] = relativeReq.startsWith('assets/')
        ? 'public, max-age=31536000, immutable'
        : 'public, max-age=300';
    }

    if (!isHtml && getSingleHeader(req, 'if-none-match') === etag) {
      res.writeHead(304, {
        ...securityHeaders,
        ETag: etag,
      });
      res.end();
      return;
    }

    const content = readFileSync(fileReal);
    res.writeHead(200, {
      ...securityHeaders,
      'Content-Type': contentType,
      'Content-Length': String(content.length),
      ETag: etag,
    });
    if (method === 'HEAD') {
      res.end();
      return;
    }
    res.end(content);
  }
}
