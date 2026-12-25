import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  BackendCapabilities,
  ConversationQueueState,
  ConversationRunState,
  ConversationSummary,
  TranscriptEntry,
} from '../../shared/types.js';
import {
  getConversation,
  getConversationQueue,
  getFriendlyErrorMessage,
  getTranscript,
  listArtifacts,
} from '../api.js';
import {
  getConversationDisplayTitle,
  getRunStateLabel,
} from '../utils.js';
import type { WsConnectionStatus } from '../ws.js';
import { ChatTab, type OptimisticPromptHint } from './ChatTab.js';
import { IconLayers, IconMenu, IconPlus } from './Icons.js';
import { WorkspaceSheet } from './WorkspaceSheet.js';

export interface LiveTranscriptPatch {
  conversationId: string;
  entries?: TranscriptEntry[];
  runState?: ConversationRunState;
  activeSubagentCount?: number;
  waitingForSubagents?: boolean;
  reset?: boolean;
  title?: string;
  summary?: string;
  seq: number;
}

interface ActiveChatViewProps {
  conversationId: string;
  initialConversation: ConversationSummary | null;
  projectName?: string;
  defaultModel: string;
  optimisticPrompt?: OptimisticPromptHint | null;
  readOnly: boolean;
  capabilities: BackendCapabilities;
  wsStatus: WsConnectionStatus;
  livePatches: LiveTranscriptPatch[];
  liveQueue: ConversationQueueState | null;
  onOpenDrawer: () => void;
  onStartNewChat: () => void;
  onReconnectWs: () => void;
  onSubscribeConversation: (conversationId: string, afterStepIndex?: number) => void;
  onUpdateSubscriptionCursor: (conversationId: string, afterStepIndex: number) => void;
  onUnsubscribeConversation: (conversationId: string) => void;
  onConversationUpdated: (patch: Partial<ConversationSummary> & { id: string }) => void;
  onNotify: (message: string) => void;
}

function mergeTranscriptEntries(
  existing: TranscriptEntry[],
  incoming: TranscriptEntry[],
  reset?: boolean,
): TranscriptEntry[] {
  if (reset) {
    return [...incoming].sort((a, b) => a.stepIndex - b.stepIndex);
  }
  if (incoming.length === 0) return existing;

  const map = new Map<number, TranscriptEntry>();
  for (const item of existing) {
    map.set(item.stepIndex, item);
  }
  for (const item of incoming) {
    map.set(item.stepIndex, item);
  }
  return Array.from(map.values()).sort((a, b) => a.stepIndex - b.stepIndex);
}

