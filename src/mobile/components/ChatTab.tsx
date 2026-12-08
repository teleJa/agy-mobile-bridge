import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from 'react';
import type {
  BackendCapabilities,
  ConversationRunState,
  TranscriptEntry,
  TranscriptImage,
} from '../../shared/types.js';
import { getFriendlyErrorMessage, sendMessage } from '../api.js';
import {
  formatClockTime,
  formatCompactNumber,
  getModelShortLabel,
  safeJsonPretty,
} from '../utils.js';
import {
  IconAlert,
  IconArrowDown,
  IconArrowUp,
  IconChevronRight,
  IconImage,
  IconLock,
  IconLogo,
  IconSmartphone,
  IconSparkles,
  IconTerminal,
} from './Icons.js';
import { ImageLightbox, type LightboxImage } from './ImageLightbox.js';
import {
  extractImageLabel,
  MarkdownView,
  resolveImageSrc,
} from './MarkdownView.js';

export interface OptimisticPromptHint {
  conversationId: string;
  prompt: string;
  model?: string;
  createdAt: string;
}

interface ChatTabProps {
  conversationId: string;
  entries: TranscriptEntry[];
  runState: ConversationRunState;
  projectName?: string;
  defaultModel: string;
  optimisticPrompt?: OptimisticPromptHint | null;
  loading: boolean;
  loadingOlder: boolean;
  hasMore: boolean;
  error: string | null;
  readOnly: boolean;
  capabilities: BackendCapabilities;
  onLoadOlder: () => void;
  onRetryLoad: () => void;
  onMessageSent: () => void;
}

function formatUsageFooter(entry: TranscriptEntry): string | null {
  const parts: string[] = [];
  if (entry.model) {
    parts.push(getModelShortLabel(entry.model));
  }
  if (entry.usage) {
    const tokens: string[] = [];
    if (entry.usage.inputTokens) {
      tokens.push(`入 ${formatCompactNumber(entry.usage.inputTokens)}`);
    }
    if (entry.usage.outputTokens) {
      tokens.push(`出 ${formatCompactNumber(entry.usage.outputTokens)}`);
    }
    if (entry.usage.thinkingTokens) {
      tokens.push(`思 ${formatCompactNumber(entry.usage.thinkingTokens)}`);
    }
    if (tokens.length > 0) {
      parts.push(tokens.join(' · '));
    }
  }
  return parts.length > 0 ? parts.join(' · ') : null;
}

function UserImageThumb({
  image,
  conversationId,
  onOpenImage,
}: {
  image: TranscriptImage;
  conversationId: string;
  onOpenImage: (image: LightboxImage) => void;
}) {
  const resolvedSrc = useMemo(
    () => resolveImageSrc(image.src, conversationId),
    [image.src, conversationId],
  );
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setFailed(false);
  }, [resolvedSrc]);

  const label = extractImageLabel(image.src, image.alt);

  if (!resolvedSrc || failed) {
    return (
      <span className="user-image-fallback" role="img" aria-label={`${label}，图片暂不可用`}>
        <IconImage size={14} />
        <span className="user-image-fallback-name">{label}</span>
        <span className="user-image-fallback-tag">图片暂不可用</span>
      </span>
    );
  }

  return (
    <button
      type="button"
      className="user-image-thumb-btn"
      onClick={() => onOpenImage({ src: resolvedSrc, alt: label, caption: label })}
      aria-label={`查看上传图片：${label}`}
      title={label}
    >
      <img
        src={resolvedSrc}
        alt={label}
        className="user-image-thumb"
        loading="lazy"
        onError={() => setFailed(true)}
      />
    </button>
  );
}

