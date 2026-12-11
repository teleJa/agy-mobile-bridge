import { existsSync, readFileSync } from 'node:fs';
import http from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  CONTROL_AUTH_HEADER,
  CONTROL_ROUTES,
  DATA_FILES,
  PLUGIN_NAME,
} from '../shared/protocol.js';
import type {
  BridgeStatus,
  ControlApiResponse,
  ControlBridgeInfo,
  ControlRevokeDeviceRequest,
  ControlSetDefaultModelRequest,
  ControlSetUpdateSettingsRequest,
  ControlStartRequest,
  ControlStopRequest,
  DeviceRecord,
} from '../shared/types.js';

const DEFAULT_TIMEOUT_MS = 12_000;
const START_TIMEOUT_MS = 20_000;
const UPDATE_CHECK_TIMEOUT_MS = 30_000;
const UPDATE_INSTALL_TIMEOUT_MS = 180_000;

/**
 * Shared plugin data directory resolution rule agreed between Sidecar & MCP Server.
 * Never depends on diverging PLUGIN_DATA vs ANTIGRAVITY_EXECUTABLE_DATA_DIR.
 */
export function resolvePluginDataDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.AGY_MOBILE_DATA_DIR?.trim();
  if (override) return override;
  return join(homedir(), '.gemini', 'antigravity', 'plugin_data', PLUGIN_NAME);
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    // EPERM means process exists but owned by another user; ESRCH means dead.
    return code === 'EPERM';
  }
}

export function readControlBridgeInfo(
  dataDir: string = resolvePluginDataDir(),
): { ok: true; info: ControlBridgeInfo } | { ok: false; code: string; error: string } {
  const filePath = join(dataDir, DATA_FILES.CONTROL_INFO);
  if (!existsSync(filePath)) {
    return {
      ok: false,
      code: 'SIDECAR_NOT_RUNNING',
      error:
        'Mobile Connect 后台 Sidecar 服务尚未就绪（未找到控制句柄文件）。请确认插件已启用，或重启 Antigravity 后重试。',
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return {
      ok: false,
      code: 'CONTROL_INFO_CORRUPT',
      error: '无法解析 Mobile Connect 控制句柄文件，请重启 Antigravity 插件服务。',
    };
  }

  if (!parsed || typeof parsed !== 'object') {
    return {
      ok: false,
      code: 'CONTROL_INFO_CORRUPT',
      error: 'Mobile Connect 控制句柄文件格式无效。',
    };
  }

  const obj = parsed as Partial<ControlBridgeInfo>;
  const pid = Number(obj.pid);
  const port = Number(obj.port);
  const token = typeof obj.token === 'string' ? obj.token.trim() : '';

  if (!Number.isInteger(port) || port < 1 || port > 65535 || !token) {
    return {
      ok: false,
      code: 'CONTROL_INFO_CORRUPT',
      error: 'Mobile Connect 控制端口或鉴权信息不完整。',
    };
  }

  if (!isPidAlive(pid)) {
    return {
      ok: false,
      code: 'SIDECAR_NOT_RUNNING',
      error: `Mobile Connect 后台服务进程（PID ${pid}）未在运行，请等待 Antigravity 自动拉起或重新启用插件。`,
    };
  }

  return {
    ok: true,
    info: {
      pid,
      port,
      token,
      startedAt: typeof obj.startedAt === 'string' ? obj.startedAt : '',
      version: typeof obj.version === 'string' ? obj.version : '0.6.0',
    },
  };
}

function sendControlHttpRequest<T>(
  info: ControlBridgeInfo,
  method: 'GET' | 'POST',
  path: string,
  body?: unknown,
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
): Promise<ControlApiResponse<T>> {
  const payload = body !== undefined ? JSON.stringify(body) : undefined;
  return new Promise((resolvePromise) => {
    const headers: Record<string, string | number> = {
      [CONTROL_AUTH_HEADER]: info.token,
      Accept: 'application/json',
    };
    if (payload !== undefined) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(payload);
    }

    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: info.port,
        path,
        method,
        headers,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          const status = res.statusCode ?? 0;
          let parsed: unknown;
          try {
            parsed = raw.trim() ? JSON.parse(raw) : {};
          } catch {
            resolvePromise({
              ok: false,
              code: 'INVALID_RESPONSE',
              error: `后台控制接口返回无效 JSON（HTTP ${status}）`,
            });
            return;
          }

          if (parsed && typeof parsed === 'object' && 'ok' in parsed) {
            resolvePromise(parsed as ControlApiResponse<T>);
            return;
          }

          if (status >= 200 && status < 300) {
            resolvePromise({ ok: true, data: parsed as T });
          } else {
            resolvePromise({
              ok: false,
              code: `HTTP_${status}`,
              error: `控制请求失败（HTTP ${status}）`,
            });
          }
        });
      },
    );

    req.on('timeout', () => {
      req.destroy();
      resolvePromise({
        ok: false,
        code: 'CONTROL_TIMEOUT',
        error: `连接 Mobile Connect 后台服务超时（${Math.round(timeoutMs / 1000)}s）。`,
      });
    });

    req.on('error', (err: NodeJS.ErrnoException) => {
      const code = err.code === 'ECONNREFUSED' ? 'SIDECAR_NOT_RUNNING' : 'CONTROL_CONN_ERROR';
      resolvePromise({
        ok: false,
        code,
        error:
          err.code === 'ECONNREFUSED'
            ? '无法连接 Mobile Connect 后台服务（连接被拒绝），请稍后重试。'
            : `连接 Mobile Connect 后台服务失败：${err.message}`,
      });
    });

    if (payload !== undefined) {
      req.write(payload);
    }
    req.end();
  });
}

