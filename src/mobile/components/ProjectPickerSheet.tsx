import { useEffect, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import type { ProjectSummary } from '../../shared/types.js';
import { IconCheck, IconClose } from './Icons.js';

export interface ProjectPickerSheetProps {
  open: boolean;
  projects: ProjectSummary[];
  selectedProjectId: string;
  onSelectProject: (projectId: string) => void;
  onClose: () => void;
}

export function ProjectPickerSheet({
  open,
  projects,
  selectedProjectId,
  onSelectProject,
  onClose,
}: ProjectPickerSheetProps) {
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

  if (!open) return null;

  const handleRowKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>, projectId: string) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      onSelectProject(projectId);
    }
  };

  return (
    <div
      className="overlay-layer open"
      role="dialog"
      aria-modal="true"
      aria-label="选择归属项目"
      data-overlay="project"
    >
      <div className="overlay-backdrop" onClick={onClose} />
      <div className="bottom-sheet">
        <div className="sheet-handle" aria-hidden="true" />
        <div className="sheet-head">
          <div className="sheet-title-col">
            <h2 className="sheet-title">选择归属项目</h2>
            <span className="sheet-subtitle">绑定本地工作区以启用代码读取与 Git Diff</span>
          </div>
          <button
            type="button"
            className="icon-btn"
            onClick={onClose}
            aria-label="关闭项目选择"
          >
            <IconClose size={18} />
          </button>
        </div>

        <div className="sheet-body">
          <div className="option-list">
            <div
              className={`model-row ${selectedProjectId === '' ? 'is-selected' : ''}`}
              role="button"
              tabIndex={0}
              onClick={() => onSelectProject('')}
              onKeyDown={(e) => handleRowKeyDown(e, '')}
              aria-pressed={selectedProjectId === ''}
            >
              <div className="model-row-left">
                <div className="model-row-title-line">
                  <span className="model-row-name">未归属项目</span>
                </div>
                <div className="model-row-desc">不绑定本地仓库，用于通用对话与轻量任务</div>
              </div>
              <div className="model-row-right">
                <span className="check-circle" aria-hidden="true">
                  <IconCheck size={13} strokeWidth={3} />
                </span>
              </div>
            </div>

            {projects.map((p) => {
              const selected = selectedProjectId === p.id;
              const primaryFolder = p.folders[0];
              const branch = primaryFolder?.defaultBranch;
              const desc = primaryFolder?.path || '桌面 Antigravity 工作区';

              return (
                <div
                  key={p.id}
                  className={`model-row ${selected ? 'is-selected' : ''}`}
                  role="button"
                  tabIndex={0}
                  onClick={() => onSelectProject(p.id)}
                  onKeyDown={(e) => handleRowKeyDown(e, p.id)}
                  aria-pressed={selected}
                >
                  <div className="model-row-left">
                    <div className="model-row-title-line">
                      <span className="model-row-name">{p.name}</span>
                      {branch && <span className="model-slug">{branch}</span>}
                    </div>
                    <div className="model-row-desc">{desc}</div>
                  </div>
                  <div className="model-row-right">
                    <span className="check-circle" aria-hidden="true">
                      <IconCheck size={13} strokeWidth={3} />
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}
