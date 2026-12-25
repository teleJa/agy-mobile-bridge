import { useEffect, useMemo, useState } from 'react';
import type {
  ConversationSummary,
  ProjectSummary,
} from '../../shared/types.js';
import {
  formatRelativeTime,
  getConversationDisplayTitle,
  getConversationTimeGroup,
  getHostDisplayLabel,
  getModelShortLabel,
  type ThemeMode,
} from '../utils.js';
import type { WsConnectionStatus } from '../ws.js';
import {
  IconAlert,
  IconClose,
  IconMoon,
  IconPin,
  IconPlus,
  IconRefresh,
  IconSearch,
  IconSettings,
  IconStar,
  IconSun,
  IconThemeAuto,
} from './Icons.js';

export interface HistoryDrawerProps {
  open: boolean;
  projects: ProjectSummary[];
  conversations: ConversationSummary[];
  activeConversationId: string | null;
  filterProjectId: string;
  loadedFilterProjectId: string | null;
  defaultModel: string;
  themeMode: ThemeMode;
  wsStatus: WsConnectionStatus;
  loading: boolean;
  loadingMore: boolean;
  hasMore: boolean;
  error: string | null;
  onClose: () => void;
  onNewChat: () => void;
  onOpenConversation: (conversation: ConversationSummary) => void;
  onSelectProjectFilter: (projectId: string) => void;
  onRefresh: () => void;
  onLoadMore: () => void;
  onOpenSettings: () => void;
  onCycleTheme: () => void;
  onOpenLogout: () => void;
}

function getThemeLabel(mode: ThemeMode): string {
  if (mode === 'dark') return '切换浅色主题';
  if (mode === 'light') return '切换跟随系统主题';
  return '切换深色主题';
}

function getWsDotClass(status: WsConnectionStatus): string {
  if (status === 'connected') return 'is-ok';
  if (status === 'connecting' || status === 'reconnecting') return 'is-warn';
  return 'is-danger';
}

