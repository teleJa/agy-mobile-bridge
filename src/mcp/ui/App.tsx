import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  DEFAULT_MODEL_ID,
  MCP_TOOLS,
  MODEL_CATALOG,
} from '../../shared/protocol.js';
import type {
  BridgeStatus,
  ControlSetDefaultModelRequest,
  DeviceRecord,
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
    const app = new App({ name: 'Mobile Connect', version: '0.4.1' }, {});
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
                  重启 Antigravity 后自动恢复 Tailscale 桥接，手机端可直接重连（手动停止服务将关闭此项）。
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

      {/* Concise capability footnote */}
      <footer className="mc-footer">
        <span>Desktop Sync · 支持对话列表、步骤同步、产出物与只读 Git Diff</span>
        <span>v{status?.version ?? '0.4.1'}</span>
      </footer>
    </div>
  );
}
