import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DATA_FILES,
  DEFAULT_MODEL_ID,
  DEFAULT_PROJECT_MODE,
  PLUGIN_NAME,
  SIDECAR_ID,
  WS_CLOSE_CODES,
} from '../shared/protocol.js';
import type {
  BridgeState,
  BridgeStatus,
  ControlBridgeInfo,
  ControlRevokeDeviceRequest,
  ControlSetDefaultModelRequest,
  ControlSetUpdateSettingsRequest,
  ControlStartRequest,
  ControlStopRequest,
  DefaultProjectMode,
  DeviceRecord,
  MobileSettingsResponse,
  MobileUpdateSettingsRequest,
  TransportInfo,
  TransportMode,
  UpdateChannel,
} from '../shared/types.js';
import { createDesktopSyncBackend } from './backends/desktop-sync.js';
import type { SessionBackend } from './backends/types.js';
import {
  atomicWritePrivateFile,
  AuditLogger,
  AuthManager,
  ensurePrivateDir,
} from './auth.js';
import {
  ControlApiServer,
  probeControlPeer,
  type BridgeControlHandler,
} from './control-api.js';
import { MobileHttpServer } from './http-server.js';
import {
  DEFAULT_AUTO_CHECK_UPDATES,
  DEFAULT_AUTO_INSTALL_UPDATES,
  DEFAULT_AUTO_START,
  DEFAULT_UPDATE_CHANNEL,
  parseSettingsUpdate,
  parseUpdateSettings,
  SettingsValidationError,
  validateDefaultProjectMode,
  validateHttpsPort,
  validateModelId,
  validateUpdateChannel,
  type PersistedSettings,
} from './settings.js';
import {
  PluginUpdateManager,
  type HttpFetcher,
} from './plugin-updater.js';
import {
  detectTailscale,
  isLoopbackTransportAllowed,
  LoopbackTestTransport,
  TailscaleServeTransport,
  type TailscaleDetectResult,
  type TransportProvider,
} from './transport.js';

export const BRIDGE_VERSION = '0.8.4';
const TAILSCALE_DETECT_CACHE_MS = 5_000;
const DEFAULT_AUTO_RETRY_DELAYS_MS = [3_000, 10_000, 30_000, 60_000] as const;
const DEFAULT_STANDBY_POLL_INTERVAL_MS = 5_000;

export function resolveBridgeDataDir(
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (env.AGY_MOBILE_DATA_DIR && env.AGY_MOBILE_DATA_DIR.trim().length > 0) {
    return resolve(env.AGY_MOBILE_DATA_DIR);
  }
  return join(homedir(), '.gemini', 'antigravity', 'plugin_data', PLUGIN_NAME);
}

export interface BridgeControllerOptions {
  dataDir: string;
  backend: SessionBackend;
  lsAddress?: string | null;
  version?: string;
  mobileUiDir?: string;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  heartbeatIntervalMs?: number;
  detectTailscaleFn?: () => Promise<TailscaleDetectResult>;
  createTransportFn?: (mode: TransportMode) => TransportProvider;
  pluginUpdater?: PluginUpdateManager;
  pluginDir?: string;
  pluginUpdateFetcher?: HttpFetcher;
  disableAutoUpdateScheduler?: boolean;
  autoRetryDelaysMs?: readonly number[];
}

export class BridgeController implements BridgeControlHandler {
  readonly version: string;

  private readonly dataDir: string;
  private readonly settingsPath: string;
  private readonly backend: SessionBackend;
  private readonly lsAddress: string | null;
  private readonly mobileUiDir?: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly now: () => number;
  private readonly heartbeatIntervalMs?: number;
  private readonly detectTailscaleFn: () => Promise<TailscaleDetectResult>;
  private readonly createTransportFn: (mode: TransportMode) => TransportProvider;
  private readonly disableAutoUpdateScheduler: boolean;
  private readonly autoRetryDelaysMs: readonly number[];

  readonly audit: AuditLogger;
  readonly auth: AuthManager;
  readonly pluginUpdater: PluginUpdateManager;

