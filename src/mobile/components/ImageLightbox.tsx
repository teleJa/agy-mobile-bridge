import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { createPortal } from 'react-dom';
import { IconClose, IconImage, IconRefresh } from './Icons.js';

export interface LightboxImage {
  src: string;
  alt?: string;
  caption?: string;
}

export interface ImageLightboxProps {
  image: LightboxImage | null;
  onClose: () => void;
}

const MIN_SCALE = 1;
const MAX_SCALE = 4;
const DOUBLE_TAP_SCALE = 2.2;
const DOUBLE_TAP_WINDOW_MS = 300;

function clamp(val: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, val));
}

function pointerDistance(a: { x: number; y: number }, b: { x: number; y: number }): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

/**
 * Full-screen dark tap-to-zoom lightbox rendered via React portal so it sits
 * cleanly above chat streams, bottom sheets, and drawers on 360px/390px screens.
 * Supports loading state, retry, pinch-to-zoom, double-tap zoom, pan, and toolbar controls.
 */
export function ImageLightbox({ image, onClose }: ImageLightboxProps) {
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [retrySeq, setRetrySeq] = useState(0);
  const [scale, setScale] = useState(1);
  const [offset, setOffset] = useState({ x: 0, y: 0 });

  const pointersRef = useRef(new Map<number, { x: number; y: number }>());
  const pinchStartRef = useRef<{ dist: number; scale: number } | null>(null);
  const panStartRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    origX: number;
    origY: number;
    moved: boolean;
  } | null>(null);
  const lastTapAtRef = useRef(0);

  const resetTransform = () => {
    setScale(1);
    setOffset({ x: 0, y: 0 });
    pinchStartRef.current = null;
    panStartRef.current = null;
    pointersRef.current.clear();
  };

  useEffect(() => {
    setLoading(true);
    setFailed(false);
    setRetrySeq(0);
    resetTransform();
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
  const isZoomed = scale > 1.02;

  const applyScale = (nextRaw: number) => {
    const next = clamp(Math.round(nextRaw * 100) / 100, MIN_SCALE, MAX_SCALE);
    setScale(next);
    if (next <= 1.02) {
      setOffset({ x: 0, y: 0 });
    }
  };

  const handlePointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (failed || loading) return;
    pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });

    if (pointersRef.current.size === 2) {
      const [p1, p2] = Array.from(pointersRef.current.values());
      pinchStartRef.current = {
        dist: Math.max(1, pointerDistance(p1, p2)),
        scale,
      };
      panStartRef.current = null;
      return;
    }

    if (pointersRef.current.size === 1) {
      panStartRef.current = {
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        origX: offset.x,
        origY: offset.y,
        moved: false,
      };
    }
  };

  const handlePointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!pointersRef.current.has(e.pointerId)) return;
    pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });

    if (pointersRef.current.size === 2 && pinchStartRef.current) {
      const [p1, p2] = Array.from(pointersRef.current.values());
      const nextDist = pointerDistance(p1, p2);
      const ratio = nextDist / pinchStartRef.current.dist;
      applyScale(pinchStartRef.current.scale * ratio);
      return;
    }

    const pan = panStartRef.current;
    if (pan && pan.pointerId === e.pointerId && scale > 1.02) {
      const dx = e.clientX - pan.startX;
      const dy = e.clientY - pan.startY;
      if (Math.abs(dx) > 4 || Math.abs(dy) > 4) {
        pan.moved = true;
      }
      const maxPanX = Math.max(120, (window.innerWidth * (scale - 1)) / 2 + 80);
      const maxPanY = Math.max(120, (window.innerHeight * (scale - 1)) / 2 + 80);
      setOffset({
        x: clamp(pan.origX + dx, -maxPanX, maxPanX),
        y: clamp(pan.origY + dy, -maxPanY, maxPanY),
      });
    }
  };

  const handlePointerEnd = (e: ReactPointerEvent<HTMLDivElement>) => {
    const pan = panStartRef.current;
    pointersRef.current.delete(e.pointerId);

    if (pointersRef.current.size < 2) {
      pinchStartRef.current = null;
    }

    if (pan && pan.pointerId === e.pointerId) {
      panStartRef.current = null;
      if (!pan.moved && pointersRef.current.size === 0) {
        const now = Date.now();
        if (now - lastTapAtRef.current <= DOUBLE_TAP_WINDOW_MS) {
          lastTapAtRef.current = 0;
          if (scale > 1.05) {
            resetTransform();
          } else {
            applyScale(DOUBLE_TAP_SCALE);
          }
        } else {
          lastTapAtRef.current = now;
        }
      }
    }
  };

  const handleRetry = () => {
    setFailed(false);
    setLoading(true);
    resetTransform();
    setRetrySeq((n) => n + 1);
  };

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
        <div className="image-lightbox-controls" role="group" aria-label="缩放控制">
          <button
            type="button"
            className="image-lightbox-zoom-btn"
            onClick={() => applyScale(scale - 0.5)}
            disabled={loading || failed || scale <= MIN_SCALE}
            aria-label="缩小图片"
            title="缩小"
          >
            −
          </button>
          <button
            type="button"
            className="image-lightbox-zoom-pct"
            onClick={resetTransform}
            disabled={loading || failed}
            aria-label="重置缩放"
            title="重置为原始比例"
          >
            {Math.round(scale * 100)}%
          </button>
          <button
            type="button"
            className="image-lightbox-zoom-btn"
            onClick={() => applyScale(scale + 0.6)}
            disabled={loading || failed || scale >= MAX_SCALE}
            aria-label="放大图片"
            title="放大"
          >
            +
          </button>
        </div>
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
        className={`image-lightbox-stage ${isZoomed ? 'is-zoomed' : ''}`}
        onClick={(e) => {
          if (e.target === e.currentTarget && !isZoomed) {
            onClose();
          }
        }}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerEnd}
        onPointerCancel={handlePointerEnd}
      >
        {loading && !failed && (
          <div className="image-lightbox-loading" role="status" aria-live="polite">
            <span className="spinner" aria-hidden="true" />
            <span>正在加载图片…</span>
          </div>
        )}
        {failed ? (
          <div className="image-lightbox-error" role="status">
            <IconImage size={28} />
            <span>图片暂不可用</span>
            <span className="image-lightbox-error-sub">
              文件可能已移除、超出大小限制或不在允许目录中
            </span>
            <button
              type="button"
              className="image-lightbox-retry-btn"
              onClick={handleRetry}
            >
              <IconRefresh size={14} />
              <span>重试加载</span>
            </button>
          </div>
        ) : (
          <img
            key={`${image.src}#${retrySeq}`}
            src={image.src}
            alt={image.alt || captionText || '图片'}
            className={`image-lightbox-img ${loading ? 'is-loading' : ''}`}
            draggable={false}
            style={{
              transform: `translate3d(${offset.x}px, ${offset.y}px, 0) scale(${scale})`,
            }}
            onLoad={() => {
              setLoading(false);
              setFailed(false);
            }}
            onError={() => {
              setLoading(false);
              setFailed(true);
            }}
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
