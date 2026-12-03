import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  BackendCapabilities,
  ConversationRunState,
  ConversationSummary,
  TranscriptEntry,
} from '../../shared/types.js';
import {
  getConversation,
  getFriendlyErrorMessage,
  getTranscript,
} from '../api.js';
import type { WsConnectionStatus } from '../ws.js';
import { getConversationDisplayTitle, getRunStateLabel } from '../utils.js';
import { ArtifactsTab } from './ArtifactsTab.js';
import { ChatTab } from './ChatTab.js';
import { GitDiffTab } from './GitDiffTab.js';
import { IconBack, IconLock } from './Icons.js';

export type DetailTabId = 'chat' | 'artifacts' | 'diff';

export interface LiveTranscriptPatch {
  conversationId: string;
  entries?: TranscriptEntry[];
  runState?: ConversationRunState;
  reset?: boolean;
  title?: string;
  summary?: string;
  seq: number;
}

interface ConversationDetailViewProps {
  conversationId: string;
  initialConversation: ConversationSummary | null;
  projectName?: string;
  readOnly: boolean;
  capabilities: BackendCapabilities;
  wsStatus: WsConnectionStatus;
  livePatch: LiveTranscriptPatch | null;
  onBack: () => void;
  onSubscribeConversation: (conversationId: string, afterStepIndex?: number) => void;
  onUpdateSubscriptionCursor: (conversationId: string, afterStepIndex: number) => void;
  onUnsubscribeConversation: (conversationId: string) => void;
  onConversationUpdated: (patch: Partial<ConversationSummary> & { id: string }) => void;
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

export function ConversationDetailView({
  conversationId,
  initialConversation,
  projectName,
  readOnly,
  capabilities,
  wsStatus,
  livePatch,
  onBack,
  onSubscribeConversation,
  onUpdateSubscriptionCursor,
  onUnsubscribeConversation,
  onConversationUpdated,
}: ConversationDetailViewProps) {
  const [activeTab, setActiveTab] = useState<DetailTabId>('chat');
  const [conversation, setConversation] = useState<ConversationSummary | null>(initialConversation);
  const [entries, setEntries] = useState<TranscriptEntry[]>([]);
  const [runState, setRunState] = useState<ConversationRunState>(
    initialConversation?.runState ?? 'RUN_STATE_IDLE',
  );
  const [hasMore, setHasMore] = useState(false);
  const [nextCursor, setNextCursor] = useState<number | undefined>(undefined);
  const [loading, setLoading] = useState(true);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [error, setError] = useState<string | null>(null);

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
      const [page, conv] = await Promise.all([
        getTranscript(conversationId, { limit: 100 }),
        getConversation(conversationId).catch(() => null),
      ]);
      const sorted = [...page.entries].sort((a, b) => a.stepIndex - b.stepIndex);
      setEntries(sorted);
      setRunState(page.runState);
      setHasMore(page.hasMore);
      setNextCursor(page.nextCursor);
      if (conv) {
        setConversation(conv);
        onConversationUpdated(conv);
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
    setActiveTab('chat');
    setEntries([]);
    setHasMore(false);
    setNextCursor(undefined);
    maxStepRef.current = undefined;
    void loadInitialTranscript();

    return () => {
      onUnsubscribeConversation(conversationId);
    };
  }, [conversationId, loadInitialTranscript, onUnsubscribeConversation]);

