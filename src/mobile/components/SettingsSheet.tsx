import { useEffect, useState } from 'react';
import { MODEL_CATALOG } from '../../shared/protocol.js';
import type {
  DefaultProjectMode,
  DeviceRecord,
  ModelOption,
} from '../../shared/types.js';
import {
  getHostDisplayLabel,
  getModelDisplayLabel,
  getModelOption,
  type ThemeMode,
} from '../utils.js';
import type { WsConnectionStatus } from '../ws.js';
import {
  IconAlert,
  IconChevronRight,
  IconClose,
  IconLogout,
} from './Icons.js';

export interface SettingsSheetProps {
  open: boolean;
  device: DeviceRecord;
  readOnly: boolean;
  defaultModel: string;
  defaultProjectMode: DefaultProjectMode;
  themeMode: ThemeMode;
  wsStatus: WsConnectionStatus;
  savingSettings: boolean;
  settingsError: string | null;
  onSetDefaultModel: (modelId: string) => Promise<boolean>;
  onSetDefaultProjectMode: (mode: DefaultProjectMode) => Promise<boolean>;
  onOpenAllModels: () => void;
  onChangeTheme: (mode: ThemeMode) => void;
  onReconnectWs: () => void;
  onLogout: () => Promise<void>;
  onClose: () => void;
}

const CATALOG: readonly ModelOption[] = MODEL_CATALOG;
const TIER_MODELS = CATALOG.filter((m) => m.group === 'tier');

