import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  DEFAULT_MODEL_ID,
  DEFAULT_PROJECT_MODE,
  MOBILE_ROUTES,
} from '../shared/protocol.js';
import type {
  BackendCapabilities,
  ConversationQueueState,
  ConversationSummary,
  DefaultProjectMode,
  DeviceRecord,
  PairExchangeResponse,
  ProjectSummary,
  SessionMeResponse,
  TranscriptImage,
  WsServerEvent,
} from '../shared/types.js';
import {
  classifySessionCheckError,
  getFriendlyErrorMessage,
  getSessionMe,
  listConversations,
  listProjects,
  logoutSession,
  setCsrfToken,
  setUnauthorizedHandler,
  updateSettings,
} from './api.js';
import { getInitialPairBootstrap } from './bootstrap.js';
import {
  ActiveChatView,
  type LiveTranscriptPatch,
} from './components/ActiveChatView.js';
import type { OptimisticPromptHint } from './components/ChatTab.js';
import { HistoryDrawer } from './components/HistoryDrawer.js';
import { LogoutConfirmModal } from './components/LogoutConfirmModal.js';
import { ModelPickerSheet } from './components/ModelPickerSheet.js';
import { NewChatView } from './components/NewChatView.js';
import { PairScreen, type UnpairedNoticeKind } from './components/PairScreen.js';
import { ProjectPickerSheet } from './components/ProjectPickerSheet.js';
import { SettingsSheet } from './components/SettingsSheet.js';
import {
  getModelShortLabel,
  isRealProjectId,
  parsePairCodeFromHash,
  resolveDraftProjectAfterFilterChange,
  resolveNewChatDraftProjectId,
  type ThemeMode,
} from './utils.js';
import { MobileWsClient, type WsConnectionStatus } from './ws.js';

type RouteState =
  | { kind: 'pair' }
  | { kind: 'home' }
  | { kind: 'conversation'; id: string };

type ActiveOverlay = null | 'drawer' | 'model' | 'project' | 'settings' | 'logout';

interface SessionState {
  device: DeviceRecord;
  /** Stored ONLY in React/module memory; never in localStorage or sessionStorage. */
  csrfToken: string;
  readOnly: boolean;
  defaultModel: string;
  defaultProjectMode: DefaultProjectMode;
  capabilities: BackendCapabilities;
}

const THEME_STORAGE_KEY = 'agy_mobile_theme';
const LAST_PROJECT_STORAGE_KEY = 'agy_mobile_last_project_id';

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

function loadLastProjectId(): string {
  try {
    const saved = window.localStorage.getItem(LAST_PROJECT_STORAGE_KEY);
    if (saved && isRealProjectId(saved)) {
      return saved;
    }
  } catch {
    // ignore storage errors
  }
  return '';
}