function MessageItem({
  entry,
  conversationId,
  onOpenImage,
}: {
  entry: TranscriptEntry;
  conversationId: string;
  onOpenImage: (image: LightboxImage) => void;
}) {
  const timeText = formatClockTime(entry.createdAt);

  if (entry.role === 'user') {
    const userImages = entry.images ?? [];
    const hasText = Boolean(entry.content && entry.content.trim().length > 0);
    return (
      <div className="msg-row msg-row-user">
        <div className="user-bubble">
          {userImages.length > 0 && (
            <div className={`user-images-grid ${userImages.length > 1 ? 'is-multi' : ''}`}>
              {userImages.map((img, i) => (
                <UserImageThumb
                  key={`${entry.stepIndex}-uimg-${i}-${img.src}`}
                  image={img}
                  conversationId={conversationId}
                  onOpenImage={onOpenImage}
                />
              ))}
            </div>
          )}
          {hasText && <div className="msg-user-text">{entry.content}</div>}
          <div className="user-meta">
            {entry.viaMobile && (
              <span className="via-mobile-chip">
                <IconSmartphone size={11} />
                <span>来自手机</span>
              </span>
            )}
            {timeText && <span className="msg-time-on-accent">{timeText}</span>}
          </div>
        </div>
      </div>
    );
  }

  if (entry.role === 'error') {
    return (
      <div className="msg-row">
        <div className="msg-alert msg-alert-error" role="alert">
          <IconAlert size={16} className="notice-icon" />
          <div className="msg-alert-body">
            <div className="msg-alert-head">
              <span>执行错误</span>
              {timeText && <span className="msg-time">{timeText}</span>}
            </div>
            <div className="msg-alert-text">{entry.error || entry.content}</div>
          </div>
        </div>
      </div>
    );
  }

  if (entry.role === 'system') {
    return (
      <div className="msg-row">
        <div className="msg-alert msg-alert-system">
          <div className="msg-alert-body">
            <div className="msg-alert-head">
              <span>系统消息</span>
              {timeText && <span className="msg-time">{timeText}</span>}
            </div>
            <div className="msg-alert-text">{entry.content}</div>
          </div>
        </div>
      </div>
    );
  }

  if (entry.role === 'tool') {
    const primaryTool = entry.toolCalls?.[0];
    const toolLabel = primaryTool?.name
      ? `工具调用 · ${primaryTool.name}`
      : '工具输出';
    const hasArgs = primaryTool && (primaryTool.args || primaryTool.rawArgs);

    return (
      <div className="msg-row">
        <details className="disclosure-pill is-tool">
          <summary className="disclosure-pill-summary">
            <IconTerminal size={13} className="disc-icon" />
            <span className="disc-label">{toolLabel}</span>
            {timeText && <span className="disc-meta">{timeText}</span>}
            <IconChevronRight size={13} className="disc-arrow" />
          </summary>
          <div className="disclosure-content">
            {hasArgs && (
              <div className="tool-section">
                <div className="tool-section-label">调用参数</div>
                <pre className="disclosure-pre">
                  {safeJsonPretty(primaryTool.args ?? primaryTool.rawArgs)}
                </pre>
              </div>
            )}
            {entry.content && (
              <div className="tool-section">
                <div className="tool-section-label">输出结果</div>
                <pre className="disclosure-pre">{entry.content}</pre>
              </div>
            )}
            {entry.error && (
              <div className="tool-section">
                <div className="tool-section-label tool-section-error">错误</div>
                <pre className="disclosure-pre">{entry.error}</pre>
              </div>
            )}
          </div>
        </details>
      </div>
    );
  }

  // role === 'assistant' — full-width ChatGPT/Claude-style clean turn
  const footer = formatUsageFooter(entry);
  const toolCalls = entry.toolCalls ?? [];
  const modelChip = entry.model ? getModelShortLabel(entry.model) : null;
  const hasThinking = Boolean(entry.thinking && entry.thinking.trim().length > 0);
  const hasDisclosures = hasThinking || toolCalls.length > 0;

  return (
    <div className="msg-row">
      <article className="assistant-turn">
        <div className="assistant-head">
          <span className="assistant-avatar" aria-hidden="true">
            <IconLogo size={14} />
          </span>
          <span className="assistant-name">Antigravity</span>
          {modelChip && <span className="assistant-model-chip">{modelChip}</span>}
          {timeText && <span className="assistant-time">{timeText}</span>}
        </div>

        {hasDisclosures && (
          <div className="disclosure-stack">
            {hasThinking && (
              <details className="disclosure-pill">
                <summary className="disclosure-pill-summary">
                  <IconSparkles size={13} className="disc-icon" />
                  <span className="disc-label">思考过程</span>
                  <span className="disc-meta">展开</span>
                  <IconChevronRight size={13} className="disc-arrow" />
                </summary>
                <div className="disclosure-content disclosure-thinking-text">
                  {entry.thinking}
                </div>
              </details>
            )}

            {toolCalls.map((tc, i) => (
              <details
                key={`${entry.stepIndex}-tc-${i}`}
                className="disclosure-pill is-tool"
              >
                <summary className="disclosure-pill-summary">
                  <IconTerminal size={13} className="disc-icon" />
                  <span className="disc-label">工具调用 · {tc.name}</span>
                  <IconChevronRight size={13} className="disc-arrow" />
                </summary>
                <div className="disclosure-content">
                  <pre className="disclosure-pre">
                    {safeJsonPretty(tc.args ?? tc.rawArgs ?? {})}
                  </pre>
                </div>
              </details>
            ))}
          </div>
        )}

        {entry.content && entry.content.trim().length > 0 && (
          <MarkdownView
            content={entry.content}
            conversationId={conversationId}
            onOpenImage={onOpenImage}
          />
        )}

        {entry.error && (
          <div className="notice-box notice-danger">
            <IconAlert size={15} className="notice-icon" />
            <div className="notice-content">
              <div className="notice-desc">{entry.error}</div>
            </div>
          </div>
        )}

        {footer && (
          <div className="assistant-foot">
            <span className="msg-model-meta">{footer}</span>
          </div>
        )}
      </article>
    </div>
  );
}

