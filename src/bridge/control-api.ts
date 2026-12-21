import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, unlinkSync } from 'node:fs';
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import { join } from 'node:path';
import {
  CONTROL_AUTH_HEADER,
  CONTROL_ROUTES,
  DATA_FILES,
  SECURITY,
} from '../shared/protocol.js';
import type {
  BridgeStatus,
  ControlApiResponse,
  ControlBridgeInfo,
  ControlRevokeDeviceRequest,
  ControlSetAutoStartRequest,
  ControlSetDefaultModelRequest,
  ControlSetReadOnlyRequest,
  ControlSetUpdateSettingsRequest,
  ControlStartRequest,
  ControlStopRequest,
  DeviceRecord,
} from '../shared/types.js';
import {
  atomicWritePrivateFile,
  ensurePrivateDir,
  timingSafeEqualString,
} from './auth.js';
import {
  parseSettingsUpdate,
  parseUpdateSettings,
  SettingsValidationError,
} from './settings.js';

export interface BridgeControlHandler {
  readonly version: string;
  getStatus(): Promise<BridgeStatus>;
  start(params?: ControlStartRequest): Promise<BridgeStatus>;
  stop(params?: ControlStopRequest): Promise<BridgeStatus>;
  regenerateQr(): Promise<BridgeStatus>;
  setReadOnly(readOnly: boolean): Promise<BridgeStatus>;
  setAutoStart(autoStart: boolean): Promise<BridgeStatus>;
  setDefaultModel(params: ControlSetDefaultModelRequest): Promise<BridgeStatus>;
  revokeDevices(params: ControlRevokeDeviceRequest): Promise<BridgeStatus>;
  listDevices(): DeviceRecord[];
  setUpdateSettings(params: ControlSetUpdateSettingsRequest): Promise<BridgeStatus>;
  checkPluginUpdate(): Promise<BridgeStatus>;
  installPluginUpdate(): Promise<BridgeStatus>;
}

export interface ControlApiServerOptions {
  dataDir: string;
  handler: BridgeControlHandler;
  ownershipCheckIntervalMs?: number;
}

const DEFAULT_OWNERSHIP_CHECK_INTERVAL_MS = 10_000;
const DEFAULT_PEER_PROBE_TIMEOUT_MS = 1_500;

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    // EPERM means the process exists under another user; ESRCH means dead.
    return code === 'EPERM';
  }
}

export async function probeControlPeer(
  dataDir: string,
  options: { timeoutMs?: number; ignorePid?: number } = {},
): Promise<{ alive: true; info: ControlBridgeInfo } | { alive: false }> {
  const controlInfoPath = join(dataDir, DATA_FILES.CONTROL_INFO);
  if (!existsSync(controlInfoPath)) {
    return { alive: false };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(controlInfoPath, 'utf8'));
  } catch {
    return { alive: false };
  }

  if (!parsed || typeof parsed !== 'object') {
    return { alive: false };
  }

  const obj = parsed as Partial<ControlBridgeInfo>;
  const pid = Number(obj.pid);
  const port = Number(obj.port);
  const token = typeof obj.token === 'string' ? obj.token.trim() : '';
  const ignorePid = options.ignorePid ?? process.pid;

  if (!Number.isInteger(pid) || pid <= 0 || pid === ignorePid) {
    return { alive: false };
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !token) {
    return { alive: false };
  }
  if (!isPidAlive(pid)) {
    return { alive: false };
  }

  const timeoutMs = options.timeoutMs ?? DEFAULT_PEER_PROBE_TIMEOUT_MS;
  const info: ControlBridgeInfo = {
    pid,
    port,
    token,
    startedAt: typeof obj.startedAt === 'string' ? obj.startedAt : '',
    version: typeof obj.version === 'string' ? obj.version : '',
  };

  return new Promise((resolveProbe) => {
    let settled = false;
    const finish = (result: { alive: true; info: ControlBridgeInfo } | { alive: false }): void => {
      if (settled) return;
      settled = true;
      resolveProbe(result);
    };

    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port: info.port,
        path: CONTROL_ROUTES.HEALTH,
        method: 'GET',
        headers: {
          [CONTROL_AUTH_HEADER]: info.token,
          Accept: 'application/json',
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          if (res.statusCode !== 200) {
            finish({ alive: false });
            return;
          }
          try {
            const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
              ok?: unknown;
              data?: { pid?: unknown };
            };
            if (body && body.ok === true && Number(body.data?.pid) === info.pid) {
              finish({ alive: true, info });
            } else {
              finish({ alive: false });
            }
          } catch {
            finish({ alive: false });
          }
        });
      },
    );

    req.on('timeout', () => {
      req.destroy();
      finish({ alive: false });
    });
    req.on('error', () => {
      finish({ alive: false });
    });
    req.end();
  });
}