function saveLastProjectId(projectId: string): void {
  try {
    if (isRealProjectId(projectId)) {
      window.localStorage.setItem(LAST_PROJECT_STORAGE_KEY, projectId);
    } else {
      window.localStorage.removeItem(LAST_PROJECT_STORAGE_KEY);
    }
  } catch {
    // ignore storage errors
  }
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
  const color = effectiveDark ? '#0b0e14' : '#f8fafc';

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
  const [authStatus, setAuthStatus] = useState<
    'checking' | 'authenticated' | 'unpaired' | 'unreachable'
  >(() => (initialBootstrap.isPairRoute ? 'unpaired' : 'checking'));
  const [session, setSession] = useState<SessionState | null>(null);
  const [unpairedNotice, setUnpairedNotice] = useState<{
    kind: UnpairedNoticeKind;
    message?: string | null;
  }>({ kind: null });
  const [unreachableInfo, setUnreachableInfo] = useState<{
    status: number;
    code: string;
    message: string;
  } | null>(null);

  const [themeMode, setThemeMode] = useState<ThemeMode>(loadThemePreference);
  const [wsStatus, setWsStatus] = useState<WsConnectionStatus>('offline');

  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [conversations, setConversations] = useState<ConversationSummary[]>([]);
  const [drawerFilterProjectId, setDrawerFilterProjectId] = useState('');
  const [loadedFilterProjectId, setLoadedFilterProjectId] = useState<string | null>(null);
  const [nextPageToken, setNextPageToken] = useState<string | undefined>(undefined);
  const [listLoading, setListLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [listError, setListError] = useState<string | null>(null);

  const fetchSeqRef = useRef(0);
  const listAbortRef = useRef<AbortController | null>(null);
  const drawerFilterProjectIdRef = useRef('');

  // Zero-modal New Chat draft preferences
  const [draftModelOverride, setDraftModelOverride] = useState<string | null>(null);
  const [draftProjectId, setDraftProjectId] = useState<string>(loadLastProjectId);
  const draftProjectIdRef = useRef(draftProjectId);
  draftProjectIdRef.current = draftProjectId;
  const defaultProjectModeRef = useRef<DefaultProjectMode>(DEFAULT_PROJECT_MODE);
  const [optimisticPrompt, setOptimisticPrompt] = useState<OptimisticPromptHint | null>(null);

  // Overlays & settings persistence state
  const [overlay, setOverlay] = useState<ActiveOverlay>(null);
  const [savingSettings, setSavingSettings] = useState(false);
  const [settingsError, setSettingsError] = useState<string | null>(null);

  // Lightweight floating toast
  const [toastMessage, setToastMessage] = useState<string | null>(null);
  const toastTimerRef = useRef<number | null>(null);

  const [livePatches, setLivePatches] = useState<LiveTranscriptPatch[]>([]);
  const [liveQueue, setLiveQueue] = useState<ConversationQueueState | null>(null);
  const patchSeqRef = useRef(0);
  const wsRef = useRef<MobileWsClient | null>(null);

  const showToast = useCallback((message: string) => {
    setToastMessage(message);
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = window.setTimeout(() => {
      setToastMessage(null);
      toastTimerRef.current = null;
    }, 2400);
  }, []);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
    };
  }, []);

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
        setOverlay(null);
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
      fetchSeqRef.current += 1;
      listAbortRef.current?.abort();
      listAbortRef.current = null;
      drawerFilterProjectIdRef.current = '';
      defaultProjectModeRef.current = DEFAULT_PROJECT_MODE;
      setDrawerFilterProjectId('');
      setLoadedFilterProjectId(null);
      setConversations([]);
      setNextPageToken(undefined);
      setListLoading(false);
      setLoadingMore(false);
      setListError(null);
      setCsrfToken(null);
      setSession(null);
      setOverlay(null);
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
      const nextDefaultModel = data.defaultModel?.trim() || DEFAULT_MODEL_ID;
      const nextProjectMode: DefaultProjectMode =
        data.defaultProjectMode === 'none' || data.defaultProjectMode === 'remember_last'
          ? data.defaultProjectMode
          : DEFAULT_PROJECT_MODE;

      defaultProjectModeRef.current = nextProjectMode;
      setCsrfToken(data.csrfToken);
      setSession({
        device: data.device,
        csrfToken: data.csrfToken,
        readOnly: data.readOnly,
        defaultModel: nextDefaultModel,
        defaultProjectMode: nextProjectMode,
        capabilities: data.capabilities,
      });
      const initialDraftProject = nextProjectMode === 'none' ? '' : loadLastProjectId();
      draftProjectIdRef.current = initialDraftProject;
      setDraftProjectId(initialDraftProject);
      setDraftModelOverride(null);
      setUnpairedNotice({ kind: null });
      setUnreachableInfo(null);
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
    } catch (err) {
      setCsrfToken(null);
      setSession(null);
      const classified = classifySessionCheckError(err);
      if (classified.kind === 'unreachable') {
        setUnreachableInfo({
          status: classified.status,
          code: classified.code,
          message: classified.message,
        });
        setAuthStatus('unreachable');
      } else {
        setUnreachableInfo(null);
        setUnpairedNotice({
          kind: classified.noticeKind,
          message: classified.message,
        });
        setAuthStatus('unpaired');
      }
    }
  }, [handleAuthenticated]);

  // Initial session restoration on non-/pair routes
  useEffect(() => {
    if (initialBootstrap.isPairRoute) return;
    void checkSession();
  }, [initialBootstrap.isPairRoute, checkSession]);

  // Load projects & conversations from server (guarded by monotonic fetchSeqRef + AbortController)
  const fetchDrawerConversations = useCallback(
    async (projectId: string, options?: { refreshProjects?: boolean }) => {
      const seq = ++fetchSeqRef.current;
      listAbortRef.current?.abort();
      const controller = new AbortController();
      listAbortRef.current = controller;

      setListLoading(true);
      setLoadingMore(false);
      setListError(null);
      setNextPageToken(undefined);

      try {
        if (options?.refreshProjects) {
          const [projList, convPage] = await Promise.all([
            listProjects(),
            listConversations({
              projectId: projectId || undefined,
              pageSize: 50,
              signal: controller.signal,
            }),
          ]);
          if (seq !== fetchSeqRef.current) return;
          setProjects(projList);
          setConversations(convPage.conversations);
          setLoadedFilterProjectId(projectId);
          setNextPageToken(convPage.nextPageToken);
        } else {
          const convPage = await listConversations({
            projectId: projectId || undefined,
            pageSize: 50,
            signal: controller.signal,
          });
          if (seq !== fetchSeqRef.current) return;
          setConversations(convPage.conversations);
          setLoadedFilterProjectId(projectId);
          setNextPageToken(convPage.nextPageToken);
        }
      } catch (err) {
        if (seq !== fetchSeqRef.current) return;
        if (err instanceof DOMException && err.name === 'AbortError') return;
        setListError(getFriendlyErrorMessage(err));
      } finally {
        if (seq === fetchSeqRef.current) {
          setListLoading(false);
        }
      }
    },
    [],
  );

  useEffect(() => {
    if (authStatus !== 'authenticated') {
      fetchSeqRef.current += 1;
      listAbortRef.current?.abort();
      listAbortRef.current = null;
      return;
    }
    void fetchDrawerConversations(drawerFilterProjectIdRef.current, {
      refreshProjects: true,
    });
  }, [authStatus, fetchDrawerConversations]);

  useEffect(() => {
    return () => {
      listAbortRef.current?.abort();
    };
  }, []);

  // Keep draftProjectId valid if a previously saved project no longer exists
  useEffect(() => {
    if (!draftProjectId || projects.length === 0) return;
    const exists = projects.some((p) => p.id === draftProjectId);
    if (!exists) {
      setDraftProjectId('');
    }
  }, [draftProjectId, projects]);

  const handleSelectProjectFilter = useCallback(
    (projectId: string) => {
      drawerFilterProjectIdRef.current = projectId;
      setDrawerFilterProjectId(projectId);
      const nextDraft = resolveDraftProjectAfterFilterChange(
        projectId,
        draftProjectIdRef.current,
      );
      if (nextDraft !== draftProjectIdRef.current) {
        draftProjectIdRef.current = nextDraft;
        setDraftProjectId(nextDraft);
      }
      if (isRealProjectId(projectId) && defaultProjectModeRef.current === 'remember_last') {
        saveLastProjectId(projectId);
      }
      void fetchDrawerConversations(projectId);
    },
    [fetchDrawerConversations],
  );

  const handleRefreshDrawer = useCallback(() => {
    void fetchDrawerConversations(drawerFilterProjectIdRef.current, {
      refreshProjects: true,
    });
  }, [fetchDrawerConversations]);

  const handleLoadMore = useCallback(async () => {
    if (!nextPageToken || loadingMore || listLoading) return;
    const seq = fetchSeqRef.current;
    const activeProject = drawerFilterProjectIdRef.current;
    setLoadingMore(true);
    setListError(null);
    try {
      const page = await listConversations({
        projectId: activeProject || undefined,
        pageSize: 50,
        pageToken: nextPageToken,
      });
      if (seq !== fetchSeqRef.current) return;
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
      if (seq !== fetchSeqRef.current) return;
      setListError(getFriendlyErrorMessage(err));
    } finally {
      if (seq === fetchSeqRef.current) {
        setLoadingMore(false);
      }
    }
  }, [listLoading, loadingMore, nextPageToken]);

  // Handle incoming WS events — including live defaultModel & defaultProjectMode sync
  const handleWsEvent = useCallback((evt: WsServerEvent) => {
    switch (evt.type) {
      case 'hello': {
        const nextProjectMode: DefaultProjectMode =
          evt.defaultProjectMode === 'none' || evt.defaultProjectMode === 'remember_last'
            ? evt.defaultProjectMode
            : defaultProjectModeRef.current;
        const prevProjectMode = defaultProjectModeRef.current;
        defaultProjectModeRef.current = nextProjectMode;
        setSession((prev) =>
          prev
            ? {
                ...prev,
                readOnly: evt.readOnly,
                defaultModel: evt.defaultModel?.trim() || prev.defaultModel,
                defaultProjectMode: nextProjectMode,
                capabilities: evt.capabilities,
              }
            : prev,
        );
        if (nextProjectMode === 'none' && prevProjectMode !== 'none') {
          draftProjectIdRef.current = '';
          setDraftProjectId('');
        }
        break;
      }

      case 'bridge_settings': {
        const nextProjectMode: DefaultProjectMode =
          evt.defaultProjectMode === 'none' || evt.defaultProjectMode === 'remember_last'
            ? evt.defaultProjectMode
            : defaultProjectModeRef.current;
        const prevProjectMode = defaultProjectModeRef.current;
        defaultProjectModeRef.current = nextProjectMode;
        setSession((prev) =>
          prev
            ? {
                ...prev,
                readOnly: evt.readOnly,
                defaultModel: evt.defaultModel?.trim() || prev.defaultModel,
                defaultProjectMode: nextProjectMode,
              }
            : prev,
        );
        if (nextProjectMode === 'none' && prevProjectMode !== 'none') {
          draftProjectIdRef.current = '';
          setDraftProjectId('');
        }
        break;
      }

      case 'transcript_entries': {
        patchSeqRef.current += 1;
        const nextSubagentCount = evt.activeSubagentCount ?? 0;
        const nextWaitingForSubagents = Boolean(evt.waitingForSubagents);
        const nextPatch: LiveTranscriptPatch = {
          conversationId: evt.conversationId,
          entries: evt.entries,
          runState: evt.runState,
          activeSubagentCount: nextSubagentCount,
          waitingForSubagents: nextWaitingForSubagents,
          reset: evt.reset,
          seq: patchSeqRef.current,
        };
        setLivePatches((prev) => [...prev.slice(-49), nextPatch]);
        setConversations((prev) =>
          prev.map((c) =>
            c.id === evt.conversationId
              ? {
                  ...c,
                  runState: evt.runState,
                  activeSubagentCount: nextSubagentCount > 0 ? nextSubagentCount : undefined,
                  waitingForSubagents: nextWaitingForSubagents ? true : undefined,
                  updateTime: new Date().toISOString(),
                }
              : c,
          ),
        );
        break;
      }

      case 'conversation_state': {
        patchSeqRef.current += 1;
        const nextSubagentCount = evt.activeSubagentCount ?? 0;
        const nextWaitingForSubagents = Boolean(evt.waitingForSubagents);
        const nextPatch: LiveTranscriptPatch = {
          conversationId: evt.conversationId,
          runState: evt.runState,
          activeSubagentCount: nextSubagentCount,
          waitingForSubagents: nextWaitingForSubagents,
          title: evt.title,
          summary: evt.summary,
          seq: patchSeqRef.current,
        };
        setLivePatches((prev) => [...prev.slice(-49), nextPatch]);
        setConversations((prev) =>
          prev.map((c) =>
            c.id === evt.conversationId
              ? {
                  ...c,
                  runState: evt.runState,
                  activeSubagentCount: nextSubagentCount > 0 ? nextSubagentCount : undefined,
                  waitingForSubagents: nextWaitingForSubagents ? true : undefined,
                  updateTime: evt.updateTime || c.updateTime,
                  ...(evt.title ? { title: evt.title } : {}),
                  ...(evt.summary ? { summary: evt.summary } : {}),
                }
              : c,
          ),
        );
        break;
      }

      case 'conversation_queue':
        setLiveQueue({
          conversationId: evt.conversationId,
          items: evt.items,
          paused: evt.paused,
          lastError: evt.lastError ?? null,
        });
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
      setOverlay(null);
      setOptimisticPrompt(null);
      navigate(`/c/${encodeURIComponent(conv.id)}`);
    },
    [navigate],
  );

  const handleStartNewChat = useCallback(
    (source: 'drawer' | 'header' = 'header') => {
      setDraftModelOverride(null);
      setOptimisticPrompt(null);
      const mode = session?.defaultProjectMode ?? DEFAULT_PROJECT_MODE;
      const nextProjectId = resolveNewChatDraftProjectId({
        source,
        drawerFilterProjectId: drawerFilterProjectIdRef.current,
        currentDraftProjectId: draftProjectIdRef.current,
        lastProjectId: loadLastProjectId(),
        defaultProjectMode: mode,
        projects,
      });
      draftProjectIdRef.current = nextProjectId;
      setDraftProjectId(nextProjectId);
      if (mode === 'remember_last' && source === 'drawer' && isRealProjectId(nextProjectId)) {
        saveLastProjectId(nextProjectId);
      }
      setOverlay(null);
      navigate('/');
    },
    [navigate, projects, session?.defaultProjectMode],
  );

  const handleCreatedConversation = useCallback(
    (
      conv: ConversationSummary,
      meta: { prompt: string; model: string; images?: TranscriptImage[] },
    ) => {
      if (session?.defaultProjectMode === 'remember_last') {
        saveLastProjectId(draftProjectId);
      }
      const activeFilter = drawerFilterProjectIdRef.current;
      if (!activeFilter || conv.projectId === activeFilter) {
        setConversations((prev) => [conv, ...prev.filter((c) => c.id !== conv.id)]);
      }
      setOptimisticPrompt({
        conversationId: conv.id,
        prompt: meta.prompt,
        images: meta.images,
        model: meta.model,
        createdAt: new Date().toISOString(),
      });
      setDraftModelOverride(null);
      navigate(`/c/${encodeURIComponent(conv.id)}`);
    },
    [draftProjectId, navigate, session?.defaultProjectMode],
  );

  const handleSelectDraftModel = useCallback(
    (modelId: string) => {
      const defaultId = session?.defaultModel || DEFAULT_MODEL_ID;
      setDraftModelOverride(modelId === defaultId ? null : modelId);
      setOverlay(null);
      const suffix = modelId === defaultId ? '（默认）' : '（仅本次生效）';
      showToast(`已切换模型：${getModelShortLabel(modelId)}${suffix}`);
    },
    [session?.defaultModel, showToast],
  );

  const handleSelectDraftProject = useCallback(
    (projectId: string) => {
      draftProjectIdRef.current = projectId;
      setDraftProjectId(projectId);
      if (session?.defaultProjectMode === 'remember_last') {
        saveLastProjectId(projectId);
      }
      setOverlay(null);
      const name = projectId
        ? projects.find((p) => p.id === projectId)?.name || projectId
        : '未归属项目';
      showToast(`已切换项目：${name}`);
    },
    [projects, session?.defaultProjectMode, showToast],
  );

  const handleSetDefaultModel = useCallback(
    async (modelId: string): Promise<boolean> => {
      if (!session || session.readOnly || savingSettings) return false;
      setSavingSettings(true);
      setSettingsError(null);
      try {
        const updated = await updateSettings({ defaultModel: modelId });
        setSession((prev) =>
          prev
            ? {
                ...prev,
                readOnly: updated.readOnly,
                defaultModel: updated.defaultModel,
                defaultProjectMode: updated.defaultProjectMode,
              }
            : prev,
        );
        setDraftModelOverride(null);
        showToast(`默认模型已设为 ${getModelShortLabel(updated.defaultModel)} 并同步至桌面`);
        return true;
      } catch (err) {
        setSettingsError(getFriendlyErrorMessage(err));
        return false;
      } finally {
        setSavingSettings(false);
      }
    },
    [savingSettings, session, showToast],
  );

  const handleSetDefaultProjectMode = useCallback(
    async (mode: DefaultProjectMode): Promise<boolean> => {
      if (!session || session.readOnly || savingSettings) return false;
      setSavingSettings(true);
      setSettingsError(null);
      try {
        const updated = await updateSettings({ defaultProjectMode: mode });
        setSession((prev) =>
          prev
            ? {
                ...prev,
                readOnly: updated.readOnly,
                defaultModel: updated.defaultModel,
                defaultProjectMode: updated.defaultProjectMode,
              }
            : prev,
        );
        defaultProjectModeRef.current = updated.defaultProjectMode;
        if (updated.defaultProjectMode === 'none') {
          draftProjectIdRef.current = '';
          setDraftProjectId('');
        } else {
          const saved = loadLastProjectId();
          if (saved && projects.some((p) => p.id === saved)) {
            draftProjectIdRef.current = saved;
            setDraftProjectId(saved);
          }
        }
        showToast(
          updated.defaultProjectMode === 'remember_last'
            ? '新建将自动记住上次项目'
            : '新建将默认不归属项目',
        );
        return true;
      } catch (err) {
        setSettingsError(getFriendlyErrorMessage(err));
        return false;
      } finally {
        setSavingSettings(false);
      }
    },
    [projects, savingSettings, session, showToast],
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

  const openOverlay = useCallback((next: ActiveOverlay) => {
    setSettingsError(null);
    setOverlay(next);
  }, []);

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

  // 3. Desktop bridge unreachable / 502 / network offline screen (distinct from unpaired/401)
  if (authStatus === 'unreachable') {
    return (
      <PairScreen
        mode="unreachable"
        pairCode={null}
        noticeKind={null}
        unreachableInfo={unreachableInfo}
        onAuthenticated={handleAuthenticated}
        onRetrySessionCheck={() => void checkSession()}
        onSwitchToUnpaired={() => {
          setUnreachableInfo(null);
          setUnpairedNotice({ kind: null });
          setAuthStatus('unpaired');
        }}
      />
    );
  }

  // 4. Unpaired / revoked / logged-out onboarding screen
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

  const effectiveDraftModel = draftModelOverride ?? session.defaultModel;
  const selectedProjectName = draftProjectId
    ? projects.find((p) => p.id === draftProjectId)?.name ?? null
    : null;

  const activeConversationId = route.kind === 'conversation' ? route.id : null;
  const activeConv = activeConversationId
    ? conversations.find((c) => c.id === activeConversationId) ?? null
    : null;
  const activeProjName = activeConv?.projectId
    ? projects.find((p) => p.id === activeConv.projectId)?.name
    : undefined;

  return (
    <div className="app-shell">
      {route.kind === 'conversation' ? (
        <ActiveChatView
          conversationId={route.id}
          initialConversation={activeConv}
          projectName={activeProjName}
          defaultModel={session.defaultModel}
          optimisticPrompt={optimisticPrompt}
          readOnly={session.readOnly}
          capabilities={session.capabilities}
          wsStatus={wsStatus}
          livePatches={livePatches}
          liveQueue={liveQueue}
          onOpenDrawer={() => openOverlay('drawer')}
          onStartNewChat={() => handleStartNewChat('header')}
          onReconnectWs={() => wsRef.current?.reconnectNow()}
          onSubscribeConversation={handleSubscribeConversation}
          onUpdateSubscriptionCursor={handleUpdateSubscriptionCursor}
          onUnsubscribeConversation={handleUnsubscribeConversation}
          onConversationUpdated={handleConversationUpdated}
          onNotify={showToast}
        />
      ) : (
        <NewChatView
          wsStatus={wsStatus}
          readOnly={session.readOnly}
          capabilities={session.capabilities}
          defaultModel={session.defaultModel}
          selectedModel={effectiveDraftModel}
          selectedProjectId={draftProjectId}
          selectedProjectName={selectedProjectName}
          onOpenDrawer={() => openOverlay('drawer')}
          onOpenModelPicker={() => openOverlay('model')}
          onOpenProjectPicker={() => openOverlay('project')}
          onOpenSettings={() => openOverlay('settings')}
          onReconnectWs={() => wsRef.current?.reconnectNow()}
          onCreatedConversation={handleCreatedConversation}
          onNotify={showToast}
        />
      )}

      <HistoryDrawer
        open={overlay === 'drawer'}
        projects={projects}
        conversations={conversations}
        activeConversationId={activeConversationId}
        filterProjectId={drawerFilterProjectId}
        loadedFilterProjectId={loadedFilterProjectId}
        defaultModel={session.defaultModel}
        themeMode={themeMode}
        wsStatus={wsStatus}
        loading={listLoading}
        loadingMore={loadingMore}
        hasMore={Boolean(nextPageToken)}
        error={listError}
        onClose={() => setOverlay(null)}
        onNewChat={() => handleStartNewChat('drawer')}
        onOpenConversation={handleOpenConversation}
        onSelectProjectFilter={handleSelectProjectFilter}
        onRefresh={handleRefreshDrawer}
        onLoadMore={() => void handleLoadMore()}
        onOpenSettings={() => openOverlay('settings')}
        onCycleTheme={handleCycleTheme}
        onOpenLogout={() => openOverlay('logout')}
      />

      <ModelPickerSheet
        open={overlay === 'model'}
        defaultModel={session.defaultModel}
        selectedModel={effectiveDraftModel}
        readOnly={session.readOnly}
        savingDefault={savingSettings}
        error={settingsError}
        onSelectModel={handleSelectDraftModel}
        onSetDefaultModel={handleSetDefaultModel}
        onClose={() => setOverlay(null)}
      />

      <ProjectPickerSheet
        open={overlay === 'project'}
        projects={projects}
        selectedProjectId={draftProjectId}
        onSelectProject={handleSelectDraftProject}
        onClose={() => setOverlay(null)}
      />

      <SettingsSheet
        open={overlay === 'settings'}
        device={session.device}
        readOnly={session.readOnly}
        defaultModel={session.defaultModel}
        defaultProjectMode={session.defaultProjectMode}
        themeMode={themeMode}
        wsStatus={wsStatus}
        savingSettings={savingSettings}
        settingsError={settingsError}
        onSetDefaultModel={handleSetDefaultModel}
        onSetDefaultProjectMode={handleSetDefaultProjectMode}
        onOpenAllModels={() => openOverlay('model')}
        onChangeTheme={setThemeMode}
        onReconnectWs={() => wsRef.current?.reconnectNow()}
        onLogout={handleLogout}
        onClose={() => setOverlay(null)}
      />

      <LogoutConfirmModal
        open={overlay === 'logout'}
        device={session.device}
        onConfirm={handleLogout}
        onClose={() => setOverlay(null)}
      />

      {toastMessage && (
        <div className="toast show" role="status" aria-live="polite">
          {toastMessage}
        </div>
      )}
    </div>
  );
}
