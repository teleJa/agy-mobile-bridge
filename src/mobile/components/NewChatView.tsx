import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import type {
  BackendCapabilities,
  ConversationSummary,
} from '../../shared/types.js';
import { createConversation, getFriendlyErrorMessage } from '../api.js';
import {
  getHostDisplayLabel,
  getModelShortLabel,
} from '../utils.js';
import type { WsConnectionStatus } from '../ws.js';
import {
  IconAlert,
  IconArrowUp,
  IconChevronDown,
  IconFile,
  IconFolder,
  IconGitBranch,
  IconLock,
  IconLogo,
  IconMenu,
  IconSparkles,
  IconTerminal,
} from './Icons.js';

interface StarterItem {
  id: string;
  title: string;
  desc: string;
  prompt: string;
  tone: 'accent' | 'ok' | 'warn';
  icon: 'file' | 'terminal' | 'git' | 'sparkles';
}

const STARTER_CARDS: readonly StarterItem[] = [
  {
    id: 'recent-changes',
    title: '梳理最近改动',
    desc: '按模块总结近 24 小时提交与关键变更',
    prompt: '梳理当前仓库最近 24 小时的代码改动，并按模块给出简明摘要。',
    tone: 'accent',
    icon: 'file',
  },
  {
    id: 'run-tests',
    title: '运行并排查测试',
    desc: '执行单测并快速定位失败用例根因',
    prompt: '运行当前项目测试套件，定位失败用例的报错根因并给出修复建议。',
    tone: 'ok',
    icon: 'terminal',
  },
  {
    id: 'review-diff',
    title: '审查最新 Diff',
    desc: '检查未提交变更的风险点与边界条件',
    prompt: '审查当前工作区最新的 Git Diff，重点检查边界条件、类型安全与潜在回归。',
    tone: 'warn',
    icon: 'git',
  },
  {
    id: 'refactor-plan',
    title: '制定重构方案',
    desc: '分析架构耦合点并输出分步改造计划',
    prompt: '梳理核心模块依赖关系，给出一份低风险、可渐进落地的重构计划。',
    tone: 'accent',
    icon: 'sparkles',
  },
];

export interface NewChatViewProps {
  wsStatus: WsConnectionStatus;
  readOnly: boolean;
  capabilities: BackendCapabilities;
  defaultModel: string;
  selectedModel: string;
  selectedProjectId: string;
  selectedProjectName: string | null;
  onOpenDrawer: () => void;
  onOpenModelPicker: () => void;
  onOpenProjectPicker: () => void;
  onOpenSettings: () => void;
  onReconnectWs: () => void;
  onCreatedConversation: (
    conversation: ConversationSummary,
    meta: { prompt: string; model: string },
  ) => void;
  onNotify: (message: string) => void;
}

function getWsTone(wsStatus: WsConnectionStatus): 'ok' | 'warn' | 'danger' {
  if (wsStatus === 'connected') return 'ok';
  if (wsStatus === 'connecting' || wsStatus === 'reconnecting') return 'warn';
  return 'danger';
}

function getWsLabel(wsStatus: WsConnectionStatus): string {
  if (wsStatus === 'connected') return '桌面实时连接中';
  if (wsStatus === 'connecting' || wsStatus === 'reconnecting') return '正在重连桌面端';
  return '桌面连接已断开';
}