  private state: BridgeState = 'stopped';
  private startedAt: string | null = null;
  private readOnly = false;
  private autoStart: boolean = DEFAULT_AUTO_START;
  private manuallyStopped = false;
  private disposed = false;
  private autoRetryTimer: NodeJS.Timeout | null = null;
  private autoRetryAttempt = 0;
  private defaultModel: string = DEFAULT_MODEL_ID;
  private defaultProjectMode: DefaultProjectMode = DEFAULT_PROJECT_MODE;
  private httpsPort: number | undefined = undefined;
  private updateChannel: UpdateChannel = DEFAULT_UPDATE_CHANNEL;
  private autoCheckUpdates: boolean = DEFAULT_AUTO_CHECK_UPDATES;
  private autoInstallUpdates: boolean = DEFAULT_AUTO_INSTALL_UPDATES;
  private lastError: string | null = null;

  private httpServer: MobileHttpServer | null = null;
  private transport: TransportProvider | null = null;
  private transportInfo: TransportInfo | null = null;

  private cachedTailscale: { result: TailscaleDetectResult; atMs: number } | null = null;
  private transitionQueue: Promise<unknown> = Promise.resolve();

  constructor(options: BridgeControllerOptions) {
    this.dataDir = options.dataDir;
    ensurePrivateDir(this.dataDir);
    this.settingsPath = join(this.dataDir, DATA_FILES.SETTINGS);
    this.backend = options.backend;
    this.lsAddress = options.lsAddress ?? process.env.ANTIGRAVITY_LS_ADDRESS ?? null;
    this.version = options.version ?? BRIDGE_VERSION;
    this.mobileUiDir = options.mobileUiDir;
    this.env = options.env ?? process.env;
    this.now = options.now ?? (() => Date.now());
    this.heartbeatIntervalMs = options.heartbeatIntervalMs;
    this.detectTailscaleFn = options.detectTailscaleFn ?? (() => detectTailscale());
    this.createTransportFn =
      options.createTransportFn ??
      ((mode: TransportMode): TransportProvider =>
        mode === 'loopback'
          ? new LoopbackTestTransport(this.env)
          : new TailscaleServeTransport());

    this.disableAutoUpdateScheduler = Boolean(options.disableAutoUpdateScheduler);
    this.autoRetryDelaysMs =
      options.autoRetryDelaysMs && options.autoRetryDelaysMs.length > 0
        ? options.autoRetryDelaysMs
        : DEFAULT_AUTO_RETRY_DELAYS_MS;

    this.audit = new AuditLogger(this.dataDir, { now: this.now });
    this.auth = new AuthManager({
      dataDir: this.dataDir,
      now: this.now,
      audit: this.audit,
    });
    this.loadSettings();
    this.pluginUpdater =
      options.pluginUpdater ??
      new PluginUpdateManager({
        dataDir: this.dataDir,
        currentVersion: this.version,
        channel: this.updateChannel,
        autoCheck: this.autoCheckUpdates,
        autoInstall: this.autoInstallUpdates,
        pluginDir: options.pluginDir,
        env: this.env,
        now: this.now,
        audit: this.audit,
        fetcher: options.pluginUpdateFetcher,
        isIdleFn: () => this.isIdleForAutoUpdate(),
      });
  }

  startPluginUpdateScheduler(): void {
    if (this.disableAutoUpdateScheduler) {
      return;
    }
    this.pluginUpdater.startScheduler();
  }

  private async isIdleForAutoUpdate(): Promise<boolean> {
    if (this.state === 'starting' || this.state === 'stopping') {
      return false;
    }
    if ((this.httpServer?.getActiveWsCount() ?? 0) > 0) {
      return false;
    }
    if (this.httpServer?.hasPendingQueues()) {
      return false;
    }
    if (!this.listDevices().every((d) => !d.connected)) {
      return false;
    }
    try {
      const result = await this.backend.listConversations({ pageSize: 20 });
      for (const conv of result.conversations) {
        const rs = String(conv.runState ?? '').toUpperCase();
        if (
          rs === 'RUN_STATE_RUNNING' ||
          rs === 'RUN_STATE_CANCELLING' ||
          rs === 'RUNNING' ||
          rs === 'CANCELLING'
        ) {
          return false;
        }
      }
      return true;
    } catch {
      return false;
    }
  }

