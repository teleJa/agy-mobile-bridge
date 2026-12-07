import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { renderSVG } from 'uqr';
import {
  DATA_FILES,
  MOBILE_ROUTES,
  SECURITY,
  SESSION_COOKIE_NAME,
} from '../shared/protocol.js';
import type {
  DeviceRecord,
  PairingQrInfo,
  TransportMode,
} from '../shared/types.js';

const FORBIDDEN_AUDIT_KEYS = new Set([
  'code',
  'pairurl',
  'token',
  'sessiontoken',
  'cookie',
  'csrftoken',
  'tokenhash',
  'tokenhashhex',
  'authorization',
  'secret',
]);

export function ensurePrivateDir(dirPath: string): void {
  mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dirPath, 0o700);
  } catch {
    // Ignore on platforms where chmod is restricted.
  }
}

export function atomicWritePrivateFile(filePath: string, content: string): void {
  ensurePrivateDir(dirname(filePath));
  const tmpPath = `${filePath}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`;
  try {
    writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600 });
    chmodSync(tmpPath, 0o600);
    renameSync(tmpPath, filePath);
    chmodSync(filePath, 0o600);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    throw err;
  }
}

export function sha256Buffer(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export function timingSafeEqualString(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) {
    return false;
  }
  return timingSafeEqual(bufA, bufB);
}

function sanitizeAuditPayload(
  input: Record<string, unknown>,
): Record<string, unknown> {
  const clean: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input)) {
    if (FORBIDDEN_AUDIT_KEYS.has(k.toLowerCase())) {
      continue;
    }
    if (v === undefined) {
      continue;
    }
    if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
      clean[k] = sanitizeAuditPayload(v as Record<string, unknown>);
    } else {
      clean[k] = v;
    }
  }
  return clean;
}

export class AuditLogger {
  private readonly filePath: string;
  private readonly maxBytes: number;
  private readonly now: () => number;

  constructor(
    dataDir: string,
    options: { maxBytes?: number; now?: () => number } = {},
  ) {
    ensurePrivateDir(dataDir);
    this.filePath = join(dataDir, DATA_FILES.AUDIT_LOG);
    this.maxBytes = options.maxBytes ?? SECURITY.AUDIT_MAX_BYTES;
    this.now = options.now ?? (() => Date.now());
  }

  log(event: string, fields: Record<string, unknown> = {}): void {
    try {
      this.rotateIfNeeded();
      const line = JSON.stringify({
        ts: new Date(this.now()).toISOString(),
        event,
        ...sanitizeAuditPayload(fields),
      });
      appendFileSync(this.filePath, `${line}\n`, { encoding: 'utf8', mode: 0o600 });
      try {
        chmodSync(this.filePath, 0o600);
      } catch {
        // ignore
      }
    } catch {
      // Audit logging must not crash request handling.
    }
  }

  private rotateIfNeeded(): void {
    if (!existsSync(this.filePath)) {
      return;
    }
    try {
      const size = statSync(this.filePath).size;
      if (size >= this.maxBytes) {
        const rotated = `${this.filePath}.1`;
        renameSync(this.filePath, rotated);
        try {
          chmodSync(rotated, 0o600);
        } catch {
          // ignore
        }
      }
    } catch {
      // ignore
    }
  }
}

interface PersistedDevice {
  deviceId: string;
  tokenHashHex: string;
  name: string;
  userAgent: string;
  transport: TransportMode;
  pairedAt: string;
  lastSeenAt: string;
  lastIp: string;
  expiresAt: string;
  tailscaleUser?: string;
}

interface PersistedDevicesFile {
  version: 1;
  devices: PersistedDevice[];
}

interface ActivePairingRecord {
  codeHash: Buffer;
  pairUrl: string;
  qrSvg: string;
  createdAtMs: number;
  expiresAtMs: number;
  burned: boolean;
  failedAttempts: number;
}

export interface RedeemPairingInput {
  code: string;
  deviceName?: string;
  userAgent: string;
  ip: string;
  transport: TransportMode;
  tailscaleUser?: string;
}

