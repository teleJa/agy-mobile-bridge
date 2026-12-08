import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { IconClose, IconImage } from './Icons.js';

export interface LightboxImage {
  src: string;
  alt?: string;
  caption?: string;
}

export interface ImageLightboxProps {
  image: LightboxImage | null;
  onClose: () => void;
}

/**
 * Full-screen dark tap-to-zoom lightbox rendered via React portal so it sits
 * cleanly above chat streams, bottom sheets, and drawers on 360px/390px screens.
 */
export function ImageLightbox({ image, onClose }: ImageLightboxProps) {
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setFailed(false);
  }, [image?.src]);

  useEffect(() => {
    if (!image) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopImmediatePropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [image, onClose]);

  if (!image) return null;

  const captionText = (image.caption || image.alt || '').trim();

  const overlay = (
    <div
      className="image-lightbox-overlay"
      role="dialog"
      aria-modal="true"
      aria-label={captionText ? `图片预览：${captionText}` : '图片预览'}
      data-overlay="lightbox"
    >
      <div className="image-lightbox-topbar">
        <div className="image-lightbox-title">图片预览</div>
        <button
          type="button"
          className="image-lightbox-close"
          onClick={onClose}
          aria-label="关闭图片预览"
          title="关闭"
        >
          <IconClose size={20} />
        </button>
      </div>

      <div
        className="image-lightbox-stage"
        onClick={(e) => {
          if (e.target === e.currentTarget) {
            onClose();
          }
        }}
      >
        {failed ? (
          <div className="image-lightbox-error" role="status">
            <IconImage size={28} />
            <span>图片暂不可用</span>
          </div>
        ) : (
          <img
            src={image.src}
            alt={image.alt || captionText || '图片'}
            className="image-lightbox-img"
            onError={() => setFailed(true)}
          />
        )}
      </div>

      {captionText && (
        <div
          className="image-lightbox-footer"
          onClick={(e) => {
            if (e.target === e.currentTarget) {
              onClose();
            }
          }}
        >
          <div className="image-lightbox-caption">{captionText}</div>
        </div>
      )}
    </div>
  );

  if (typeof document === 'undefined') {
    return overlay;
  }
  return createPortal(overlay, document.body);
}