  private loadSettings(): void {
    if (!existsSync(this.settingsPath)) {
      return;
    }
    try {
      const parsed = JSON.parse(readFileSync(this.settingsPath, 'utf8')) as Partial<PersistedSettings>;
      if (typeof parsed.readOnly === 'boolean') {
        this.readOnly = parsed.readOnly;
      }
      if (typeof parsed.autoStart === 'boolean') {
        this.autoStart = parsed.autoStart;
      }
      const validModel = validateModelId(parsed.defaultModel);
      if (validModel) {
        this.defaultModel = validModel;
      }
      const validProjectMode = validateDefaultProjectMode(parsed.defaultProjectMode);
      if (validProjectMode) {
        this.defaultProjectMode = validProjectMode;
      }
      const validHttpsPort = validateHttpsPort(parsed.httpsPort);
      if (validHttpsPort !== null) {
        this.httpsPort = validHttpsPort;
      }
      const validUpdateChannel = validateUpdateChannel(parsed.updateChannel);
      if (validUpdateChannel) {
        this.updateChannel = validUpdateChannel;
      }
      if (typeof parsed.autoCheckUpdates === 'boolean') {
        this.autoCheckUpdates = parsed.autoCheckUpdates;
      }
      if (typeof parsed.autoInstallUpdates === 'boolean') {
        this.autoInstallUpdates = parsed.autoInstallUpdates;
      }
    } catch {
      // Fall back to defaults if corrupted.
    }
  }

  private saveSettings(): void {
    const payload: PersistedSettings = {
      version: 1,
      readOnly: this.readOnly,
      autoStart: this.autoStart,
      defaultModel: this.defaultModel,
      defaultProjectMode: this.defaultProjectMode,
      ...(this.httpsPort !== undefined ? { httpsPort: this.httpsPort } : {}),
      updateChannel: this.updateChannel,
      autoCheckUpdates: this.autoCheckUpdates,
      autoInstallUpdates: this.autoInstallUpdates,
    };
    atomicWritePrivateFile(this.settingsPath, JSON.stringify(payload, null, 2));
  }

  isAutoStartEnabled(): boolean {
    return this.autoStart;
  }

  private clearAutoRetryTimer(): void {
    if (this.autoRetryTimer) {
      clearTimeout(this.autoRetryTimer);
      this.autoRetryTimer = null;
    }
  }

  private canAutoRetry(): boolean {
    return (
      this.autoStart &&
      !this.manuallyStopped &&
      !this.disposed &&
      this.state !== 'running' &&
      this.state !== 'starting'
    );
  }

  private scheduleAutoRetry(reason: 'boot' | 'transport_exit' | 'retry'): void {
    if (!this.canAutoRetry() || this.autoRetryTimer !== null) {
      return;
    }
    const idx = Math.min(this.autoRetryAttempt, this.autoRetryDelaysMs.length - 1);
    const delayMs = Math.max(10, this.autoRetryDelaysMs[idx] ?? 3_000);
    this.autoRetryAttempt += 1;
    const timer = setTimeout(() => {
      this.autoRetryTimer = null;
      void this.runAutoRetryAttempt();
    }, delayMs);
    timer.unref?.();
    this.autoRetryTimer = timer;
    console.error(
      `[${SIDECAR_ID}] scheduled auto-recovery retry #${this.autoRetryAttempt} (${reason}) in ${delayMs}ms`,
    );
  }

  private async runAutoRetryAttempt(): Promise<void> {
    if (!this.canAutoRetry()) {
      return;
    }
    const ts = await this.getTailscaleDetection(true);
    if (!this.canAutoRetry()) {
      return;
    }
    if (!ts.available) {
      this.lastError = `等待 Tailscale 就绪后自动恢复桥接：${ts.error ?? 'Tailscale 未连接'}`;
      this.scheduleAutoRetry('retry');
      return;
    }
    try {
      await this.start({ mode: 'tailscale' });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (this.state === 'error') {
        this.lastError = `自动恢复 Tailscale 桥接失败，将在后台继续重试：${message}`;
      }
      this.scheduleAutoRetry('retry');
    }
  }