export function HistoryDrawer({
  open,
  projects,
  conversations,
  activeConversationId,
  filterProjectId,
  loadedFilterProjectId,
  defaultModel,
  themeMode,
  wsStatus,
  loading,
  loadingMore,
  hasMore,
  error,
  onClose,
  onNewChat,
  onOpenConversation,
  onSelectProjectFilter,
  onRefresh,
  onLoadMore,
  onOpenSettings,
  onCycleTheme,
  onOpenLogout,
}: HistoryDrawerProps) {
  const [searchQuery, setSearchQuery] = useState('');

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  const projectNameMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const p of projects) {
      map.set(p.id, p.name);
    }
    return map;
  }, [projects]);

  const isProjectMismatch = loadedFilterProjectId !== filterProjectId;
  const isSwitchingProject = loading && isProjectMismatch;

  const filteredConversations = useMemo(() => {
    // Never show previous project's stale conversations while switching or after a failed switch.
    if (isProjectMismatch) {
      return [];
    }
    const q = searchQuery.trim().toLowerCase();
    return conversations.filter((conv) => {
      if (!q) return true;
      const projName = conv.projectName || projectNameMap.get(conv.projectId) || '';
      return (
        conv.title.toLowerCase().includes(q) ||
        conv.summary.toLowerCase().includes(q) ||
        projName.toLowerCase().includes(q) ||
        conv.id.toLowerCase().includes(q)
      );
    });
  }, [conversations, isProjectMismatch, searchQuery, projectNameMap]);

  const grouped = useMemo(() => {
    const running: ConversationSummary[] = [];
    const today: ConversationSummary[] = [];
    const earlier: ConversationSummary[] = [];
    for (const conv of filteredConversations) {
      const group = getConversationTimeGroup(conv);
      if (group === 'running') {
        running.push(conv);
      } else if (group === 'today') {
        today.push(conv);
      } else {
        earlier.push(conv);
      }
    }
    return [
      { key: 'running' as const, label: '进行中', items: running },
      { key: 'today' as const, label: '今天', items: today },
      { key: 'earlier' as const, label: '更早', items: earlier },
    ].filter((g) => g.items.length > 0);
  }, [filteredConversations]);

  if (!open) return null;

  const hostLabel = getHostDisplayLabel();
  const shortDefaultModel = getModelShortLabel(defaultModel);

  return (
    <div
      className="overlay-layer open"
      role="dialog"
      aria-modal="true"
      aria-label="历史对话"
      data-overlay="drawer"
    >
      <div className="overlay-backdrop" onClick={onClose} />
      <aside className="history-drawer">
        <div className="drawer-top">
          <div className="drawer-new-row">
            <button
              type="button"
              className="btn-new-chat"
              onClick={onNewChat}
            >
              <IconPlus size={17} strokeWidth={2.4} />
              <span>新对话</span>
            </button>
            <button
              type="button"
              className={`icon-btn ${loading ? 'is-spinning' : ''}`}
              onClick={onRefresh}
              aria-label="刷新对话列表"
              title="刷新列表"
            >
              <IconRefresh size={17} />
            </button>
            <button
              type="button"
              className="icon-btn"
              onClick={onClose}
              aria-label="关闭历史抽屉"
              title="关闭"
            >
              <IconClose size={18} />
            </button>
          </div>

          <div className="drawer-search">
            <IconSearch size={15} className="drawer-search-icon" />
            <input
              type="search"
              className="drawer-search-input"
              placeholder="搜索对话标题或项目..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              aria-label="搜索对话"
            />
            {searchQuery && (
              <button
                type="button"
                className="drawer-search-clear"
                onClick={() => setSearchQuery('')}
                aria-label="清空搜索"
              >
                <IconClose size={14} />
              </button>
            )}
          </div>

          <nav className="drawer-filter-strip" aria-label="按项目筛选">
            <button
              type="button"
              className={`drawer-filter-pill ${filterProjectId === '' ? 'active' : ''}`}
              aria-pressed={filterProjectId === ''}
              onClick={() => onSelectProjectFilter('')}
            >
              全部
            </button>
            {projects.map((p) => (
              <button
                key={p.id}
                type="button"
                className={`drawer-filter-pill ${filterProjectId === p.id ? 'active' : ''}`}
                aria-pressed={filterProjectId === p.id}
                onClick={() => onSelectProjectFilter(p.id)}
              >
                {p.name}
              </button>
            ))}
          </nav>
        </div>

        <div className="drawer-list">
          {error && (
            <div className="notice-box notice-danger" role="alert">
              <IconAlert size={15} className="notice-icon" />
              <div className="notice-content">
                <div className="notice-desc">{error}</div>
              </div>
              <button type="button" className="btn btn-ghost btn-sm" onClick={onRefresh}>
                重试
              </button>
            </div>
          )}

          {loading && !isSwitchingProject && grouped.length > 0 && (
            <div className="drawer-inline-loading" role="status" aria-live="polite">
              <span className="spinner-sm" aria-hidden="true" />
              <span>正在刷新对话…</span>
            </div>
          )}

          {isSwitchingProject || (loading && grouped.length === 0) ? (
            <div className="drawer-loading-state" role="status" aria-live="polite">
              <div className="drawer-inline-loading">
                <span className="spinner-sm" aria-hidden="true" />
                <span>
                  {filterProjectId
                    ? `正在加载「${projectNameMap.get(filterProjectId) || filterProjectId}」的对话…`
                    : '正在加载对话列表…'}
                </span>
              </div>
              <div className="skeleton-list" aria-hidden="true">
                {[0, 1, 2, 3].map((i) => (
                  <div key={i} className="skeleton-card">
                    <div className="skeleton-line w-65" />
                    <div className="skeleton-line w-40" />
                  </div>
                ))}
              </div>
            </div>
          ) : grouped.length === 0 ? (
            !error && (
              <div className="drawer-empty">
                <div className="drawer-empty-title">
                  {searchQuery
                    ? '未找到匹配的对话记录'
                    : filterProjectId
                      ? '该项目下暂无对话'
                      : '暂无历史对话'}
                </div>
                {(searchQuery || filterProjectId) && (
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => {
                      if (searchQuery) {
                        setSearchQuery('');
                      } else {
                        onSelectProjectFilter('');
                      }
                    }}
                  >
                    {searchQuery ? '清除搜索' : '查看全部对话'}
                  </button>
                )}
              </div>
            )
          ) : (
            grouped.map((group) => (
              <section key={group.key} className="drawer-group">
                <div className="drawer-group-title">
                  {group.key === 'running' && (
                    <span className="live-dot-sm is-running" aria-hidden="true" />
                  )}
                  <span>{group.label}</span>
                </div>
                {group.items.map((conv) => {
                  const isActive = activeConversationId === conv.id;
                  const title = getConversationDisplayTitle(conv);
                  const projName =
                    conv.projectName ||
                    (conv.projectId ? projectNameMap.get(conv.projectId) : '') ||
                    '未归属项目';
                  const isRunning = conv.runState === 'RUN_STATE_RUNNING';
                  const isCancelling = conv.runState === 'RUN_STATE_CANCELLING';

                  return (
                    <button
                      key={conv.id}
                      type="button"
                      className={`drawer-conv-item ${isActive ? 'active' : ''}`}
                      onClick={() => onOpenConversation(conv)}
                    >
                      <span className="drawer-conv-top">
                        {isRunning && (
                          <span className="live-dot-sm is-running" aria-hidden="true" />
                        )}
                        {isCancelling && (
                          <span className="live-dot-sm is-warn" aria-hidden="true" />
                        )}
                        <span className="drawer-conv-title">{title}</span>
                      </span>
                      <span className="drawer-conv-meta">
                        <span className="drawer-conv-meta-left">
                          <span className="drawer-proj-tag">{projName}</span>
                          {isRunning && conv.waitingForSubagents && (
                            <span className="drawer-subagent-tag">
                              {(conv.activeSubagentCount ?? 0) > 1
                                ? `子代理 ×${conv.activeSubagentCount}`
                                : '等待子代理'}
                            </span>
                          )}
                          {conv.pinned && (
                            <span className="meta-icon-tag" aria-label="已置顶">
                              <IconPin size={11} />
                            </span>
                          )}
                          {conv.starred && (
                            <span className="meta-icon-tag star" aria-label="已星标">
                              <IconStar size={11} />
                            </span>
                          )}
                        </span>
                        <span className="drawer-conv-time">
                          {formatRelativeTime(conv.updateTime || conv.createTime)}
                        </span>
                      </span>
                    </button>
                  );
                })}
              </section>
            ))
          )}

          {hasMore && !searchQuery && !loading && !isProjectMismatch && (
            <div className="drawer-load-more">
              <button
                type="button"
                className="btn btn-secondary btn-full btn-sm"
                onClick={onLoadMore}
                disabled={loadingMore}
              >
                {loadingMore ? '正在加载更多…' : '加载更多对话'}
              </button>
            </div>
          )}
        </div>

        <div className="drawer-footer">
          <div className="drawer-settings-row">
            <button
              type="button"
              className="drawer-settings-btn"
              onClick={onOpenSettings}
            >
              <span className="drawer-settings-icon" aria-hidden="true">
                <IconSettings size={16} />
              </span>
              <span className="drawer-settings-text">
                <span className="drawer-settings-title">设置与默认模型</span>
                <span className="drawer-settings-sub">默认模型：{shortDefaultModel}</span>
              </span>
            </button>

            <button
              type="button"
              className="drawer-theme-btn"
              onClick={onCycleTheme}
              aria-label={getThemeLabel(themeMode)}
              title={getThemeLabel(themeMode)}
            >
              {themeMode === 'dark' ? (
                <IconMoon size={18} />
              ) : themeMode === 'light' ? (
                <IconSun size={18} />
              ) : (
                <IconThemeAuto size={18} />
              )}
            </button>
          </div>

          <div className="drawer-conn-line">
            <span className="drawer-conn-host" title={hostLabel}>
              <span className={`live-dot-sm ${getWsDotClass(wsStatus)}`} aria-hidden="true" />
              <span className="drawer-conn-host-text">{hostLabel}</span>
            </span>
            <button
              type="button"
              className="drawer-logout-link"
              onClick={onOpenLogout}
            >
              解绑
            </button>
          </div>
        </div>
      </aside>
    </div>
  );
}