export type RedeemPairingResult =
  | {
      ok: true;
      sessionToken: string;
      csrfToken: string;
      device: DeviceRecord;
    }
  | {
      ok: false;
      status: number;
      code: string;
      error: string;
    };

export interface AuthenticatedSession {
  device: DeviceRecord;
  csrfToken: string;
  /** Raw cookie token returned strictly in memory for Set-Cookie sliding refresh; NEVER serialize or log. */
  sessionToken: string;
  /** True when sliding renewal extended expiresAt during this authentication. */
  slidingRenewed: boolean;
}

export interface AuthManagerOptions {
  dataDir: string;
  now?: () => number;
  audit?: AuditLogger;
}

function inferDeviceNameFromUserAgent(ua: string): string {
  const lower = ua.toLowerCase();
  if (lower.includes('iphone')) {
    return lower.includes('crios') ? 'iPhone Chrome' : 'iPhone Safari';
  }
  if (lower.includes('ipad')) {
    return 'iPad Safari';
  }
  if (lower.includes('android')) {
    return lower.includes('firefox') ? 'Android Firefox' : 'Android Chrome';
  }
  if (lower.includes('macintosh')) {
    return 'Mac Browser';
  }
  return 'Mobile Device';
}

function sanitizeDeviceName(rawName: string | undefined, userAgent: string): string {
  if (typeof rawName === 'string') {
    const cleaned = rawName.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 64);
    if (cleaned.length > 0) {
      return cleaned;
    }
  }
  return inferDeviceNameFromUserAgent(userAgent);
}

export function parseCookieHeader(
  cookieHeader: string | undefined,
): Record<string, string> {
  const result: Record<string, string> = {};
  if (!cookieHeader) {
    return result;
  }
  for (const part of cookieHeader.split(';')) {
    const eqIdx = part.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = part.slice(0, eqIdx).trim();
    const val = part.slice(eqIdx + 1).trim();
    if (key.length > 0) {
      result[key] = val;
    }
  }
  return result;
}

export function buildSessionCookie(token: string, isHttps: boolean): string {
  const maxAgeSec = Math.floor(SECURITY.SESSION_MAX_TTL_MS / 1000);
  return `${SESSION_COOKIE_NAME}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAgeSec}${isHttps ? '; Secure' : ''}`;
}

export function buildClearSessionCookie(isHttps: boolean): string {
  return `${SESSION_COOKIE_NAME}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${isHttps ? '; Secure' : ''}`;
}

export class AuthManager {
  private readonly devicesPath: string;
  private readonly now: () => number;
  readonly audit: AuditLogger;

  private activePairing: ActivePairingRecord | null = null;
  private readonly pairAttemptsByIp = new Map<string, number[]>();
  private readonly devices = new Map<string, PersistedDevice>();
  private readonly csrfTokens = new Map<string, string>();
  private readonly lastPersistByDevice = new Map<string, number>();
  private readonly lastWsTouchByDevice = new Map<string, number>();

  constructor(options: AuthManagerOptions) {
    ensurePrivateDir(options.dataDir);
    this.devicesPath = join(options.dataDir, DATA_FILES.DEVICES);
    this.now = options.now ?? (() => Date.now());
    this.audit = options.audit ?? new AuditLogger(options.dataDir, { now: this.now });
    this.loadDevices();
  }