  private getBridgeSettingsSnapshot(): MobileSettingsResponse {
    return {
      readOnly: this.readOnly,
      defaultModel: this.defaultModel,
      defaultProjectMode: this.defaultProjectMode,
    };
  }

  private runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.transitionQueue.then(fn, fn);
    this.transitionQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private async getTailscaleDetection(force = false): Promise<TailscaleDetectResult> {
    const nowMs = this.now();
    if (
      !force &&
      this.cachedTailscale &&
      nowMs - this.cachedTailscale.atMs < TAILSCALE_DETECT_CACHE_MS
    ) {
      return this.cachedTailscale.result;
    }
    const result = await this.detectTailscaleFn();
    this.cachedTailscale = { result, atMs: nowMs };
    return result;
  }

  listDevices(): DeviceRecord[] {
    return this.auth.listDevices(this.httpServer?.getConnectedDeviceCounts());
  }

  async getStatus(): Promise<BridgeStatus> {
    const ts = await this.getTailscaleDetection(false);
    return this.buildStatusSnapshot(ts);
  }

  private buildStatusSnapshot(ts: TailscaleDetectResult): BridgeStatus {
    const connectedCounts = this.httpServer?.getConnectedDeviceCounts();
    return {
      state: this.state,
      version: this.version,
      pid: process.pid,
      startedAt: this.startedAt,
      readOnly: this.readOnly,
      autoStart: this.autoStart,
      defaultModel: this.defaultModel,
      defaultProjectMode: this.defaultProjectMode,
      transport: this.transportInfo,
      pairing: this.state === 'running' ? this.auth.getCurrentPairingQr() : null,
      devices: this.auth.listDevices(connectedCounts),
      activeWsCount: this.httpServer?.getActiveWsCount() ?? 0,
      backend: {
        id: this.backend.id,
        name: this.backend.name,
        lsAddress: this.lsAddress,
        capabilities: this.backend.capabilities,
      },
      tailscaleAvailable: ts.available,
      tailscaleDnsName: ts.dnsName,
      tailscaleError: ts.error,
      loopbackAllowed: isLoopbackTransportAllowed(this.env),
      lastError: this.lastError,
      pluginUpdate: this.pluginUpdater.getStatus(),
    };
  }