function sendControlJson<T>(
  res: ServerResponse,
  status: number,
  body: ControlApiResponse<T>,
): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(Buffer.byteLength(payload)),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(payload);
}

async function readControlJsonBody(
  req: IncomingMessage,
  maxBytes = SECURITY.MAX_HTTP_BODY_BYTES,
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks: Buffer[] = [];
    let settled = false;

    req.on('data', (chunk: Buffer) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        req.pause();
        reject(new Error('Control request body too large'));
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      if (total === 0) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          reject(new Error('Control request body must be a JSON object'));
          return;
        }
        resolve(parsed as Record<string, unknown>);
      } catch {
        reject(new Error('Malformed JSON in control request body'));
      }
    });

    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

export class ControlApiServer {
  private readonly dataDir: string;
  private readonly controlInfoPath: string;
  private readonly handler: BridgeControlHandler;
  private readonly token: string;
  private readonly startedAt: string;
  private readonly server: Server;
  private readonly ownershipCheckIntervalMs: number;

  private port: number | null = null;
  private info: ControlBridgeInfo | null = null;
  private ownershipTimer: NodeJS.Timeout | null = null;

  constructor(options: ControlApiServerOptions) {
    this.dataDir = options.dataDir;
    ensurePrivateDir(this.dataDir);
    this.controlInfoPath = join(this.dataDir, DATA_FILES.CONTROL_INFO);
    this.handler = options.handler;
    this.ownershipCheckIntervalMs =
      options.ownershipCheckIntervalMs ?? DEFAULT_OWNERSHIP_CHECK_INTERVAL_MS;
    this.token = randomBytes(32).toString('base64url');
    this.startedAt = new Date().toISOString();

    this.server = createServer((req, res) => {
      void this.handleRequest(req, res).catch((err) => {
        if (!res.headersSent) {
          sendControlJson(res, 500, {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
            code: 'INTERNAL_ERROR',
          });
        } else {
          res.end();
        }
      });
    });
  }

  getInfo(): ControlBridgeInfo | null {
    return this.info;
  }

  async start(): Promise<ControlBridgeInfo> {
    if (this.info) {
      return this.info;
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
      throw new Error('Failed to obtain TCP port for ControlApiServer');
    }

    this.port = address.port;
    this.info = {
      pid: process.pid,
      port: this.port,
      token: this.token,
      startedAt: this.startedAt,
      version: this.handler.version,
    };

    atomicWritePrivateFile(
      this.controlInfoPath,
      JSON.stringify(this.info, null, 2),
    );

    if (this.ownershipCheckIntervalMs > 0 && !this.ownershipTimer) {
      this.ownershipTimer = setInterval(() => {
        this.ensureControlFileOwned();
      }, this.ownershipCheckIntervalMs);
      this.ownershipTimer.unref?.();
    }

    return this.info;
  }

  async stop(): Promise<void> {
    if (this.ownershipTimer) {
      clearInterval(this.ownershipTimer);
      this.ownershipTimer = null;
    }
    this.removeControlFileIfOwned();

    if (this.port !== null) {
      this.port = null;
      this.info = null;
      await new Promise<void>((resolveClose) => {
        this.server.close(() => resolveClose());
        this.server.closeAllConnections?.();
      });
    }
  }

  /**
   * Reclaims `bridge-control.json` if it was deleted, corrupted, or left
   * pointing to a dead PID. Never overwrites a handle owned by another live PID.
   */
  ensureControlFileOwned(): boolean {
    if (!this.info) {
      return false;
    }
    if (!existsSync(this.controlInfoPath)) {
      atomicWritePrivateFile(
        this.controlInfoPath,
        JSON.stringify(this.info, null, 2),
      );
      return true;
    }

    let parsed: Partial<ControlBridgeInfo> | null = null;
    try {
      const raw = JSON.parse(readFileSync(this.controlInfoPath, 'utf8')) as unknown;
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        parsed = raw as Partial<ControlBridgeInfo>;
      }
    } catch {
      parsed = null;
    }

    if (parsed && parsed.pid === process.pid && parsed.token === this.token) {
      return false;
    }