export interface BridgeControlClient {
  getStatus(): Promise<ControlApiResponse<BridgeStatus>>;
  start(params?: ControlStartRequest): Promise<ControlApiResponse<BridgeStatus>>;
  stop(params?: ControlStopRequest): Promise<ControlApiResponse<BridgeStatus>>;
  regenerateQr(): Promise<ControlApiResponse<BridgeStatus>>;
  setReadOnly(readOnly: boolean): Promise<ControlApiResponse<BridgeStatus>>;
  setAutoStart(autoStart: boolean): Promise<ControlApiResponse<BridgeStatus>>;
  setDefaultModel(params: ControlSetDefaultModelRequest): Promise<ControlApiResponse<BridgeStatus>>;
  revokeDevice(params: ControlRevokeDeviceRequest): Promise<ControlApiResponse<BridgeStatus>>;
  listDevices(): Promise<ControlApiResponse<DeviceRecord[]>>;
  setUpdateSettings(params: ControlSetUpdateSettingsRequest): Promise<ControlApiResponse<BridgeStatus>>;
  checkPluginUpdate(): Promise<ControlApiResponse<BridgeStatus>>;
  installPluginUpdate(): Promise<ControlApiResponse<BridgeStatus>>;
}

export function createBridgeControlClient(options?: {
  dataDir?: string;
}): BridgeControlClient {
  const getDataDir = () => options?.dataDir ?? resolvePluginDataDir();

  async function invoke<T>(
    method: 'GET' | 'POST',
    route: string,
    body?: unknown,
    timeoutMs: number = DEFAULT_TIMEOUT_MS,
  ): Promise<ControlApiResponse<T>> {
    const handle = readControlBridgeInfo(getDataDir());
    if (!handle.ok) {
      return { ok: false, code: handle.code, error: handle.error };
    }
    return sendControlHttpRequest<T>(handle.info, method, route, body, timeoutMs);
  }

  return {
    getStatus: () => invoke<BridgeStatus>('GET', CONTROL_ROUTES.STATUS),
    start: (params = {}) =>
      invoke<BridgeStatus>('POST', CONTROL_ROUTES.START, params, START_TIMEOUT_MS),
    stop: (params = {}) => invoke<BridgeStatus>('POST', CONTROL_ROUTES.STOP, params),
    regenerateQr: () => invoke<BridgeStatus>('POST', CONTROL_ROUTES.REGENERATE_QR, {}),
    setReadOnly: (readOnly: boolean) =>
      invoke<BridgeStatus>('POST', CONTROL_ROUTES.SET_READ_ONLY, { readOnly }),
    setAutoStart: (autoStart: boolean) =>
      invoke<BridgeStatus>('POST', CONTROL_ROUTES.SET_AUTO_START, { autoStart }),
    setDefaultModel: (params: ControlSetDefaultModelRequest) =>
      invoke<BridgeStatus>('POST', CONTROL_ROUTES.SET_DEFAULT_MODEL, params),
    revokeDevice: (params: ControlRevokeDeviceRequest) =>
      invoke<BridgeStatus>('POST', CONTROL_ROUTES.REVOKE_DEVICE, params),
    listDevices: () => invoke<DeviceRecord[]>('GET', CONTROL_ROUTES.DEVICES),
    setUpdateSettings: (params: ControlSetUpdateSettingsRequest) =>
      invoke<BridgeStatus>('POST', CONTROL_ROUTES.UPDATE_SETTINGS, params),
    checkPluginUpdate: () =>
      invoke<BridgeStatus>('POST', CONTROL_ROUTES.UPDATE_CHECK, {}, UPDATE_CHECK_TIMEOUT_MS),
    installPluginUpdate: () =>
      invoke<BridgeStatus>('POST', CONTROL_ROUTES.UPDATE_INSTALL, {}, UPDATE_INSTALL_TIMEOUT_MS),
  };
}
