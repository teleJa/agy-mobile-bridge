import { useCallback, useEffect, useState } from 'react';
import type { GitChangedFile, GitFolderDiff, GitStatusDiff } from '../../shared/types.js';
import { getFriendlyErrorMessage, getProjectGitDiff } from '../api.js';
import { formatRelativeTime } from '../utils.js';
import { IconAlert, IconGitBranch, IconRefresh } from './Icons.js';

interface GitDiffTabProps {
  projectId?: string;
  onCountChange?: (count: number) => void;
}

function getFileBadgeClass(file: GitChangedFile): string {
  const s = file.status.trim();
  if (file.untracked || s === '??') return 'git-badge-untracked';
  if (s.includes('D')) return 'git-badge-del';
  if (s.includes('A')) return 'git-badge-add';
  if (s.includes('R')) return 'git-badge-ren';
  return 'git-badge-mod';
}

function getDiffLineClass(line: string): string {
  if (line.startsWith('diff --git ') || line.startsWith('index ') || line.startsWith('+++') || line.startsWith('---')) {
    return 'diff-line diff-line-meta';
  }
  if (line.startsWith('@@')) {
    return 'diff-line diff-line-hunk';
  }
  if (line.startsWith('+')) {
    return 'diff-line diff-line-add';
  }
  if (line.startsWith('-')) {
    return 'diff-line diff-line-del';
  }
  return 'diff-line';
}

function FolderDiffCard({ folder }: { folder: GitFolderDiff }) {
  const lines = folder.diff ? folder.diff.split('\n') : [];

  return (
    <section className="git-folder-card">
      <div className="git-folder-head">
        <div className="git-branch-row">
          <span className="git-branch-pill">
            <IconGitBranch size={13} />
            <span>{folder.branch || 'HEAD'}</span>
          </span>
          {folder.headCommit && (
            <code className="git-commit-pill">{folder.headCommit.slice(0, 8)}</code>
          )}
          <span className={`git-state-pill ${folder.clean ? 'clean' : 'dirty'}`}>
            {folder.clean ? '干净' : `${folder.files.length} 个变更`}
          </span>
        </div>
        <div className="git-folder-path">{folder.folderPath}</div>
      </div>

      {folder.clean ? (
        <div className="git-clean-note">工作区干净，暂无未提交改动。</div>
      ) : (
        <>
          {folder.files.length > 0 && (
            <ul className="git-file-list">
              {folder.files.map((file) => (
                <li key={`${file.status}-${file.path}`} className="git-file-row">
                  <span className={`git-status-badge ${getFileBadgeClass(file)}`}>
                    {file.status.trim() || 'M'}
                  </span>
                  <span className="git-file-path">{file.path}</span>
                  {(file.staged || file.unstaged) && (
                    <span className="git-stage-tag">
                      {file.staged && file.unstaged
                        ? '暂存+工作区'
                        : file.staged
                          ? '已暂存'
                          : '未暂存'}
                    </span>
                  )}
                </li>
              ))}
            </ul>
          )}

          {folder.truncated && (
            <div className="notice-box notice-warn" role="status">
              <IconAlert size={15} className="notice-icon" />
              <div className="notice-content">
                <div className="notice-desc">
                  差异内容较大，为保证移动端流畅浏览已截断显示。
                </div>
              </div>
            </div>
          )}

          {lines.length > 0 ? (
            <div className="diff-scroll-wrap">
              <pre className="diff-pre">
                {lines.map((line, i) => (
                  <div key={i} className={getDiffLineClass(line)}>
                    {line || ' '}
                  </div>
                ))}
              </pre>
            </div>
          ) : (
            <div className="git-clean-note">仅有未跟踪文件或无文本行差异可展示。</div>
          )}
        </>
      )}
    </section>
  );
}

const UNASSOCIATED_PROJECT_ID = 'outside-of-project';

export function GitDiffTab({ projectId, onCountChange }: GitDiffTabProps) {
  const hasLocalProject = Boolean(projectId && projectId !== UNASSOCIATED_PROJECT_ID);
  const [data, setData] = useState<GitStatusDiff | null>(null);
  const [loading, setLoading] = useState(hasLocalProject);
  const [error, setError] = useState<string | null>(null);

  const fetchDiff = useCallback(async () => {
    if (!projectId || projectId === UNASSOCIATED_PROJECT_ID) {
      setData(null);
      setLoading(false);
      setError(null);
      onCountChange?.(0);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const res = await getProjectGitDiff(projectId);
      setData(res);
      const totalFiles = res.folders.reduce((sum, f) => sum + f.files.length, 0);
      onCountChange?.(totalFiles);
    } catch (err) {
      setError(getFriendlyErrorMessage(err));
    } finally {
      setLoading(false);
    }
  }, [projectId, onCountChange]);

  useEffect(() => {
    void fetchDiff();
  }, [fetchDiff]);

  if (!hasLocalProject) {
    return (
      <div className="main-scroll">
        <div className="content-container tab-section">
          <div className="empty-state">
            <div className="empty-title">未关联本地项目</div>
            <div className="empty-desc">
              此对话未绑定 Git 仓库工作区，因此没有可查看的 Git Diff。
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="main-scroll">
      <div className="content-container tab-section">
        <div className="section-bar">
          <span className="section-count">
            {data
              ? `${data.projectName}${data.generatedAt ? ` · ${formatRelativeTime(data.generatedAt)}` : ''}`
              : loading
                ? '正在获取 Git 差异…'
                : 'Git 变更'}
          </span>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => void fetchDiff()}
            disabled={loading}
          >
            <IconRefresh size={14} />
            <span>刷新</span>
          </button>
        </div>

        {error && (
          <div className="notice-box notice-danger" role="alert">
            <IconAlert size={16} className="notice-icon" />
            <div className="notice-content">
              <div className="notice-desc">{error}</div>
            </div>
          </div>
        )}

        {loading && !data ? (
          <div className="skeleton-list">
            <div className="skeleton-card">
              <div className="skeleton-line w-40" />
              <div className="skeleton-line w-90" />
              <div className="skeleton-line w-65" />
            </div>
          </div>
        ) : data && data.folders.length === 0 ? (
          <div className="empty-state">
            <div className="empty-title">未检测到 Git 仓库</div>
            <div className="empty-desc">该项目目录下没有初始化 Git 仓库。</div>
          </div>
        ) : data ? (
          <div className="git-folder-stack">
            {data.folders.map((folder) => (
              <FolderDiffCard key={folder.folderPath} folder={folder} />
            ))}
          </div>
        ) : null}
      </div>
    </div>
  );
}
