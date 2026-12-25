import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type KeyboardEvent,
} from 'react';
import type {
  BackendCapabilities,
  ConversationQueueState,
  ConversationRunState,
  QueuedMessage,
  TranscriptEntry,
  TranscriptImage,
} from '../../shared/types.js';
import {
  cancelConversationTurn,
  deleteQueuedMessage,
  enqueueMessage,
  getConversationQueue,
  getFriendlyErrorMessage,
  sendMessage,
  sendQueuedMessageNow,
  updateQueueControl,
  updateQueuedMessage,
  uploadConversationImage,
} from '../api.js';
import {
  formatClockTime,
  formatCompactNumber,
  getModelShortLabel,
  safeJsonPretty,
} from '../utils.js';
import {
  createPendingImageItems,
  extractClipboardImageFiles,
  getUserBubbleLayout,
  prepareImageForUpload,
  revokePendingImages,
  validateAndFilterImageFiles,
  type PendingImageItem,
} from '../utils/image-upload.js';
import { AttachImageButton, ComposerAttachments } from './ComposerAttachments.js';
import {
  IconAlert,
  IconArrowDown,
  IconArrowUp,
  IconCheck,
  IconChevronRight,
  IconClock,
  IconClose,
  IconCopy,
  IconEdit,
  IconImage,
  IconInfo,
  IconLock,
  IconLogo,
  IconPause,
  IconPlay,
  IconSmartphone,
  IconSparkles,
  IconStop,
  IconTerminal,
  IconTrash,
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
  images?: TranscriptImage[];
  model?: string;
  createdAt: string;
}

interface OptimisticSentMessage {
  id: string;
  conversationId: string;
  content: string;
  images: TranscriptImage[];
  createdAt: string;
  baselineStep: number;
}

type ComposerMode =
  | { kind: 'normal' }
  | { kind: 'edit-queue'; itemId: string; index: number; attachments?: string[] }
  | { kind: 'resend'; originalContent: string };

interface ChatTabProps {
  conversationId: string;
  entries: TranscriptEntry[];
  runState: ConversationRunState;
  waitingForSubagents?: boolean;
  activeSubagentCount?: number;
  queueState: ConversationQueueState;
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
  onQueueStateChange: (state: ConversationQueueState) => void;
  onRunStateChange: (state: ConversationRunState) => void;
  onNotify: (message: string) => void;
}

