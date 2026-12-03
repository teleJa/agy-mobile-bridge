import { useEffect, useState, type FormEvent } from 'react';
import type {
  BackendCapabilities,
  ConversationSummary,
  ProjectSummary,
} from '../../shared/types.js';
import { createConversation, getFriendlyErrorMessage } from '../api.js';
import { IconAlert, IconClose, IconSparkles } from './Icons.js';

const MODEL_TIERS = [
  { id: 'flash', label: 'Flash', desc: '均衡推荐' },
  { id: 'flash_lite', label: 'Flash Lite', desc: '极速轻量' },
  { id: 'pro', label: 'Pro', desc: '深度推理' },
] as const;

interface NewConversationSheetProps {
  open: boolean;
  projects: ProjectSummary[];
  defaultProjectId: string;
  capabilities: BackendCapabilities;
  onClose: () => void;
  onCreated: (conversation: ConversationSummary) => void;
}

export function NewConversationSheet({
  open,
  projects,
  defaultProjectId,
  capabilities,
  onClose,
  onCreated,
}: NewConversationSheetProps) {
  const [projectId, setProjectId] = useState(defaultProjectId);
  const [model, setModel] = useState<string>('flash');
  const [title, setTitle] = useState('');
  const [prompt, setPrompt] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setProjectId(defaultProjectId);
      setError(null);
    }
  }, [open, defaultProjectId]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !submitting) {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, submitting, onClose]);

  if (!open) return null;

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const trimmedPrompt = prompt.trim();
    if (!trimmedPrompt || submitting) return;

    setSubmitting(true);
    setError(null);
    try {
      const conv = await createConversation({
        projectId: projectId || undefined,
        title: title.trim() || undefined,
        model: capabilities.selectModelOnCreate ? model : undefined,
        prompt: trimmedPrompt,
      });
      setTitle('');
      setPrompt('');
      onCreated(conv);
    } catch (err) {
      setError(getFriendlyErrorMessage(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="sheet-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="new-conv-title"
      onClick={(e) => {
        if (e.target === e.currentTarget && !submitting) {
          onClose();
        }
      }}
    >
      <div className="sheet-panel">
        <div className="sheet-handle" aria-hidden="true" />
        <div className="sheet-header">
          <div className="sheet-title-wrap">
            <IconSparkles size={18} className="sheet-title-icon" />
            <h2 id="new-conv-title" className="sheet-title">
              新建对话
            </h2>
          </div>
          <button
            type="button"
            className="icon-btn"
            onClick={onClose}
            disabled={submitting}
            aria-label="关闭"
          >
            <IconClose size={18} />
          </button>
        </div>

        <form className="sheet-form" onSubmit={handleSubmit}>
          {error && (
            <div className="notice-box notice-danger" role="alert">
              <IconAlert size={16} className="notice-icon" />
              <div className="notice-content">
                <div className="notice-desc">{error}</div>
              </div>
            </div>
          )}

          <div className="form-field">
            <label htmlFor="new-conv-project" className="form-label">
              关联项目（可选）
            </label>
            <select
              id="new-conv-project"
              className="form-select"
              value={projectId}
              onChange={(e) => setProjectId(e.target.value)}
              disabled={submitting}
            >
              <option value="">不绑定特定项目</option>
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </div>

          {capabilities.selectModelOnCreate && (
            <div className="form-field">
              <span className="form-label">模型档位</span>
              <div className="tier-grid" role="radiogroup" aria-label="模型档位">
                {MODEL_TIERS.map((tier) => {
                  const active = model === tier.id;
                  return (
                    <button
                      key={tier.id}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      className={`tier-btn ${active ? 'active' : ''}`}
                      onClick={() => setModel(tier.id)}
                      disabled={submitting}
                    >
                      <span className="tier-name">{tier.label}</span>
                      <span className="tier-desc">{tier.desc}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          <div className="form-field">
            <label htmlFor="new-conv-heading" className="form-label">
              对话标题（可选）
            </label>
            <input
              id="new-conv-heading"
              type="text"
              className="form-input"
              placeholder="留空由桌面端自动生成"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              disabled={submitting}
              maxLength={120}
            />
          </div>

          <div className="form-field">
            <label htmlFor="new-conv-prompt" className="form-label">
              初始指令
            </label>
            <textarea
              id="new-conv-prompt"
              className="form-textarea"
              placeholder="描述你希望桌面端 Antigravity 执行的任务…"
              rows={4}
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              disabled={submitting}
              required
            />
          </div>

          <div className="sheet-actions">
            <button
              type="button"
              className="btn btn-secondary"
              onClick={onClose}
              disabled={submitting}
            >
              取消
            </button>
            <button
              type="submit"
              className="btn btn-primary btn-grow"
              disabled={submitting || prompt.trim().length === 0}
            >
              {submitting ? '正在创建…' : '创建并进入对话'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
