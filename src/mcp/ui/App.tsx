import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import type { MouseEvent } from 'react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  DEFAULT_MODEL_ID,
  MCP_TOOLS,
  MODEL_CATALOG,
  PLUGIN_GITHUB_URL,
} from '../../shared/protocol.js';
import type {
  BridgeStatus,
  ControlSetDefaultModelRequest,
  ControlSetUpdateSettingsRequest,
  DeviceRecord,
  PluginUpdateStatus,
  UpdateChannel,
} from '../../shared/types.js';

interface ToolStructuredResponse {
  ok?: boolean;
  status?: BridgeStatus;
  error?: string;
  code?: string;
}

interface MockHandlers {
  getStatus?: () => Promise<ToolStructuredResponse> | ToolStructuredResponse;
  start?: () => Promise<ToolStructuredResponse> | ToolStructuredResponse;
  stop?: () => Promise<ToolStructuredResponse> | ToolStructuredResponse;
  regenerateQr?: () => Promise<ToolStructuredResponse> | ToolStructuredResponse;
  setReadOnly?: (readOnly: boolean) => Promise<ToolStructuredResponse> | ToolStructuredResponse;
  setAutoStart?: (autoStart: boolean) => Promise<ToolStructuredResponse> | ToolStructuredResponse;
  setDefaultModel?: (
    params: ControlSetDefaultModelRequest,
  ) => Promise<ToolStructuredResponse> | ToolStructuredResponse;
  revokeDevice?: (params: {
    deviceId?: string;
    all?: boolean;
  }) => Promise<ToolStructuredResponse> | ToolStructuredResponse;
  setUpdateSettings?: (
    params: ControlSetUpdateSettingsRequest,
  ) => Promise<ToolStructuredResponse> | ToolStructuredResponse;
  checkPluginUpdate?: () => Promise<ToolStructuredResponse> | ToolStructuredResponse;
  installPluginUpdate?: () => Promise<ToolStructuredResponse> | ToolStructuredResponse;
}

declare global {
  interface Window {
    __AGY_MCP_MOCK_STATUS__?: BridgeStatus;
    __AGY_MCP_MOCK_ERROR__?: string;
    __AGY_MCP_MOCK_THEME__?: 'light' | 'dark';
    __AGY_MCP_MOCK_HANDLERS__?: MockHandlers;
  }
}

const POLL_INTERVAL_MS = 2500;

function extractStructured(result: unknown): ToolStructuredResponse | null {
  if (!result || typeof result !== 'object') return null;
  const r = result as { structuredContent?: unknown };
  if (r.structuredContent && typeof r.structuredContent === 'object') {
    return r.structuredContent as ToolStructuredResponse;
  }
  return null;
}

