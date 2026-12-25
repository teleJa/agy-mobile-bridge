import { useCallback, useEffect, useState } from 'react';
import { mobileRouteHelpers } from '../../shared/protocol.js';
import type { ArtifactContent, ArtifactSummary } from '../../shared/types.js';
import {
  getFriendlyErrorMessage,
  listArtifacts,
  readArtifactContent,
} from '../api.js';
import {
  copyToClipboard,
  formatBytes,
  formatRelativeTime,
} from '../utils.js';
import {
  IconAlert,
  IconBack,
  IconCheck,
  IconChevronRight,
  IconCopy,
  IconFile,
  IconImage,
  IconRefresh,
} from './Icons.js';
import { ImageLightbox, type LightboxImage } from './ImageLightbox.js';
import { MarkdownView } from './MarkdownView.js';

interface ArtifactsTabProps {
  conversationId: string;
  onCountChange?: (count: number) => void;
}

export function ArtifactsTab({ conversationId, onCountChange }: ArtifactsTabProps) {
  const [artifacts, setArtifacts] = useState<ArtifactSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [selected, setSelected] = useState<ArtifactSummary | null>(null);
  const [detail, setDetail] = useState<ArtifactContent | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [imageFailed, setImageFailed] = useState(false);
  const [imageRetrySeq, setImageRetrySeq] = useState(0);
  const [showRaw, setShowRaw] = useState(false);
  const [copied, setCopied] = useState(false);
  const [lightboxImage, setLightboxImage] = useState<LightboxImage | null>(null);

  const fetchList = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const items = await listArtifacts(conversationId);
      setArtifacts(items);
      onCountChange?.(items.length);
    } catch (err) {
      setError(getFriendlyErrorMessage(err));
    } finally {
      setLoading(false);
    }
  }, [conversationId, onCountChange]);

  useEffect(() => {
    setSelected(null);
    setDetail(null);
    setDetailError(null);
    setShowRaw(false);
    setLightboxImage(null);
    void fetchList();
  }, [fetchList]);

  const handleOpenArtifact = async (item: ArtifactSummary) => {
    setSelected(item);
    setDetail(null);
    setDetailError(null);
    setImageFailed(false);
    setImageRetrySeq(0);
    setShowRaw(false);
    setCopied(false);

    // Stream image artifacts directly via /media instead of base64 JSON so
    // high-res screenshots (>2MB) load fast and stay within the 20MB media limit.
    if (item.isImage) {
      setDetailLoading(false);
      return;
    }

    setDetailLoading(true);
    try {
      const content = await readArtifactContent(conversationId, item.relativePath);
      setDetail(content);
    } catch (err) {
      setDetailError(getFriendlyErrorMessage(err));
    } finally {
      setDetailLoading(false);
    }
  };

  const handleCopyText = async () => {
    if (!detail || detail.encoding !== 'utf8') return;
    const ok = await copyToClipboard(detail.content);
    if (ok) {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    }
  };

  if (selected) {
    const isImage = detail ? detail.artifact.isImage : selected.isImage;
    const isMarkdown = detail ? detail.artifact.isMarkdown : selected.isMarkdown;
    const imageMediaUrl = isImage
      ? mobileRouteHelpers.conversationMedia(conversationId, selected.relativePath)
      : '';

    return (
      <div className="main-scroll">
        <div className="content-container artifact-viewer">
          <div className="sub-toolbar">
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => {
                setSelected(null);
                setDetail(null);
                setDetailError(null);
                setLightboxImage(null);
              }}
            >
              <IconBack size={16} />
              <span>返回列表</span>
            </button>

            <div className="sub-toolbar-actions">
              {detail && detail.encoding === 'utf8' && isMarkdown && (
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => setShowRaw((v) => !v)}
                >
                  {showRaw ? '预览' : '源码'}
                </button>
              )}
              {detail && detail.encoding === 'utf8' && (
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => void handleCopyText()}
                >
                  {copied ? <IconCheck size={14} /> : <IconCopy size={14} />}
                  <span>{copied ? '已复制' : '复制'}</span>
                </button>
              )}
            </div>
          </div>

          <div className="artifact-meta-card">
            <div className="artifact-viewer-name">{selected.name}</div>
            <div className="artifact-viewer-path">
              {selected.relativePath} · {formatBytes(selected.sizeBytes)}
            </div>
          </div>

          {isImage ? (
            imageFailed ? (
              <div className="notice-box notice-danger" role="alert">
                <IconAlert size={16} className="notice-icon" />
                <div className="notice-content">
                  <div className="notice-desc">图片加载失败，文件可能已移除或暂时不可访问。</div>
                </div>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => {
                    setImageFailed(false);
                    setImageRetrySeq((n) => n + 1);
                  }}
                >
                  重试
                </button>
              </div>
            ) : (
              <div className="artifact-image-frame">
                <button
                  type="button"
                  className="artifact-image-btn"
                  onClick={() =>
                    setLightboxImage({
                      src: imageMediaUrl,
                      alt: selected.name,
                      caption: selected.name,
                    })
                  }
                  aria-label={`查看大图：${selected.name}`}
                >
                  <img
                    key={`${imageMediaUrl}#${imageRetrySeq}`}
                    src={imageMediaUrl}
                    alt={selected.name}
                    className="artifact-image"
                    onError={() => setImageFailed(true)}
                  />
                </button>
              </div>
            )
          ) : detailLoading ? (
            <div className="center-loading" role="status">
              <div className="spinner" />
              <span>正在读取产出物…</span>
            </div>
          ) : detailError ? (
            <div className="notice-box notice-danger" role="alert">
              <IconAlert size={16} className="notice-icon" />
              <div className="notice-content">
                <div className="notice-desc">{detailError}</div>
              </div>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => void handleOpenArtifact(selected)}
              >
                重试
              </button>
            </div>
          ) : detail ? (
            isMarkdown && !showRaw && detail.encoding === 'utf8' ? (
              <div className="artifact-markdown-card">
                <MarkdownView
                  content={detail.content}
                  conversationId={conversationId}
                  onOpenImage={setLightboxImage}
                />
              </div>
            ) : (
              <div className="artifact-code-card">
                <pre className="md-pre">
                  <code>{detail.content}</code>
                </pre>
              </div>
            )
          ) : null}
        </div>
        <ImageLightbox image={lightboxImage} onClose={() => setLightboxImage(null)} />
      </div>
    );
  }

  return (
    <div className="main-scroll">
      <div className="content-container tab-section">
        <div className="section-bar">
          <span className="section-count">
            {loading ? '正在读取…' : `共 ${artifacts.length} 个产出物`}
          </span>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => void fetchList()}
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

        {loading && artifacts.length === 0 ? (
          <div className="skeleton-list">
            {[0, 1, 2].map((i) => (
              <div key={i} className="skeleton-card">
                <div className="skeleton-line w-65" />
                <div className="skeleton-line w-40" />
              </div>
            ))}
          </div>
        ) : artifacts.length === 0 ? (
          <div className="empty-state">
            <div className="empty-title">当前对话暂无产出物</div>
            <div className="empty-desc">
              当桌面端生成计划文档、总结报告或截图产物时，会集中显示在此处。
            </div>
          </div>
        ) : (
          <ul className="artifact-list">
            {artifacts.map((item) => (
              <li key={item.relativePath}>
                <button
                  type="button"
                  className="artifact-card"
                  onClick={() => void handleOpenArtifact(item)}
                >
                  <span className={`artifact-icon ${item.isImage ? 'img' : item.isMarkdown ? 'md' : ''}`}>
                    {item.isImage ? <IconImage size={18} /> : <IconFile size={18} />}
                  </span>
                  <span className="artifact-info">
                    <span className="artifact-name">{item.name}</span>
                    <span className="artifact-sub">
                      {item.relativePath !== item.name ? `${item.relativePath} · ` : ''}
                      {formatBytes(item.sizeBytes)}
                      {item.updatedAt ? ` · ${formatRelativeTime(item.updatedAt)}` : ''}
                    </span>
                  </span>
                  <IconChevronRight size={16} className="artifact-chevron" />
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