  async start(params: ControlStartRequest = {}): Promise<BridgeStatus> {
    return this.runSerialized(async () => {
      this.manuallyStopped = false;
      this.clearAutoRetryTimer();

      const requestedMode: TransportMode = params.mode ?? 'tailscale';
      const explicitHttpsPort = params.httpsPort;

      if (requestedMode === 'loopback' && !isLoopbackTransportAllowed(this.env)) {
        throw new Error(
          'Loopback transport is disabled. Set AGY_MOBILE_ALLOW_LOOPBACK=1 strictly for automated local tests.',
        );
      }

      if (
        requestedMode === 'tailscale' &&
        explicitHttpsPort !== undefined &&
        validateHttpsPort(explicitHttpsPort) === null
      ) {
        throw new Error(`Invalid Tailscale HTTPS port: ${String(explicitHttpsPort)}`);
      }

      if (this.state === 'running' && this.transportInfo) {
        const sameMode = this.transportInfo.mode === requestedMode;
        const samePort =
          requestedMode !== 'tailscale' ||
          explicitHttpsPort === undefined ||
          this.transportInfo.httpsPort === explicitHttpsPort;
        if (sameMode && samePort) {
          if (typeof params.readOnly === 'boolean' && params.readOnly !== this.readOnly) {
            this.readOnly = params.readOnly;
            this.saveSettings();
            this.httpServer?.broadcastBridgeSettings(this.getBridgeSettingsSnapshot());
            this.audit.log('read_only_changed', { readOnly: this.readOnly });
          }
          return this.buildStatusSnapshot(await this.getTailscaleDetection(false));
        }
        await this.stopInternal({ revokeAll: false });
      }

      if (typeof params.readOnly === 'boolean' && params.readOnly !== this.readOnly) {
        this.readOnly = params.readOnly;
        this.saveSettings();
      }

      this.state = 'starting';
      this.lastError = null;

      const httpServer = new MobileHttpServer({
        backend: this.backend,
        auth: this.auth,
        getTransport: () => this.transportInfo,
        isReadOnly: () => this.readOnly,
        getDefaultModel: () => this.defaultModel,
        getDefaultProjectMode: () => this.defaultProjectMode,
        onUpdateSettings: (patch, ctx) => this.updateSettingsFromMobile(patch, ctx.deviceId),
        dataDir: this.dataDir,
        mobileUiDir: this.mobileUiDir,
        heartbeatIntervalMs: this.heartbeatIntervalMs,
      });

      const transport = this.createTransportFn(requestedMode);

      try {
        const localPort = await httpServer.listen();
        const info = await transport.start(localPort, {
          ...(requestedMode === 'tailscale'
            ? explicitHttpsPort !== undefined
              ? { httpsPort: explicitHttpsPort }
              : { preferredHttpsPort: this.httpsPort }
            : {}),
          onUnexpectedExit: (reason) => {
            void this.handleUnexpectedTransportExit(transport, reason);
          },
        });

        this.httpServer = httpServer;
        this.transport = transport;
        this.transportInfo = info;
        this.state = 'running';
        this.startedAt = new Date(this.now()).toISOString();
        this.lastError = null;
        this.autoRetryAttempt = 0;

        let settingsChanged = false;
        if (info.mode === 'tailscale') {
          const resolvedPort = validateHttpsPort(info.httpsPort);
          if (resolvedPort !== null && resolvedPort !== this.httpsPort) {
            this.httpsPort = resolvedPort;
            settingsChanged = true;
          }
        }
        if (settingsChanged) {
          this.saveSettings();
        }

        this.auth.generatePairingQr(info.origin);
        this.audit.log('bridge_started', {
          mode: info.mode,
          origin: info.origin,
          httpsPort: info.httpsPort,
          readOnly: this.readOnly,
          autoStart: this.autoStart,
        });

        return this.buildStatusSnapshot(await this.getTailscaleDetection(true));
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        await transport.stop().catch(() => undefined);
        await httpServer.closeAll().catch(() => undefined);
        this.httpServer = null;
        this.transport = null;
        this.transportInfo = null;
        this.startedAt = null;
        this.state = 'error';
        this.lastError = message;
        this.auth.clearPairingQr();
        this.audit.log('bridge_start_failed', {
          mode: requestedMode,
          error: message,
        });
        throw err;
      }
    });
  }

  private async handleUnexpectedTransportExit(
    exitedTransport: TransportProvider,
    reason: string,
  ): Promise<void> {
    await this.runSerialized(async () => {
      if (this.transport !== exitedTransport) {
        return;
      }
      this.audit.log('transport_unexpected_exit', { reason });
      this.auth.clearPairingQr();
      const server = this.httpServer;
      this.httpServer = null;
      this.transport = null;
      this.transportInfo = null;
      this.startedAt = null;
      this.state = 'error';
      this.lastError = reason;
      if (server) {
        await server.closeAll(WS_CLOSE_CODES.BRIDGE_STOPPING, 'Transport disconnected');
      }
      if (
        exitedTransport.mode === 'tailscale' &&
        this.autoStart &&
        !this.manuallyStopped &&
        !this.disposed
      ) {
        this.scheduleAutoRetry('transport_exit');
      }
    });
  }

  async stop(params: ControlStopRequest = {}): Promise<BridgeStatus> {
    return this.runSerialized(async () => {
      // Manual stop is temporary for the current session only; preserve persisted autoStart.
      this.manuallyStopped = true;
      this.clearAutoRetryTimer();
      await this.stopInternal(params);
      return this.buildStatusSnapshot(await this.getTailscaleDetection(false));
    });
  }

