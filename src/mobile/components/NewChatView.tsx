import {
  useEffect,
  useRef,
  useState,
  type ClipboardEvent,
  type KeyboardEvent,
} from 'react';
import type {
  BackendCapabilities,
  ConversationSummary,
  TranscriptImage,
} from '../../shared/types.js';
import {
  createConversation,
  getFriendlyErrorMessage,
  sendMessage,
  uploadConversationImage,
} from '../api.js';
import {
  getHostDisplayLabel,
  getModelShortLabel,
} from '../utils.js';
import {
  createPendingImageItems,
  extractClipboardImageFiles,
  prepareImageForUpload,
  revokePendingImages,
  validateAndFilterImageFiles,
  type PendingImageItem,
} from '../utils/image-upload.js';
import type { WsConnectionStatus } from '../ws.js';
import { AttachImageButton, ComposerAttachments } from './ComposerAttachments.js';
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
    meta: { prompt: string; model: string; images?: TranscriptImage[] },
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
  const [pendingImages, setPendingImages] = useState<PendingImageItem[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [submitStatus, setSubmitStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const pendingImagesRef = useRef<PendingImageItem[]>([]);
  const mountedRef = useRef(true);
  const submitAbortRef = useRef<AbortController | null>(null);
  const pendingConvRef = useRef<{
    conv: ConversationSummary;
    projectId: string;
    model: string;
  } | null>(null);

  pendingImagesRef.current = pendingImages;

  const shortModel = getModelShortLabel(selectedModel);
  const isDefaultModel = selectedModel === defaultModel;
  const hostLabel = getHostDisplayLabel();
  const wsTone = getWsTone(wsStatus);
  const wsLabel = getWsLabel(wsStatus);
  const canCreate = !readOnly && capabilities.createConversation;
  const canUploadImage =
    canCreate && capabilities.uploadImage && capabilities.sendMessage;
  const canSend =
    canCreate &&
    !submitting &&
    (prompt.trim().length > 0 || pendingImages.length > 0);

  // Abort in-flight upload and revoke all object URLs on unmount
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      submitAbortRef.current?.abort();
      submitAbortRef.current = null;
      revokePendingImages(pendingImagesRef.current);
    };
  }, []);

  // Reset deferred pending conversation & cached upload names if target project or model changes
  useEffect(() => {
    const cached = pendingConvRef.current;
    if (
      cached &&
      (cached.projectId !== selectedProjectId || cached.model !== selectedModel)
    ) {
      pendingConvRef.current = null;
      setPendingImages((prev) =>
        prev.some((item) => item.uploadedFileName || item.status !== 'ready')
          ? prev.map((item) => ({
              ...item,
              uploadedFileName: undefined,
              uploadedMediaUrl: undefined,
              status: 'ready',
              error: undefined,
            }))
          : prev,
      );
    }
  }, [selectedProjectId, selectedModel]);

  useEffect(() => {
    const ta = textareaRef.current;
    if (!ta) return;
    ta.style.height = 'auto';
    ta.style.height = `${Math.min(ta.scrollHeight, 120)}px`;
  }, [prompt]);

  const handleAddImageFiles = (files: FileList | File[]) => {
    if (!canUploadImage || submitting) return;
    const { accepted, warnings } = validateAndFilterImageFiles(
      files,
      pendingImagesRef.current.length,
    );
    if (accepted.length > 0) {
      const nextItems = createPendingImageItems(accepted);
      setPendingImages((prev) => [...prev, ...nextItems]);
    }
    if (warnings.length > 0) {
      setError(warnings[0]);
    } else if (accepted.length > 0) {
      setError(null);
    }
  };

  const handleRemoveImage = (id: string) => {
    if (submitting) return;
    const current = pendingImagesRef.current;
    const target = current.find((item) => item.id === id);
    if (target) {
      revokePendingImages([target]);
    }
    const next = current.filter((item) => item.id !== id);
    if (next.length === 0) {
      pendingConvRef.current = null;
    }
    setPendingImages(next);
    setError(null);
  };

  const handlePaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    if (!canUploadImage || submitting) return;
    const files = extractClipboardImageFiles(e.clipboardData);
    if (files.length > 0) {
      e.preventDefault();
      handleAddImageFiles(files);
    }
  };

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
    const currentImages = pendingImagesRef.current;
    if ((!trimmed && currentImages.length === 0) || submitting || !canCreate) {
      return;
    }

    submitAbortRef.current?.abort();
    const abortController = new AbortController();
    submitAbortRef.current = abortController;

    setSubmitting(true);
    setError(null);

    try {
      // Pure-text fast path: keep existing single-call createConversation unchanged
      if (currentImages.length === 0) {
        setSubmitStatus('正在创建对话…');
        const conv = await createConversation({
          projectId: selectedProjectId || undefined,
          model: capabilities.selectModelOnCreate ? selectedModel : undefined,
          prompt: trimmed,
        });
        if (!mountedRef.current) return;
        setPrompt('');
        onCreatedConversation(conv, { prompt: trimmed, model: selectedModel });
        return;
      }

      // Image-attached path: defer initial prompt -> upload images -> sendMessage
      let conv: ConversationSummary;
      if (
        pendingConvRef.current &&
        pendingConvRef.current.projectId === selectedProjectId &&
        pendingConvRef.current.model === selectedModel
      ) {
        conv = pendingConvRef.current.conv;
      } else {
        setSubmitStatus('正在创建对话…');
        conv = await createConversation({
          projectId: selectedProjectId || undefined,
          model: capabilities.selectModelOnCreate ? selectedModel : undefined,
          prompt: '',
          deferInitialPrompt: true,
        });
        if (!mountedRef.current) return;
        pendingConvRef.current = {
          conv,
          projectId: selectedProjectId,
          model: selectedModel,
        };
      }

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

        if (!mountedRef.current) return;
        setSubmitStatus(`上传图片 ${i + 1}/${totalImages}…`);
        setPendingImages((prev) =>
          prev.map((it) =>
            it.id === item.id ? { ...it, status: 'uploading', error: undefined } : it,
          ),
        );

        try {
          const prepared = await prepareImageForUpload(item.file);
          if (!mountedRef.current) return;
          const uploaded = await uploadConversationImage(conv.id, prepared.blob, {
            mimeType: prepared.mimeType,
            fileName: prepared.fileName,
            signal: abortController.signal,
          });
          if (!mountedRef.current) return;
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
          if (!mountedRef.current) return;
          const friendly = getFriendlyErrorMessage(uploadErr);
          setPendingImages((prev) =>
            prev.map((it) =>
              it.id === item.id ? { ...it, status: 'error', error: friendly } : it,
            ),
          );
          throw uploadErr;
        }
      }

      if (!mountedRef.current) return;
      setSubmitStatus('发送中…');
      await sendMessage(conv.id, trimmed, { attachments });
      if (!mountedRef.current) return;

      revokePendingImages(pendingImagesRef.current);
      setPendingImages([]);
      pendingConvRef.current = null;
      setPrompt('');
      onCreatedConversation(conv, {
        prompt: trimmed,
        model: selectedModel,
        images: uploadedImages,
      });
    } catch (err) {
      if (mountedRef.current) {
        setError(getFriendlyErrorMessage(err));
      }
    } finally {
      if (submitAbortRef.current === abortController) {
        submitAbortRef.current = null;
      }
      if (mountedRef.current) {
        setSubmitting(false);
        setSubmitStatus(null);
      }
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
            disabled={submitting}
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
              <ComposerAttachments
                items={pendingImages}
                disabled={submitting}
                statusText={submitStatus}
                onRemove={handleRemoveImage}
              />
              <textarea
                ref={textareaRef}
                className="composer-textarea"
                rows={2}
                placeholder={
                  pendingImages.length > 0
                    ? '补充图片说明，或直接发送…'
                    : '发消息给桌面 Antigravity...'
                }
                value={prompt}
                onChange={(e) => setPrompt(e.target.value)}
                onKeyDown={handleKeyDown}
                onPaste={handlePaste}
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

                <div className="composer-actions">
                  {canUploadImage && (
                    <AttachImageButton
                      count={pendingImages.length}
                      disabled={submitting}
                      onFilesSelected={handleAddImageFiles}
                    />
                  )}
                  <button
                    type="button"
                    className={`send-circle-btn ${canSend ? 'ready' : ''}`}
                    onClick={() => void handleSubmit()}
                    disabled={!canSend}
                    aria-label={submitStatus || (submitting ? '正在创建对话' : '发送并开始新对话')}
                  >
                    {submitting ? (
                      <span className="btn-spinner" aria-hidden="true" />
                    ) : (
                      <IconArrowUp size={18} strokeWidth={2.5} />
                    )}
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      </footer>
    </div>
  );
}
