import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { MOBILE_ROUTES } from '../shared/protocol.js';
import type {
  BackendCapabilities,
  ConversationSummary,
  DeviceRecord,
  PairExchangeResponse,
  ProjectSummary,
  SessionMeResponse,
  WsServerEvent,
} from '../shared/types.js';
import {
  getFriendlyErrorMessage,
  getSessionMe,
  listConversations,
  listProjects,
  logoutSession,
  setCsrfToken,
  setUnauthorizedHandler,
} from './api.js';
import { getInitialPairBootstrap } from './bootstrap.js';
import { parsePairCodeFromHash } from './utils.js';
import {
  ConversationDetailView,
  type LiveTranscriptPatch,
} from './components/ConversationDetailView.js';
import {
  ConversationListView,
  type ThemeMode,
} from './components/ConversationListView.js';
import { PairScreen, type UnpairedNoticeKind } from './components/PairScreen.js';
import { MobileWsClient, type WsConnectionStatus } from './ws.js';

type RouteState =
  | { kind: 'pair' }
  | { kind: 'home' }
  | { kind: 'conversation'; id: string };

interface SessionState {
  device: DeviceRecord;
  /** Stored ONLY in React/module memory; never in localStorage or sessionStorage. */
  csrfToken: string;
  readOnly: boolean;
  capabilities: BackendCapabilities;
}

const THEME_STORAGE_KEY = 'agy_mobile_theme';

function parseRoute(pathname: string): RouteState {
  if (pathname === MOBILE_ROUTES.PAIR_PAGE) {
    return { kind: 'pair' };
  }
  const match = /^\/c\/([^/]+)$/.exec(pathname);
  if (match && match[1]) {
    try {
      return { kind: 'conversation', id: decodeURIComponent(match[1]) };
    } catch {
      return { kind: 'conversation', id: match[1] };
    }
  }
  return { kind: 'home' };
}

function loadThemePreference(): ThemeMode {
  try {
    const saved = window.localStorage.getItem(THEME_STORAGE_KEY);
    if (saved === 'dark' || saved === 'light' || saved === 'auto') {
      return saved;
    }
  } catch {
    // ignore storage errors
  }
  return 'auto';
}

function applyThemeToDocument(mode: ThemeMode): void {
  const root = document.documentElement;
  if (mode === 'auto') {
    root.removeAttribute('data-theme');
  } else {
    root.setAttribute('data-theme', mode);
  }

  const prefersDark =
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-color-scheme: dark)').matches;
  const effectiveDark = mode === 'dark' || (mode === 'auto' && prefersDark);
  const color = effectiveDark ? '#0b0e14' : '#f5f7fb';

  const metas = document.querySelectorAll('meta[name="theme-color"]');
  metas.forEach((meta) => {
    if (!meta.hasAttribute('media') || mode !== 'auto') {
      meta.setAttribute('content', color);
    }
  });
}