  /**
   * Called by the sidecar entrypoint right after ControlApiServer starts.
   * When persisted `autoStart` is enabled, automatically resumes the Tailscale
   * bridge in the background without ever crashing the sidecar if Tailscale is
   * temporarily offline, scheduling backoff retries until recovery.
   */
  async boot(): Promise<boolean> {
    if (!this.autoStart || this.manuallyStopped || this.disposed) {
      return false;
    }
    try {
      await this.start({ mode: 'tailscale' });
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (this.state === 'error') {
        this.lastError = `启动时自动开启 Tailscale 桥接失败，将在后台自动重试（请检查 Tailscale 是否在线）：${message}`;
      }
      console.error(`[${SIDECAR_ID}] auto-start failed (non-fatal): ${message}`);
      this.scheduleAutoRetry('boot');
      return false;
    }
  }

  private async stopInternal(params: ControlStopRequest): Promise<void> {
    const wasRunning = this.state !== 'stopped' || this.httpServer !== null || this.transport !== null;
    this.state = 'stopping';

    if (params.revokeAll) {
      const revokedIds = this.auth.revokeAll('desktop_stop');
      this.httpServer?.disconnectDevices(revokedIds, 'Bridge stopped and sessions revoked');
    }

    this.auth.clearPairingQr();

    const server = this.httpServer;
    const transport = this.transport;
    this.httpServer = null;
    this.transport = null;
    this.transportInfo = null;

    if (server) {
      await server.closeAll(WS_CLOSE_CODES.BRIDGE_STOPPING, 'Bridge stopping').catch(() => undefined);
    }
    if (transport) {
      await transport.stop().catch(() => undefined);
    }

    this.state = 'stopped';
    this.startedAt = null;
    this.lastError = null;

    if (wasRunning) {
      this.audit.log('bridge_stopped', { revokeAll: Boolean(params.revokeAll) });
    }
  }

  async regenerateQr(): Promise<BridgeStatus> {
    return this.runSerialized(async () => {
      if (this.state !== 'running' || !this.transportInfo) {
        throw new Error('Bridge is not running; start the bridge before regenerating QR.');
      }
      this.auth.generatePairingQr(this.transportInfo.origin);
      return this.buildStatusSnapshot(await this.getTailscaleDetection(false));
    });
  }

  async setReadOnly(readOnly: boolean): Promise<BridgeStatus> {
    return this.runSerialized(async () => {
      this.readOnly = readOnly;
      this.saveSettings();
      this.httpServer?.broadcastBridgeSettings(this.getBridgeSettingsSnapshot());
      this.audit.log('read_only_changed', { readOnly });
      return this.buildStatusSnapshot(await this.getTailscaleDetection(false));
    });
  }

  async setAutoStart(autoStart: boolean): Promise<BridgeStatus> {
    return this.runSerialized(async () => {
      this.autoStart = autoStart;
      if (!autoStart) {
        this.clearAutoRetryTimer();
      }
      this.saveSettings();
      this.audit.log('auto_start_changed', { autoStart });
      return this.buildStatusSnapshot(await this.getTailscaleDetection(false));
    });
  }

  async setDefaultModel(params: ControlSetDefaultModelRequest): Promise<BridgeStatus> {
    const parsed = parseSettingsUpdate(params as Record<string, unknown>);
    if (!parsed.ok) {
      throw new SettingsValidationError(parsed.error);
    }
    return this.runSerialized(async () => {
      if (parsed.data.defaultModel !== undefined) {
        this.defaultModel = parsed.data.defaultModel;
      }
      if (parsed.data.defaultProjectMode !== undefined) {
        this.defaultProjectMode = parsed.data.defaultProjectMode;
      }
      this.saveSettings();
      const snapshot = this.getBridgeSettingsSnapshot();
      this.httpServer?.broadcastBridgeSettings(snapshot);
      this.audit.log('bridge_settings_changed', {
        source: 'desktop',
        defaultModel: this.defaultModel,
        defaultProjectMode: this.defaultProjectMode,
      });
      return this.buildStatusSnapshot(await this.getTailscaleDetection(false));
    });
  }