export function SettingsSheet({
  open,
  device,
  readOnly,
  defaultModel,
  defaultProjectMode,
  themeMode,
  wsStatus,
  savingSettings,
  settingsError,
  onSetDefaultModel,
  onSetDefaultProjectMode,
  onOpenAllModels,
  onChangeTheme,
  onReconnectWs,
  onLogout,
  onClose,
}: SettingsSheetProps) {
  const [confirmingUnbind, setConfirmingUnbind] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);

  useEffect(() => {
    if (!open) {
      setConfirmingUnbind(false);
      setLoggingOut(false);
      return;
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !loggingOut) {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, loggingOut, onClose]);

  if (!open) return null;

  const currentModelOption = getModelOption(defaultModel);
  const isNonTierDefault = !currentModelOption || currentModelOption.group !== 'tier';
  const hostLabel = getHostDisplayLabel();
  const isHttps = typeof window !== 'undefined' && window.location?.protocol === 'https:';

  const handleConfirmLogout = async () => {
    if (loggingOut) return;
    setLoggingOut(true);
    try {
      await onLogout();
    } finally {
      setLoggingOut(false);
    }
  };

  return (
    <div
      className="overlay-layer open"
      role="dialog"
      aria-modal="true"
      aria-label="设置与默认模型"
      data-overlay="settings"
    >
      <div
        className="overlay-backdrop"
        onClick={() => {
          if (!loggingOut) onClose();
        }}
      />
      <div className="bottom-sheet">
        <div className="sheet-handle" aria-hidden="true" />
        <div className="sheet-head">
          <div className="sheet-title-col">
            <h2 className="sheet-title">设置与默认模型</h2>
            <span className="sheet-subtitle">偏好与默认模型实时同步至桌面端插件</span>
          </div>
          <button
            type="button"
            className="icon-btn"
            onClick={onClose}
            disabled={loggingOut}
            aria-label="关闭设置"
          >
            <IconClose size={18} />
          </button>
        </div>

        <div className="sheet-body">
          {settingsError && (
            <div className="notice-box notice-danger" role="alert">
              <IconAlert size={15} className="notice-icon" />
              <div className="notice-content">
                <div className="notice-desc">{settingsError}</div>
              </div>
            </div>
          )}

          <div>
            <div className="sheet-section-label">新建对话默认配置</div>
            <div className="settings-card">
              <div className="settings-block">
                <div className="settings-row-head">
                  <span className="settings-label">默认新建模型</span>
                  <button
                    type="button"
                    className="settings-link-btn"
                    onClick={onOpenAllModels}
                  >
                    <span>全部模型 ({CATALOG.length})</span>
                    <IconChevronRight size={13} />
                  </button>
                </div>

                <div className="tier-grid-3" role="radiogroup" aria-label="默认新建模型档位">
                  {TIER_MODELS.map((m) => {
                    const active = defaultModel === m.id;
                    return (
                      <button
                        key={m.id}
                        type="button"
                        role="radio"
                        aria-checked={active}
                        className={`tier-option ${active ? 'active' : ''}`}
                        disabled={readOnly || savingSettings}
                        title={readOnly ? '只读模式下无法修改桌面默认配置' : undefined}
                        onClick={() => void onSetDefaultModel(m.id)}
                      >
                        <span className="tier-option-name">{m.label}</span>
                        {m.badge && <span className="tier-option-sub">{m.badge}</span>}
                      </button>
                    );
                  })}
                </div>

                {isNonTierDefault && (
                  <div className="settings-active-model-badge">
                    <span>当前已指定模型：{getModelDisplayLabel(defaultModel)}</span>
                  </div>
                )}

                <div className="settings-hint">
                  {readOnly
                    ? '当前为只读模式，请在桌面端关闭只读后修改默认配置。'
                    : '同步写入桌面端 settings.json，新建对话自动生效。'}
                </div>
              </div>

              <div className="settings-block">
                <div className="settings-row-head">
                  <span className="settings-label">默认归属项目</span>
                </div>
                <div className="seg-control cols-2" role="radiogroup" aria-label="默认归属项目模式">
                  <button
                    type="button"
                    role="radio"
                    aria-checked={defaultProjectMode === 'remember_last'}
                    className={`seg-btn ${defaultProjectMode === 'remember_last' ? 'active' : ''}`}
                    disabled={readOnly || savingSettings}
                    onClick={() => void onSetDefaultProjectMode('remember_last')}
                  >
                    记住上次项目
                  </button>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={defaultProjectMode === 'none'}
                    className={`seg-btn ${defaultProjectMode === 'none' ? 'active' : ''}`}
                    disabled={readOnly || savingSettings}
                    onClick={() => void onSetDefaultProjectMode('none')}
                  >
                    不归属项目
                  </button>
                </div>
              </div>
            </div>
          </div>

          <div>
            <div className="sheet-section-label">外观主题</div>
            <div className="settings-card">
              <div className="settings-block">
                <div className="seg-control cols-3" role="radiogroup" aria-label="外观主题">
                  <button
                    type="button"
                    role="radio"
                    aria-checked={themeMode === 'auto'}
                    className={`seg-btn ${themeMode === 'auto' ? 'active' : ''}`}
                    onClick={() => onChangeTheme('auto')}
                  >
                    跟随系统
                  </button>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={themeMode === 'light'}
                    className={`seg-btn ${themeMode === 'light' ? 'active' : ''}`}
                    onClick={() => onChangeTheme('light')}
                  >
                    浅色
                  </button>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={themeMode === 'dark'}
                    className={`seg-btn ${themeMode === 'dark' ? 'active' : ''}`}
                    onClick={() => onChangeTheme('dark')}
                  >
                    深色
                  </button>
                </div>
              </div>
            </div>
          </div>

          <div>
            <div className="sheet-section-label">桌面连接与安全</div>
            <div className="settings-card">
              <div className="kv-row">
                <span className="kv-key">桌面节点</span>
                <span className="kv-val mono" title={hostLabel}>
                  {hostLabel}
                </span>
              </div>
              <div className="kv-row">
                <span className="kv-key">当前设备</span>
                <span className="kv-val" title={device.name}>
                  {device.name}
                </span>
              </div>
              <div className="kv-row">
                <span className="kv-key">通道状态</span>
                {wsStatus === 'connected' ? (
                  <span className="status-pill ok">
                    <span className="live-dot-sm is-ok" aria-hidden="true" />
                    <span>{isHttps ? 'HTTPS · 实时同步' : '实时同步'}</span>
                  </span>
                ) : wsStatus === 'connecting' || wsStatus === 'reconnecting' ? (
                  <span className="status-pill warn">
                    <span className="live-dot-sm is-warn" aria-hidden="true" />
                    <span>正在重连…</span>
                  </span>
                ) : (
                  <button
                    type="button"
                    className="status-pill danger status-pill-btn"
                    onClick={onReconnectWs}
                  >
                    <span className="live-dot-sm is-danger" aria-hidden="true" />
                    <span>已断开 · 点击重连</span>
                  </button>
                )}
              </div>
              <div className="kv-row">
                <span className="kv-key">控制权限</span>
                {readOnly ? (
                  <span className="status-pill warn">只读监控模式</span>
                ) : (
                  <span className="status-pill ok">完整读写控制</span>
                )}
              </div>
            </div>
          </div>

          {confirmingUnbind ? (
            <div className="settings-card">
              <div className="settings-block">
                <div className="settings-label danger-text">确认退出并解绑当前设备？</div>
                <div className="settings-hint">
                  解绑后将立即注销本机（{device.name}）的会话凭证，下次需在桌面端重新扫码配对。
                </div>
                <div className="unbind-confirm-actions">
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm btn-grow"
                    disabled={loggingOut}
                    onClick={() => setConfirmingUnbind(false)}
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    className="btn btn-danger btn-sm btn-grow"
                    disabled={loggingOut}
                    onClick={() => void handleConfirmLogout()}
                  >
                    {loggingOut ? '正在解绑…' : '确认解绑'}
                  </button>
                </div>
              </div>
            </div>
          ) : (
            <button
              type="button"
              className="btn-danger-soft"
              onClick={() => setConfirmingUnbind(true)}
            >
              <IconLogout size={16} />
              <span>退出并解绑设备</span>
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