export function ChatTab({
  conversationId,
  entries,
  runState,
  projectName,
  defaultModel,
  optimisticPrompt,
  loading,
  loadingOlder,
  hasMore,
  error,
  readOnly,
  capabilities,
  onLoadOlder,
  onRetryLoad,
  onMessageSent,
}: ChatTabProps) {
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [hasUnreadBelow, setHasUnreadBelow] = useState(false);
  const [lightboxImage, setLightboxImage] = useState<LightboxImage | null>(null);

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const nearBottomRef = useRef(true);
  const prevLastStepRef = useRef<number>(-1);
  const initialScrolledRef = useRef(false);

  const showOptimistic =
    entries.length === 0 &&
    Boolean(optimisticPrompt && optimisticPrompt.conversationId === conversationId);

  const lastKnownModel = useMemo(() => {
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      if (entries[i].model) {
        return getModelShortLabel(entries[i].model);
      }
    }
    if (optimisticPrompt?.conversationId === conversationId && optimisticPrompt.model) {
      return getModelShortLabel(optimisticPrompt.model);
    }
    return getModelShortLabel(defaultModel);
  }, [entries, optimisticPrompt, conversationId, defaultModel]);

  // Reset scroll tracking when switching conversation
  useEffect(() => {
    initialScrolledRef.current = false;
    prevLastStepRef.current = -1;
    nearBottomRef.current = true;
    setHasUnreadBelow(false);
    setSendError(null);
    setLightboxImage(null);
  }, [conversationId]);

  const scrollToBottom = useCallback((behavior: ScrollBehavior = 'smooth') => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior });
    setHasUnreadBelow(false);
    nearBottomRef.current = true;
  }, []);

  // Auto-scroll on initial load or when new tail entries arrive while near bottom
  useEffect(() => {
    const lastStep = entries.length > 0 ? entries[entries.length - 1].stepIndex : -1;
    if (!initialScrolledRef.current && entries.length > 0) {
      initialScrolledRef.current = true;
      prevLastStepRef.current = lastStep;
      requestAnimationFrame(() => scrollToBottom('auto'));
      return;
    }

    if (lastStep > prevLastStepRef.current) {
      prevLastStepRef.current = lastStep;
      if (nearBottomRef.current) {
        requestAnimationFrame(() => scrollToBottom('smooth'));
      } else {
        setHasUnreadBelow(true);
      }
    }
  }, [entries, scrollToBottom]);

  // Auto-resize composer textarea
  useEffect(() => {
    const ta = textareaRef.current;
    if (!ta) return;
    ta.style.height = 'auto';
    ta.style.height = `${Math.min(ta.scrollHeight, 120)}px`;
  }, [draft]);

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const isNear = distanceFromBottom < 96;
    nearBottomRef.current = isNear;
    if (isNear && hasUnreadBelow) {
      setHasUnreadBelow(false);
    }
  };

  const handleSend = async () => {
    const text = draft.trim();
    if (!text || sending || readOnly || !capabilities.sendMessage) return;

    setSending(true);
    setSendError(null);
    try {
      await sendMessage(conversationId, text);
      setDraft('');
      nearBottomRef.current = true;
      onMessageSent();
      requestAnimationFrame(() => scrollToBottom('smooth'));
    } catch (err) {
      setSendError(getFriendlyErrorMessage(err));
    } finally {
      setSending(false);
    }
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault();
      void handleSend();
    }
  };

  const isRunning = runState === 'RUN_STATE_RUNNING' || showOptimistic;
  const isCancelling = runState === 'RUN_STATE_CANCELLING';
  const canSend = !sending && draft.trim().length > 0;

  return (
    <div className="chat-layout">
      <div
        ref={scrollRef}
        className="main-scroll chat-scroll-container"
        onScroll={handleScroll}
      >
        <div className="content-container chat-messages">
          {hasMore && (
            <div className="load-older-wrap">
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={onLoadOlder}
                disabled={loadingOlder}
              >
                {loadingOlder ? '正在加载更早记录…' : '加载更早消息'}
              </button>
            </div>
          )}

          {error && (
            <div className="notice-box notice-danger" role="alert">
              <IconAlert size={16} className="notice-icon" />
              <div className="notice-content">
                <div className="notice-desc">{error}</div>
              </div>
              <button type="button" className="btn btn-ghost btn-sm" onClick={onRetryLoad}>
                重试
              </button>
            </div>
          )}

          {showOptimistic && optimisticPrompt ? (
            <div className="msg-row msg-row-user">
              <div className="user-bubble">
                <div className="msg-user-text">{optimisticPrompt.prompt}</div>
                <div className="user-meta">
                  <span className="via-mobile-chip">
                    <IconSmartphone size={11} />
                    <span>来自手机</span>
                  </span>
                  <span className="msg-time-on-accent">
                    {formatClockTime(optimisticPrompt.createdAt) || '刚刚'}
                  </span>
                </div>
              </div>
            </div>
          ) : loading && entries.length === 0 ? (
            <div className="skeleton-list" aria-label="正在加载对话记录">
              {[0, 1, 2].map((i) => (
                <div key={i} className="skeleton-card">
                  <div className="skeleton-line w-40" />
                  <div className="skeleton-line w-90" />
                  <div className="skeleton-line w-65" />
                </div>
              ))}
            </div>
          ) : entries.length === 0 ? (
            <div className="empty-state">
              <div className="empty-title">暂无对话消息</div>
              <div className="empty-desc">
                {readOnly
                  ? '当前处于只读模式，桌面端产生新步骤后会实时同步显示。'
                  : '在下方输入指令发送给桌面端 Antigravity。'}
              </div>
            </div>
          ) : (
            entries.map((entry) => (
              <MessageItem
                key={`${entry.stepIndex}-${entry.role}`}
                entry={entry}
                conversationId={conversationId}
                onOpenImage={setLightboxImage}
              />
            ))
          )}

          {isRunning && (
            <div className="streaming-indicator" role="status" aria-live="polite">
              <span className="live-dot-sm is-running" aria-hidden="true" />
              <span>桌面 Antigravity 正在实时输出…</span>
            </div>
          )}

          {isCancelling && (
            <div className="streaming-indicator is-warn" role="status" aria-live="polite">
              <span className="live-dot-sm is-warn" aria-hidden="true" />
              <span>正在取消当前执行步骤…</span>
            </div>
          )}
        </div>

        {hasUnreadBelow && (
          <button
            type="button"
            className="scroll-bottom-pill"
            onClick={() => scrollToBottom('smooth')}
          >
            <IconArrowDown size={14} />
            <span>查看最新消息</span>
          </button>
        )}
      </div>

      <footer className="composer-wrap">
        <div className="content-container composer-outer">
          {sendError && (
            <div className="composer-error" role="alert">
              <IconAlert size={14} />
              <span>{sendError}</span>
            </div>
          )}

          {readOnly ? (
            <div className="readonly-bar" role="status">
              <IconLock size={15} />
              <span>当前为只读监控模式，请在桌面端关闭后发送指令</span>
            </div>
          ) : !capabilities.sendMessage ? (
            <div className="readonly-bar" role="status">
              <IconAlert size={15} />
              <span>当前后端暂不支持追加消息</span>
            </div>
          ) : (
            <div className="composer-card">
              <textarea
                ref={textareaRef}
                className="composer-textarea"
                placeholder="继续发消息给桌面 Antigravity..."
                rows={1}
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={handleKeyDown}
                disabled={sending}
                aria-label="追加指令"
              />
              <div className="composer-toolbar">
                <div className="ctx-muted-meta">
                  <span className="ctx-muted-item">{lastKnownModel}</span>
                  <span className="ctx-muted-dot" aria-hidden="true">·</span>
                  <span className="ctx-muted-item">{projectName || '未归属项目'}</span>
                </div>
                <button
                  type="button"
                  className={`send-circle-btn ${canSend ? 'ready' : ''}`}
                  onClick={() => void handleSend()}
                  disabled={!canSend}
                  aria-label={sending ? '正在发送消息' : '发送消息'}
                >
                  {sending ? (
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
      <ImageLightbox image={lightboxImage} onClose={() => setLightboxImage(null)} />
    </div>
  );
}
