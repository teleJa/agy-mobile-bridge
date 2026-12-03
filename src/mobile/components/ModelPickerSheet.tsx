import { useEffect, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { MODEL_CATALOG } from '../../shared/protocol.js';
import type { ModelOption } from '../../shared/types.js';
import { getModelOption } from '../utils.js';
import {
  IconAlert,
  IconCheck,
  IconClose,
  IconInfo,
  IconPlus,
} from './Icons.js';

export interface ModelPickerSheetProps {
  open: boolean;
  defaultModel: string;
  selectedModel: string;
  readOnly: boolean;
  savingDefault: boolean;
  error: string | null;
  onSelectModel: (modelId: string) => void;
  onSetDefaultModel: (modelId: string) => Promise<boolean>;
  onClose: () => void;
}

const CATALOG: readonly ModelOption[] = MODEL_CATALOG;

export function ModelPickerSheet({
  open,
  defaultModel,
  selectedModel,
  readOnly,
  savingDefault,
  error,
  onSelectModel,
  onSetDefaultModel,
  onClose,
}: ModelPickerSheetProps) {
  const [customExpanded, setCustomExpanded] = useState(false);
  const [customId, setCustomId] = useState('');
  const [savingId, setSavingId] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  useEffect(() => {
    if (!open) {
      setCustomExpanded(false);
      setCustomId('');
      setSavingId(null);
    }
  }, [open]);

  if (!open) return null;

  const tierModels = CATALOG.filter((m) => m.group === 'tier');
  const specificModels = CATALOG.filter((m) => m.group === 'specific');

  const customActiveIds: string[] = [];
  if (defaultModel && !getModelOption(defaultModel)) {
    customActiveIds.push(defaultModel);
  }
  if (selectedModel && selectedModel !== defaultModel && !getModelOption(selectedModel)) {
    customActiveIds.push(selectedModel);
  }

  const handleSetDefault = async (modelId: string) => {
    if (readOnly || savingDefault) return;
    setSavingId(modelId);
    try {
      await onSetDefaultModel(modelId);
    } finally {
      setSavingId(null);
    }
  };

  const handleRowKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>, modelId: string) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      onSelectModel(modelId);
    }
  };

  const renderModelRow = (item: {
    id: string;
    label: string;
    badge?: string;
    description: string;
    isTier?: boolean;
  }) => {
    const isSelected = selectedModel === item.id;
    const isDefault = defaultModel === item.id;
    const isThisSaving = savingDefault && savingId === item.id;

    return (
      <div
        key={item.id}
        className={`model-row ${isSelected ? 'is-selected' : ''}`}
        role="button"
        tabIndex={0}
        onClick={() => onSelectModel(item.id)}
        onKeyDown={(e) => handleRowKeyDown(e, item.id)}
        aria-pressed={isSelected}
      >
        <div className="model-row-left">
          <div className="model-row-title-line">
            <span className="model-row-name">{item.label}</span>
            {item.isTier && item.badge && (
              <span className="model-slug">{item.badge}</span>
            )}
          </div>
          <div className="model-row-desc">{item.description}</div>
        </div>

        <div className="model-row-right">
          {isDefault ? (
            <span className="default-pill-badge">
              <span className="default-dot" aria-hidden="true" />
              <span>当前默认</span>
            </span>
          ) : (
            <button
              type="button"
              className="default-pill-btn"
              disabled={readOnly || savingDefault}
              title={
                readOnly
                  ? '只读监控模式下无法修改桌面端默认模型'
                  : `将 ${item.label} 设为全局默认模型`
              }
              onClick={(e) => {
                e.stopPropagation();
                void handleSetDefault(item.id);
              }}
            >
              {isThisSaving ? '保存中…' : '设为默认'}
            </button>
          )}
          <span className="check-circle" aria-hidden="true">
            <IconCheck size={13} strokeWidth={3} />
          </span>
        </div>
      </div>
    );
  };

  const trimmedCustom = customId.trim();

  return (
    <div
      className="overlay-layer open"
      role="dialog"
      aria-modal="true"
      aria-label="选择对话模型"
      data-overlay="model"
    >
      <div className="overlay-backdrop" onClick={onClose} />
      <div className="bottom-sheet">
        <div className="sheet-handle" aria-hidden="true" />
        <div className="sheet-head">
          <div className="sheet-title-col">
            <h2 className="sheet-title">选择对话模型</h2>
            <span className="sheet-subtitle">切换本次新建对话模型，或设为全局默认</span>
          </div>
          <button
            type="button"
            className="icon-btn"
            onClick={onClose}
            aria-label="关闭模型选择"
          >
            <IconClose size={18} />
          </button>
        </div>

        <div className="sheet-body">
          {error && (
            <div className="notice-box notice-danger" role="alert">
              <IconAlert size={15} className="notice-icon" />
              <div className="notice-content">
                <div className="notice-desc">{error}</div>
              </div>
            </div>
          )}

          {customActiveIds.length > 0 && (
            <div>
              <div className="sheet-section-label">当前自定义模型</div>
              <div className="option-list">
                {customActiveIds.map((id) =>
                  renderModelRow({
                    id,
                    label: id,
                    description: '手动指定的自定义桌面模型 ID',
                  }),
                )}
              </div>
            </div>
          )}

          <div>
            <div className="sheet-section-label">推荐档位 · 自动映射桌面版本</div>
            <div className="option-list">
              {tierModels.map((m) =>
                renderModelRow({
                  id: m.id,
                  label: m.label,
                  badge: m.badge,
                  description: m.description,
                  isTier: true,
                }),
              )}
            </div>
          </div>

          <div>
            <div className="sheet-section-label">桌面已启用模型 · 精确指定</div>
            <div className="option-list">
              {specificModels.map((m) =>
                renderModelRow({
                  id: m.id,
                  label: m.label,
                  description: m.description,
                }),
              )}
            </div>
          </div>

          <div className="custom-model-box">
            {!customExpanded ? (
              <button
                type="button"
                className="custom-model-toggle"
                onClick={() => setCustomExpanded(true)}
              >
                <IconPlus size={14} />
                <span>自定义模型 ID</span>
              </button>
            ) : (
              <div className="custom-model-panel">
                <div className="custom-model-head">
                  <span className="settings-label">自定义模型 ID</span>
                  <button
                    type="button"
                    className="settings-link-btn"
                    onClick={() => {
                      setCustomExpanded(false);
                      setCustomId('');
                    }}
                  >
                    收起
                  </button>
                </div>
                <input
                  type="text"
                  className="form-input custom-model-input"
                  placeholder="输入桌面支持的模型 ID，如 claude-sonnet-5-5-high"
                  value={customId}
                  onChange={(e) => setCustomId(e.target.value)}
                  maxLength={120}
                  aria-label="自定义模型 ID"
                />
                <div className="custom-model-actions">
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm btn-grow"
                    disabled={!trimmedCustom}
                    onClick={() => {
                      if (!trimmedCustom) return;
                      onSelectModel(trimmedCustom);
                    }}
                  >
                    仅本次使用
                  </button>
                  <button
                    type="button"
                    className="btn btn-primary btn-sm btn-grow"
                    disabled={!trimmedCustom || readOnly || savingDefault}
                    title={readOnly ? '只读监控模式下无法修改桌面端默认模型' : undefined}
                    onClick={() => {
                      if (!trimmedCustom) return;
                      void handleSetDefault(trimmedCustom).then(() => {
                        setCustomId('');
                        setCustomExpanded(false);
                      });
                    }}
                  >
                    {savingDefault ? '保存中…' : '设为默认'}
                  </button>
                </div>
              </div>
            )}
          </div>

          <div className="sheet-footer-note">
            <IconInfo size={15} />
            <span>
              {readOnly
                ? '当前为只读模式，可预览模型列表；关闭只读后可修改桌面端默认模型。'
                : '默认模型同步保存在桌面插件配置中，每次新建对话自动生效。'}
            </span>
          </div>
        </div>
      </div>
    </div>
  );
}
