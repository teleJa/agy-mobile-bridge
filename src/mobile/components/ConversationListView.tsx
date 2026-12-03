import { useMemo, useState } from 'react';
import type {
  BackendCapabilities,
  ConversationSummary,
  DeviceRecord,
  ProjectSummary,
} from '../../shared/types.js';
import type { WsConnectionStatus } from '../ws.js';
import {
  firstLine,
  formatRelativeTime,
  getConversationDisplayTitle,
} from '../utils.js';
import {
  IconAlert,
  IconClose,
  IconLock,
  IconLogo,
  IconLogout,
  IconMoon,
  IconPin,
  IconPlus,
  IconRefresh,
  IconSearch,
  IconStar,
  IconSun,
  IconThemeAuto,
} from './Icons.js';
import { NewConversationSheet } from './NewConversationSheet.js';

export type ThemeMode = 'auto' | 'dark' | 'light';

interface ConversationListViewProps {
  device: DeviceRecord;
  readOnly: boolean;
  capabilities: BackendCapabilities;
  wsStatus: WsConnectionStatus;
  themeMode: ThemeMode;
  projects: ProjectSummary[];
  conversations: ConversationSummary[];
  selectedProjectId: string;
  loading: boolean;
  loadingMore: boolean;
  hasMore: boolean;
  error: string | null;
  onSelectProject: (projectId: string) => void;
  onRefresh: () => void;
  onLoadMore: () => void;
  onOpenConversation: (conversation: ConversationSummary) => void;
  onCreatedConversation: (conversation: ConversationSummary) => void;
  onCycleTheme: () => void;
  onReconnectWs: () => void;
  onLogout: () => Promise<void>;
}

function getWsBadgeInfo(status: WsConnectionStatus): { label: string; tone: string } {
  switch (status) {
    case 'connected':
      return { label: '实时连接', tone: 'ok' };
    case 'connecting':
    case 'reconnecting':
      return { label: '重连中', tone: 'warn' };
    default:
      return { label: '离线', tone: 'muted' };
  }
}

function getThemeLabel(mode: ThemeMode): string {
  if (mode === 'dark') return '切换浅色主题';
  if (mode === 'light') return '切换跟随系统主题';
  return '切换深色主题';
}