function qrSvgToDataUri(svg: string): string | null {
  const trimmed = svg.trim();
  if (!trimmed.startsWith('<svg')) return null;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(trimmed)}`;
}

function safeHttpsUrl(rawUrl: string | undefined): string | null {
  if (!rawUrl) return null;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:' || parsed.username !== '' || parsed.password !== '') {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

function formatCountdown(expiresAt: string, nowMs: number): {
  label: string;
  remainingSec: number;
  expired: boolean;
} {
  const target = Date.parse(expiresAt);
  if (!Number.isFinite(target)) {
    return { label: '--:--', remainingSec: 0, expired: true };
  }
  const remainingSec = Math.max(0, Math.floor((target - nowMs) / 1000));
  const mm = String(Math.floor(remainingSec / 60)).padStart(2, '0');
  const ss = String(remainingSec % 60).padStart(2, '0');
  return {
    label: `${mm}:${ss}`,
    remainingSec,
    expired: remainingSec <= 0,
  };
}

function formatRelativeTime(iso: string, nowMs: number): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '未知时间';
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (diffSec < 60) return '刚刚';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} 分钟前`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr} 小时前`;
  const diffDay = Math.floor(diffHr / 24);
  return `${diffDay} 天前`;
}

function statusPillMeta(status: BridgeStatus | null, errorMsg: string | null): {
  label: string;
  variant: 'stopped' | 'starting' | 'running' | 'error';
} {
  if (!status) {
    return errorMsg
      ? { label: '异常', variant: 'error' }
      : { label: '连接中…', variant: 'starting' };
  }
  switch (status.state) {
    case 'running':
      return {
        label:
          status.transport?.mode === 'loopback'
            ? '运行中 · Loopback 测试'
            : '运行中 · Tailscale HTTPS',
        variant: 'running',
      };
    case 'starting':
      return { label: '启动中…', variant: 'starting' };
    case 'stopping':
      return { label: '停止中…', variant: 'starting' };
    case 'error':
      return { label: '异常', variant: 'error' };
    default:
      return { label: '未启动', variant: 'stopped' };
  }
}

export function PanelApp() {
  const isMockMode =
    typeof window !== 'undefined' &&
    (window.__AGY_MCP_MOCK_STATUS__ !== undefined ||
      window.__AGY_MCP_MOCK_ERROR__ !== undefined);

  const [status, setStatus] = useState<BridgeStatus | null>(() =>
    isMockMode ? (window.__AGY_MCP_MOCK_STATUS__ ?? null) : null,
  );
  const [errorMsg, setErrorMsg] = useState<string | null>(() =>
    isMockMode ? (window.__AGY_MCP_MOCK_ERROR__ ?? null) : null,
  );
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [copiedUrl, setCopiedUrl] = useState(false);
  const [showReleaseNotes, setShowReleaseNotes] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [hostConnected, setHostConnected] = useState(isMockMode);

  const appRef = useRef<App | null>(null);
  const pollInFlightRef = useRef(false);
  const actionInFlightRef = useRef(false);

  const applyResponse = useCallback((res: ToolStructuredResponse | null) => {
    if (!res) return;
    if (res.ok && res.status) {
      setStatus(res.status);
      setErrorMsg(res.status.lastError ?? null);
    } else if (!res.ok) {
      setErrorMsg(res.error ?? '操作失败，请重试。');
      if (res.status) setStatus(res.status);
    }
  }, []);

  const callTool = useCallback(
    async (
      name: string,
      args: Record<string, unknown> = {},
    ): Promise<ToolStructuredResponse | null> => {
      if (isMockMode) {
        const handlers = window.__AGY_MCP_MOCK_HANDLERS__;
        if (name === MCP_TOOLS.GET_STATUS && handlers?.getStatus) {
          return await handlers.getStatus();
        }
        if (name === MCP_TOOLS.START_BRIDGE) {
          if (handlers?.start) return await handlers.start();
          setStatus((prev) => (prev ? { ...prev, state: 'running' } : prev));
          return null;
        }
        if (name === MCP_TOOLS.STOP_BRIDGE) {
          if (handlers?.stop) return await handlers.stop();
          setStatus((prev) =>
            prev ? { ...prev, state: 'stopped', transport: null, pairing: null } : prev,
          );
          return null;
        }
        if (name === MCP_TOOLS.REGENERATE_QR) {
          if (handlers?.regenerateQr) return await handlers.regenerateQr();
          setStatus((prev) =>
            prev?.pairing
              ? {
                  ...prev,
                  pairing: {
                    ...prev.pairing,
                    createdAt: new Date().toISOString(),
                    expiresAt: new Date(Date.now() + 180_000).toISOString(),
                    burned: false,
                    failedAttempts: 0,
                  },
                }
              : prev,
          );
          return null;
        }
        if (name === MCP_TOOLS.SET_READ_ONLY) {
          const ro = Boolean(args.readOnly);
          if (handlers?.setReadOnly) return await handlers.setReadOnly(ro);
          setStatus((prev) => (prev ? { ...prev, readOnly: ro } : prev));
          return null;
        }
        if (name === MCP_TOOLS.SET_AUTO_START) {
          const enabled = Boolean(args.autoStart);
          if (handlers?.setAutoStart) return await handlers.setAutoStart(enabled);
          setStatus((prev) => (prev ? { ...prev, autoStart: enabled } : prev));
          return null;
        }
        if (name === MCP_TOOLS.SET_DEFAULT_MODEL) {
          const params: ControlSetDefaultModelRequest = {};
          if (typeof args.defaultModel === 'string') {
            params.defaultModel = args.defaultModel;
          }
          if (args.defaultProjectMode === 'remember_last' || args.defaultProjectMode === 'none') {
            params.defaultProjectMode = args.defaultProjectMode;
          }
          if (handlers?.setDefaultModel) return await handlers.setDefaultModel(params);
          setStatus((prev) =>
            prev
              ? {
                  ...prev,
                  ...(params.defaultModel !== undefined
                    ? { defaultModel: params.defaultModel }
                    : {}),
                  ...(params.defaultProjectMode !== undefined
                    ? { defaultProjectMode: params.defaultProjectMode }
                    : {}),
                }
              : prev,
          );
          return null;
        }
        if (name === MCP_TOOLS.REVOKE_DEVICE) {
          const params = {
            deviceId: typeof args.deviceId === 'string' ? args.deviceId : undefined,
            all: Boolean(args.all),
          };
          if (handlers?.revokeDevice) return await handlers.revokeDevice(params);
          setStatus((prev) =>
            prev
              ? {
                  ...prev,
                  devices: params.all
                    ? []
                    : prev.devices.filter((d) => d.deviceId !== params.deviceId),
                }
              : prev,
          );
          return null;
        }
        if (name === MCP_TOOLS.SET_UPDATE_SETTINGS) {
          const params: ControlSetUpdateSettingsRequest = {};
          if (args.updateChannel === 'stable' || args.updateChannel === 'beta') {
            params.updateChannel = args.updateChannel;
          }
          if (typeof args.autoCheckUpdates === 'boolean') {
            params.autoCheckUpdates = args.autoCheckUpdates;
          }
          if (typeof args.autoInstallUpdates === 'boolean') {
            params.autoInstallUpdates = args.autoInstallUpdates;
          }
          if (handlers?.setUpdateSettings) return await handlers.setUpdateSettings(params);
          setStatus((prev) => {
            if (!prev) return prev;
            const currentUpdate: PluginUpdateStatus = prev.pluginUpdate ?? {
              channel: 'stable',
              autoCheck: true,
              autoInstall: false,
              state: 'idle',
              currentVersion: prev.version,
              canInstall: false,
            };
            const channelChanged =
              params.updateChannel !== undefined &&
              params.updateChannel !== currentUpdate.channel;
            return {
              ...prev,
              pluginUpdate: {
                ...currentUpdate,
                ...(params.updateChannel !== undefined
                  ? { channel: params.updateChannel }
                  : {}),
                ...(params.autoCheckUpdates !== undefined
                  ? { autoCheck: params.autoCheckUpdates }
                  : {}),
                ...(params.autoInstallUpdates !== undefined
                  ? { autoInstall: params.autoInstallUpdates }
                  : {}),
                ...(channelChanged
                  ? {
                      state: currentUpdate.state === 'installed' ? 'installed' : 'idle',
                      latestVersion: undefined,
                      releaseUrl: undefined,
                      releaseNotes: undefined,
                      prerelease: undefined,
                      canInstall: false,
                      checkedAt: undefined,
                      lastError: null,
                    }
                  : {}),
              },
            };
          });
          return null;
        }
        if (name === MCP_TOOLS.CHECK_PLUGIN_UPDATE) {
          if (handlers?.checkPluginUpdate) return await handlers.checkPluginUpdate();
          setStatus((prev) => {
            if (!prev) return prev;
            const currentUpdate: PluginUpdateStatus = prev.pluginUpdate ?? {
              channel: 'stable',
              autoCheck: true,
              autoInstall: false,
              state: 'idle',
              currentVersion: prev.version,
              canInstall: false,
            };
            return {
              ...prev,
              pluginUpdate: {
                ...currentUpdate,
                state: 'current',
                checkedAt: new Date().toISOString(),
                lastError: null,
              },
            };
          });
          return null;
        }
        if (name === MCP_TOOLS.INSTALL_PLUGIN_UPDATE) {
          if (handlers?.installPluginUpdate) return await handlers.installPluginUpdate();
          setStatus((prev) => {
            if (!prev) return prev;
            const currentUpdate: PluginUpdateStatus = prev.pluginUpdate ?? {
              channel: 'stable',
              autoCheck: true,
              autoInstall: false,
              state: 'idle',
              currentVersion: prev.version,
              canInstall: false,
            };
            const targetVersion = currentUpdate.latestVersion ?? prev.version;
            return {
              ...prev,
              pluginUpdate: {
                ...currentUpdate,
                state: 'installed',
                installedVersion: targetVersion,
                installedAt: new Date().toISOString(),
                canInstall: false,
                lastError: null,
              },
            };
          });
          return null;
        }
        return status ? { ok: true, status } : null;
      }

      const app = appRef.current;
      if (!app) return null;
      const result = await app.callServerTool({ name, arguments: args });
      return extractStructured(result);
    },
    [isMockMode, status],
  );

  const pollStatus = useCallback(async () => {
    if (isMockMode || !hostConnected) return;
    if (pollInFlightRef.current || actionInFlightRef.current) return;
    pollInFlightRef.current = true;
    try {
      const res = await callTool(MCP_TOOLS.GET_STATUS, {});
      applyResponse(res);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '获取状态失败');
    } finally {
      pollInFlightRef.current = false;
    }
  }, [applyResponse, callTool, hostConnected, isMockMode]);

  // Connect to Antigravity MCP Apps host (or apply mock theme in preview/QA mode)
  useEffect(() => {
    if (isMockMode) {
      if (window.__AGY_MCP_MOCK_THEME__) {
        document.documentElement.dataset.theme = window.__AGY_MCP_MOCK_THEME__;
      }
      return;
    }

    let cancelled = false;
    const app = new App({ name: 'Mobile Connect', version: '0.8.2' }, {});
    appRef.current = app;

    // Register handlers BEFORE connect() per MCP Apps lifecycle rules.
    app.ontoolinput = () => {
      // Initial mount signal; wait for ontoolresult + immediate app-only status fetch.
    };

    app.ontoolresult = (result) => {
      if (cancelled) return;
      const structured = extractStructured(result);
      applyResponse(structured);
      // open_mobile_connect redacts QR secrets from model trajectory; fetch full QR via app-only tool.
      void (async () => {
        if (pollInFlightRef.current) return;
        pollInFlightRef.current = true;
        try {
          const full = await app.callServerTool({
            name: MCP_TOOLS.GET_STATUS,
            arguments: {},
          });
          if (!cancelled) applyResponse(extractStructured(full));
        } catch {
          // Next poll cycle will retry
        } finally {
          pollInFlightRef.current = false;
        }
      })();
    };

    app.onhostcontextchanged = (ctx) => {
      if (ctx.theme) {
        applyDocumentTheme(ctx.theme);
        document.documentElement.dataset.theme = ctx.theme;
      }
      if (ctx.styles?.variables) {
        applyHostStyleVariables(ctx.styles.variables);
      }
    };

    void (async () => {
      try {
        await app.connect();
        if (cancelled) return;
        const ctx = app.getHostContext();
        if (ctx?.theme) {
          applyDocumentTheme(ctx.theme);
          document.documentElement.dataset.theme = ctx.theme;
        }
        if (ctx?.styles?.variables) {
          applyHostStyleVariables(ctx.styles.variables);
        }
        setHostConnected(true);
        // Fetch live status immediately once connected
        if (!pollInFlightRef.current) {
          pollInFlightRef.current = true;
          try {
            const full = await app.callServerTool({
              name: MCP_TOOLS.GET_STATUS,
              arguments: {},
            });
            if (!cancelled) applyResponse(extractStructured(full));
          } finally {
            pollInFlightRef.current = false;
          }
        }
      } catch (err) {
        if (!cancelled) {
          setErrorMsg(
            err instanceof Error
              ? `无法连接 Antigravity 宿主面板：${err.message}`
              : '无法连接 Antigravity 宿主面板',
          );
        }
      }
    })();

    return () => {
      cancelled = true;
      appRef.current = null;
    };
  }, [applyResponse, isMockMode]);

  // Serialized 2.5s status polling (never > 1 poll in flight)
  useEffect(() => {
    if (isMockMode || !hostConnected) return;
    const timer = window.setInterval(() => {
      void pollStatus();
    }, POLL_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [hostConnected, isMockMode, pollStatus]);

  // 1s local clock tick for QR countdown & relative device timestamps
  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);

  const runAction = useCallback(
    async (actionKey: string, toolName: string, args: Record<string, unknown> = {}) => {
      if (actionInFlightRef.current) return;
      actionInFlightRef.current = true;
      setBusyAction(actionKey);
      setErrorMsg(null);
      try {
        const res = await callTool(toolName, args);
        applyResponse(res);
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : '操作失败，请重试。');
      } finally {
        actionInFlightRef.current = false;
        setBusyAction(null);
      }
    },
    [applyResponse, callTool],
  );

  const handleCopyOrigin = useCallback(async () => {
    const origin = status?.transport?.origin;
    if (!origin) return;
    try {
      await navigator.clipboard.writeText(origin);
      setCopiedUrl(true);
      window.setTimeout(() => setCopiedUrl(false), 1800);
    } catch {
      // Clipboard API may be restricted in sandboxed iframe; ignore gracefully
    }
  }, [status?.transport?.origin]);

  const openExternalUrl = useCallback(async (rawUrl: string | undefined) => {
    const url = safeHttpsUrl(rawUrl);
    if (!url) return;
    const app = appRef.current;
    if (app && typeof app.openLink === 'function') {
      try {
        const res = await app.openLink({ url });
        if (!res?.isError) return;
      } catch {
        // Fall back to window.open below
      }
    }
    try {
      window.open(url, '_blank', 'noopener,noreferrer');
    } catch {
      // Ignore blocked popup in strict sandboxed iframe
    }
  }, []);

  const handleExternalLinkClick = useCallback(
    (e: MouseEvent<HTMLAnchorElement>, rawUrl: string | undefined) => {
      const url = safeHttpsUrl(rawUrl);
      if (!url) {
        e.preventDefault();
        return;
      }
      const app = appRef.current;
      if (app && typeof app.openLink === 'function') {
        e.preventDefault();
        void openExternalUrl(url);
      }
    },
    [openExternalUrl],
  );

  const latestUpdateVersion = status?.pluginUpdate?.latestVersion ?? null;
  useEffect(() => {
    setShowReleaseNotes(false);
  }, [latestUpdateVersion]);

  const isRunning = status?.state === 'running';
  const isTransitioning = status?.state === 'starting' || status?.state === 'stopping';
  const pill = statusPillMeta(status, errorMsg);

  const pairing = status?.pairing ?? null;
  const qrDataUri = useMemo(
    () => (pairing?.qrSvg ? qrSvgToDataUri(pairing.qrSvg) : null),
    [pairing?.qrSvg],
  );
  const countdown = pairing ? formatCountdown(pairing.expiresAt, nowMs) : null;
  const qrInvalid = Boolean(pairing && (pairing.burned || countdown?.expired));
  const devices: DeviceRecord[] = status?.devices ?? [];
  const onlineCount = devices.filter((d) => d.connected).length;

  const currentDefaultModel = status?.defaultModel?.trim() || DEFAULT_MODEL_ID;
  const tierModels = useMemo(
    () => MODEL_CATALOG.filter((m) => m.group === 'tier'),
    [],
  );
  const specificModels = useMemo(
    () => MODEL_CATALOG.filter((m) => m.group === 'specific'),
    [],
  );
  const matchedCatalogModel = useMemo(
    () => MODEL_CATALOG.find((m) => m.id === currentDefaultModel) ?? null,
    [currentDefaultModel],
  );
  const isCustomDefaultModel = matchedCatalogModel === null;

  const pluginUpdate = status?.pluginUpdate ?? null;
  const updateChannel: UpdateChannel = pluginUpdate?.channel ?? 'stable';
  const autoCheckUpdates = pluginUpdate?.autoCheck ?? true;
  const autoInstallUpdates = pluginUpdate?.autoInstall ?? false;
  const isCheckingUpdate =
    busyAction === 'check-update' || pluginUpdate?.state === 'checking';
  const isInstallingUpdate =
    busyAction === 'install-update' || pluginUpdate?.state === 'installing';
  const updateControlsDisabled =
    !status || busyAction !== null || isCheckingUpdate || isInstallingUpdate;
  const canInstallAvailable = Boolean(
    pluginUpdate?.state === 'available' &&
      pluginUpdate.canInstall &&
      pluginUpdate.latestVersion,
  );
  const safeReleaseUrl = safeHttpsUrl(pluginUpdate?.releaseUrl);
  const releaseNotesText = pluginUpdate?.releaseNotes?.trim() || '';
  const effectiveStripState = isInstallingUpdate
    ? 'installing'
    : (pluginUpdate?.state ?? 'idle');
  const showUpdateStrip = Boolean(
    pluginUpdate &&
      (effectiveStripState === 'available' ||
        effectiveStripState === 'current' ||
        effectiveStripState === 'installed' ||
        effectiveStripState === 'installing' ||
        effectiveStripState === 'rate_limited' ||
        effectiveStripState === 'error'),
  );

  return (
    <div className="mc-shell">
      {/* Header */}
      <header className="mc-header">
        <div className="mc-brand">
          <svg
            className="mc-logo"
            viewBox="0 0 128 128"
            width="30"
            height="30"
            aria-hidden="true"
          >
            <defs>
              <linearGradient id="mc-h-bg" x1="14" y1="14" x2="114" y2="114" gradientUnits="userSpaceOnUse">
                <stop offset="0%" stopColor="#2563EB" />
                <stop offset="100%" stopColor="#0EA5E9" />
              </linearGradient>
            </defs>
            <rect x="4" y="4" width="120" height="120" rx="28" fill="url(#mc-h-bg)" />
            <rect x="66" y="26" width="36" height="76" rx="9" fill="#FFFFFF" fillOpacity="0.18" stroke="#FFFFFF" strokeWidth="5" />
            <rect x="24" y="30" width="26" height="26" rx="5" fill="none" stroke="#FFFFFF" strokeWidth="5" />
            <rect x="32" y="38" width="10" height="10" rx="2" fill="#FFFFFF" />
            <rect x="24" y="72" width="26" height="26" rx="5" fill="none" stroke="#FFFFFF" strokeWidth="5" />
            <rect x="32" y="80" width="10" height="10" rx="2" fill="#FFFFFF" />
            <path d="M54 64 H66" stroke="#FFFFFF" strokeWidth="5" strokeLinecap="round" />
          </svg>
          <div className="mc-title-group">
            <div className="mc-title-row">
              <h1 className="mc-title">Mobile Connect</h1>
              <span className={`mc-pill mc-pill--${pill.variant}`} data-testid="bridge-status-pill">
                <span className="mc-pill-dot" />
                {pill.label}
              </span>
            </div>
            <p className="mc-subtitle">
              {status?.tailscaleDnsName
                ? `Tailscale · ${status.tailscaleDnsName}`
                : '桌面 Antigravity 私有扫码桥接'}
            </p>
          </div>
        </div>

        <div className="mc-header-actions">
          {isRunning ? (
            <button
              type="button"
              className="mc-btn mc-btn--danger"
              disabled={busyAction !== null || isTransitioning}
              onClick={() => void runAction('stop', MCP_TOOLS.STOP_BRIDGE, {})}
              data-testid="stop-bridge-btn"
            >
              {busyAction === 'stop' ? '正在停止…' : '停止服务'}
            </button>
          ) : (
            <button
              type="button"
              className="mc-btn mc-btn--primary"
              disabled={
                busyAction !== null ||
                isTransitioning ||
                !status ||
                (!status.tailscaleAvailable && !status.loopbackAllowed)
              }
              onClick={() => void runAction('start', MCP_TOOLS.START_BRIDGE, {})}
              data-testid="start-bridge-btn"
            >
              {busyAction === 'start' ? '正在启动…' : '启动连接'}
            </button>
          )}
        </div>
      </header>

      {/* Top-level error banner */}
      {errorMsg && (
        <div className="mc-alert mc-alert--error" role="alert" data-testid="error-banner">
          <span>{errorMsg}</span>
          {!status && (
            <button
              type="button"
              className="mc-btn mc-btn--secondary mc-btn--sm"
              disabled={busyAction !== null}
              onClick={() => void runAction('retry', MCP_TOOLS.GET_STATUS, {})}
            >
              重试
            </button>
          )}
        </div>
      )}

      {/* Main Responsive Grid: single column at 420px aux pane, two columns at >=760px global */}
      <div className="mc-grid">
        {/* Left Column: QR Pairing / Tailscale Launch Card */}
        <div className="mc-col">
          <section className="mc-card" aria-label="扫码配对">
            <div className="mc-card-header">
              <h2 className="mc-card-title">
                {isRunning ? '手机扫码直连' : '连接准备'}
              </h2>
              {isRunning && (
                <button
                  type="button"
                  className="mc-btn mc-btn--secondary mc-btn--sm"
                  disabled={busyAction !== null}
                  onClick={() => void runAction('regen', MCP_TOOLS.REGENERATE_QR, {})}
                  data-testid="regenerate-qr-btn"
                >
                  {busyAction === 'regen' ? '刷新中…' : '刷新二维码'}
                </button>
              )}
            </div>

            {isRunning && status?.transport ? (
              <>
                <div className="mc-qr-stage">
                  <div className="mc-qr-frame" data-testid="qr-frame">
                    {qrDataUri ? (
                      <img
                        src={qrDataUri}
                        alt="Mobile Connect QR Code"
                        className={`mc-qr-img${qrInvalid ? ' mc-qr-img--dimmed' : ''}`}
                      />
                    ) : (
                      <span className="mc-timer">正在生成二维码…</span>
                    )}

                    {qrInvalid && (
                      <div className="mc-qr-overlay">
                        <span className="mc-qr-overlay-title">
                          {pairing?.burned ? '配对码已使用或已熔断' : '二维码已过期'}
                        </span>
                        <button
                          type="button"
                          className="mc-btn mc-btn--primary mc-btn--sm"
                          disabled={busyAction !== null}
                          onClick={() => void runAction('regen', MCP_TOOLS.REGENERATE_QR, {})}
                        >
                          重新生成二维码
                        </button>
                      </div>
                    )}
                  </div>

                  <div className="mc-qr-meta">
                    <span
                      className={`mc-timer${
                        qrInvalid
                          ? ' mc-timer--expired'
                          : (countdown?.remainingSec ?? 999) <= 30
                            ? ' mc-timer--warn'
                            : ''
                      }`}
                      data-testid="qr-countdown"
                    >
                      {qrInvalid
                        ? '已失效（一次性配对码）'
                        : `有效期剩余 ${countdown?.label ?? '--:--'} · 单次有效`}
                    </span>
                  </div>

                  <p className="mc-hint">
                    手机开启 Tailscale 后使用系统相机扫码直连桌面 Antigravity
                  </p>
                </div>

                <div className="mc-url-row" title={status.transport.origin}>
                  <span className="mc-url-text" data-testid="transport-origin">
                    {status.transport.origin}
                  </span>
                  <button
                    type="button"
                    className="mc-btn mc-btn--secondary mc-btn--sm"
                    onClick={() => void handleCopyOrigin()}
                  >
                    {copiedUrl ? '已复制' : '复制地址'}
                  </button>
                </div>
              </>
            ) : (
              <div className="mc-empty-hero">
                <p>
                  桥接服务默认保持关闭，不向任何网络暴露端口。点击启动后将通过本机私有 Tailscale
                  Serve HTTPS 暴露访问入口，并生成 180 秒单次有效配对二维码。
                </p>

                <div className="mc-diag-row">
                  <span className="mc-diag-label">Tailscale 状态</span>
                  <span className="mc-diag-val" data-testid="tailscale-diag">
                    {!status
                      ? '检测中…'
                      : status.tailscaleAvailable
                        ? `就绪 · ${status.tailscaleDnsName ?? 'Tailnet 已连接'}`
                        : '未就绪'}
                  </span>
                </div>

                {status && !status.tailscaleAvailable && (
                  <div className="mc-alert mc-alert--warning">
                    <span>
                      {status.tailscaleError ||
                        '未检测到运行中的 Tailscale 或未开启 HTTPS 证书，请先在 Mac 上启动 Tailscale 并登录 Tailnet。'}
                    </span>
                  </div>
                )}

                {status && (status.tailscaleAvailable || status.loopbackAllowed) && (
                  <button
                    type="button"
                    className="mc-btn mc-btn--primary"
                    disabled={busyAction !== null || isTransitioning}
                    onClick={() => void runAction('start', MCP_TOOLS.START_BRIDGE, {})}
                  >
                    {busyAction === 'start' ? '正在启动 Tailscale Serve…' : '启动并生成二维码'}
                  </button>
                )}
              </div>
            )}
          </section>
        </div>

        {/* Right Column: Controls + Paired Devices */}
        <div className="mc-col">
          {/* Security & Mode Control */}
          <section className="mc-card" aria-label="安全与权限控制">
            <div className="mc-switch-row">
              <div className="mc-switch-text">
                <span className="mc-switch-label">只读监控模式</span>
                <span className="mc-switch-desc">
                  开启后手机端仅可查看对话、实时步骤、产出物与 Git Diff，禁止新建对话或发送指令。
                </span>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={Boolean(status?.readOnly)}
                aria-label="切换只读监控模式"
                className="mc-switch"
                disabled={!status || busyAction !== null}
                onClick={() =>
                  void runAction('readonly', MCP_TOOLS.SET_READ_ONLY, {
                    readOnly: !status?.readOnly,
                  })
                }
                data-testid="readonly-switch"
              >
                <span className="mc-switch-thumb" />
              </button>
            </div>

            <div className="mc-switch-divider" aria-hidden="true" />

            <div className="mc-switch-row">
              <div className="mc-switch-text">
                <span className="mc-switch-label">启动 Antigravity 时自动开启服务</span>
                <span className="mc-switch-desc">
                  打开 Antigravity 时自动开启 Tailscale 桥接并支持断线自愈；手动停止仅本次生效，下次启动仍自动开启。
                </span>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={Boolean(status?.autoStart)}
                aria-label="切换启动 Antigravity 时自动开启服务"
                className="mc-switch"
                disabled={!status || busyAction !== null}
                onClick={() =>
                  void runAction('autostart', MCP_TOOLS.SET_AUTO_START, {
                    autoStart: !status?.autoStart,
                  })
                }
                data-testid="autostart-switch"
              >
                <span className="mc-switch-thumb" />
              </button>
            </div>
          </section>

          {/* Default New Conversation Model */}
          <section className="mc-card" aria-label="默认新建模型">
            <div className="mc-setting-head">
              <label className="mc-switch-label" htmlFor="mc-default-model-select">
                默认新建模型
              </label>
              <span className="mc-model-tag" data-testid="default-model-badge">
                {busyAction === 'default-model'
                  ? '保存中…'
                  : isCustomDefaultModel
                    ? '自定义'
                    : 'badge' in matchedCatalogModel && matchedCatalogModel.badge
                      ? matchedCatalogModel.badge
                      : '已指定'}
              </span>
            </div>
            <div className="mc-select-wrap">
              <select
                id="mc-default-model-select"
                className="mc-select"
                value={currentDefaultModel}
                disabled={!status || busyAction !== null}
                aria-label="选择默认新建模型"
                data-testid="default-model-select"
                onChange={(e) =>
                  void runAction('default-model', MCP_TOOLS.SET_DEFAULT_MODEL, {
                    defaultModel: e.target.value,
                  })
                }
              >
                <optgroup label="推荐档位">
                  {tierModels.map((model) => (
                    <option key={model.id} value={model.id}>
                      {model.label} · {model.badge}
                    </option>
                  ))}
                </optgroup>
                <optgroup label="桌面已启用模型">
                  {specificModels.map((model) => (
                    <option key={model.id} value={model.id}>
                      {model.label}
                    </option>
                  ))}
                </optgroup>
                {isCustomDefaultModel && (
                  <optgroup label="自定义模型">
                    <option value={currentDefaultModel}>
                      自定义 · {currentDefaultModel}
                    </option>
                  </optgroup>
                )}
              </select>
              <svg
                className="mc-select-chevron"
                viewBox="0 0 16 16"
                width="14"
                height="14"
                aria-hidden="true"
              >
                <path
                  d="M4.25 6.25L8 10l3.75-3.75"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.6"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </div>
            <p className="mc-model-desc">
              {matchedCatalogModel
                ? `${matchedCatalogModel.description} · 修改后实时同步至手机端。`
                : '手机端新建对话时默认使用该自定义模型 ID，修改后实时同步。'}
            </p>
          </section>

          {/* Paired Devices */}
          <section className="mc-card" aria-label="已配对设备">
            <div className="mc-card-header">
              <h2 className="mc-card-title">
                已配对设备（{devices.length}
                {onlineCount > 0 ? ` · ${onlineCount} 在线` : ''}）
              </h2>
              {devices.length > 0 && (
                <button
                  type="button"
                  className="mc-btn mc-btn--danger mc-btn--sm"
                  disabled={busyAction !== null}
                  onClick={() =>
                    void runAction('revoke-all', MCP_TOOLS.REVOKE_DEVICE, { all: true })
                  }
                  data-testid="revoke-all-btn"
                >
                  {busyAction === 'revoke-all' ? '吊销中…' : '全部吊销'}
                </button>
              )}
            </div>

            {devices.length === 0 ? (
              <div className="mc-device-empty" data-testid="devices-empty">
                暂无已配对设备，启动服务后使用手机扫码即可直连。
              </div>
            ) : (
              <div className="mc-device-list" data-testid="devices-list">
                {devices.map((device) => {
                  const revokeKey = `revoke:${device.deviceId}`;
                  const identity = [device.tailscaleUser, device.lastIp]
                    .filter(Boolean)
                    .join(' · ');
                  return (
                    <div className="mc-device-item" key={device.deviceId}>
                      <div className="mc-device-info">
                        <div className="mc-device-name-row">
                          <span
                            className={`mc-online-dot${device.connected ? ' mc-online-dot--on' : ''}`}
                            title={device.connected ? '当前在线' : '离线'}
                          />
                          <span className="mc-device-name">{device.name}</span>
                        </div>
                        <span className="mc-device-meta">
                          {identity || device.transport} · 配对于{' '}
                          {formatRelativeTime(device.pairedAt, nowMs)}
                        </span>
                      </div>
                      <button
                        type="button"
                        className="mc-btn mc-btn--danger mc-btn--sm"
                        disabled={busyAction !== null}
                        onClick={() =>
                          void runAction(revokeKey, MCP_TOOLS.REVOKE_DEVICE, {
                            deviceId: device.deviceId,
                          })
                        }
                        data-testid={`revoke-${device.deviceId}`}
                      >
                        {busyAction === revokeKey ? '处理中…' : '吊销'}
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        </div>
      </div>

      {/* About & Auto-Update section */}
      <section
        className="mc-about-section"
        aria-labelledby="mc-about-heading"
        data-testid="about-section"
      >
        <h2 id="mc-about-heading" className="mc-section-heading">
          关于与更新
        </h2>
        <div className="mc-about-card">
          {/* Row 1: Product + Version + Check/Install Action */}
          <div className="mc-about-row mc-about-row--header">
            <div className="mc-about-identity">
              <span className="mc-about-product">Mobile Connect</span>
              <a
                href={PLUGIN_GITHUB_URL}
                target="_blank"
                rel="noopener noreferrer"
                className="mc-icon-link"
                aria-label="在 GitHub 上查看 Mobile Connect 仓库"
                title={PLUGIN_GITHUB_URL}
                onClick={(e) => handleExternalLinkClick(e, PLUGIN_GITHUB_URL)}
                data-testid="about-github-link"
              >
                <svg
                  viewBox="0 0 16 16"
                  width="14"
                  height="14"
                  aria-hidden="true"
                >
                  <path
                    d="M6.5 3.5H4a1.5 1.5 0 0 0-1.5 1.5v7A1.5 1.5 0 0 0 4 13.5h7a1.5 1.5 0 0 0 1.5-1.5V9.5M9.5 2.5h4v4M13.25 2.75L7.5 8.5"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.45"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </svg>
              </a>
              <span className="mc-version-pill" data-testid="about-version-pill">
                v{status?.version ?? '0.8.2'}
              </span>
            </div>

            <div className="mc-about-actions">
              {canInstallAvailable && pluginUpdate?.latestVersion ? (
                <>
                  <button
                    type="button"
                    className="mc-btn-pill mc-btn-pill--primary"
                    disabled={updateControlsDisabled}
                    onClick={() =>
                      void runAction('install-update', MCP_TOOLS.INSTALL_PLUGIN_UPDATE, {})
                    }
                    data-testid="install-update-btn"
                  >
                    {isInstallingUpdate && (
                      <svg
                        className="mc-refresh-icon mc-spin"
                        viewBox="0 0 16 16"
                        width="13.5"
                        height="13.5"
                        aria-hidden="true"
                      >
                        <path
                          d="M13.5 8a5.5 5.5 0 1 1-1.45-3.72M13.5 2.75v2.75h-2.75"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="1.6"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        />
                      </svg>
                    )}
                    <span>
                      {isInstallingUpdate
                        ? '安装中…'
                        : `安装 v${pluginUpdate.latestVersion}`}
                    </span>
                  </button>
                  <button
                    type="button"
                    className="mc-btn-pill mc-btn-pill--secondary mc-btn-pill--compact"
                    disabled={updateControlsDisabled}
                    onClick={() =>
                      void runAction('check-update', MCP_TOOLS.CHECK_PLUGIN_UPDATE, {})
                    }
                    data-testid="check-update-btn"
                  >
                    <svg
                      className={`mc-refresh-icon${isCheckingUpdate ? ' mc-spin' : ''}`}
                      viewBox="0 0 16 16"
                      width="13.5"
                      height="13.5"
                      aria-hidden="true"
                    >
                      <path
                        d="M13.5 8a5.5 5.5 0 1 1-1.45-3.72M13.5 2.75v2.75h-2.75"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.6"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                    </svg>
                    <span>{isCheckingUpdate ? '检查中…' : '检查更新'}</span>
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  className="mc-btn-pill mc-btn-pill--secondary"
                  disabled={updateControlsDisabled}
                  onClick={() =>
                    void runAction('check-update', MCP_TOOLS.CHECK_PLUGIN_UPDATE, {})
                  }
                  data-testid="check-update-btn"
                >
                  <svg
                    className={`mc-refresh-icon${isCheckingUpdate || isInstallingUpdate ? ' mc-spin' : ''}`}
                    viewBox="0 0 16 16"
                    width="13.5"
                    height="13.5"
                    aria-hidden="true"
                  >
                    <path
                      d="M13.5 8a5.5 5.5 0 1 1-1.45-3.72M13.5 2.75v2.75h-2.75"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.6"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  </svg>
                  <span>
                    {isInstallingUpdate
                      ? '安装中…'
                      : isCheckingUpdate
                        ? '检查中…'
                        : '检查更新'}
                  </span>
                </button>
              )}
            </div>
          </div>

          {/* Dynamic Update Status Strip */}
          {showUpdateStrip && pluginUpdate && (
            <div
              className={`mc-update-strip mc-update-strip--${
                effectiveStripState === 'rate_limited' ? 'warning' : effectiveStripState
              }`}
              role={effectiveStripState === 'error' ? 'alert' : 'status'}
              data-testid="update-status-strip"
            >
              {effectiveStripState === 'available' && (
                <>
                  <div className="mc-update-strip-main">
                    <div className="mc-update-strip-summary">
                      <span className="mc-update-strip-text">
                        发现新版本 v{pluginUpdate.latestVersion}
                      </span>
                      {pluginUpdate.prerelease && (
                        <span className="mc-update-beta-tag">Beta</span>
                      )}
                    </div>
                    <div className="mc-update-strip-links">
                      {releaseNotesText && (
                        <button
                          type="button"
                          className="mc-update-notes-toggle"
                          aria-expanded={showReleaseNotes}
                          onClick={() => setShowReleaseNotes((prev) => !prev)}
                          data-testid="release-notes-toggle"
                        >
                          {showReleaseNotes ? '收起更新说明' : '更新说明'}
                        </button>
                      )}
                      {safeReleaseUrl && (
                        <a
                          href={safeReleaseUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="mc-update-link"
                          onClick={(e) => handleExternalLinkClick(e, safeReleaseUrl)}
                          data-testid="release-notes-link"
                        >
                          查看发布说明 ↗
                        </a>
                      )}
                    </div>
                  </div>
                  {!pluginUpdate.canInstall && (
                    <div className="mc-update-strip-note">
                      该版本暂未包含预构建包，请前往 GitHub Release 手动查看
                    </div>
                  )}
                  {releaseNotesText && showReleaseNotes && (
                    <div className="mc-release-notes" data-testid="release-notes-body">
                      {releaseNotesText}
                    </div>
                  )}
                </>
              )}

              {effectiveStripState === 'current' && (
                <div className="mc-update-strip-main">
                  <span className="mc-update-strip-text">
                    已是最新版本
                    {pluginUpdate.checkedAt
                      ? ` · 上次检查 ${formatRelativeTime(pluginUpdate.checkedAt, nowMs)}`
                      : ''}
                  </span>
                </div>
              )}

              {effectiveStripState === 'installed' && (
                <div className="mc-update-strip-main">
                  <span className="mc-update-strip-text">
                    已热更新至 v
                    {pluginUpdate.installedVersion ??
                      pluginUpdate.latestVersion ??
                      status?.version ??
                      '0.8.2'}
                    ，正在等待服务自动重载（若未自动生效可重新打开插件）
                  </span>
                </div>
              )}

              {effectiveStripState === 'installing' && (
                <div className="mc-update-strip-main">
                  <span className="mc-update-strip-text">
                    正在下载更新包并校验 SHA-256，完成后将自动热替换…
                  </span>
                </div>
              )}

              {effectiveStripState === 'rate_limited' && (
                <div className="mc-update-strip-main">
                  <span className="mc-update-strip-text">
                    GitHub API 访问受限，请稍后再试
                  </span>
                </div>
              )}

              {effectiveStripState === 'error' && (
                <div className="mc-update-strip-main">
                  <span className="mc-update-strip-text">
                    {pluginUpdate.lastError || '更新检查失败，请检查网络或代理设置'}
                  </span>
                </div>
              )}
            </div>
          )}

          {/* Row 2: Update Channel */}
          <div className="mc-about-row">
            <div className="mc-about-row-text">
              <label className="mc-about-row-title" htmlFor="mc-update-channel-select">
                更新通道
              </label>
              <span className="mc-about-row-desc">
                Stable 仅接收正式版本；Beta 可提前体验预发布版本。切回 Stable 不会降级。
              </span>
            </div>
            <div className="mc-pill-select-wrap">
              <select
                id="mc-update-channel-select"
                className="mc-pill-select"
                value={updateChannel}
                disabled={updateControlsDisabled}
                aria-label="选择更新通道"
                data-testid="update-channel-select"
                onChange={(e) =>
                  void runAction('update-channel', MCP_TOOLS.SET_UPDATE_SETTINGS, {
                    updateChannel: e.target.value as UpdateChannel,
                  })
                }
              >
                <option value="stable">Stable</option>
                <option value="beta">Beta</option>
              </select>
              <svg
                className="mc-pill-select-chevron"
                viewBox="0 0 16 16"
                width="13"
                height="13"
                aria-hidden="true"
              >
                <path
                  d="M4.25 6.25L8 10l3.75-3.75"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.5"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </div>
          </div>

          {/* Row 3: Automatically check for updates */}
          <div className="mc-about-row">
            <div className="mc-about-row-text">
              <span className="mc-about-row-title">自动检查更新</span>
              <span className="mc-about-row-desc">
                每 12 小时自动检查 GitHub Releases 是否有新版本，启动时也会静默核对缓存。
              </span>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={autoCheckUpdates}
              aria-label="切换自动检查更新"
              className="mc-switch"
              disabled={updateControlsDisabled}
              onClick={() =>
                void runAction('auto-check', MCP_TOOLS.SET_UPDATE_SETTINGS, {
                  autoCheckUpdates: !autoCheckUpdates,
                })
              }
              data-testid="auto-check-switch"
            >
              <span className="mc-switch-thumb" />
            </button>
          </div>

          {/* Row 4: Auto-install updates when idle */}
          <div className="mc-about-row">
            <div className="mc-about-row-text">
              <span className="mc-about-row-title">空闲时自动安装更新</span>
              <span className="mc-about-row-desc">
                默认关闭。仅在无手机活跃连接且所有对话空闲时，自动校验 SHA-256
                并热安装同大版本更新，无需重启客户端。
              </span>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={autoInstallUpdates}
              aria-label="切换空闲时自动安装更新"
              className="mc-switch"
              disabled={updateControlsDisabled}
              onClick={() =>
                void runAction('auto-install', MCP_TOOLS.SET_UPDATE_SETTINGS, {
                  autoInstallUpdates: !autoInstallUpdates,
                })
              }
              data-testid="auto-install-switch"
            >
              <span className="mc-switch-thumb" />
            </button>
          </div>
        </div>
      </section>

      {/* Concise capability footnote */}
      <footer className="mc-footer">
        <span>Desktop Sync · 支持对话列表、步骤同步、产出物与只读 Git Diff</span>
        <span>v{status?.version ?? '0.8.2'}</span>
      </footer>
    </div>
  );
}