export function ActiveChatView({
  conversationId,
  initialConversation,
  projectName,
  defaultModel,
  optimisticPrompt,
  readOnly,
  capabilities,
  wsStatus,
  livePatches,
  liveQueue,
  onOpenDrawer,
  onStartNewChat,
  onReconnectWs,
  onSubscribeConversation,
  onUpdateSubscriptionCursor,
  onUnsubscribeConversation,
  onConversationUpdated,
  onNotify,
}: ActiveChatViewProps) {
  const [conversation, setConversation] = useState<ConversationSummary | null>(initialConversation);
  const [entries, setEntries] = useState<TranscriptEntry[]>([]);
  const [runState, setRunState] = useState<ConversationRunState>(
    initialConversation?.runState ?? 'RUN_STATE_IDLE',
  );
  const [activeSubagentCount, setActiveSubagentCount] = useState<number>(
    initialConversation?.activeSubagentCount ?? 0,
  );
  const [waitingForSubagents, setWaitingForSubagents] = useState<boolean>(
    Boolean(initialConversation?.waitingForSubagents),
  );
  const [queueState, setQueueState] = useState<ConversationQueueState>({
    conversationId,
    items: [],
    paused: false,
    lastError: null,
  });
  const [hasMore, setHasMore] = useState(false);
  const [nextCursor, setNextCursor] = useState<number | undefined>(undefined);
  const [loading, setLoading] = useState(true);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [workspaceOpen, setWorkspaceOpen] = useState(false);
  const [artifactsCount, setArtifactsCount] = useState<number | null>(null);
  const [diffFilesCount, setDiffFilesCount] = useState<number | null>(null);

  const lastPatchSeqRef = useRef(0);
  const maxStepRef = useRef<number | undefined>(undefined);

  // Sync from list summary if initialConversation updates while mounted
  useEffect(() => {
    if (initialConversation && initialConversation.id === conversationId) {
      setConversation((prev) => (prev ? { ...prev, ...initialConversation } : initialConversation));
    }
  }, [conversationId, initialConversation]);

  const loadInitialTranscript = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [page, conv, queue] = await Promise.all([
        getTranscript(conversationId, { limit: 100 }),
        getConversation(conversationId).catch(() => null),
        getConversationQueue(conversationId).catch(() => null),
      ]);
      const sorted = [...page.entries].sort((a, b) => a.stepIndex - b.stepIndex);
      setEntries(sorted);
      setRunState(page.runState);
      setActiveSubagentCount(page.activeSubagentCount ?? conv?.activeSubagentCount ?? 0);
      setWaitingForSubagents(
        Boolean(page.waitingForSubagents ?? conv?.waitingForSubagents),
      );
      setHasMore(page.hasMore);
      setNextCursor(page.nextCursor);
      if (conv) {
        setConversation(conv);
        onConversationUpdated(conv);
      }
      if (queue && queue.conversationId === conversationId) {
        setQueueState(queue);
      }

      const maxStep = sorted.length > 0 ? sorted[sorted.length - 1].stepIndex : undefined;
      maxStepRef.current = maxStep;
      onSubscribeConversation(conversationId, maxStep);
    } catch (err) {
      setError(getFriendlyErrorMessage(err));
      onSubscribeConversation(conversationId, maxStepRef.current);
    } finally {
      setLoading(false);
    }
  }, [conversationId, onConversationUpdated, onSubscribeConversation]);

  useEffect(() => {
    setWorkspaceOpen(false);
    setArtifactsCount(null);
    setDiffFilesCount(null);
    setEntries([]);
    setRunState(initialConversation?.runState ?? 'RUN_STATE_IDLE');
    setActiveSubagentCount(initialConversation?.activeSubagentCount ?? 0);
    setWaitingForSubagents(Boolean(initialConversation?.waitingForSubagents));
    setQueueState({
      conversationId,
      items: [],
      paused: false,
      lastError: null,
    });
    setHasMore(false);
    setNextCursor(undefined);
    maxStepRef.current = undefined;
    void loadInitialTranscript();

    return () => {
      onUnsubscribeConversation(conversationId);
    };
  }, [conversationId, loadInitialTranscript, onUnsubscribeConversation]);

  // Lightweight background artifact count prefetch for top-right workspace badge
  useEffect(() => {
    if (!capabilities.readArtifacts) return;
    let cancelled = false;
    void listArtifacts(conversationId)
      .then((items) => {
        if (!cancelled) {
          setArtifactsCount(items.length);
        }
      })
      .catch(() => {
        // non-blocking badge prefetch
      });
    return () => {
      cancelled = true;
    };
  }, [conversationId, capabilities.readArtifacts]);

  // Short catch-up poll right after creating a brand-new conversation if transcript hasn't flushed yet
  useEffect(() => {
    if (!optimisticPrompt || optimisticPrompt.conversationId !== conversationId) return;
    if (entries.length > 0) return;

    const timer = window.setTimeout(() => {
      void getTranscript(conversationId, { limit: 50 })
        .then((page) => {
          if (page.entries.length > 0) {
            const sorted = [...page.entries].sort((a, b) => a.stepIndex - b.stepIndex);
            setEntries(sorted);
            const maxStep = sorted[sorted.length - 1]?.stepIndex;
            if (maxStep !== undefined) {
              maxStepRef.current = maxStep;
              onUpdateSubscriptionCursor(conversationId, maxStep);
            }
          }
          setRunState(page.runState);
          setActiveSubagentCount(page.activeSubagentCount ?? 0);
          setWaitingForSubagents(Boolean(page.waitingForSubagents));
        })
        .catch(() => {
          // WS stream remains primary
        });
    }, 900);

    return () => window.clearTimeout(timer);
  }, [conversationId, optimisticPrompt, entries.length, onUpdateSubscriptionCursor]);

  // Apply live WS transcript / conversation_state updates in sequence without dropping batched events
  useEffect(() => {
    if (livePatches.length === 0) return;
    const pending = livePatches.filter((p) => p.seq > lastPatchSeqRef.current);
    if (pending.length === 0) return;
    lastPatchSeqRef.current = pending[pending.length - 1]!.seq;

    const relevant = pending.filter((p) => p.conversationId === conversationId);
    if (relevant.length === 0) return;

    const entryPatches = relevant.filter((p) => p.entries);
    if (entryPatches.length > 0) {
      setEntries((prev) => {
        let next = prev;
        for (const p of entryPatches) {
          next = mergeTranscriptEntries(next, p.entries ?? [], p.reset);
        }
        const maxStep = next.length > 0 ? next[next.length - 1].stepIndex : undefined;
        if (maxStep !== undefined) {
          maxStepRef.current = maxStep;
          onUpdateSubscriptionCursor(conversationId, maxStep);
        }
        return next;
      });
    }

    let latestRunState: ConversationRunState | undefined;
    let latestSubagentCount: number | undefined;
    let latestWaitingForSubagents: boolean | undefined;
    let latestTitle: string | undefined;
    let latestSummary: string | undefined;
    for (const p of relevant) {
      if (p.runState) {
        latestRunState = p.runState;
        latestSubagentCount = p.activeSubagentCount ?? 0;
        latestWaitingForSubagents = Boolean(p.waitingForSubagents);
      }
      if (p.title) latestTitle = p.title;
      if (p.summary) latestSummary = p.summary;
    }

    if (latestRunState) {
      setRunState(latestRunState);
      setActiveSubagentCount(latestSubagentCount ?? 0);
      setWaitingForSubagents(Boolean(latestWaitingForSubagents));
    }
    if (latestTitle || latestSummary || latestRunState) {
      setConversation((prev) =>
        prev
          ? {
              ...prev,
              ...(latestTitle ? { title: latestTitle } : {}),
              ...(latestSummary ? { summary: latestSummary } : {}),
              ...(latestRunState
                ? {
                    runState: latestRunState,
                    activeSubagentCount:
                      latestSubagentCount && latestSubagentCount > 0
                        ? latestSubagentCount
                        : undefined,
                    waitingForSubagents: latestWaitingForSubagents ? true : undefined,
                  }
                : {}),
            }
          : prev,
      );
    }
  }, [conversationId, livePatches, onUpdateSubscriptionCursor]);

  // Apply live WS queue snapshot independently so it never overwrites transcript/runState patches
  useEffect(() => {
    if (!liveQueue || liveQueue.conversationId !== conversationId) return;
    setQueueState(liveQueue);
  }, [conversationId, liveQueue]);

  const handleLoadOlder = async () => {
    if (loadingOlder || !hasMore) return;
    const before =
      nextCursor ?? (entries.length > 0 ? entries[0].stepIndex : undefined);
    if (before === undefined) return;

    setLoadingOlder(true);
    try {
      const page = await getTranscript(conversationId, {
        beforeStepIndex: before,
        limit: 80,
      });
      setEntries((prev) => mergeTranscriptEntries(prev, page.entries, false));
      setHasMore(page.hasMore);
      setNextCursor(page.nextCursor);
    } catch (err) {
      setError(getFriendlyErrorMessage(err));
    } finally {
      setLoadingOlder(false);
    }
  };

  const handleMessageSent = useCallback(() => {
    setRunState('RUN_STATE_RUNNING');
    setActiveSubagentCount(0);
    setWaitingForSubagents(false);
    onConversationUpdated({
      id: conversationId,
      runState: 'RUN_STATE_RUNNING',
      activeSubagentCount: undefined,
      waitingForSubagents: undefined,
    });
    // Fetch incremental catch-up shortly after send in case WS is reconnecting
    window.setTimeout(() => {
      void getTranscript(conversationId, {
        afterStepIndex: maxStepRef.current,
        limit: 50,
      })
        .then((page) => {
          if (page.entries.length > 0) {
            setEntries((prev) => {
              const next = mergeTranscriptEntries(prev, page.entries, false);
              const maxStep = next[next.length - 1]?.stepIndex;
              if (maxStep !== undefined) {
                maxStepRef.current = maxStep;
                onUpdateSubscriptionCursor(conversationId, maxStep);
              }
              return next;
            });
          }
          setRunState(page.runState);
          setActiveSubagentCount(page.activeSubagentCount ?? 0);
          setWaitingForSubagents(Boolean(page.waitingForSubagents));
        })
        .catch(() => {
          // WS stream remains primary
        });
    }, 900);
  }, [conversationId, onConversationUpdated, onUpdateSubscriptionCursor]);

  const displayTitle = conversation
    ? getConversationDisplayTitle(conversation)
    : `对话 #${conversationId.slice(0, 8)}`;

  const resolvedProjectName = conversation?.projectName || projectName || '未归属项目';
  const isRunning = runState === 'RUN_STATE_RUNNING';
  const isCancelling = runState === 'RUN_STATE_CANCELLING';
  const badgeCount =
    (artifactsCount && artifactsCount > 0 ? artifactsCount : 0) ||
    (diffFilesCount && diffFilesCount > 0 ? diffFilesCount : 0);

  return (
    <div className="screen-view" data-view="active-chat">
      <header className="topbar">
        <button
          type="button"
          className="icon-btn"
          onClick={onOpenDrawer}
          aria-label="打开历史对话"
          title="历史对话"
        >
          <IconMenu size={20} />
        </button>

        <div className="chat-top-center">
          <h1 className="chat-top-title" title={displayTitle}>
            {displayTitle}
          </h1>
          <div className="chat-top-sub">
            <span className="chat-top-sub-text">{resolvedProjectName}</span>
            <span aria-hidden="true">·</span>
            <span
              className={`chat-top-status ${isRunning ? 'running' : isCancelling ? 'warn' : ''}`}
            >
              <span
                className={`live-dot-sm ${
                  isRunning ? 'is-running' : isCancelling ? 'is-warn' : 'is-idle'
                }`}
                aria-hidden="true"
              />
              <span>
                {getRunStateLabel(runState, {
                  waitingForSubagents,
                  activeSubagentCount,
                })}
              </span>
            </span>
            {readOnly && <span className="chat-top-readonly">只读</span>}
          </div>
        </div>

        <div className="chat-top-right">
          <button
            type="button"
            className="icon-btn"
            onClick={() => setWorkspaceOpen(true)}
            aria-label="查看产出物与 Git Diff"
            title="产出物与 Git Diff"
          >
            <IconLayers size={19} />
            {badgeCount > 0 && (
              <span className="icon-badge" aria-label={`${badgeCount} 项工作区产物`}>
                {badgeCount > 99 ? '99+' : badgeCount}
              </span>
            )}
          </button>

          <button
            type="button"
            className="icon-btn"
            onClick={onStartNewChat}
            aria-label="新建对话"
            title="新建对话"
          >
            <IconPlus size={20} />
          </button>
        </div>
      </header>

      {wsStatus !== 'connected' && (
        <div className="ws-reconnect-strip" role="status">
          <span
            className={`live-dot-sm ${wsStatus === 'offline' ? 'is-danger' : 'is-warn'}`}
            aria-hidden="true"
          />
          <span className="ws-reconnect-text">
            {wsStatus === 'offline' ? '实时连接已断开' : '正在重连桌面端…'}
          </span>
          {wsStatus === 'offline' && (
            <button
              type="button"
              className="ws-reconnect-btn"
              onClick={onReconnectWs}
            >
              重新连接
            </button>
          )}
        </div>
      )}

      <ChatTab
        conversationId={conversationId}
        entries={entries}
        runState={runState}
        waitingForSubagents={waitingForSubagents}
        activeSubagentCount={activeSubagentCount}
        queueState={queueState}
        projectName={resolvedProjectName}
        defaultModel={defaultModel}
        optimisticPrompt={optimisticPrompt}
        loading={loading}
        loadingOlder={loadingOlder}
        hasMore={hasMore}
        error={error}
        readOnly={readOnly}
        capabilities={capabilities}
        onLoadOlder={() => void handleLoadOlder()}
        onRetryLoad={() => void loadInitialTranscript()}
        onMessageSent={handleMessageSent}
        onQueueStateChange={setQueueState}
        onRunStateChange={(nextState) => {
          setRunState(nextState);
          if (nextState !== 'RUN_STATE_RUNNING') {
            setActiveSubagentCount(0);
            setWaitingForSubagents(false);
          }
          onConversationUpdated({
            id: conversationId,
            runState: nextState,
            ...(nextState !== 'RUN_STATE_RUNNING'
              ? { activeSubagentCount: undefined, waitingForSubagents: undefined }
              : {}),
          });
        }}
        onNotify={onNotify}
      />

      <WorkspaceSheet
        open={workspaceOpen}
        conversationId={conversationId}
        projectId={conversation?.projectId}
        projectName={resolvedProjectName}
        capabilities={capabilities}
        artifactsCount={artifactsCount}
        diffFilesCount={diffFilesCount}
        onArtifactsCountChange={setArtifactsCount}
        onDiffFilesCountChange={setDiffFilesCount}
        onClose={() => setWorkspaceOpen(false)}
      />
    </div>
  );
}