export function ConversationListView({
  device,
  readOnly,
  capabilities,
  wsStatus,
  themeMode,
  projects,
  conversations,
  selectedProjectId,
  loading,
  loadingMore,
  hasMore,
  error,
  onSelectProject,
  onRefresh,
  onLoadMore,
  onOpenConversation,
  onCreatedConversation,
  onCycleTheme,
  onReconnectWs,
  onLogout,
}: ConversationListViewProps) {
  const [searchQuery, setSearchQuery] = useState('');
  const [newSheetOpen, setNewSheetOpen] = useState(false);
  const [logoutSheetOpen, setLogoutSheetOpen] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);

  const projectNameMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const p of projects) {
      map.set(p.id, p.name);
    }
    return map;
  }, [projects]);

  const filteredConversations = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return conversations.filter((conv) => {
      if (selectedProjectId && conv.projectId !== selectedProjectId) {
        return false;
      }
      if (!q) return true;
      const projName = conv.projectName || projectNameMap.get(conv.projectId) || '';
      return (
        conv.title.toLowerCase().includes(q) ||
        conv.summary.toLowerCase().includes(q) ||
        projName.toLowerCase().includes(q) ||
        conv.id.toLowerCase().includes(q)
      );
    });
  }, [conversations, selectedProjectId, searchQuery, projectNameMap]);

  const wsBadge = getWsBadgeInfo(wsStatus);
  const canCreate = !readOnly && capabilities.createConversation;

  const handleConfirmLogout = async () => {
    if (loggingOut) return;
    setLoggingOut(true);
    try {
      await onLogout();
    } finally {
      setLoggingOut(false);
      setLogoutSheetOpen(false);
    }
  };

  return (
    <div className="app-shell">
      <header className="home-header">
        <div className="home-header-inner">
          {/* Row 1: Brand + compact icon actions */}
          <div className="home-top-row">
            <div className="brand-block">
              <span className="brand-icon">
                <IconLogo size={22} />
              </span>
              <span className="brand-title">Mobile Connect</span>
            </div>

            <div className="header-actions">
              <button
                type="button"
                className="icon-btn"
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
              <button
                type="button"
                className={`icon-btn ${loading ? 'is-spinning' : ''}`}
                onClick={onRefresh}
                aria-label="刷新列表"
                title="刷新列表"
              >
                <IconRefresh size={18} />
              </button>
              <button
                type="button"
                className="icon-btn"
                onClick={() => setLogoutSheetOpen(true)}
                aria-label="退出并解绑设备"
                title="退出并解绑设备"
              >
                <IconLogout size={18} />
              </button>
            </div>
          </div>

          {/* Row 2: Live WS status + ReadOnly badge + Device label */}
          <div className="home-status-row">
            <button
              type="button"
              className={`ws-pill ws-pill-${wsBadge.tone}`}
              onClick={() => {
                if (wsStatus !== 'connected') onReconnectWs();
              }}
              aria-label={`连接状态：${wsBadge.label}`}
            >
              <span className={`status-dot dot-${wsBadge.tone}`} aria-hidden="true" />
              <span>{wsBadge.label}</span>
            </button>

            {readOnly && (
              <span className="readonly-pill" role="status">
                <IconLock size={12} />
                <span>只读</span>
              </span>
            )}

            <span className="device-label" title={device.name}>
              {device.name}
            </span>
          </div>

          {/* Row 3: Search input + primary New Conversation button */}
          <div className="home-toolbar-row">
            <div className="search-box">
              <IconSearch size={16} className="search-icon" />
              <input
                type="search"
                className="search-input"
                placeholder="搜索对话标题、摘要或项目…"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                aria-label="搜索对话"
              />
              {searchQuery && (
                <button
                  type="button"
                  className="search-clear"
                  onClick={() => setSearchQuery('')}
                  aria-label="清空搜索"
                >
                  <IconClose size={14} />
                </button>
              )}
            </div>

            {canCreate && (
              <button
                type="button"
                className="btn btn-primary btn-new-conv"
                onClick={() => setNewSheetOpen(true)}
              >
                <IconPlus size={16} />
                <span>新建</span>
              </button>
            )}
          </div>

          {/* Row 4: Horizontal scrollable project filter bar (single line, never wraps) */}
          <nav className="project-bar" aria-label="按项目筛选">
            <button
              type="button"
              className={`filter-pill ${selectedProjectId === '' ? 'active' : ''}`}
              onClick={() => onSelectProject('')}
            >
              全部项目
            </button>
            {projects.map((project) => (
              <button
                key={project.id}
                type="button"
                className={`filter-pill ${selectedProjectId === project.id ? 'active' : ''}`}
                onClick={() => onSelectProject(project.id)}
              >
                {project.name}
              </button>
            ))}
          </nav>
        </div>
      </header>

      <main className="main-scroll">
        <div className="content-container list-container">
          {error && (
            <div className="notice-box notice-danger" role="alert">
              <IconAlert size={16} className="notice-icon" />
              <div className="notice-content">
                <div className="notice-desc">{error}</div>
              </div>
              <button type="button" className="btn btn-ghost btn-sm" onClick={onRefresh}>
                重试
              </button>
            </div>
          )}

          {loading && conversations.length === 0 ? (
            <div className="skeleton-list" aria-label="正在加载对话列表">
              {[0, 1, 2, 3].map((i) => (
                <div key={i} className="skeleton-card">
                  <div className="skeleton-line w-65" />
                  <div className="skeleton-line w-90" />
                  <div className="skeleton-line w-40" />
                </div>
              ))}
            </div>
          ) : filteredConversations.length === 0 ? (
            <div className="empty-state">
              <div className="empty-title">
                {searchQuery
                  ? '没有匹配的对话'
                  : selectedProjectId
                    ? '该项目下暂无对话'
                    : '暂无对话记录'}
              </div>
              <div className="empty-desc">
                {searchQuery
                  ? '试试调整关键词，或切换回「全部项目」。'
                  : canCreate
                    ? '点击上方「+ 新建」即可从手机向桌面端发起新任务。'
                    : '桌面端新建或运行对话后将自动显示在此处。'}
              </div>
              {searchQuery && (
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => {
                    setSearchQuery('');
                    onSelectProject('');
                  }}
                >
                  清除筛选条件
                </button>
              )}
            </div>
          ) : (
            <ul className="conv-list">
              {filteredConversations.map((conv) => {
                const displayTitle = getConversationDisplayTitle(conv);
                const projName =
                  conv.projectName || (conv.projectId ? projectNameMap.get(conv.projectId) : '');
                const summaryLine = firstLine(conv.summary);
                const showSummary = summaryLine && summaryLine !== displayTitle;
                const isRunning = conv.runState === 'RUN_STATE_RUNNING';
                const isCancelling = conv.runState === 'RUN_STATE_CANCELLING';

                return (
                  <li key={conv.id}>
                    <button
                      type="button"
                      className={`conv-card ${isRunning ? 'is-running' : ''}`}
                      onClick={() => onOpenConversation(conv)}
                    >
                      <div className="conv-card-top">
                        <span className="conv-title">{displayTitle}</span>
                        <span className="conv-time">
                          {formatRelativeTime(conv.updateTime || conv.createTime)}
                        </span>
                      </div>

                      {showSummary && <div className="conv-summary">{summaryLine}</div>}

                      <div className="conv-meta-row">
                        <div className="conv-meta-left">
                          {projName && <span className="project-tag">{projName}</span>}
                          {conv.pinned && (
                            <span className="meta-icon-tag" title="已置顶" aria-label="已置顶">
                              <IconPin size={12} />
                            </span>
                          )}
                          {conv.starred && (
                            <span className="meta-icon-tag star" title="已星标" aria-label="已星标">
                              <IconStar size={12} />
                            </span>
                          )}
                        </div>

                        {isRunning && (
                          <span className="run-badge run-badge-running">
                            <span className="pulse-dot" aria-hidden="true" />
                            <span>运行中</span>
                          </span>
                        )}
                        {isCancelling && (
                          <span className="run-badge run-badge-warn">
                            <span>取消中</span>
                          </span>
                        )}
                      </div>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}

          {hasMore && !searchQuery && (
            <div className="load-more-wrap">
              <button
                type="button"
                className="btn btn-secondary btn-full"
                onClick={onLoadMore}
                disabled={loadingMore}
              >
                {loadingMore ? '正在加载更多…' : '加载更多对话'}
              </button>
            </div>
          )}
        </div>
      </main>

      <NewConversationSheet
        open={newSheetOpen}
        projects={projects}
        defaultProjectId={selectedProjectId}
        capabilities={capabilities}
        onClose={() => setNewSheetOpen(false)}
        onCreated={(conv) => {
          setNewSheetOpen(false);
          onCreatedConversation(conv);
        }}
      />

      {logoutSheetOpen && (
        <div
          className="sheet-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="logout-dialog-title"
          onClick={(e) => {
            if (e.target === e.currentTarget && !loggingOut) {
              setLogoutSheetOpen(false);
            }
          }}
        >
          <div className="sheet-panel sheet-panel-compact">
            <div className="sheet-handle" aria-hidden="true" />
            <div className="sheet-header">
              <h2 id="logout-dialog-title" className="sheet-title">
                退出并解绑设备
              </h2>
              <button
                type="button"
                className="icon-btn"
                onClick={() => setLogoutSheetOpen(false)}
                disabled={loggingOut}
                aria-label="关闭"
              >
                <IconClose size={18} />
              </button>
            </div>
            <p className="sheet-body-text">
              退出后将立即注销本设备（<strong>{device.name}</strong>）的会话凭证。下次访问需要在桌面端重新扫描二维码。
            </p>
            <div className="sheet-actions">
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => setLogoutSheetOpen(false)}
                disabled={loggingOut}
              >
                取消
              </button>
              <button
                type="button"
                className="btn btn-danger btn-grow"
                onClick={handleConfirmLogout}
                disabled={loggingOut}
              >
                {loggingOut ? '正在退出…' : '确认退出并解绑'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
