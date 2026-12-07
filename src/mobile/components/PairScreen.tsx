import { useEffect, useRef, useState } from 'react';
import type { PairExchangeResponse, SessionMeResponse } from '../../shared/types.js';
import {
  classifySessionCheckError,
  getFriendlyErrorMessage,
  getSessionMe,
  pairExchange,
} from '../api.js';
import { clearInitialPairCode } from '../bootstrap.js';
import { inferDeviceName } from '../utils.js';
import { IconAlert, IconLogo, IconQr, IconRefresh, IconSmartphone } from './Icons.js';

export type UnpairedNoticeKind = 'revoked' | 'logged_out' | 'expired' | null;

export interface UnreachableDiagnostic {
  status: number;
  code: string;
  message: string;
}

interface PairScreenProps {
  mode: 'pair' | 'unpaired' | 'unreachable';
  pairCode: string | null;
  pairAttemptKey?: number;
  noticeKind: UnpairedNoticeKind;
  noticeMessage?: string | null;
  unreachableInfo?: UnreachableDiagnostic | null;
  onAuthenticated: (session: PairExchangeResponse | SessionMeResponse, replaceToHome: boolean) => void;
  onRetrySessionCheck: () => void;
  onSwitchToUnpaired?: () => void;
}

export function PairScreen({
  mode,
  pairCode,
  pairAttemptKey = 0,
  noticeKind,
  noticeMessage,
  unreachableInfo,
  onAuthenticated,
  onRetrySessionCheck,
  onSwitchToUnpaired,
}: PairScreenProps) {
  const [status, setStatus] = useState<'exchanging' | 'error' | 'idle'>(
    mode === 'pair' ? 'exchanging' : 'idle',
  );
  const [errorText, setErrorText] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);

  // Guard single-use QR redemption per attempt against React StrictMode double-effects.
  const startedKeyRef = useRef<string | null>(null);

  useEffect(() => {
    if (mode !== 'pair') {
      setStatus('idle');
      return;
    }
    const attemptSig = `${pairAttemptKey}:${pairCode ?? ''}`;
    if (startedKeyRef.current === attemptSig) return;
    startedKeyRef.current = attemptSig;

    let cancelled = false;

    const run = async () => {
      if (!pairCode) {
        // User may have refreshed `/pair` after already pairing; try restoring cookie session first.
        try {
          const existing = await getSessionMe();
          if (!cancelled) {
            onAuthenticated(existing, true);
          }
          return;
        } catch (err) {
          if (!cancelled) {
            const classified = classifySessionCheckError(err);
            setStatus('error');
            setErrorText(
              classified.kind === 'unreachable'
                ? '无法连接到桌面 Antigravity 服务，请确认电脑端已打开 Antigravity 且 Mobile Connect 已启动服务后重试。'
                : '配对链接缺少有效配对码或已失效，请在桌面端点击「重新生成二维码」后重新扫码。',
            );
          }
          return;
        }
      }

      setStatus('exchanging');
      setErrorText(null);
      try {
        const res = await pairExchange({
          code: pairCode,
          deviceName: inferDeviceName(),
        });
        clearInitialPairCode();
        if (!cancelled) {
          onAuthenticated(res, true);
        }
      } catch (err) {
        clearInitialPairCode();
        if (!cancelled) {
          setStatus('error');
          setErrorText(getFriendlyErrorMessage(err));
        }
      }
    };

    void run();
    return () => {
      cancelled = true;
    };
  }, [mode, pairCode, pairAttemptKey, onAuthenticated]);

  const handleRecheck = async () => {
    setChecking(true);
    try {
      await Promise.resolve(onRetrySessionCheck());
    } finally {
      setChecking(false);
    }
  };

  const formatUnreachableTag = (info?: UnreachableDiagnostic | null): string | null => {
    if (!info) return null;
    if (info.code === 'UPSTREAM_UNREACHABLE') {
      return `HTTP ${info.status || 502} · 桥接服务未响应`;
    }
    if (info.status >= 500) {
      return `HTTP ${info.status} · 桌面服务未响应`;
    }
    if (info.code === 'NETWORK_ERROR' || info.status === 0) {
      return '网络不可达 · 请检查 Tailscale';
    }
    return info.code ? `${info.code}` : null;
  };

  const unreachableTag = mode === 'unreachable' ? formatUnreachableTag(unreachableInfo) : null;

  return (
    <div className="app-shell">
      <div className="pair-scroll">
        <div className="pair-card" data-testid={mode === 'unreachable' ? 'unreachable-card' : 'pair-card'}>
          <div className="pair-brand">
            <div className="pair-brand-icon">
              <IconLogo size={32} />
            </div>
            <div>
              <h1 className="pair-title">Antigravity Mobile Connect</h1>
              <p className="pair-subtitle">桌面端 Antigravity 手机直连控制台</p>
            </div>
          </div>

          {mode === 'unreachable' ? (
            <>
              <div className="pair-hero pair-hero-offline" role="alert">
                <div className="pair-offline-badge">
                  <IconAlert size={24} />
                </div>
                <div className="pair-hero-text">
                  <div className="pair-hero-title">无法连接到桌面 Antigravity 服务</div>
                  <div className="pair-hero-desc">
                    请确认电脑端已打开 Antigravity 且左侧 Plugins → Mobile Connect 已启动服务
                  </div>
                  {unreachableTag && (
                    <div className="pair-diag-pill" data-testid="unreachable-diag-pill">
                      {unreachableTag}
                    </div>
                  )}
                </div>
              </div>

              <div className="pair-steps">
                <div className="pair-step-heading">快速排查</div>
                <ol className="pair-step-list">
                  <li>
                    确认电脑端 <strong>Antigravity</strong> 处于运行状态且网络在线。
                  </li>
                  <li>
                    在左侧 <strong>Plugins → Mobile Connect</strong> 中确认服务为<strong>运行中</strong>（建议开启「启动时自动开启服务」）。
                  </li>
                  <li>
                    确认手机与电脑已接入同一 <strong>Tailscale</strong> 网络，随后点击下方重试。
                  </li>
                </ol>
              </div>

              <div className="pair-actions">
                <button
                  type="button"
                  className="btn btn-primary btn-full pair-retry-btn"
                  onClick={handleRecheck}
                  disabled={checking}
                  data-testid="retry-connect-btn"
                >
                  <IconRefresh size={16} />
                  <span>{checking ? '正在重新连接…' : '重试连接'}</span>
                </button>
                {onSwitchToUnpaired && (
                  <button
                    type="button"
                    className="btn pair-link-btn btn-full"
                    onClick={onSwitchToUnpaired}
                    disabled={checking}
                    data-testid="switch-to-rescan-btn"
                  >
                    <IconQr size={15} />
                    <span>重新扫码</span>
                  </button>
                )}
              </div>
            </>
          ) : status === 'exchanging' ? (
            <div className="pair-loading" role="status" aria-live="polite">
              <div className="spinner" />
              <p className="pair-loading-title">正在连接桌面端 Antigravity…</p>
              <p className="pair-loading-sub">正在校验一次性配对码并建立加密会话</p>
            </div>
          ) : status === 'error' ? (
            <>
              <div className="notice-box notice-danger" role="alert">
                <IconAlert size={18} className="notice-icon" />
                <div className="notice-content">
                  <div className="notice-title">扫码配对未完成</div>
                  <div className="notice-desc">{errorText}</div>
                </div>
              </div>

              <div className="pair-steps">
                <div className="pair-step-heading">如何重新连接</div>
                <ol className="pair-step-list">
                  <li>在桌面端 Antigravity 中打开 <strong>Mobile Connect</strong> 面板。</li>
                  <li>点击 <strong>「重新生成二维码」</strong> 获取新的一次性二维码。</li>
                  <li>直接使用手机相机扫描屏幕上的新二维码即可直连。</li>
                </ol>
              </div>

              <div className="pair-actions">
                <button
                  type="button"
                  className="btn btn-secondary btn-full"
                  onClick={handleRecheck}
                  disabled={checking}
                >
                  <IconRefresh size={16} />
                  <span>{checking ? '正在检查会话…' : '我已配对，检查当前会话'}</span>
                </button>
              </div>
            </>
          ) : (
            <>
              {noticeKind === 'revoked' && (
                <div className="notice-box notice-warn" role="alert">
                  <IconAlert size={18} className="notice-icon" />
                  <div className="notice-content">
                    <div className="notice-title">设备连接已被撤销</div>
                    <div className="notice-desc">
                      {noticeMessage || '桌面端已断开此设备的访问权限。如需继续使用，请重新扫码配对。'}
                    </div>
                  </div>
                </div>
              )}

              {noticeKind === 'logged_out' && (
                <div className="notice-box notice-info" role="status">
                  <IconSmartphone size={18} className="notice-icon" />
                  <div className="notice-content">
                    <div className="notice-title">已退出并解绑当前设备</div>
                    <div className="notice-desc">本次登录凭证已安全清除。随时可重新扫码接入。</div>
                  </div>
                </div>
              )}

              {noticeKind === 'expired' && (
                <div className="notice-box notice-warn" role="status" data-testid="expired-notice">
                  <IconAlert size={18} className="notice-icon" />
                  <div className="notice-content">
                    <div className="notice-title">会话已过期或未配对</div>
                    <div className="notice-desc">
                      {noticeMessage || '会话已过期或未配对，请在桌面端打开 Mobile Connect 重新扫码。'}
                    </div>
                  </div>
                </div>
              )}

              <div className="pair-hero">
                <div className="pair-qr-badge">
                  <IconQr size={28} />
                </div>
                <div className="pair-hero-text">
                  <div className="pair-hero-title">尚未配对此设备</div>
                  <div className="pair-hero-desc">
                    通过一次性二维码与桌面端 Antigravity 建立安全直连，实时查看对话、产出物与代码 Diff。
                  </div>
                </div>
              </div>

              <div className="pair-steps">
                <div className="pair-step-heading">三步完成扫码直连</div>
                <ol className="pair-step-list">
                  <li>
                    在桌面端 Antigravity 打开 <strong>Mobile Connect</strong> 面板。
                  </li>
                  <li>
                    确认桥接服务已启动（默认通过 Tailscale 加密隧道），并显示最新二维码。
                  </li>
                  <li>
                    使用手机相机直接扫描二维码打开链接，即可免密自动接入。
                  </li>
                </ol>
              </div>

              <div className="pair-actions">
                <button
                  type="button"
                  className="btn btn-primary btn-full"
                  onClick={handleRecheck}
                  disabled={checking}
                >
                  <IconRefresh size={16} />
                  <span>{checking ? '正在检查连接…' : '重新检查连接状态'}</span>
                </button>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