  private loadDevices(): void {
    if (!existsSync(this.devicesPath)) {
      return;
    }
    try {
      const raw = readFileSync(this.devicesPath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<PersistedDevicesFile>;
      if (!Array.isArray(parsed.devices)) {
        return;
      }
      const nowMs = this.now();
      let pruned = false;
      for (const dev of parsed.devices) {
        if (
          !dev ||
          typeof dev.deviceId !== 'string' ||
          typeof dev.tokenHashHex !== 'string' ||
          dev.tokenHashHex.length !== 64
        ) {
          pruned = true;
          continue;
        }
        const expiryReason = this.getDeviceExpiryReason(dev, nowMs);
        if (expiryReason) {
          pruned = true;
          this.audit.log('device_expired', {
            deviceId: dev.deviceId,
            deviceName: dev.name,
            reason: expiryReason,
            source: 'load_devices',
            lastSeenAt: dev.lastSeenAt,
            expiresAt: dev.expiresAt,
          });
          continue;
        }
        this.devices.set(dev.deviceId, dev);
      }
      if (pruned) {
        this.saveDevices();
      }
    } catch {
      // Start clean if devices file is corrupted.
      this.devices.clear();
    }
  }

  private saveDevices(): void {
    const payload: PersistedDevicesFile = {
      version: 1,
      devices: Array.from(this.devices.values()),
    };
    atomicWritePrivateFile(this.devicesPath, JSON.stringify(payload, null, 2));
  }

  private getDeviceExpiryReason(
    dev: PersistedDevice,
    nowMs: number,
  ): 'max_ttl' | 'idle_ttl' | null {
    const expiresAtMs = Date.parse(dev.expiresAt);
    const lastSeenMs = Date.parse(dev.lastSeenAt);
    if (!Number.isFinite(expiresAtMs) || nowMs >= expiresAtMs) {
      return 'max_ttl';
    }
    if (!Number.isFinite(lastSeenMs) || nowMs - lastSeenMs >= SECURITY.SESSION_IDLE_TTL_MS) {
      return 'idle_ttl';
    }
    return null;
  }

  private toDeviceRecord(
    dev: PersistedDevice,
    connectedCounts?: Map<string, number>,
  ): DeviceRecord {
    const count = connectedCounts?.get(dev.deviceId) ?? 0;
    return {
      deviceId: dev.deviceId,
      name: dev.name,
      userAgent: dev.userAgent,
      transport: dev.transport,
      pairedAt: dev.pairedAt,
      lastSeenAt: dev.lastSeenAt,
      lastIp: dev.lastIp,
      expiresAt: dev.expiresAt,
      connected: count > 0,
      ...(dev.tailscaleUser ? { tailscaleUser: dev.tailscaleUser } : {}),
    };
  }

  generatePairingQr(origin: string): PairingQrInfo {
    const code = randomBytes(SECURITY.PAIR_CODE_BYTES).toString('base64url');
    const codeHash = sha256Buffer(code);
    const normalizedOrigin = origin.replace(/\/+$/, '');
    const pairUrl = `${normalizedOrigin}${MOBILE_ROUTES.PAIR_PAGE}#c=${code}`;
    const qrSvg = renderSVG(pairUrl, { border: 2, ecc: 'M' });
    const createdAtMs = this.now();
    const expiresAtMs = createdAtMs + SECURITY.PAIR_CODE_TTL_SECONDS * 1000;

    this.activePairing = {
      codeHash,
      pairUrl,
      qrSvg,
      createdAtMs,
      expiresAtMs,
      burned: false,
      failedAttempts: 0,
    };

    this.audit.log('qr_generated', {
      ttlSeconds: SECURITY.PAIR_CODE_TTL_SECONDS,
      expiresAt: new Date(expiresAtMs).toISOString(),
    });

    return this.formatPairingInfo(this.activePairing);
  }

  clearPairingQr(): void {
    this.activePairing = null;
  }

  getCurrentPairingQr(): PairingQrInfo | null {
    if (!this.activePairing) {
      return null;
    }
    return this.formatPairingInfo(this.activePairing);
  }

  private formatPairingInfo(record: ActivePairingRecord): PairingQrInfo {
    const nowMs = this.now();
    const isExpired = nowMs >= record.expiresAtMs;
    return {
      pairUrl: record.pairUrl,
      qrSvg: record.qrSvg,
      createdAt: new Date(record.createdAtMs).toISOString(),
      expiresAt: new Date(record.expiresAtMs).toISOString(),
      ttlSeconds: SECURITY.PAIR_CODE_TTL_SECONDS,
      burned: record.burned || isExpired,
      failedAttempts: record.failedAttempts,
    };
  }

  private checkPairRateLimit(ip: string, nowMs: number): boolean {
    const windowStart = nowMs - SECURITY.PAIR_RATE_LIMIT_WINDOW_MS;
    const prev = this.pairAttemptsByIp.get(ip) ?? [];
    const recent = prev.filter((ts) => ts > windowStart);
    if (recent.length >= SECURITY.PAIR_RATE_LIMIT_MAX_PER_IP) {
      this.pairAttemptsByIp.set(ip, recent);
      return false;
    }
    recent.push(nowMs);
    this.pairAttemptsByIp.set(ip, recent);

    // Opportunistic cleanup to keep map bounded.
    if (this.pairAttemptsByIp.size > 256) {
      for (const [k, timestamps] of this.pairAttemptsByIp.entries()) {
        const kept = timestamps.filter((ts) => ts > windowStart);
        if (kept.length === 0) {
          this.pairAttemptsByIp.delete(k);
        } else {
          this.pairAttemptsByIp.set(k, kept);
        }
      }
    }
    return true;
  }

  redeemPairingCode(input: RedeemPairingInput): RedeemPairingResult {
    const nowMs = this.now();

    if (!this.checkPairRateLimit(input.ip, nowMs)) {
      this.audit.log('pair_rate_limited', { ip: input.ip, transport: input.transport });
      return {
        ok: false,
        status: 429,
        code: 'RATE_LIMITED',
        error: 'Too many pairing attempts. Please wait a minute and try again.',
      };
    }

    const active = this.activePairing;
    if (!active || active.burned || nowMs >= active.expiresAtMs) {
      this.audit.log('pair_failed', {
        reason: !active ? 'no_active_qr' : active.burned ? 'burned' : 'expired',
        ip: input.ip,
        transport: input.transport,
      });
      return {
        ok: false,
        status: 401,
        code: 'PAIR_EXPIRED',
        error: 'QR code has expired or was already used. Regenerate a new QR code on desktop.',
      };
    }

    const candidateCode = typeof input.code === 'string' ? input.code.trim() : '';
    const isValid =
      candidateCode.length > 0 &&
      candidateCode.length <= 256 &&
      timingSafeEqual(sha256Buffer(candidateCode), active.codeHash);

    if (!isValid) {
      active.failedAttempts += 1;
      if (active.failedAttempts >= SECURITY.PAIR_MAX_FAILED_ATTEMPTS) {
        active.burned = true;
        this.audit.log('pair_auto_burned', {
          ip: input.ip,
          transport: input.transport,
          failedAttempts: active.failedAttempts,
        });
        return {
          ok: false,
          status: 401,
          code: 'PAIR_BURNED',
          error: 'QR code was invalidated after too many failed attempts. Regenerate on desktop.',
        };
      }

      this.audit.log('pair_failed', {
        reason: 'invalid_code',
        ip: input.ip,
        transport: input.transport,
        failedAttempts: active.failedAttempts,
      });
      return {
        ok: false,
        status: 401,
        code: 'INVALID_PAIR_CODE',
        error: 'Invalid pairing code.',
      };
    }

    // Atomic single-use burn BEFORE issuing credentials or writing disk.
    active.burned = true;

    const deviceId = `dev_${randomBytes(12).toString('hex')}`;
    const sessionToken = randomBytes(SECURITY.SESSION_TOKEN_BYTES).toString('base64url');
    const csrfToken = randomBytes(SECURITY.CSRF_TOKEN_BYTES).toString('base64url');
    const nowIso = new Date(nowMs).toISOString();
    const expiresIso = new Date(nowMs + SECURITY.SESSION_MAX_TTL_MS).toISOString();

    const persisted: PersistedDevice = {
      deviceId,
      tokenHashHex: sha256Hex(sessionToken),
      name: sanitizeDeviceName(input.deviceName, input.userAgent),
      userAgent: input.userAgent.slice(0, 256),
      transport: input.transport,
      pairedAt: nowIso,
      lastSeenAt: nowIso,
      lastIp: input.ip,
      expiresAt: expiresIso,
      ...(input.tailscaleUser ? { tailscaleUser: input.tailscaleUser } : {}),
    };

    this.devices.set(deviceId, persisted);
    this.csrfTokens.set(deviceId, csrfToken);
    this.lastPersistByDevice.set(deviceId, nowMs);
    this.saveDevices();

    this.audit.log('pair_succeeded', {
      deviceId,
      deviceName: persisted.name,
      ip: input.ip,
      transport: input.transport,
      tailscaleUser: persisted.tailscaleUser,
    });

    return {
      ok: true,
      sessionToken,
      csrfToken,
      device: this.toDeviceRecord(persisted),
    };
  }

  authenticateCookieHeader(
    cookieHeader: string | undefined,
    meta: {
      ip: string;
      transport: TransportMode;
      tailscaleUser?: string;
      connectedCounts?: Map<string, number>;
      /** Force sliding expiresAt renewal (used on GET /api/session/me). */
      forceSlideExpiry?: boolean;
    },
  ): AuthenticatedSession | null {
    const cookies = parseCookieHeader(cookieHeader);
    const rawToken = cookies[SESSION_COOKIE_NAME];
    if (!rawToken || rawToken.length < 16 || rawToken.length > 256) {
      return null;
    }

    const candidateHash = sha256Buffer(rawToken);
    let matched: PersistedDevice | null = null;
    for (const dev of this.devices.values()) {
      const storedHash = Buffer.from(dev.tokenHashHex, 'hex');
      if (storedHash.length === candidateHash.length && timingSafeEqual(candidateHash, storedHash)) {
        matched = dev;
      }
    }

    if (!matched) {
      return null;
    }

    if (matched.transport !== meta.transport) {
      return null;
    }

    const nowMs = this.now();
    const expiryReason = this.getDeviceExpiryReason(matched, nowMs);
    if (expiryReason) {
      this.devices.delete(matched.deviceId);
      this.csrfTokens.delete(matched.deviceId);
      this.lastPersistByDevice.delete(matched.deviceId);
      this.lastWsTouchByDevice.delete(matched.deviceId);
      this.saveDevices();
      this.audit.log('device_expired', {
        deviceId: matched.deviceId,
        deviceName: matched.name,
        reason: expiryReason,
        source: 'authenticate',
        lastSeenAt: matched.lastSeenAt,
        expiresAt: matched.expiresAt,
      });
      return null;
    }

    const prevLastSeenMs = Date.parse(matched.lastSeenAt);
    const prevExpiresAtMs = Date.parse(matched.expiresAt);
    const ipChanged = matched.lastIp !== meta.ip;
    const tsUserChanged = Boolean(meta.tailscaleUser && matched.tailscaleUser !== meta.tailscaleUser);
    matched.lastSeenAt = new Date(nowMs).toISOString();
    matched.lastIp = meta.ip;
    if (meta.tailscaleUser) {
      matched.tailscaleUser = meta.tailscaleUser;
    }

    const isStaleLastSeen =
      !Number.isFinite(prevLastSeenMs) ||
      nowMs - prevLastSeenMs >= SECURITY.SESSION_SLIDING_RENEW_THRESHOLD_MS;
    let slidingRenewed = false;
    let persistForExpiry = false;
    if (meta.forceSlideExpiry || isStaleLastSeen) {
      const nextExpiresAtMs = nowMs + SECURITY.SESSION_MAX_TTL_MS;
      matched.expiresAt = new Date(nextExpiresAtMs).toISOString();
      slidingRenewed = true;
      if (!Number.isFinite(prevExpiresAtMs) || nextExpiresAtMs - prevExpiresAtMs >= 60_000) {
        persistForExpiry = true;
      }
    }

    const lastPersisted = this.lastPersistByDevice.get(matched.deviceId) ?? 0;
    if (ipChanged || tsUserChanged || persistForExpiry || nowMs - lastPersisted >= 60_000) {
      this.lastPersistByDevice.set(matched.deviceId, nowMs);
      this.saveDevices();
    }

    let csrfToken = this.csrfTokens.get(matched.deviceId);
    if (!csrfToken) {
      csrfToken = randomBytes(SECURITY.CSRF_TOKEN_BYTES).toString('base64url');
      this.csrfTokens.set(matched.deviceId, csrfToken);
    }

    return {
      device: this.toDeviceRecord(matched, meta.connectedCounts),
      csrfToken,
      sessionToken: rawToken,
      slidingRenewed,
    };
  }

  /**
   * Throttled activity touch for long-lived WebSocket connections (pong / messages)
   * so active WS clients never idle-expire without HTTP traffic.
   */
  touchDevice(deviceId: string): boolean {
    const dev = this.devices.get(deviceId);
    if (!dev) {
      return false;
    }
    const nowMs = this.now();
    const expiryReason = this.getDeviceExpiryReason(dev, nowMs);
    if (expiryReason) {
      this.devices.delete(deviceId);
      this.csrfTokens.delete(deviceId);
      this.lastPersistByDevice.delete(deviceId);
      this.lastWsTouchByDevice.delete(deviceId);
      this.saveDevices();
      this.audit.log('device_expired', {
        deviceId: dev.deviceId,
        deviceName: dev.name,
        reason: expiryReason,
        source: 'ws_touch',
        lastSeenAt: dev.lastSeenAt,
        expiresAt: dev.expiresAt,
      });
      return false;
    }

    const prevLastSeenMs = Date.parse(dev.lastSeenAt);
    const lastActivityMs = Math.max(
      this.lastWsTouchByDevice.get(deviceId) ?? 0,
      Number.isFinite(prevLastSeenMs) ? prevLastSeenMs : 0,
    );
    if (nowMs - lastActivityMs < SECURITY.WS_TOUCH_THROTTLE_MS) {
      return true;
    }

    dev.lastSeenAt = new Date(nowMs).toISOString();
    if (
      !Number.isFinite(prevLastSeenMs) ||
      nowMs - prevLastSeenMs >= SECURITY.SESSION_SLIDING_RENEW_THRESHOLD_MS
    ) {
      dev.expiresAt = new Date(nowMs + SECURITY.SESSION_MAX_TTL_MS).toISOString();
    }
    this.lastWsTouchByDevice.set(deviceId, nowMs);
    this.lastPersistByDevice.set(deviceId, nowMs);
    this.saveDevices();
    return true;
  }

  verifyCsrfToken(deviceId: string, provided: string | undefined): boolean {
    if (typeof provided !== 'string' || provided.length === 0) {
      return false;
    }
    const expected = this.csrfTokens.get(deviceId);
    if (!expected) {
      return false;
    }
    return timingSafeEqualString(provided, expected);
  }

  listDevices(connectedCounts?: Map<string, number>): DeviceRecord[] {
    const nowMs = this.now();
    let pruned = false;
    for (const [deviceId, dev] of this.devices.entries()) {
      const expiryReason = this.getDeviceExpiryReason(dev, nowMs);
      if (expiryReason) {
        this.devices.delete(deviceId);
        this.csrfTokens.delete(deviceId);
        this.lastPersistByDevice.delete(deviceId);
        this.lastWsTouchByDevice.delete(deviceId);
        pruned = true;
        this.audit.log('device_expired', {
          deviceId: dev.deviceId,
          deviceName: dev.name,
          reason: expiryReason,
          source: 'list_devices',
          lastSeenAt: dev.lastSeenAt,
          expiresAt: dev.expiresAt,
        });
      }
    }
    if (pruned) {
      this.saveDevices();
    }
    return Array.from(this.devices.values())
      .sort((a, b) => Date.parse(b.lastSeenAt) - Date.parse(a.lastSeenAt))
      .map((dev) => this.toDeviceRecord(dev, connectedCounts));
  }

  revokeDevice(deviceId: string, actor = 'desktop'): string[] {
    if (!this.devices.has(deviceId)) {
      return [];
    }
    this.devices.delete(deviceId);
    this.csrfTokens.delete(deviceId);
    this.lastPersistByDevice.delete(deviceId);
    this.lastWsTouchByDevice.delete(deviceId);
    this.saveDevices();
    this.audit.log('device_revoked', { deviceId, actor });
    return [deviceId];
  }

  revokeAll(actor = 'desktop'): string[] {
    const ids = Array.from(this.devices.keys());
    if (ids.length === 0) {
      return [];
    }
    this.devices.clear();
    this.csrfTokens.clear();
    this.lastPersistByDevice.clear();
    this.lastWsTouchByDevice.clear();
    this.saveDevices();
    this.audit.log('devices_revoked_all', { count: ids.length, actor });
    return ids;
  }
}