async function copyTextToClipboard(text: string): Promise<boolean> {
  if (!text) return false;
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // fall through to textarea fallback
    }
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.left = '-9999px';
    ta.style.top = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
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
  canEditResend,
  onOpenImage,
  onCopyText,
  onEditResend,
}: {
  entry: TranscriptEntry;
  conversationId: string;
  canEditResend: boolean;
  onOpenImage: (image: LightboxImage) => void;
  onCopyText: (text: string) => Promise<boolean>;
  onEditResend: (text: string) => void;
}) {
  const timeText = formatClockTime(entry.createdAt);
  const [copied, setCopied] = useState(false);
  const copiedTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current !== null) {
        window.clearTimeout(copiedTimerRef.current);
        copiedTimerRef.current = null;
      }
    };
  }, []);

  if (entry.role === 'user') {
    const layout = getUserBubbleLayout(entry);
    const trimmedContent = entry.content.trim();
    const showCopy = trimmedContent.length > 0;
    const showEdit = canEditResend && trimmedContent.length > 0;
    return (
      <div className="msg-row msg-row-user">
        <div className={`user-bubble ${layout.isImageOnly ? 'is-image-only' : ''}`}>
          {layout.hasImages && (
            <div className={`user-images-grid ${layout.images.length > 1 ? 'is-multi' : ''}`}>
              {layout.images.map((img, i) => (
                <UserImageThumb
                  key={`${entry.stepIndex}-uimg-${i}-${img.src}`}
                  image={img}
                  conversationId={conversationId}
                  onOpenImage={onOpenImage}
                />
              ))}
            </div>
          )}
          {layout.hasText && <div className="msg-user-text">{entry.content}</div>}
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
        {(showCopy || showEdit) && (
          <div className="user-msg-actions" role="group" aria-label="消息操作">
            {showCopy && (
              <button
                type="button"
                className="user-msg-action-btn"
                onClick={() => {
                  void onCopyText(entry.content).then((ok) => {
                    if (!ok) return;
                    setCopied(true);
                    if (copiedTimerRef.current !== null) {
                      window.clearTimeout(copiedTimerRef.current);
                    }
                    copiedTimerRef.current = window.setTimeout(() => {
                      setCopied(false);
                      copiedTimerRef.current = null;
                    }, 1500);
                  });
                }}
                aria-label={copied ? '已复制' : '复制消息'}
                title="复制"
              >
                {copied ? <IconCheck size={12} /> : <IconCopy size={12} />}
                <span>{copied ? '已复制' : '复制'}</span>
              </button>
            )}
            {showEdit && (
              <button
                type="button"
                className="user-msg-action-btn"
                onClick={() => onEditResend(entry.content)}
                aria-label="编辑重发"
                title="编辑重发"
              >
                <IconEdit size={12} />
                <span>编辑重发</span>
              </button>
            )}
          </div>
        )}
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
  waitingForSubagents = false,
  activeSubagentCount = 0,
  queueState,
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
  onQueueStateChange,
  onRunStateChange,
  onNotify,
}: ChatTabProps) {
  const [draft, setDraft] = useState('');
  const [pendingImages, setPendingImages] = useState<PendingImageItem[]>([]);
  const [sending, setSending] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [sendStatus, setSendStatus] = useState<string | null>(null);
  const [sendError, setSendError] = useState<string | null>(null);
  const [cancelNotice, setCancelNotice] = useState<string | null>(null);
  const [composerMode, setComposerMode] = useState<ComposerMode>({ kind: 'normal' });
  const [busyQueueItemId, setBusyQueueItemId] = useState<string | null>(null);
  const [queueControlBusy, setQueueControlBusy] = useState(false);
  const [optimisticSent, setOptimisticSent] = useState<OptimisticSentMessage | null>(null);
  const [hasUnreadBelow, setHasUnreadBelow] = useState(false);
  const [lightboxImage, setLightboxImage] = useState<LightboxImage | null>(null);

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const nearBottomRef = useRef(true);
  const prevLastStepRef = useRef<number>(-1);
  const latestStepRef = useRef<number>(-1);
  const initialScrolledRef = useRef(false);
  const pendingImagesRef = useRef<PendingImageItem[]>([]);
  const activeConvIdRef = useRef(conversationId);
  const sendAbortRef = useRef<AbortController | null>(null);
  const sendGenerationRef = useRef(0);

  pendingImagesRef.current = pendingImages;
  activeConvIdRef.current = conversationId;
  latestStepRef.current = entries.length > 0 ? entries[entries.length - 1].stepIndex : -1;

  const showOptimistic =
    entries.length === 0 &&
    !optimisticSent &&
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

  // Abort any in-flight upload and revoke remaining object URLs on unmount
  useEffect(() => {
    return () => {
      sendGenerationRef.current += 1;
      sendAbortRef.current?.abort();
      sendAbortRef.current = null;
      revokePendingImages(pendingImagesRef.current);
    };
  }, []);

  // Reset scroll tracking, abort in-flight uploads, & clear pending images when switching conversation
  useEffect(() => {
    sendGenerationRef.current += 1;
    sendAbortRef.current?.abort();
    sendAbortRef.current = null;
    initialScrolledRef.current = false;
    prevLastStepRef.current = -1;
    nearBottomRef.current = true;
    setHasUnreadBelow(false);
    setSending(false);
    setStopping(false);
    setSendError(null);
    setSendStatus(null);
    setCancelNotice(null);
    setComposerMode({ kind: 'normal' });
    setBusyQueueItemId(null);
    setQueueControlBusy(false);
    setOptimisticSent(null);
    setLightboxImage(null);
    if (pendingImagesRef.current.length > 0) {
      revokePendingImages(pendingImagesRef.current);
      setPendingImages([]);
    }
  }, [conversationId]);

  // Clear transient optimistic sent bubble as soon as transcript catches up
  useEffect(() => {
    if (!optimisticSent) return;
    if (optimisticSent.conversationId !== conversationId) {
      setOptimisticSent(null);
      return;
    }
    const lastStep = entries.length > 0 ? entries[entries.length - 1].stepIndex : -1;
    if (lastStep > optimisticSent.baselineStep) {
      setOptimisticSent(null);
    }
  }, [entries, conversationId, optimisticSent]);

  // Keep edit-queue composer mode synced if the target item is removed/sent remotely
  useEffect(() => {
    if (composerMode.kind !== 'edit-queue') return;
    if (queueState.conversationId !== conversationId) return;
    const idx = queueState.items.findIndex((item) => item.id === composerMode.itemId);
    if (idx < 0) {
      setComposerMode({ kind: 'normal' });
      return;
    }
    if (idx + 1 !== composerMode.index) {
      setComposerMode({ ...composerMode, index: idx + 1 });
    }
  }, [composerMode, conversationId, queueState]);

  // Clear stale cancel-unsupported banner once the conversation returns idle
  useEffect(() => {
    if (runState === 'RUN_STATE_IDLE' && cancelNotice) {
      setCancelNotice(null);
    }
  }, [runState, cancelNotice]);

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
    ta.style.overflowY = ta.scrollHeight > 120 ? 'auto' : 'hidden';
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

  const isRunning = runState === 'RUN_STATE_RUNNING' || showOptimistic;
  const isWaitingSubagents =
    runState === 'RUN_STATE_RUNNING' && !showOptimistic && waitingForSubagents;
  const isCancelling = runState === 'RUN_STATE_CANCELLING';
  const isBusy = isRunning || isCancelling;
  const isEditingQueue = composerMode.kind === 'edit-queue';
  const queuedItems =
    queueState.conversationId === conversationId ? queueState.items : [];
  const shouldEnqueue = isBusy || queuedItems.length > 0;
  const hasDraftContent = draft.trim().length > 0 || pendingImages.length > 0;
  const canEditResend = !readOnly && capabilities.sendMessage;

  const canUploadImage =
    !readOnly && capabilities.sendMessage && capabilities.uploadImage && !isEditingQueue;

  const handleCopyMessage = useCallback(
    async (text: string): Promise<boolean> => {
      const ok = await copyTextToClipboard(text);
      onNotify(ok ? '已复制消息' : '复制失败，请长按文本复制');
      return ok;
    },
    [onNotify],
  );

  const handleStartEditResend = useCallback(
    (content: string) => {
      if (readOnly || !capabilities.sendMessage || sending) return;
      setComposerMode({ kind: 'resend', originalContent: content });
      setDraft(content);
      setSendError(null);
      requestAnimationFrame(() => {
        const ta = textareaRef.current;
        if (!ta) return;
        ta.focus();
        const len = ta.value.length;
        ta.setSelectionRange(len, len);
      });
    },
    [capabilities.sendMessage, readOnly, sending],
  );

  const handleStartEditQueueItem = useCallback(
    (item: QueuedMessage, index: number) => {
      if (readOnly || sending) return;
      setComposerMode({
        kind: 'edit-queue',
        itemId: item.id,
        index,
        attachments: item.attachments ? [...item.attachments] : undefined,
      });
      setDraft(item.content);
      setSendError(null);
      requestAnimationFrame(() => {
        const ta = textareaRef.current;
        if (!ta) return;
        ta.focus();
        const len = ta.value.length;
        ta.setSelectionRange(len, len);
      });
    },
    [readOnly, sending],
  );

  const handleCancelComposerMode = useCallback(() => {
    setComposerMode({ kind: 'normal' });
    setDraft('');
    setSendError(null);
  }, []);

  const handleDeleteQueueItem = async (itemId: string) => {
    if (readOnly || busyQueueItemId) return;
    setBusyQueueItemId(itemId);
    setSendError(null);
    try {
      const nextState = await deleteQueuedMessage(conversationId, itemId);
      if (activeConvIdRef.current !== conversationId) return;
      onQueueStateChange(nextState);
      if (composerMode.kind === 'edit-queue' && composerMode.itemId === itemId) {
        setComposerMode({ kind: 'normal' });
        setDraft('');
      }
      onNotify('已移除排队消息');
    } catch (err) {
      if (activeConvIdRef.current === conversationId) {
        setSendError(getFriendlyErrorMessage(err));
      }
    } finally {
      if (activeConvIdRef.current === conversationId) {
        setBusyQueueItemId(null);
      }
    }
  };

  const handleSendQueueItemNow = async (itemId: string) => {
    if (readOnly || busyQueueItemId) return;
    setBusyQueueItemId(itemId);
    setSendError(null);
    try {
      const res = await sendQueuedMessageNow(conversationId, itemId);
      if (activeConvIdRef.current !== conversationId) return;
      onQueueStateChange(res.state);
      if (composerMode.kind === 'edit-queue' && composerMode.itemId === itemId) {
        setComposerMode({ kind: 'normal' });
        setDraft('');
      }
      nearBottomRef.current = true;
      onMessageSent();
      onNotify('已立即插队发送');
    } catch (err) {
      if (activeConvIdRef.current === conversationId) {
        setSendError(getFriendlyErrorMessage(err));
      }
    } finally {
      if (activeConvIdRef.current === conversationId) {
        setBusyQueueItemId(null);
      }
    }
  };

  const handleToggleQueuePaused = async () => {
    if (readOnly || queueControlBusy || queuedItems.length === 0) return;
    setQueueControlBusy(true);
    setSendError(null);
    try {
      const nextPaused = !queueState.paused;
      const nextState = await updateQueueControl(conversationId, { paused: nextPaused });
      if (activeConvIdRef.current !== conversationId) return;
      onQueueStateChange(nextState);
      onNotify(nextPaused ? '已暂停待发送队列' : '已恢复自动发送队列');
    } catch (err) {
      if (activeConvIdRef.current === conversationId) {
        setSendError(getFriendlyErrorMessage(err));
      }
    } finally {
      if (activeConvIdRef.current === conversationId) {
        setQueueControlBusy(false);
      }
    }
  };

  const handleStop = async () => {
    if (sending) {
      sendGenerationRef.current += 1;
      sendAbortRef.current?.abort();
      sendAbortRef.current = null;
      setSending(false);
      setSendStatus(null);
      setPendingImages((prev) =>
        prev.map((it) => (it.status === 'uploading' ? { ...it, status: 'ready' } : it)),
      );
      onNotify('已中止上传');
      return;
    }

    if (!isBusy || stopping || readOnly) return;
    const targetConvId = conversationId;
    setStopping(true);
    setSendError(null);
    try {
      const res = await cancelConversationTurn(targetConvId);
      if (activeConvIdRef.current !== targetConvId) return;

      if (res.cancelled) {
        onRunStateChange('RUN_STATE_CANCELLING');
        setCancelNotice(null);
        onNotify(res.queuePaused ? '已请求停止并暂停队列' : '已请求停止当前生成');
      } else {
        const noticeText = res.queuePaused
          ? `桌面端暂未开放远程强停 RPC，已暂停 ${res.queuedCount} 条待发队列；如需中止当前输出，请在桌面端点击 Stop。`
          : '桌面端暂未开放远程强停 RPC，无法直接中断当前输出；如需立即中止，请在桌面端点击 Stop。';
        setCancelNotice(noticeText);
        onNotify(res.queuePaused ? '已暂停待发队列（桌面端需手动 Stop）' : '桌面端暂不支持远程强停');
      }

      if (res.queuePaused) {
        const refreshedQueue = await getConversationQueue(targetConvId).catch(() => null);
        if (refreshedQueue && activeConvIdRef.current === targetConvId) {
          onQueueStateChange(refreshedQueue);
        }
      }
    } catch (err) {
      if (activeConvIdRef.current === targetConvId) {
        setSendError(getFriendlyErrorMessage(err));
      }
    } finally {
      if (activeConvIdRef.current === targetConvId) {
        setStopping(false);
      }
    }
  };

  const handleAddImageFiles = (files: FileList | File[]) => {
    if (!canUploadImage || sending) return;
    const { accepted, warnings } = validateAndFilterImageFiles(
      files,
      pendingImagesRef.current.length,
    );
    if (accepted.length > 0) {
      const nextItems = createPendingImageItems(accepted);
      setPendingImages((prev) => [...prev, ...nextItems]);
    }
    if (warnings.length > 0) {
      setSendError(warnings[0]);
    } else if (accepted.length > 0) {
      setSendError(null);
    }
  };

  const handleRemoveImage = (id: string) => {
    if (sending) return;
    const target = pendingImagesRef.current.find((item) => item.id === id);
    if (target) {
      revokePendingImages([target]);
    }
    setPendingImages((prev) => prev.filter((item) => item.id !== id));
    setSendError(null);
  };

  const handlePaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    if (!canUploadImage || sending) return;
    const files = extractClipboardImageFiles(e.clipboardData);
    if (files.length > 0) {
      e.preventDefault();
      handleAddImageFiles(files);
    }
  };

  const handleSend = async () => {
    const text = draft.trim();
    const currentImages = pendingImagesRef.current;
    if (sending || readOnly || !capabilities.sendMessage) {
      return;
    }

    if (composerMode.kind === 'edit-queue') {
      const preservedAttachments = composerMode.attachments;
      if (!text && (!preservedAttachments || preservedAttachments.length === 0)) {
        setSendError('排队消息内容不能为空');
        return;
      }
      const targetConvId = conversationId;
      const targetItemId = composerMode.itemId;
      setSending(true);
      setSendStatus('保存修改…');
      setSendError(null);
      try {
        const nextState = await updateQueuedMessage(targetConvId, targetItemId, text, {
          ...(preservedAttachments !== undefined ? { attachments: preservedAttachments } : {}),
        });
        if (activeConvIdRef.current !== targetConvId) return;
        onQueueStateChange(nextState);
        setComposerMode({ kind: 'normal' });
        setDraft('');
        onNotify('已更新排队消息');
      } catch (err) {
        if (activeConvIdRef.current === targetConvId) {
          setSendError(getFriendlyErrorMessage(err));
        }
      } finally {
        if (activeConvIdRef.current === targetConvId) {
          setSending(false);
          setSendStatus(null);
        }
      }
      return;
    }

    if (!text && currentImages.length === 0) {
      return;
    }

    const targetConvId = conversationId;
    const gen = sendGenerationRef.current + 1;
    sendGenerationRef.current = gen;
    sendAbortRef.current?.abort();
    const abortController = new AbortController();
    sendAbortRef.current = abortController;
    const isStale = () =>
      sendGenerationRef.current !== gen || activeConvIdRef.current !== targetConvId;

    setSending(true);
    setSendError(null);

    try {
      const totalImages = currentImages.length;
      const attachments: string[] = [];
      const uploadedImages: TranscriptImage[] = [];

      for (let i = 0; i < currentImages.length; i += 1) {
        const item = currentImages[i];
        if (item.uploadedFileName) {
          attachments.push(item.uploadedFileName);
          uploadedImages.push({
            src: item.uploadedMediaUrl || item.uploadedFileName,
            alt: item.name,
          });
          continue;
        }

        if (isStale()) return;
        setSendStatus(`上传图片 ${i + 1}/${totalImages}…`);
        setPendingImages((prev) =>
          prev.map((it) =>
            it.id === item.id ? { ...it, status: 'uploading', error: undefined } : it,
          ),
        );

        try {
          const prepared = await prepareImageForUpload(item.file);
          if (isStale()) return;
          const uploaded = await uploadConversationImage(targetConvId, prepared.blob, {
            mimeType: prepared.mimeType,
            fileName: prepared.fileName,
            signal: abortController.signal,
          });
          if (isStale()) return;

          attachments.push(uploaded.fileName);
          uploadedImages.push({
            src: uploaded.mediaUrl,
            alt: item.name,
          });
          setPendingImages((prev) =>
            prev.map((it) =>
              it.id === item.id
                ? {
                    ...it,
                    status: 'uploaded',
                    uploadedFileName: uploaded.fileName,
                    uploadedMediaUrl: uploaded.mediaUrl,
                    error: undefined,
                  }
                : it,
            ),
          );
        } catch (uploadErr) {
          if (isStale()) return;
          const friendly = getFriendlyErrorMessage(uploadErr);
          setPendingImages((prev) =>
            prev.map((it) =>
              it.id === item.id ? { ...it, status: 'error', error: friendly } : it,
            ),
          );
          throw uploadErr;
        }
      }

      if (isStale()) return;

      if (shouldEnqueue) {
        setSendStatus('入队中…');
        const res = await enqueueMessage(
          targetConvId,
          text,
          attachments.length > 0 ? { attachments } : undefined,
        );
        if (isStale()) return;
        onQueueStateChange(res.state);
        setDraft('');
        setComposerMode({ kind: 'normal' });
        revokePendingImages(pendingImagesRef.current);
        setPendingImages([]);
        onNotify('已加入待发送队列');
        return;
      }

      setSendStatus('发送中…');
      const baselineStep = latestStepRef.current;

      await sendMessage(
        targetConvId,
        text,
        attachments.length > 0 ? { attachments } : undefined,
      );

      if (isStale()) return;
      setDraft('');
      setComposerMode({ kind: 'normal' });
      revokePendingImages(pendingImagesRef.current);
      setPendingImages([]);

      if (latestStepRef.current <= baselineStep) {
        setOptimisticSent({
          id: `opt-${Date.now()}`,
          conversationId: targetConvId,
          content: text,
          images: uploadedImages,
          createdAt: new Date().toISOString(),
          baselineStep,
        });
      }

      nearBottomRef.current = true;
      onMessageSent();
      requestAnimationFrame(() => scrollToBottom('smooth'));
    } catch (err) {
      if (!isStale()) {
        setSendError(getFriendlyErrorMessage(err));
      }
    } finally {
      if (sendAbortRef.current === abortController) {
        sendAbortRef.current = null;
      }
      if (!isStale()) {
        setSending(false);
        setSendStatus(null);
      }
    }
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault();
      void handleSend();
    }
  };

  const canSaveQueueEdit =
    composerMode.kind === 'edit-queue' &&
    !sending &&
    (draft.trim().length > 0 || Boolean(composerMode.attachments?.length));
  const canSend =
    composerMode.kind === 'edit-queue'
      ? canSaveQueueEdit
      : !sending && hasDraftContent;
  const optimisticLayout =
    showOptimistic && optimisticPrompt
      ? getUserBubbleLayout({
          content: optimisticPrompt.prompt,
          images: optimisticPrompt.images,
        })
      : null;
  const optimisticSentLayout =
    optimisticSent && optimisticSent.conversationId === conversationId
      ? getUserBubbleLayout({
          content: optimisticSent.content,
          images: optimisticSent.images,
        })
      : null;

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

          {showOptimistic && optimisticPrompt && optimisticLayout ? (
            <div className="msg-row msg-row-user">
              <div
                className={`user-bubble ${optimisticLayout.isImageOnly ? 'is-image-only' : ''}`}
              >
                {optimisticLayout.hasImages && (
                  <div
                    className={`user-images-grid ${
                      optimisticLayout.images.length > 1 ? 'is-multi' : ''
                    }`}
                  >
                    {optimisticLayout.images.map((img, i) => (
                      <UserImageThumb
                        key={`opt-init-uimg-${i}-${img.src}`}
                        image={img}
                        conversationId={conversationId}
                        onOpenImage={setLightboxImage}
                      />
                    ))}
                  </div>
                )}
                {optimisticLayout.hasText && (
                  <div className="msg-user-text">{optimisticPrompt.prompt}</div>
                )}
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
          ) : loading && entries.length === 0 && !optimisticSentLayout ? (
            <div className="skeleton-list" aria-label="正在加载对话记录">
              {[0, 1, 2].map((i) => (
                <div key={i} className="skeleton-card">
                  <div className="skeleton-line w-40" />
                  <div className="skeleton-line w-90" />
                  <div className="skeleton-line w-65" />
                </div>
              ))}
            </div>
          ) : entries.length === 0 && !optimisticSentLayout ? (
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
                canEditResend={canEditResend}
                onOpenImage={setLightboxImage}
                onCopyText={handleCopyMessage}
                onEditResend={handleStartEditResend}
              />
            ))
          )}

          {optimisticSent && optimisticSentLayout && (
            <div className="msg-row msg-row-user">
              <div
                className={`user-bubble ${optimisticSentLayout.isImageOnly ? 'is-image-only' : ''}`}
              >
                {optimisticSentLayout.hasImages && (
                  <div
                    className={`user-images-grid ${
                      optimisticSentLayout.images.length > 1 ? 'is-multi' : ''
                    }`}
                  >
                    {optimisticSentLayout.images.map((img, i) => (
                      <UserImageThumb
                        key={`${optimisticSent.id}-uimg-${i}-${img.src}`}
                        image={img}
                        conversationId={conversationId}
                        onOpenImage={setLightboxImage}
                      />
                    ))}
                  </div>
                )}
                {optimisticSentLayout.hasText && (
                  <div className="msg-user-text">{optimisticSent.content}</div>
                )}
                <div className="user-meta">
                  <span className="via-mobile-chip">
                    <IconSmartphone size={11} />
                    <span>来自手机</span>
                  </span>
                  <span className="msg-time-on-accent">
                    {formatClockTime(optimisticSent.createdAt) || '刚刚'}
                  </span>
                </div>
              </div>
            </div>
          )}

          {isRunning && (
            <div className="streaming-indicator" role="status" aria-live="polite">
              <span className="live-dot-sm is-running" aria-hidden="true" />
              <span>
                {isWaitingSubagents
                  ? activeSubagentCount > 1
                    ? `主 Agent 正在等待 ${activeSubagentCount} 个子代理完成…`
                    : '主 Agent 正在等待子代理完成…'
                  : '桌面 Antigravity 正在实时输出…'}
              </span>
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
          {cancelNotice && (
            <div className="composer-info-banner" role="status" aria-live="polite">
              <IconInfo size={14} className="composer-info-icon" />
              <span className="composer-info-text">{cancelNotice}</span>
              <button
                type="button"
                className="composer-info-close"
                onClick={() => setCancelNotice(null)}
                aria-label="关闭提示"
              >
                <IconClose size={13} />
              </button>
            </div>
          )}

          {sendError && (
            <div className="composer-error" role="alert">
              <IconAlert size={14} />
              <span>{sendError}</span>
            </div>
          )}

          {queuedItems.length > 0 && !readOnly && (
            <section className="queue-panel" aria-label="待发送队列">
              <div className="queue-panel-head">
                <div className="queue-panel-title-wrap">
                  <span
                    className={`live-dot-sm ${queueState.paused ? 'is-warn' : 'is-running'}`}
                    aria-hidden="true"
                  />
                  <span className="queue-panel-title">待发送队列 ({queuedItems.length})</span>
                  {queueState.paused && <span className="queue-paused-pill">已暂停</span>}
                </div>
                <button
                  type="button"
                  className="queue-toggle-btn"
                  onClick={() => void handleToggleQueuePaused()}
                  disabled={queueControlBusy}
                >
                  {queueState.paused ? <IconPlay size={11} /> : <IconPause size={11} />}
                  <span>{queueState.paused ? '继续发送' : '暂停'}</span>
                </button>
              </div>

              {queueState.lastError && (
                <div className="queue-panel-error" role="alert">
                  <IconAlert size={12} />
                  <span>{queueState.lastError}</span>
                </div>
              )}

              <ul className="queue-panel-list">
                {queuedItems.map((item, idx) => {
                  const isEditingThis =
                    composerMode.kind === 'edit-queue' && composerMode.itemId === item.id;
                  const isBusyItem = busyQueueItemId === item.id;
                  const attachCount = item.attachments?.length ?? 0;
                  const previewText = item.content.trim() || '仅图片消息';
                  return (
                    <li
                      key={item.id}
                      className={`queue-item ${isEditingThis ? 'is-editing' : ''}`}
                    >
                      <span className="queue-item-index">#{idx + 1}</span>
                      <div className="queue-item-body">
                        <span className="queue-item-text">{previewText}</span>
                        {attachCount > 0 && (
                          <span className="queue-item-attach">
                            <IconImage size={11} />
                            <span>{attachCount}</span>
                          </span>
                        )}
                      </div>
                      <div className="queue-item-actions">
                        <button
                          type="button"
                          className="queue-action-btn"
                          onClick={() => handleStartEditQueueItem(item, idx + 1)}
                          disabled={sending || isBusyItem}
                          aria-label={`编辑第 ${idx + 1} 条排队消息`}
                          title="编辑"
                        >
                          <IconEdit size={14} />
                        </button>
                        <button
                          type="button"
                          className="queue-action-btn is-send"
                          onClick={() => void handleSendQueueItemNow(item.id)}
                          disabled={sending || Boolean(busyQueueItemId)}
                          aria-label={`立即发送第 ${idx + 1} 条排队消息`}
                          title="立即发送"
                        >
                          <IconArrowUp size={14} />
                        </button>
                        <button
                          type="button"
                          className="queue-action-btn is-danger"
                          onClick={() => void handleDeleteQueueItem(item.id)}
                          disabled={isBusyItem}
                          aria-label={`删除第 ${idx + 1} 条排队消息`}
                          title="删除"
                        >
                          <IconTrash size={14} />
                        </button>
                      </div>
                    </li>
                  );
                })}
              </ul>
            </section>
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
              {composerMode.kind !== 'normal' && (
                <div className="composer-mode-banner" role="status">
                  <span className="composer-mode-text">
                    {composerMode.kind === 'edit-queue'
                      ? `正在编辑第 #${composerMode.index} 条排队消息`
                      : '正在基于历史消息重新编辑'}
                  </span>
                  <button
                    type="button"
                    className="composer-mode-cancel"
                    onClick={handleCancelComposerMode}
                    disabled={sending}
                  >
                    取消
                  </button>
                </div>
              )}
              {!isEditingQueue && (
                <ComposerAttachments
                  items={pendingImages}
                  disabled={sending}
                  statusText={sendStatus}
                  onRemove={handleRemoveImage}
                />
              )}
              <textarea
                ref={textareaRef}
                className="composer-textarea"
                placeholder={
                  isEditingQueue
                    ? '修改排队消息内容…'
                    : isBusy
                      ? isWaitingSubagents
                        ? '子代理运行中，输入消息可加入待发队列…'
                        : '运行中，输入消息可加入待发队列…'
                      : pendingImages.length > 0
                        ? '补充图片说明，或直接发送…'
                        : '继续发消息给桌面 Antigravity...'
                }
                rows={1}
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={handleKeyDown}
                onPaste={handlePaste}
                disabled={sending}
                aria-label={isEditingQueue ? '编辑排队消息' : '追加指令'}
              />
              <div className="composer-toolbar">
                <div className="ctx-muted-meta">
                  {sendStatus ? (
                    <span className="ctx-muted-status" role="status" aria-live="polite">
                      {sendStatus}
                    </span>
                  ) : isEditingQueue ? (
                    <span className="ctx-muted-status">修改后点击右侧保存</span>
                  ) : isBusy ? (
                    <span className="ctx-muted-item">
                      {isCancelling
                        ? '取消中 · 发送将入队'
                        : isWaitingSubagents
                          ? activeSubagentCount > 1
                            ? `等待 ${activeSubagentCount} 个子代理 · 发送将入队`
                            : '等待子代理 · 发送将入队'
                          : '运行中 · 发送将入队'}
                    </span>
                  ) : (
                    <>
                      <span className="ctx-muted-item">{lastKnownModel}</span>
                      <span className="ctx-muted-dot" aria-hidden="true">·</span>
                      <span className="ctx-muted-item">{projectName || '未归属项目'}</span>
                    </>
                  )}
                </div>
                <div className="composer-actions">
                  {canUploadImage && (
                    <AttachImageButton
                      count={pendingImages.length}
                      disabled={sending}
                      onFilesSelected={handleAddImageFiles}
                    />
                  )}
                  {isEditingQueue ? (
                    <button
                      type="button"
                      className={`send-circle-btn ${canSend ? 'ready' : ''}`}
                      onClick={() => void handleSend()}
                      disabled={!canSend}
                      aria-label="保存排队消息"
                      title="保存修改"
                    >
                      {sending ? (
                        <span className="btn-spinner" aria-hidden="true" />
                      ) : (
                        <IconCheck size={18} strokeWidth={2.5} />
                      )}
                    </button>
                  ) : sending ? (
                    <button
                      type="button"
                      className="stop-circle-btn"
                      onClick={() => void handleStop()}
                      aria-label="中止上传"
                      title="中止上传"
                    >
                      <IconStop size={16} />
                    </button>
                  ) : isBusy ? (
                    <>
                      {hasDraftContent && (
                        <button
                          type="button"
                          className="send-circle-btn ready is-queue"
                          onClick={() => void handleSend()}
                          aria-label="加入待发送队列"
                          title="加入待发送队列"
                        >
                          <IconClock size={17} strokeWidth={2.2} />
                        </button>
                      )}
                      <button
                        type="button"
                        className="stop-circle-btn"
                        onClick={() => void handleStop()}
                        disabled={stopping}
                        aria-label={stopping ? '正在请求停止' : '停止生成'}
                        title="停止生成"
                      >
                        {stopping ? (
                          <span className="btn-spinner" aria-hidden="true" />
                        ) : (
                          <IconStop size={16} />
                        )}
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      className={`send-circle-btn ${canSend ? 'ready' : ''} ${
                        canSend && shouldEnqueue ? 'is-queue' : ''
                      }`}
                      onClick={() => void handleSend()}
                      disabled={!canSend}
                      aria-label={shouldEnqueue ? '加入待发送队列' : '发送消息'}
                      title={shouldEnqueue ? '加入待发送队列' : '发送消息'}
                    >
                      {shouldEnqueue ? (
                        <IconClock size={17} strokeWidth={2.2} />
                      ) : (
                        <IconArrowUp size={18} strokeWidth={2.5} />
                      )}
                    </button>
                  )}
                </div>
              </div>
            </div>
          )}
        </div>
      </footer>
      <ImageLightbox image={lightboxImage} onClose={() => setLightboxImage(null)} />
    </div>
  );
}
