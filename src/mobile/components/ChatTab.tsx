import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
} from 'react';
import type {
  BackendCapabilities,
  ConversationRunState,
  TranscriptEntry,
} from '../../shared/types.js';
import { getFriendlyErrorMessage, sendMessage } from '../api.js';
import {
  formatClockTime,
  formatCompactNumber,
  safeJsonPretty,
} from '../utils.js';
import {
  IconAlert,
  IconArrowDown,
  IconLock,
  IconSend,
  IconSmartphone,
  IconSparkles,
  IconTerminal,
} from './Icons.js';
import { MarkdownView } from './MarkdownView.js';

interface ChatTabProps {
  conversationId: string;
  entries: TranscriptEntry[];
  runState: ConversationRunState;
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
    parts.push(entry.model);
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

function MessageItem({ entry }: { entry: TranscriptEntry }) {
  const timeText = formatClockTime(entry.createdAt);

  if (entry.role === 'user') {
    return (
      <div className="msg-row msg-row-user">
        <div className="msg-bubble-user">
          <div className="msg-user-text">{entry.content}</div>
          <div className="msg-user-meta">
            {entry.viaMobile && (
              <span className="via-mobile-tag">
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
      ? `工具调用：${primaryTool.name}`
      : '工具输出';
    const hasArgs = primaryTool && (primaryTool.args || primaryTool.rawArgs);

    return (
      <div className="msg-row">
        <details className="disclosure disclosure-tool">
          <summary className="disclosure-summary">
            <IconTerminal size={14} className="disclosure-icon" />
            <span className="disclosure-title">{toolLabel}</span>
            {timeText && <span className="disclosure-meta">{timeText}</span>}
          </summary>
          <div className="disclosure-body">
            {hasArgs && (
              <div className="tool-section">
                <div className="tool-section-label">调用参数</div>
                <pre className="tool-pre">
                  {safeJsonPretty(primaryTool.args ?? primaryTool.rawArgs)}
                </pre>
              </div>
            )}
            {entry.content && (
              <div className="tool-section">
                <div className="tool-section-label">输出结果</div>
                <pre className="tool-pre">{entry.content}</pre>
              </div>
            )}
            {entry.error && (
              <div className="tool-section">
                <div className="tool-section-label tool-section-error">错误</div>
                <pre className="tool-pre">{entry.error}</pre>
              </div>
            )}
          </div>
        </details>
      </div>
    );
  }

  // role === 'assistant'
  const footer = formatUsageFooter(entry);
  const toolCalls = entry.toolCalls ?? [];

  return (
    <div className="msg-row">
      <article className="msg-card-assistant">
        {entry.thinking && entry.thinking.trim().length > 0 && (
          <details className="disclosure disclosure-thinking">
            <summary className="disclosure-summary">
              <IconSparkles size={14} className="disclosure-icon" />
              <span className="disclosure-title">思考过程</span>
            </summary>
            <div className="disclosure-body disclosure-thinking-text">
              {entry.thinking}
            </div>
          </details>
        )}

        {toolCalls.length > 0 && (
          <div className="tool-call-list">
            {toolCalls.map((tc, i) => (
              <details key={`${entry.stepIndex}-tc-${i}`} className="disclosure disclosure-tool">
                <summary className="disclosure-summary">
                  <IconTerminal size={14} className="disclosure-icon" />
                  <span className="disclosure-title">工具调用：{tc.name}</span>
                </summary>
                <div className="disclosure-body">
                  <pre className="tool-pre">
                    {safeJsonPretty(tc.args ?? tc.rawArgs ?? {})}
                  </pre>
                </div>
              </details>
            ))}
          </div>
        )}

        {entry.content && entry.content.trim().length > 0 && (
          <MarkdownView content={entry.content} />
        )}

        {entry.error && (
          <div className="notice-box notice-danger">
            <IconAlert size={15} className="notice-icon" />
            <div className="notice-content">
              <div className="notice-desc">{entry.error}</div>
            </div>
          </div>
        )}

        {(footer || timeText) && (
          <div className="msg-assistant-footer">
            {footer && <span className="msg-model-meta">{footer}</span>}
            {timeText && <span className="msg-time">{timeText}</span>}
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

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const nearBottomRef = useRef(true);
  const prevLastStepRef = useRef<number>(-1);
  const initialScrolledRef = useRef(false);

  // Reset scroll tracking when switching conversation
  useEffect(() => {
    initialScrolledRef.current = false;
    prevLastStepRef.current = -1;
    nearBottomRef.current = true;
    setHasUnreadBelow(false);
    setSendError(null);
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
    ta.style.height = `${Math.min(ta.scrollHeight, 132)}px`;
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

  const isRunning = runState === 'RUN_STATE_RUNNING';

  return (
    <div className="chat-layout">
      <div
        ref={scrollRef}
        className="main-scroll chat-scroll"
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

          {loading && entries.length === 0 ? (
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
              <MessageItem key={`${entry.stepIndex}-${entry.role}`} entry={entry} />
            ))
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

      {isRunning && (
        <div className="running-banner" role="status" aria-live="polite">
          <span className="pulse-dot" aria-hidden="true" />
          <span className="running-banner-text">
            桌面 Antigravity 正在执行，步骤完成后自动同步…
          </span>
        </div>
      )}

      <footer className="composer-bar">
        <div className="content-container composer-inner">
          {sendError && (
            <div className="composer-error" role="alert">
              <IconAlert size={14} />
              <span>{sendError}</span>
            </div>
          )}

          {readOnly ? (
            <div className="readonly-composer-bar" role="status">
              <IconLock size={15} className="readonly-composer-icon" />
              <span>当前为只读监控模式，请在桌面端关闭后发送指令</span>
            </div>
          ) : !capabilities.sendMessage ? (
            <div className="readonly-composer-bar" role="status">
              <IconAlert size={15} className="readonly-composer-icon" />
              <span>当前后端暂不支持追加消息</span>
            </div>
          ) : (
            <div className="composer-row">
              <textarea
                ref={textareaRef}
                className="composer-input"
                placeholder="发送指令给桌面端 Antigravity…"
                rows={1}
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={handleKeyDown}
                disabled={sending}
                aria-label="输入消息"
              />
              <button
                type="button"
                className="btn btn-primary composer-send-btn"
                onClick={() => void handleSend()}
                disabled={sending || draft.trim().length === 0}
                aria-label="发送消息"
              >
                <IconSend size={16} />
                <span>{sending ? '发送中' : '发送'}</span>
              </button>
            </div>
          )}
        </div>
      </footer>
    </div>
  );
}