    const ownerPid = parsed ? Number(parsed.pid) : Number.NaN;
    if (!parsed || !Number.isInteger(ownerPid) || ownerPid <= 0 || !isPidAlive(ownerPid)) {
      atomicWritePrivateFile(
        this.controlInfoPath,
        JSON.stringify(this.info, null, 2),
      );
      return true;
    }

    return false;
  }

  removeControlFileIfOwned(): void {
    if (!existsSync(this.controlInfoPath)) {
      return;
    }
    try {
      const raw = readFileSync(this.controlInfoPath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<ControlBridgeInfo>;
      if (parsed.pid === process.pid && parsed.token === this.token) {
        unlinkSync(this.controlInfoPath);
      }
    } catch {
      // Ignore if file already removed or owned by a newer sidecar process.
    }
  }

  private isAllowedLoopbackHost(hostHeader: string | undefined): boolean {
    if (!hostHeader || this.port === null) {
      return false;
    }
    const lower = hostHeader.toLowerCase();
    return lower === `127.0.0.1:${this.port}` || lower === `localhost:${this.port}`;
  }

  private async handleRequest(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    if (!this.isAllowedLoopbackHost(req.headers.host)) {
      sendControlJson(res, 421, {
        ok: false,
        error: 'Invalid Host header on control API',
        code: 'INVALID_HOST',
      });
      return;
    }

    const rawHeader = req.headers[CONTROL_AUTH_HEADER];
    const providedToken = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
    if (!providedToken || !timingSafeEqualString(providedToken, this.token)) {
      sendControlJson(res, 401, {
        ok: false,
        error: 'Unauthorized control request',
        code: 'UNAUTHORIZED',
      });
      return;
    }

    const method = (req.method ?? 'GET').toUpperCase();
    let pathname: string;
    try {
      pathname = new URL(req.url ?? '/', `http://127.0.0.1:${this.port ?? 0}`).pathname;
    } catch {
      sendControlJson(res, 400, {
        ok: false,
        error: 'Malformed control URL',
        code: 'BAD_REQUEST',
      });
      return;
    }

    if (method === 'GET' && pathname === CONTROL_ROUTES.HEALTH) {
      const status = await this.handler.getStatus();
      sendControlJson(res, 200, {
        ok: true,
        data: {
          pid: process.pid,
          version: this.handler.version,
          startedAt: this.startedAt,
          state: status.state,
        },
      });
      return;
    }

    if (method === 'GET' && pathname === CONTROL_ROUTES.STATUS) {
      const status = await this.handler.getStatus();
      sendControlJson(res, 200, { ok: true, data: status });
      return;
    }

    if (method === 'GET' && pathname === CONTROL_ROUTES.DEVICES) {
      sendControlJson(res, 200, { ok: true, data: this.handler.listDevices() });
      return;
    }

    if (method === 'POST' && pathname === CONTROL_ROUTES.START) {
      let body: ControlStartRequest;
      try {
        body = (await readControlJsonBody(req)) as ControlStartRequest;
      } catch (err) {
        sendControlJson(res, 400, {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          code: 'BAD_REQUEST',
        });
        return;
      }
      try {
        const status = await this.handler.start(body);
        sendControlJson(res, 200, { ok: true, data: status });
      } catch (err) {
        sendControlJson(res, 400, {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          code: 'START_FAILED',
        });
      }
      return;
    }

    if (method === 'POST' && pathname === CONTROL_ROUTES.STOP) {
      let body: ControlStopRequest;
      try {
        body = (await readControlJsonBody(req)) as ControlStopRequest;
      } catch (err) {
        sendControlJson(res, 400, {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          code: 'BAD_REQUEST',
        });
        return;
      }
      const status = await this.handler.stop(body);
      sendControlJson(res, 200, { ok: true, data: status });
      return;
    }

    if (method === 'POST' && pathname === CONTROL_ROUTES.REGENERATE_QR) {
      try {
        const status = await this.handler.regenerateQr();
        sendControlJson(res, 200, { ok: true, data: status });
      } catch (err) {
        sendControlJson(res, 409, {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          code: 'BRIDGE_NOT_RUNNING',
        });
      }
      return;
    }

    if (method === 'POST' && pathname === CONTROL_ROUTES.SET_READ_ONLY) {
      let body: Partial<ControlSetReadOnlyRequest>;
      try {
        body = (await readControlJsonBody(req)) as Partial<ControlSetReadOnlyRequest>;
      } catch (err) {
        sendControlJson(res, 400, {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          code: 'BAD_REQUEST',
        });
        return;
      }
      if (typeof body.readOnly !== 'boolean') {
        sendControlJson(res, 400, {
          ok: false,
          error: 'readOnly boolean is required',
          code: 'INVALID_ARGUMENT',
        });
        return;
      }
      const status = await this.handler.setReadOnly(body.readOnly);
      sendControlJson(res, 200, { ok: true, data: status });
      return;
    }

    if (method === 'POST' && pathname === CONTROL_ROUTES.SET_AUTO_START) {
      let body: Partial<ControlSetAutoStartRequest>;
      try {
        body = (await readControlJsonBody(req)) as Partial<ControlSetAutoStartRequest>;
      } catch (err) {
        sendControlJson(res, 400, {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          code: 'BAD_REQUEST',
        });
        return;
      }
      if (typeof body.autoStart !== 'boolean') {
        sendControlJson(res, 400, {
          ok: false,
          error: 'autoStart boolean is required',
          code: 'INVALID_ARGUMENT',
        });
        return;
      }
      const status = await this.handler.setAutoStart(body.autoStart);
      sendControlJson(res, 200, { ok: true, data: status });
      return;
    }

    if (method === 'POST' && pathname === CONTROL_ROUTES.SET_DEFAULT_MODEL) {
      let body: Record<string, unknown>;
      try {
        body = await readControlJsonBody(req);
      } catch (err) {
        sendControlJson(res, 400, {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          code: 'INVALID_REQUEST',
        });
        return;
      }
      const parsed = parseSettingsUpdate(body);
      if (!parsed.ok) {
        sendControlJson(res, 400, {
          ok: false,
          error: parsed.error,
          code: 'INVALID_REQUEST',
        });
        return;
      }
      try {
        const status = await this.handler.setDefaultModel(parsed.data);
        sendControlJson(res, 200, { ok: true, data: status });
      } catch (err) {
        if (err instanceof SettingsValidationError) {
          sendControlJson(res, 400, {
            ok: false,
            error: err.message,
            code: 'INVALID_REQUEST',
          });
          return;
        }
        throw err;
      }
      return;
    }

    if (method === 'POST' && pathname === CONTROL_ROUTES.REVOKE_DEVICE) {
      let body: ControlRevokeDeviceRequest;
      try {
        body = (await readControlJsonBody(req)) as ControlRevokeDeviceRequest;
      } catch (err) {
        sendControlJson(res, 400, {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          code: 'BAD_REQUEST',
        });
        return;
      }
      if (!body.all && (typeof body.deviceId !== 'string' || body.deviceId.trim() === '')) {
        sendControlJson(res, 400, {
          ok: false,
          error: 'Provide deviceId or set all: true',
          code: 'INVALID_ARGUMENT',
        });
        return;
      }
      const status = await this.handler.revokeDevices(body);
      sendControlJson(res, 200, { ok: true, data: status });
      return;
    }

    if (method === 'POST' && pathname === CONTROL_ROUTES.UPDATE_SETTINGS) {
      let body: Record<string, unknown>;
      try {
        body = await readControlJsonBody(req);
      } catch (err) {
        sendControlJson(res, 400, {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          code: 'INVALID_REQUEST',
        });
        return;
      }
      const parsed = parseUpdateSettings(body);
      if (!parsed.ok) {
        sendControlJson(res, 400, {
          ok: false,
          error: parsed.error,
          code: 'INVALID_REQUEST',
        });
        return;
      }
      try {
        const status = await this.handler.setUpdateSettings(parsed.data);
        sendControlJson(res, 200, { ok: true, data: status });
      } catch (err) {
        if (err instanceof SettingsValidationError) {
          sendControlJson(res, 400, {
            ok: false,
            error: err.message,
            code: 'INVALID_REQUEST',
          });
          return;
        }
        throw err;
      }
      return;
    }

    if (method === 'POST' && pathname === CONTROL_ROUTES.UPDATE_CHECK) {
      const status = await this.handler.checkPluginUpdate();
      sendControlJson(res, 200, { ok: true, data: status });
      return;
    }

    if (method === 'POST' && pathname === CONTROL_ROUTES.UPDATE_INSTALL) {
      const status = await this.handler.installPluginUpdate();
      sendControlJson(res, 200, { ok: true, data: status });
      return;
    }

    sendControlJson(res, 404, {
      ok: false,
      error: 'Control route not found',
      code: 'NOT_FOUND',
    });
  }
}