export function NewChatView({
  wsStatus,
  readOnly,
  capabilities,
  defaultModel,
  selectedModel,
  selectedProjectId,
  selectedProjectName,
  onOpenDrawer,
  onOpenModelPicker,
  onOpenProjectPicker,
  onOpenSettings,
  onReconnectWs,
  onCreatedConversation,
  onNotify,
}: NewChatViewProps) {
  const [prompt, setPrompt] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  const shortModel = getModelShortLabel(selectedModel);
  const isDefaultModel = selectedModel === defaultModel;
  const hostLabel = getHostDisplayLabel();
  const wsTone = getWsTone(wsStatus);
  const wsLabel = getWsLabel(wsStatus);
  const canCreate = !readOnly && capabilities.createConversation;
  const canSend = canCreate && !submitting && prompt.trim().length > 0;

  useEffect(() => {
    const ta = textareaRef.current;
    if (!ta) return;
    ta.style.height = 'auto';
    ta.style.height = `${Math.min(ta.scrollHeight, 120)}px`;
  }, [prompt]);

  const handleStarterClick = (item: StarterItem) => {
    if (readOnly) {
      onNotify('当前为只读监控模式，请在桌面端关闭后发送指令');
      return;
    }
    if (!capabilities.createConversation) {
      onNotify('当前后端暂不支持从手机新建对话');
      return;
    }
    setPrompt(item.prompt);
    setError(null);
    requestAnimationFrame(() => {
      const ta = textareaRef.current;
      if (ta) {
        ta.focus();
        ta.setSelectionRange(item.prompt.length, item.prompt.length);
      }
    });
  };

  const handleSubmit = async () => {
    const trimmed = prompt.trim();
    if (!trimmed || submitting || !canCreate) return;

    setSubmitting(true);
    setError(null);
    try {
      const conv = await createConversation({
        projectId: selectedProjectId || undefined,
        model: capabilities.selectModelOnCreate ? selectedModel : undefined,
        prompt: trimmed,
      });
      setPrompt('');
      onCreatedConversation(conv, { prompt: trimmed, model: selectedModel });
    } catch (err) {
      setError(getFriendlyErrorMessage(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault();
      void handleSubmit();
    }
  };

  return (
    <div className="screen-view" data-view="new-chat">
      <header className="topbar topbar-clean">
        <button
          type="button"
          className="icon-btn"
          onClick={onOpenDrawer}
          aria-label="打开历史对话"
          title="历史对话"
        >
          <IconMenu size={20} />
        </button>

        {capabilities.selectModelOnCreate ? (
          <button
            type="button"
            className={`top-model-pill ${isDefaultModel ? '' : 'is-overridden'}`}
            onClick={onOpenModelPicker}
            aria-label={`选择对话模型，当前为 ${shortModel}${isDefaultModel ? '（默认）' : ''}`}
          >
            <IconSparkles size={14} className="top-sparkle" />
            <span className="top-model-name">{shortModel}</span>
            {isDefaultModel && <span className="top-model-default-tag">· 默认</span>}
            <IconChevronDown size={13} className="top-chevron" />
          </button>
        ) : (
          <div className="top-brand-fallback">Mobile Connect</div>
        )}

        <div className="topbar-right-group">
          {readOnly ? (
            <button
              type="button"
              className="top-readonly-status-btn"
              onClick={onOpenSettings}
              aria-label={`只读模式，${wsLabel}，点击打开设置`}
              title={`只读监控模式 · ${wsLabel}`}
            >
              <span className={`live-dot is-${wsTone}`} aria-hidden="true" />
              <span className="top-readonly-label">只读</span>
            </button>
          ) : (
            <button
              type="button"
              className="live-dot-btn"
              onClick={onOpenSettings}
              aria-label={`${wsLabel}，点击查看连接与设置`}
              title={wsLabel}
            >
              <span className={`live-dot is-${wsTone}`} aria-hidden="true" />
            </button>
          )}
        </div>
      </header>

      <main className="new-chat-canvas">
        <div className="new-chat-canvas-inner">
          <div className="hero-block">
            <div className="hero-emblem" aria-hidden="true">
              <IconLogo size={30} />
            </div>
            <h1 className="hero-title">有什么可以交给桌面 Antigravity?</h1>
            {wsStatus === 'offline' ? (
              <button
                type="button"
                className="hero-host-pill hero-host-pill-action"
                onClick={onReconnectWs}
                aria-label="连接已断开，点击重新连接"
              >
                <span className="live-dot-sm is-danger" aria-hidden="true" />
                <span className="hero-host-text">{hostLabel}</span>
                <span className="hero-host-reconnect">重连</span>
              </button>
            ) : (
              <div className="hero-host-pill">
                <span className={`live-dot-sm is-${wsTone}`} aria-hidden="true" />
                <span className="hero-host-text">{hostLabel}</span>
              </div>
            )}
          </div>

          <div className="starter-grid" role="group" aria-label="快捷指令建议">
            {STARTER_CARDS.map((card) => (
              <button
                key={card.id}
                type="button"
                className="starter-card"
                onClick={() => handleStarterClick(card)}
              >
                <span className="starter-card-head">
                  <span className={`starter-icon tone-${card.tone}`} aria-hidden="true">
                    {card.icon === 'file' ? (
                      <IconFile size={13} />
                    ) : card.icon === 'terminal' ? (
                      <IconTerminal size={13} />
                    ) : card.icon === 'git' ? (
                      <IconGitBranch size={13} />
                    ) : (
                      <IconSparkles size={13} />
                    )}
                  </span>
                  <span className="starter-title">{card.title}</span>
                </span>
                <span className="starter-desc">{card.desc}</span>
              </button>
            ))}
          </div>
        </div>
      </main>

      <footer className="composer-wrap">
        <div className="content-container composer-outer">
          {error && (
            <div className="composer-error" role="alert">
              <IconAlert size={14} />
              <span>{error}</span>
            </div>
          )}

          {readOnly ? (
            <div className="readonly-bar" role="status">
              <IconLock size={15} />
              <span>当前为只读监控模式，请在桌面端关闭后发送指令</span>
            </div>
          ) : !capabilities.createConversation ? (
            <div className="readonly-bar" role="status">
              <IconAlert size={15} />
              <span>当前后端暂不支持从手机发起新对话</span>
            </div>
          ) : (
            <div className="composer-card">
              <textarea
                ref={textareaRef}
                className="composer-textarea"
                rows={2}
                placeholder="发消息给桌面 Antigravity..."
                value={prompt}
                onChange={(e) => setPrompt(e.target.value)}
                onKeyDown={handleKeyDown}
                disabled={submitting}
                aria-label="输入新对话指令"
              />
              <div className="composer-toolbar">
                <div className="composer-pills">
                  <button
                    type="button"
                    className="ctx-pill"
                    onClick={onOpenProjectPicker}
                    disabled={submitting}
                    aria-label={`选择归属项目，当前为 ${selectedProjectName || '未归属项目'}`}
                  >
                    <IconFolder size={13} />
                    <span className="ctx-pill-text">
                      {selectedProjectName || '未归属项目'}
                    </span>
                    <IconChevronDown size={11} />
                  </button>

                  {capabilities.selectModelOnCreate && (
                    <button
                      type="button"
                      className={`ctx-pill ${isDefaultModel ? '' : 'is-overridden'}`}
                      onClick={onOpenModelPicker}
                      disabled={submitting}
                      aria-label={`选择模型，当前为 ${shortModel}${isDefaultModel ? '（默认）' : ''}`}
                    >
                      <IconSparkles size={12} />
                      <span className="ctx-pill-text">{shortModel}</span>
                      {isDefaultModel && (
                        <span
                          className="default-dot"
                          title="当前使用默认模型"
                          aria-hidden="true"
                        />
                      )}
                      <IconChevronDown size={11} />
                    </button>
                  )}
                </div>

                <button
                  type="button"
                  className={`send-circle-btn ${canSend ? 'ready' : ''}`}
                  onClick={() => void handleSubmit()}
                  disabled={!canSend}
                  aria-label={submitting ? '正在创建对话' : '发送并开始新对话'}
                >
                  {submitting ? (
                    <span className="btn-spinner" aria-hidden="true" />
                  ) : (
                    <IconArrowUp size={18} strokeWidth={2.5} />
                  )}
                </button>
              </div>
            </div>
          )}
        </div>
      </footer>
    </div>
  );
}