export function App() {
  const initialBootstrap = useMemo(() => getInitialPairBootstrap(), []);

  const [pairState, setPairState] = useState<{ code: string | null; attemptKey: number }>(() => ({
    code: initialBootstrap.code,
    attemptKey: 1,
  }));
  const [route, setRoute] = useState<RouteState>(() => parseRoute(window.location.pathname));
  const [authStatus, setAuthStatus] = useState<'checking' | 'authenticated' | 'unpaired'>(() =>
    initialBootstrap.isPairRoute ? 'unpaired' : 'checking',
  );
  const [session, setSession] = useState<SessionState | null>(null);
  const [unpairedNotice, setUnpairedNotice] = useState<{
    kind: UnpairedNoticeKind;
    message?: string | null;
  }>({ kind: null });

  const [themeMode, setThemeMode] = useState<ThemeMode>(loadThemePreference);
  const [wsStatus, setWsStatus] = useState<WsConnectionStatus>('offline');

  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [conversations, setConversations] = useState<ConversationSummary[]>([]);
  const [selectedProjectId, setSelectedProjectId] = useState('');
  const [nextPageToken, setNextPageToken] = useState<string | undefined>(undefined);
  const [listLoading, setListLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [listError, setListError] = useState<string | null>(null);

  const [livePatch, setLivePatch] = useState<LiveTranscriptPatch | null>(null);
  const patchSeqRef = useRef(0);
  const wsRef = useRef<MobileWsClient | null>(null);

  // Apply theme to <html>
  useEffect(() => {
    applyThemeToDocument(themeMode);
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, themeMode);
    } catch {
      // ignore
    }
  }, [themeMode]);

  // Listen to browser back/forward navigation & in-tab QR rescan `#c=...` hash changes
  useEffect(() => {
    const consumePairHashIfPresent = () => {
      if (window.location.pathname === MOBILE_ROUTES.PAIR_PAGE && window.location.hash) {
        const freshCode = parsePairCodeFromHash(window.location.hash);
        window.history.replaceState(null, '', MOBILE_ROUTES.PAIR_PAGE);
        if (freshCode) {
          setPairState((prev) => ({ code: freshCode, attemptKey: prev.attemptKey + 1 }));
          setAuthStatus('unpaired');
          setRoute({ kind: 'pair' });
          return true;
        }
      }
      return false;
    };

    const onPopState = () => {
      if (!consumePairHashIfPresent()) {
        setRoute(parseRoute(window.location.pathname));
      }
    };
    const onHashChange = () => {
      consumePairHashIfPresent();
    };

    window.addEventListener('popstate', onPopState);
    window.addEventListener('hashchange', onHashChange);
    return () => {
      window.removeEventListener('popstate', onPopState);
      window.removeEventListener('hashchange', onHashChange);
    };
  }, []);

  const navigate = useCallback((path: string, replace = false) => {
    if (window.location.pathname !== path) {
      if (replace) {
        window.history.replaceState(null, '', path);
      } else {
        window.history.pushState(null, '', path);
      }
    }
    setRoute(parseRoute(path));
  }, []);

  const dropToUnpaired = useCallback(
    (kind: UnpairedNoticeKind, message?: string | null) => {
      wsRef.current?.stop();
      setCsrfToken(null);
      setSession(null);
      setAuthStatus('unpaired');
      setWsStatus('offline');
      setUnpairedNotice({ kind, message });
      if (window.location.pathname !== '/') {
        window.history.replaceState(null, '', '/');
      }
      setRoute({ kind: 'home' });
    },
    [],
  );

  // Register global 401 interceptor
  useEffect(() => {
    setUnauthorizedHandler((code) => {
      dropToUnpaired(
        code === 'REVOKED' ? 'revoked' : 'expired',
        code === 'REVOKED' ? '该设备已在桌面端被撤销访问权限。' : undefined,
      );
    });
    return () => setUnauthorizedHandler(null);
  }, [dropToUnpaired]);

  const handleAuthenticated = useCallback(
    (data: PairExchangeResponse | SessionMeResponse, replaceToHome: boolean) => {
      setCsrfToken(data.csrfToken);
      setSession({
        device: data.device,
        csrfToken: data.csrfToken,
        readOnly: data.readOnly,
        capabilities: data.capabilities,
      });
      setUnpairedNotice({ kind: null });
      setAuthStatus('authenticated');
      if (replaceToHome) {
        navigate('/', true);
      }
    },
    [navigate],
  );

  const checkSession = useCallback(async () => {
    setAuthStatus('checking');
    try {
      const me = await getSessionMe();
      handleAuthenticated(me, window.location.pathname === MOBILE_ROUTES.PAIR_PAGE);
    } catch {
      setCsrfToken(null);
      setSession(null);
      setAuthStatus('unpaired');
    }
  }, [handleAuthenticated]);

  // Initial session restoration on non-/pair routes
  useEffect(() => {
    if (initialBootstrap.isPairRoute) return;
    void checkSession();
  }, [initialBootstrap.isPairRoute, checkSession]);

  // Load projects & conversations once authenticated
  const refreshHomeData = useCallback(
    async (projectIdOverride?: string) => {
      const targetProject =
        projectIdOverride !== undefined ? projectIdOverride : selectedProjectId;
      setListLoading(true);
      setListError(null);
      try {
        const [projList, convPage] = await Promise.all([
          listProjects(),
          listConversations({
            projectId: targetProject || undefined,
            pageSize: 40,
          }),
        ]);
        setProjects(projList);
        setConversations(convPage.conversations);
        setNextPageToken(convPage.nextPageToken);
      } catch (err) {
        setListError(getFriendlyErrorMessage(err));
      } finally {
        setListLoading(false);
      }
    },
    [selectedProjectId],
  );

  useEffect(() => {
    if (authStatus !== 'authenticated') return;
    void refreshHomeData();
  }, [authStatus, refreshHomeData]);

  const handleSelectProject = useCallback(
    (projectId: string) => {
      setSelectedProjectId(projectId);
      setNextPageToken(undefined);
    },
    [],
  );

  const handleLoadMore = useCallback(async () => {
    if (!nextPageToken || loadingMore) return;
    setLoadingMore(true);
    try {
      const page = await listConversations({
        projectId: selectedProjectId || undefined,
        pageSize: 40,
        pageToken: nextPageToken,
      });
      setConversations((prev) => {
        const seen = new Set(prev.map((c) => c.id));
        const merged = [...prev];
        for (const item of page.conversations) {
          if (!seen.has(item.id)) {
            merged.push(item);
          }
        }
        return merged;
      });
      setNextPageToken(page.nextPageToken);
    } catch (err) {
      setListError(getFriendlyErrorMessage(err));
    } finally {
      setLoadingMore(false);
    }
  }, [loadingMore, nextPageToken, selectedProjectId]);

  // Handle incoming WS events
  const handleWsEvent = useCallback((evt: WsServerEvent) => {
    switch (evt.type) {
      case 'hello':
        setSession((prev) =>
          prev
            ? {
                ...prev,
                readOnly: evt.readOnly,
                capabilities: evt.capabilities,
              }
            : prev,
        );
        break;

      case 'bridge_settings':
        setSession((prev) => (prev ? { ...prev, readOnly: evt.readOnly } : prev));
        break;

      case 'transcript_entries':
        patchSeqRef.current += 1;
        setLivePatch({
          conversationId: evt.conversationId,
          entries: evt.entries,
          runState: evt.runState,
          reset: evt.reset,
          seq: patchSeqRef.current,
        });
        setConversations((prev) =>
          prev.map((c) =>
            c.id === evt.conversationId
              ? { ...c, runState: evt.runState, updateTime: new Date().toISOString() }
              : c,
          ),
        );
        break;

      case 'conversation_state':
        patchSeqRef.current += 1;
        setLivePatch({
          conversationId: evt.conversationId,
          runState: evt.runState,
          title: evt.title,
          summary: evt.summary,
          seq: patchSeqRef.current,
        });
        setConversations((prev) =>
          prev.map((c) =>
            c.id === evt.conversationId
              ? {
                  ...c,
                  runState: evt.runState,
                  updateTime: evt.updateTime || c.updateTime,
                  ...(evt.title ? { title: evt.title } : {}),
                  ...(evt.summary ? { summary: evt.summary } : {}),
                }
              : c,
          ),
        );
        break;

      case 'pong':
      case 'error':
      case 'revoked':
        break;
    }
  }, []);

  // Manage authenticated WebSocket lifecycle
  useEffect(() => {
    if (authStatus !== 'authenticated') {
      wsRef.current?.stop();
      wsRef.current = null;
      return;
    }

    const client = new MobileWsClient({
      onStatusChange: (s) => setWsStatus(s),
      onEvent: handleWsEvent,
      onAuthFailure: (reason, detail) => {
        dropToUnpaired(reason === 'revoked' ? 'revoked' : 'expired', detail);
      },
    });
    wsRef.current = client;
    client.start();

    return () => {
      client.stop();
      if (wsRef.current === client) {
        wsRef.current = null;
      }
    };
  }, [authStatus, handleWsEvent, dropToUnpaired]);

  const handleSubscribeConversation = useCallback(
    (conversationId: string, afterStepIndex?: number) => {
      wsRef.current?.subscribe(conversationId, afterStepIndex);
    },
    [],
  );

  const handleUpdateSubscriptionCursor = useCallback(
    (conversationId: string, afterStepIndex: number) => {
      wsRef.current?.updateSubscriptionCursor(conversationId, afterStepIndex);
    },
    [],
  );

  const handleUnsubscribeConversation = useCallback((conversationId: string) => {
    wsRef.current?.unsubscribe(conversationId);
  }, []);

  const handleConversationUpdated = useCallback(
    (patch: Partial<ConversationSummary> & { id: string }) => {
      setConversations((prev) => {
        const idx = prev.findIndex((c) => c.id === patch.id);
        if (idx === -1) return prev;
        const next = [...prev];
        next[idx] = { ...next[idx], ...patch };
        return next;
      });
    },
    [],
  );

  const handleOpenConversation = useCallback(
    (conv: ConversationSummary) => {
      navigate(`/c/${encodeURIComponent(conv.id)}`);
    },
    [navigate],
  );

  const handleCreatedConversation = useCallback(
    (conv: ConversationSummary) => {
      setConversations((prev) => [conv, ...prev.filter((c) => c.id !== conv.id)]);
      navigate(`/c/${encodeURIComponent(conv.id)}`);
    },
    [navigate],
  );

  const handleCycleTheme = useCallback(() => {
    setThemeMode((prev) => (prev === 'auto' ? 'dark' : prev === 'dark' ? 'light' : 'auto'));
  }, []);

  const handleLogout = useCallback(async () => {
    try {
      await logoutSession();
    } catch {
      // Clear local session even if server already revoked it
    }
    dropToUnpaired('logged_out');
  }, [dropToUnpaired]);

  // 1. Direct QR `/pair` bootstrap route
  if (route.kind === 'pair' && authStatus !== 'authenticated') {
    return (
      <PairScreen
        mode="pair"
        pairCode={pairState.code}
        pairAttemptKey={pairState.attemptKey}
        noticeKind={unpairedNotice.kind}
        noticeMessage={unpairedNotice.message}
        onAuthenticated={handleAuthenticated}
        onRetrySessionCheck={() => void checkSession()}
      />
    );
  }

  // 2. Initial session check splash
  if (authStatus === 'checking') {
    return (
      <div className="app-shell">
        <div className="boot-center" role="status" aria-live="polite">
          <div className="spinner" />
          <div className="boot-text">正在恢复连接…</div>
        </div>
      </div>
    );
  }

  // 3. Unpaired / revoked / logged-out onboarding screen
  if (authStatus !== 'authenticated' || !session) {
    return (
      <PairScreen
        mode="unpaired"
        pairCode={null}
        noticeKind={unpairedNotice.kind}
        noticeMessage={unpairedNotice.message}
        onAuthenticated={handleAuthenticated}
        onRetrySessionCheck={() => void checkSession()}
      />
    );
  }

  // 4. Conversation detail view
  if (route.kind === 'conversation') {
    const activeConv = conversations.find((c) => c.id === route.id) ?? null;
    const projName = activeConv?.projectId
      ? projects.find((p) => p.id === activeConv.projectId)?.name
      : undefined;

    return (
      <ConversationDetailView
        conversationId={route.id}
        initialConversation={activeConv}
        projectName={projName}
        readOnly={session.readOnly}
        capabilities={session.capabilities}
        wsStatus={wsStatus}
        livePatch={livePatch}
        onBack={() => navigate('/')}
        onSubscribeConversation={handleSubscribeConversation}
        onUpdateSubscriptionCursor={handleUpdateSubscriptionCursor}
        onUnsubscribeConversation={handleUnsubscribeConversation}
        onConversationUpdated={handleConversationUpdated}
      />
    );
  }

  // 5. Home: conversation list view
  return (
    <ConversationListView
      device={session.device}
      readOnly={session.readOnly}
      capabilities={session.capabilities}
      wsStatus={wsStatus}
      themeMode={themeMode}
      projects={projects}
      conversations={conversations}
      selectedProjectId={selectedProjectId}
      loading={listLoading}
      loadingMore={loadingMore}
      hasMore={Boolean(nextPageToken)}
      error={listError}
      onSelectProject={handleSelectProject}
      onRefresh={() => void refreshHomeData()}
      onLoadMore={() => void handleLoadMore()}
      onOpenConversation={handleOpenConversation}
      onCreatedConversation={handleCreatedConversation}
      onCycleTheme={handleCycleTheme}
      onReconnectWs={() => wsRef.current?.reconnectNow()}
      onLogout={handleLogout}
    />
  );
}
