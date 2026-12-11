import { useRef, type ChangeEvent } from 'react';
import { SECURITY } from '../../shared/protocol.js';
import type { PendingImageItem } from '../utils/image-upload.js';
import { IconAlert, IconCheck, IconClose, IconImage } from './Icons.js';

export interface ComposerAttachmentsProps {
  items: readonly PendingImageItem[];
  disabled?: boolean;
  maxCount?: number;
  statusText?: string | null;
  onRemove: (id: string) => void;
}

export function ComposerAttachments({
  items,
  disabled = false,
  maxCount = SECURITY.MAX_ATTACHMENTS_PER_MESSAGE,
  statusText = null,
  onRemove,
}: ComposerAttachmentsProps) {
  if (items.length === 0) {
    return null;
  }

  return (
    <div className="composer-attach-strip" aria-label={`已选择 ${items.length} 张图片`}>
      <div className="composer-attach-list" role="list">
        {items.map((item) => {
          const isUploading = item.status === 'uploading';
          const isUploaded = item.status === 'uploaded';
          const isError = item.status === 'error';

          return (
            <div
              key={item.id}
              className={`composer-attach-item ${
                isUploading ? 'is-uploading' : isUploaded ? 'is-uploaded' : isError ? 'is-error' : ''
              }`}
              role="listitem"
              title={isError && item.error ? `${item.name}：${item.error}` : item.name}
            >
              <div className="composer-attach-thumb-frame">
                {item.previewUrl ? (
                  <img
                    src={item.previewUrl}
                    alt={item.name}
                    className="composer-attach-thumb"
                  />
                ) : (
                  <span className="composer-attach-placeholder" aria-hidden="true">
                    <IconImage size={18} />
                  </span>
                )}

                {isUploading && (
                  <span className="composer-attach-overlay" aria-label="上传中">
                    <span className="composer-attach-spinner" aria-hidden="true" />
                  </span>
                )}

                {isUploaded && (
                  <span className="composer-attach-status-badge is-ok" aria-label="已上传">
                    <IconCheck size={10} strokeWidth={3} />
                  </span>
                )}

                {isError && (
                  <span
                    className="composer-attach-status-badge is-error"
                    aria-label={item.error || '上传失败'}
                  >
                    <IconAlert size={11} strokeWidth={2.5} />
                  </span>
                )}
              </div>

              <button
                type="button"
                className="composer-attach-remove"
                onClick={() => onRemove(item.id)}
                disabled={disabled || isUploading}
                aria-label="移除图片"
                title="移除图片"
              >
                <IconClose size={10} strokeWidth={2.8} />
              </button>
            </div>
          );
        })}
      </div>

      <div className="composer-attach-meta">
        {statusText && (
          <span className="composer-attach-status-text" role="status" aria-live="polite">
            {statusText}
          </span>
        )}
        <span className="composer-attach-count-hint" aria-label={`图片数量 ${items.length}/${maxCount}`}>
          {items.length}/{maxCount}
        </span>
      </div>
    </div>
  );
}

export interface AttachImageButtonProps {
  count: number;
  maxCount?: number;
  disabled?: boolean;
  onFilesSelected: (files: FileList) => void;
}

export function AttachImageButton({
  count,
  maxCount = SECURITY.MAX_ATTACHMENTS_PER_MESSAGE,
  disabled = false,
  onFilesSelected,
}: AttachImageButtonProps) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const atLimit = count >= maxCount;
  const isDisabled = disabled || atLimit;

  const handleClick = () => {
    if (isDisabled) return;
    inputRef.current?.click();
  };

  const handleChange = (e: ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (files && files.length > 0) {
      onFilesSelected(files);
    }
    e.target.value = '';
  };

  return (
    <>
      <input
        ref={inputRef}
        type="file"
        accept="image/png,image/jpeg,image/webp,image/gif,image/*"
        multiple
        className="composer-file-input"
        onChange={handleChange}
        tabIndex={-1}
        aria-hidden="true"
      />
      <button
        type="button"
        className={`composer-attach-btn ${count > 0 ? 'has-items' : ''}`}
        onClick={handleClick}
        disabled={isDisabled}
        aria-label="添加图片"
        title={atLimit ? `最多添加 ${maxCount} 张图片` : '添加图片'}
      >
        <IconImage size={18} />
        {count > 0 && (
          <span className="composer-attach-btn-badge" aria-hidden="true">
            {count}
          </span>
        )}
      </button>
    </>
  );
}