  // Apply live WS transcript / conversation_state updates
  useEffect(() => {
    if (!livePatch || livePatch.conversationId !== conversationId) return;
    if (livePatch.seq === lastPatchSeqRef.current) return;
    lastPatchSeqRef.current = livePatch.seq;

    if (livePatch.entries) {
      setEntries((prev) => {
        const next = mergeTranscriptEntries(prev, livePatch.entries ?? [], livePatch.reset);
        const maxStep = next.length > 0 ? next[next.length - 1].stepIndex : undefined;
        if (maxStep !== undefined) {
          maxStepRef.current = maxStep;
          onUpdateSubscriptionCursor(conversationId, maxStep);
        }
        return next;
      });
    }
    if (livePatch.runState) {
      setRunState(livePatch.runState);
    }
    if (livePatch.title || livePatch.summary || livePatch.runState) {
      setConversation((prev) =>
        prev
          ? {
              ...prev,
              ...(livePatch.title ? { title: livePatch.title } : {}),
              ...(livePatch.summary ? { summary: livePatch.summary } : {}),
              ...(livePatch.runState ? { runState: livePatch.runState } : {}),
            }
          : prev,
      );
    }
  }, [conversationId, livePatch, onUpdateSubscriptionCursor]);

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
    onConversationUpdated({ id: conversationId, runState: 'RUN_STATE_RUNNING' });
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
        })
        .catch(() => {
          // WS stream remains primary
        });
    }, 900);
  }, [conversationId, onConversationUpdated, onUpdateSubscriptionCursor]);

  const displayTitle = conversation
    ? getConversationDisplayTitle(conversation)
    : `对话 #${conversationId.slice(0, 8)}`;

  const resolvedProjectName = conversation?.projectName || projectName;
  const runTone =
    runState === 'RUN_STATE_RUNNING'
      ? 'running'
      : runState === 'RUN_STATE_CANCELLING'
        ? 'warn'
        : 'idle';

  return (
    <div className="app-shell">
      <header className="detail-header">
        <div className="detail-header-inner">
          <div className="detail-top-row">
            <button
              type="button"
              className="icon-btn"
              onClick={onBack}
              aria-label="返回对话列表"
            >
              <IconBack size={20} />
            </button>

            <div className="detail-title-group">
              <h1 className="detail-title" title={displayTitle}>
                {displayTitle}
              </h1>
              {resolvedProjectName && (
                <div className="detail-subtitle">{resolvedProjectName}</div>
              )}
            </div>

            <div className="detail-badges">
              {readOnly && (
                <span className="readonly-icon-pill" title="只读监控模式" aria-label="只读监控模式">
                  <IconLock size={12} />
                </span>
              )}
              <span className={`run-badge run-badge-${runTone}`}>
                {runState === 'RUN_STATE_RUNNING' && (
                  <span className="pulse-dot" aria-hidden="true" />
                )}
                <span>{getRunStateLabel(runState)}</span>
              </span>
              <span
                className={`status-dot dot-${wsStatus === 'connected' ? 'ok' : wsStatus === 'offline' ? 'muted' : 'warn'}`}
                title={
                  wsStatus === 'connected'
                    ? '实时连接'
                    : wsStatus === 'offline'
                      ? '离线'
                      : '重连中'
                }
                aria-label={
                  wsStatus === 'connected'
                    ? '实时连接'
                    : wsStatus === 'offline'
                      ? '离线'
                      : '重连中'
                }
              />
            </div>
          </div>

          <div className="detail-tabs" role="tablist" aria-label="对话视图切换">
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'chat'}
              className={`detail-tab ${activeTab === 'chat' ? 'active' : ''}`}
              onClick={() => setActiveTab('chat')}
            >
              对话
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'artifacts'}
              className={`detail-tab ${activeTab === 'artifacts' ? 'active' : ''}`}
              onClick={() => setActiveTab('artifacts')}
            >
              产出物
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'diff'}
              className={`detail-tab ${activeTab === 'diff' ? 'active' : ''}`}
              onClick={() => setActiveTab('diff')}
            >
              Git Diff
            </button>
          </div>
        </div>
      </header>

      {activeTab === 'chat' && (
        <ChatTab
          conversationId={conversationId}
          entries={entries}
          runState={runState}
          loading={loading}
          loadingOlder={loadingOlder}
          hasMore={hasMore}
          error={error}
          readOnly={readOnly}
          capabilities={capabilities}
          onLoadOlder={() => void handleLoadOlder()}
          onRetryLoad={() => void loadInitialTranscript()}
          onMessageSent={handleMessageSent}
        />
      )}

      {activeTab === 'artifacts' && <ArtifactsTab conversationId={conversationId} />}

      {activeTab === 'diff' && <GitDiffTab projectId={conversation?.projectId} />}
    </div>
  );
}