  async updateSettingsFromMobile(
    params: MobileUpdateSettingsRequest,
    deviceId: string,
  ): Promise<MobileSettingsResponse> {
    const parsed = parseSettingsUpdate(params as Record<string, unknown>);
    if (!parsed.ok) {
      throw new SettingsValidationError(parsed.error);
    }
    return this.runSerialized(async () => {
      if (this.readOnly) {
        const err = new Error('Bridge is in read-only mode') as Error & { code: string };
        err.code = 'READ_ONLY';
        throw err;
      }
      if (parsed.data.defaultModel !== undefined) {
        this.defaultModel = parsed.data.defaultModel;
      }
      if (parsed.data.defaultProjectMode !== undefined) {
        this.defaultProjectMode = parsed.data.defaultProjectMode;
      }
      this.saveSettings();
      const snapshot = this.getBridgeSettingsSnapshot();
      this.httpServer?.broadcastBridgeSettings(snapshot);
      this.audit.log('bridge_settings_changed', {
        source: 'mobile',
        deviceId,
        defaultModel: this.defaultModel,
        defaultProjectMode: this.defaultProjectMode,
      });
      return snapshot;
    });
  }

  async revokeDevices(params: ControlRevokeDeviceRequest): Promise<BridgeStatus> {
    return this.runSerialized(async () => {
      const revokedIds = params.all
        ? this.auth.revokeAll('desktop')
        : params.deviceId
          ? this.auth.revokeDevice(params.deviceId, 'desktop')
          : [];
      if (revokedIds.length > 0) {
        this.httpServer?.disconnectDevices(revokedIds, 'Device revoked by desktop user');
      }
      return this.buildStatusSnapshot(await this.getTailscaleDetection(false));
    });
  }

  async setUpdateSettings(params: ControlSetUpdateSettingsRequest): Promise<BridgeStatus> {
    const parsed = parseUpdateSettings(params as Record<string, unknown>);
    if (!parsed.ok) {
      throw new SettingsValidationError(parsed.error);
    }
    return this.runSerialized(async () => {
      if (parsed.data.updateChannel !== undefined) {
        this.updateChannel = parsed.data.updateChannel;
      }
      if (parsed.data.autoCheckUpdates !== undefined) {
        this.autoCheckUpdates = parsed.data.autoCheckUpdates;
      }
      if (parsed.data.autoInstallUpdates !== undefined) {
        this.autoInstallUpdates = parsed.data.autoInstallUpdates;
      }
      this.saveSettings();
      this.pluginUpdater.updateSettings(parsed.data);
      this.audit.log('plugin_update_settings_changed', {
        updateChannel: this.updateChannel,
        autoCheckUpdates: this.autoCheckUpdates,
        autoInstallUpdates: this.autoInstallUpdates,
      });
      return this.buildStatusSnapshot(await this.getTailscaleDetection(false));
    });
  }

  async checkPluginUpdate(): Promise<BridgeStatus> {
    await this.pluginUpdater.check();
    return this.buildStatusSnapshot(await this.getTailscaleDetection(false));
  }

  async installPluginUpdate(): Promise<BridgeStatus> {
    await this.pluginUpdater.install();
    return this.buildStatusSnapshot(await this.getTailscaleDetection(false));
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.clearAutoRetryTimer();
    this.pluginUpdater.dispose();
    // Graceful shutdown (SIGINT/SIGTERM) stops the live transport WITHOUT clearing persisted autoStart.
    await this.runSerialized(async () => {
      await this.stopInternal({ revokeAll: false });
    });
    await this.backend.dispose?.();
  }
}

function isMainModule(): boolean {
  if (process.execArgv.includes('--test') || process.env.NODE_TEST_CONTEXT) {
    return false;
  }
  const argv1 = process.argv[1];
  if (!argv1) {
    return false;
  }
  try {
    const selfPath = realpathSync(fileURLToPath(import.meta.url));
    if (/\.test\.[cm]?[jt]s$/i.test(selfPath)) {
      return false;
    }
    return selfPath === realpathSync(resolve(argv1));
  } catch {
    return false;
  }
}

export interface WaitForPrimarySlotOptions {
  pollIntervalMs?: number;
  shouldStop?: () => boolean;
  probeFn?: (
    dataDir: string,
  ) => Promise<{ alive: true; info: ControlBridgeInfo } | { alive: false }>;
  onStandby?: (info: ControlBridgeInfo) => void;
  signal?: AbortSignal;
}

