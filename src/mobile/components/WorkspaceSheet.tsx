import { useEffect, useState } from 'react';
import type { BackendCapabilities } from '../../shared/types.js';
import { ArtifactsTab } from './ArtifactsTab.js';
import { GitDiffTab } from './GitDiffTab.js';
import { IconClose } from './Icons.js';

export type WorkspaceTabId = 'artifacts' | 'diff';

export interface WorkspaceSheetProps {
  open: boolean;
  conversationId: string;
  projectId?: string;
  projectName?: string;
  capabilities: BackendCapabilities;
  artifactsCount: number | null;
  diffFilesCount: number | null;
  onArtifactsCountChange: (count: number) => void;
  onDiffFilesCountChange: (count: number) => void;
  onClose: () => void;
}

export function WorkspaceSheet({
  open,
  conversationId,
  projectId,
  projectName,
  capabilities,
  artifactsCount,
  diffFilesCount,
  onArtifactsCountChange,
  onDiffFilesCountChange,
  onClose,
}: WorkspaceSheetProps) {
  const [activeTab, setActiveTab] = useState<WorkspaceTabId>('artifacts');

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

  useEffect(() => {
    if (!open) return;
    setActiveTab('artifacts');
  }, [open, conversationId]);

  if (!open) return null;

  const artifactsLabel =
    artifactsCount !== null ? `产出物 (${artifactsCount})` : '产出物';
  const diffLabel =
    diffFilesCount !== null ? `Git Diff (${diffFilesCount})` : 'Git Diff';

  return (
    <div
      className="overlay-layer open"
      role="dialog"
      aria-modal="true"
      aria-label="工作区产出物与 Git Diff"
      data-overlay="workspace"
    >
      <div className="overlay-backdrop" onClick={onClose} />
      <div className="bottom-sheet bottom-sheet-tall">
        <div className="sheet-handle" aria-hidden="true" />
        <div className="sheet-head">
          <div className="sheet-title-col">
            <h2 className="sheet-title">工作区产物</h2>
            <span className="sheet-subtitle">
              {projectName || '未归属项目'} · 实时工作区
            </span>
          </div>
          <button
            type="button"
            className="icon-btn"
            onClick={onClose}
            aria-label="关闭工作区抽屉"
          >
            <IconClose size={18} />
          </button>
        </div>

        <div className="ws-tabs">
          <div className="seg-control cols-2" role="tablist" aria-label="工作区视图切换">
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'artifacts'}
              className={`seg-btn ${activeTab === 'artifacts' ? 'active' : ''}`}
              onClick={() => setActiveTab('artifacts')}
            >
              {artifactsLabel}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'diff'}
              className={`seg-btn ${activeTab === 'diff' ? 'active' : ''}`}
              onClick={() => setActiveTab('diff')}
            >
              {diffLabel}
            </button>
          </div>
        </div>

        <div className="workspace-sheet-content">
          {activeTab === 'artifacts' ? (
            capabilities.readArtifacts ? (
              <ArtifactsTab
                conversationId={conversationId}
                onCountChange={onArtifactsCountChange}
              />
            ) : (
              <div className="main-scroll">
                <div className="content-container tab-section">
                  <div className="empty-state">
                    <div className="empty-title">暂不支持读取产出物</div>
                    <div className="empty-desc">当前桌面后端未启用产出物读取能力。</div>
                  </div>
                </div>
              </div>
            )
          ) : capabilities.readGitDiff ? (
            <GitDiffTab
              projectId={projectId}
              onCountChange={onDiffFilesCountChange}
            />
          ) : (
            <div className="main-scroll">
              <div className="content-container tab-section">
                <div className="empty-state">
                  <div className="empty-title">暂不支持读取 Git Diff</div>
                  <div className="empty-desc">当前桌面后端未启用 Git Diff 读取能力。</div>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