/**
 * Prevents duplicate sidecars from overwriting `bridge-control.json` or
 * spawning competing Tailscale Serve listeners on fallback ports.
 * Stays alive in passive standby while the primary sidecar is healthy so
 * `restart_policy: "always"` never enters a rapid respawn loop.
 */
export async function waitForPrimarySlot(
  dataDir: string,
  options: WaitForPrimarySlotOptions = {},
): Promise<boolean> {
  const pollIntervalMs = Math.max(10, options.pollIntervalMs ?? DEFAULT_STANDBY_POLL_INTERVAL_MS);
  const shouldStop = options.shouldStop ?? (() => false);
  const probeFn = options.probeFn ?? ((dir: string) => probeControlPeer(dir));
  const signal = options.signal;

  let announcedStandby = false;
  while (!shouldStop() && !signal?.aborted) {
    const peer = await probeFn(dataDir);
    if (shouldStop() || signal?.aborted) {
      return false;
    }
    if (!peer.alive) {
      return true;
    }
    if (!announcedStandby) {
      announcedStandby = true;
      options.onStandby?.(peer.info);
    }
    await new Promise<void>((resolveWait) => {
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolveWait();
      }, pollIntervalMs);
      const onAbort = (): void => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        resolveWait();
      };
      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }
    });
  }
  return false;
}

export async function runBridgeSidecar(): Promise<void> {
  const dataDir = resolveBridgeDataDir();
  ensurePrivateDir(dataDir);

  let shuttingDown = false;
  const standbyAbort = new AbortController();
  let controller: BridgeController | null = null;
  let controlApi: ControlApiServer | null = null;

  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    standbyAbort.abort();
    console.error(`[${SIDECAR_ID}] received ${signal}, shutting down cleanly...`);
    if (controller) {
      try {
        await controller.dispose();
      } catch (err) {
        console.error(`[${SIDECAR_ID}] controller dispose error:`, err);
      }
    }
    if (controlApi) {
      try {
        await controlApi.stop();
      } catch (err) {
        console.error(`[${SIDECAR_ID}] control API stop error:`, err);
      }
    }
    process.exit(0);
  };

  process.on('SIGINT', () => {
    void shutdown('SIGINT');
  });
  process.on('SIGTERM', () => {
    void shutdown('SIGTERM');
  });
  process.on('SIGHUP', () => {
    void shutdown('SIGHUP');
  });

  const acquired = await waitForPrimarySlot(dataDir, {
    shouldStop: () => shuttingDown,
    signal: standbyAbort.signal,
    onStandby: (peer) => {
      console.error(
        `[${SIDECAR_ID}] sidecar detected active primary pid=${peer.pid} (port=${peer.port}); entering passive standby without overwriting bridge-control.json`,
      );
    },
  });
  if (!acquired || shuttingDown) {
    process.exit(0);
  }

  const backend = createDesktopSyncBackend();
  controller = new BridgeController({
    dataDir,
    backend,
    lsAddress: process.env.ANTIGRAVITY_LS_ADDRESS ?? null,
  });

  controlApi = new ControlApiServer({
    dataDir,
    handler: controller,
  });

  const activeControlApi = controlApi;
  process.on('exit', () => {
    activeControlApi.removeControlFileIfOwned();
  });

  const controlInfo = await controlApi.start();
  controller.startPluginUpdateScheduler();
  if (controller.isAutoStartEnabled()) {
    console.error(
      `[${SIDECAR_ID}] sidecar booted with autoStart=true (pid=${controlInfo.pid}, controlPort=${controlInfo.port}, dataDir=${dataDir}); resuming Tailscale bridge in background...`,
    );
    void controller.boot();
  } else {
    console.error(
      `[${SIDECAR_ID}] sidecar booted in STOPPED state (pid=${controlInfo.pid}, controlPort=${controlInfo.port}, dataDir=${dataDir})`,
    );
  }
}

if (isMainModule()) {
  runBridgeSidecar().catch((err) => {
    console.error(`[${SIDECAR_ID}] fatal startup error:`, err);
    process.exit(1);
  });
}
