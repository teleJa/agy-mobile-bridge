import {
  Fragment,
  memo,
  useCallback,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import { marked, type Token, type Tokens } from 'marked';
import { mobileRouteHelpers } from '../../shared/protocol.js';
import { copyToClipboard, sanitizeUrl } from '../utils.js';
import { IconCheck, IconCopy, IconImage } from './Icons.js';
import { ImageLightbox, type LightboxImage } from './ImageLightbox.js';

const SAFE_DATA_IMAGE_RE =
  /^data:image\/(png|jpeg|jpg|gif|webp|avif|bmp|x-icon);base64,[a-z0-9+/=\s]+$/i;
const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif|bmp|ico|avif|svg)(?:[?#].*)?$/i;
const SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const WINDOWS_DRIVE_RE = /^[a-zA-Z]:[\\/]/;

function stripControlChars(raw: string): string {
  // eslint-disable-next-line no-control-regex
  return (raw || '').trim().replace(/[\u0000-\u001f\u007f]+/g, '');
}

/**
 * Resolves a Markdown or attachment image `href` into a safe, loadable `src`:
 * - `data:image/...` (raster base64) and `blob:` pass through safely.
 * - `http://` / `https://` pass through only when same-origin (or when no origin is known in unit tests),
 *   preventing third-party tracking pixels and strict CSP console errors.
 * - Local paths (`file://...`, `/abs/...`, `C:\...`, `./...`, `../...`, or bare relative filenames
 *   like `preview-shot.png`) are rewritten through `mobileRouteHelpers.conversationMedia(...)`
 *   when `conversationId` is available.
 * - Unsafe protocols (`javascript:`, `vbscript:`, `data:text/html`, `data:image/svg+xml`, `//...`) return `null`.
 */
export function resolveImageSrc(
  rawHref: string,
  conversationId?: string,
  currentOrigin?: string,
): string | null {
  const cleaned = stripControlChars(rawHref);
  if (!cleaned) return null;

  if (SAFE_DATA_IMAGE_RE.test(cleaned)) {
    return cleaned;
  }

  if (/^blob:/i.test(cleaned)) {
    try {
      const parsed = new URL(cleaned);
      if (parsed.protocol === 'blob:') {
        return cleaned;
      }
    } catch {
      return null;
    }
    return null;
  }

  if (/^https?:\/\//i.test(cleaned)) {
    try {
      const parsed = new URL(cleaned);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return null;
      }
      const effectiveOrigin =
        currentOrigin !== undefined
          ? currentOrigin
          : typeof window !== 'undefined' &&
              window.location?.origin &&
              window.location.origin !== 'null'
            ? window.location.origin
            : undefined;
      if (effectiveOrigin && parsed.origin !== effectiveOrigin) {
        return null;
      }
      return cleaned;
    } catch {
      return null;
    }
  }

  if (/^file:\/\//i.test(cleaned) || WINDOWS_DRIVE_RE.test(cleaned)) {
    const convId = conversationId?.trim();
    return convId ? mobileRouteHelpers.conversationMedia(convId, cleaned) : null;
  }

  // Reject any other explicit URI scheme (javascript:, vbscript:, data:text/html, ftp:, mailto:, etc.)
  if (SCHEME_RE.test(cleaned)) {
    return null;
  }

  // Reject protocol-relative URLs and hash-only anchors
  if (cleaned.startsWith('//') || cleaned.startsWith('#')) {
    return null;
  }

  // Do not double-wrap an already-rewritten bridge media URL
  if (cleaned.startsWith('/api/conversations/') && cleaned.includes('/media?')) {
    return cleaned;
  }

  const convId = conversationId?.trim();
  if (!convId) {
    return null;
  }
  return mobileRouteHelpers.conversationMedia(convId, cleaned);
}

/**
 * Resolves a Markdown link (`[shot.png](file:///.../shot.png)` or `[shot.png](/abs/shot.png)`)
 * into a bridge media URL ONLY when it targets a local image file.
 */
export function resolveLocalImageLink(
  rawHref: string,
  conversationId?: string,
): string | null {
  const cleaned = stripControlChars(rawHref);
  const convId = conversationId?.trim();
  if (!cleaned || !convId) return null;

  if (
    cleaned.startsWith('//') ||
    cleaned.startsWith('#') ||
    /^https?:\/\//i.test(cleaned) ||
    /^mailto:/i.test(cleaned) ||
    /^data:/i.test(cleaned) ||
    /^blob:/i.test(cleaned)
  ) {
    return null;
  }

  const isFileOrWinPath = /^file:\/\//i.test(cleaned) || WINDOWS_DRIVE_RE.test(cleaned);
  if (!isFileOrWinPath && SCHEME_RE.test(cleaned)) {
    return null;
  }

  if (!IMAGE_EXT_RE.test(cleaned)) {
    return null;
  }

  const srcWithoutFragment = cleaned.replace(/[?#].*$/, '');
  return mobileRouteHelpers.conversationMedia(convId, srcWithoutFragment);
}

/**
 * Resolves an inline code span (e.g. `` `/Users/demo/.../shot.png` ``) into a
 * clickable bridge media URL when it is an explicit absolute local image path.
 */
export function resolveInlineCodeImagePath(
  rawText: string,
  conversationId?: string,
): string | null {
  if (!rawText || /[\r\n]/.test(rawText)) return null;
  const cleaned = stripControlChars(rawText);
  const convId = conversationId?.trim();
  if (!cleaned || !convId) return null;
  if (
    !cleaned.startsWith('/') &&
    !/^file:\/\//i.test(cleaned) &&
    !WINDOWS_DRIVE_RE.test(cleaned)
  ) {
    return null;
  }
  if (!IMAGE_EXT_RE.test(cleaned)) {
    return null;
  }
  const srcWithoutFragment = cleaned.replace(/[?#].*$/, '');
  return mobileRouteHelpers.conversationMedia(convId, srcWithoutFragment);
}

export function extractImageLabel(rawHref: string, fallbackAlt?: string): string {
  const alt = (fallbackAlt || '').trim();
  if (alt) return alt;
  const cleaned = stripControlChars(rawHref).replace(/[?#].*$/, '');
  if (!cleaned || /^data:/i.test(cleaned) || /^blob:/i.test(cleaned)) {
    return '图片';
  }
  const segments = cleaned.split(/[/\\]+/).filter(Boolean);
  const last = segments[segments.length - 1];
  if (!last) return '图片';
  try {
    return decodeURIComponent(last);
  } catch {
    return last;
  }
}

interface CodeBlockProps {
  lang?: string;
  code: string;
}

function CodeBlock({ lang, code }: CodeBlockProps) {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    const ok = await copyToClipboard(code);
    if (ok) {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    }
  };

  return (
    <div className="md-code-block">
      <div className="md-code-header">
        <span className="md-code-lang">{lang?.trim() || 'code'}</span>
        <button
          type="button"
          className="md-code-copy"
          onClick={handleCopy}
          aria-label="复制代码"
        >
          {copied ? <IconCheck size={14} /> : <IconCopy size={14} />}
          <span>{copied ? '已复制' : '复制'}</span>
        </button>
      </div>
      <pre className="md-pre">
        <code>{code}</code>
      </pre>
    </div>
  );
}

interface MarkdownImageProps {
  rawHref: string;
  alt: string;
  title?: string;
  conversationId?: string;
  insideAnchor?: boolean;
  onOpenImage: (image: LightboxImage) => void;
}

function MarkdownImage({
  rawHref,
  alt,
  title,
  conversationId,
  insideAnchor,
  onOpenImage,
}: MarkdownImageProps) {
  const resolvedSrc = useMemo(
    () => resolveImageSrc(rawHref, conversationId),
    [rawHref, conversationId],
  );
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setFailed(false);
  }, [resolvedSrc]);

  const label = extractImageLabel(rawHref, alt);

  if (!resolvedSrc || failed) {
    return (
      <span className="md-image-fallback" role="img" aria-label={`${label}，图片暂不可用`}>
        <IconImage size={14} className="md-image-fallback-icon" />
        <span className="md-image-fallback-name">{label}</span>
        <span className="md-image-fallback-tag">图片暂不可用</span>
      </span>
    );
  }

  const caption = (alt || title || label).trim();
  const imgEl = (
    <img
      src={resolvedSrc}
      alt={alt || label}
      title={title}
      className="md-image"
      loading="lazy"
      onError={() => setFailed(true)}
    />
  );

  if (insideAnchor) {
    return imgEl;
  }

  return (
    <button
      type="button"
      className="md-image-btn"
      onClick={() => onOpenImage({ src: resolvedSrc, alt: alt || label, caption })}
      aria-label={`查看大图：${caption}`}
      title={title || caption}
    >
      {imgEl}
    </button>
  );
}

interface RenderContext {
  conversationId?: string;
  onOpenImage: (image: LightboxImage) => void;
  insideAnchor?: boolean;
}

function isImageOnlyParagraph(tokens: Token[] | undefined): boolean {
  if (!tokens || tokens.length === 0) return false;
  let hasImage = false;
  for (const tok of tokens) {
    if (tok.type === 'image') {
      hasImage = true;
      continue;
    }
    if (tok.type === 'br') {
      continue;
    }
    if (tok.type === 'text') {
      const t = tok as Tokens.Text;
      if (!t.text.trim()) continue;
      return false;
    }
    return false;
  }
  return hasImage;
}

function renderInlineTokens(
  tokens: Token[] | undefined,
  keyPrefix: string,
  ctx: RenderContext,
): ReactNode {
  if (!tokens || tokens.length === 0) return null;

  return tokens.map((token, idx) => {
    const key = `${keyPrefix}-${idx}`;
    switch (token.type) {
      case 'text': {
        const t = token as Tokens.Text;
        if (t.tokens && t.tokens.length > 0) {
          return <Fragment key={key}>{renderInlineTokens(t.tokens, key, ctx)}</Fragment>;
        }
        return <Fragment key={key}>{t.text}</Fragment>;
      }
      case 'escape': {
        const t = token as Tokens.Escape;
        return <Fragment key={key}>{t.text}</Fragment>;
      }
      case 'strong': {
        const t = token as Tokens.Strong;
        return <strong key={key}>{renderInlineTokens(t.tokens, key, ctx)}</strong>;
      }
      case 'em': {
        const t = token as Tokens.Em;
        return <em key={key}>{renderInlineTokens(t.tokens, key, ctx)}</em>;
      }
      case 'del': {
        const t = token as Tokens.Del;
        return <del key={key}>{renderInlineTokens(t.tokens, key, ctx)}</del>;
      }
      case 'codespan': {
        const t = token as Tokens.Codespan;
        if (!ctx.insideAnchor) {
          const codeImageSrc = resolveInlineCodeImagePath(t.text, ctx.conversationId);
          if (codeImageSrc) {
            const imgLabel = extractImageLabel(t.text);
            return (
              <button
                key={key}
                type="button"
                className="md-image-link"
                title={t.text}
                onClick={() =>
                  ctx.onOpenImage({
                    src: codeImageSrc,
                    alt: imgLabel,
                    caption: imgLabel,
                  })
                }
              >
                <IconImage size={13} />
                <span>{imgLabel}</span>
              </button>
            );
          }
        }
        return (
          <code key={key} className="md-inline-code">
            {t.text}
          </code>
        );
      }
      case 'br':
        return <br key={key} />;
      case 'link': {
        const t = token as Tokens.Link;
        const localImageSrc = resolveLocalImageLink(t.href, ctx.conversationId);
        if (localImageSrc) {
          // Avoid nesting <button> inside <button> when a link wraps an image token
          if (t.tokens?.some((child) => child.type === 'image')) {
            return <Fragment key={key}>{renderInlineTokens(t.tokens, key, ctx)}</Fragment>;
          }
          const label =
            t.tokens && t.tokens.length > 0 ? renderInlineTokens(t.tokens, key, ctx) : t.text;
          const imgLabel = extractImageLabel(t.href, t.text);
          return (
            <button
              key={key}
              type="button"
              className="md-image-link"
              title={t.title ?? imgLabel}
              onClick={() =>
                ctx.onOpenImage({
                  src: localImageSrc,
                  alt: imgLabel,
                  caption: (t.text || imgLabel).trim(),
                })
              }
            >
              <IconImage size={13} />
              <span>{label}</span>
            </button>
          );
        }

        const safeHref = sanitizeUrl(t.href, false);
        const anchorCtx: RenderContext = { ...ctx, insideAnchor: true };
        const label =
          t.tokens && t.tokens.length > 0
            ? renderInlineTokens(t.tokens, key, safeHref ? anchorCtx : ctx)
            : t.text;
        if (!safeHref) {
          return <span key={key}>{label}</span>;
        }
        return (
          <a
            key={key}
            href={safeHref}
            title={t.title ?? undefined}
            target={safeHref.startsWith('#') ? undefined : '_blank'}
            rel={safeHref.startsWith('#') ? undefined : 'noopener noreferrer'}
            className="md-link"
          >
            {label}
          </a>
        );
      }
      case 'image': {
        const t = token as Tokens.Image;
        return (
          <MarkdownImage
            key={key}
            rawHref={t.href}
            alt={t.text || ''}
            title={t.title ?? undefined}
            conversationId={ctx.conversationId}
            insideAnchor={ctx.insideAnchor}
            onOpenImage={ctx.onOpenImage}
          />
        );
      }
      case 'html': {
        // SECURITY: Never interpret raw HTML from untrusted transcripts/artifacts.
        const t = token as Tokens.HTML;
        return <Fragment key={key}>{t.text}</Fragment>;
      }
      default: {
        const raw = 'text' in token && typeof token.text === 'string' ? token.text : token.raw;
        return <Fragment key={key}>{raw}</Fragment>;
      }
    }
  });
}

function renderBlockTokens(
  tokens: Token[],
  keyPrefix: string,
  ctx: RenderContext,
): ReactNode {
  return tokens.map((token, idx) => {
    const key = `${keyPrefix}-${idx}`;
    switch (token.type) {
      case 'space':
        return null;
      case 'heading': {
        const t = token as Tokens.Heading;
        const inner = renderInlineTokens(t.tokens, key, ctx);
        const depth = Math.min(Math.max(t.depth, 1), 6);
        switch (depth) {
          case 1:
            return <h1 key={key}>{inner}</h1>;
          case 2:
            return <h2 key={key}>{inner}</h2>;
          case 3:
            return <h3 key={key}>{inner}</h3>;
          case 4:
            return <h4 key={key}>{inner}</h4>;
          case 5:
            return <h5 key={key}>{inner}</h5>;
          default:
            return <h6 key={key}>{inner}</h6>;
        }
      }
      case 'paragraph': {
        const t = token as Tokens.Paragraph;
        if (isImageOnlyParagraph(t.tokens)) {
          return (
            <div key={key} className="md-image-block">
              {renderInlineTokens(t.tokens, key, ctx)}
            </div>
          );
        }
        return <p key={key}>{renderInlineTokens(t.tokens, key, ctx)}</p>;
      }
      case 'code': {
        const t = token as Tokens.Code;
        return <CodeBlock key={key} lang={t.lang} code={t.text} />;
      }
      case 'blockquote': {
        const t = token as Tokens.Blockquote;
        return <blockquote key={key}>{renderBlockTokens(t.tokens, key, ctx)}</blockquote>;
      }
      case 'hr':
        return <hr key={key} />;
      case 'list': {
        const t = token as Tokens.List;
        const items = t.items.map((item, i) => {
          const itemKey = `${key}-li-${i}`;
          const content = renderBlockTokens(item.tokens, itemKey, ctx);
          if (item.task) {
            return (
              <li key={itemKey} className="md-task-item">
                <span
                  className={`md-checkbox ${item.checked ? 'checked' : ''}`}
                  aria-label={item.checked ? '已完成' : '未完成'}
                >
                  {item.checked ? '✓' : ''}
                </span>
                <span className="md-task-body">{content}</span>
              </li>
            );
          }
          return <li key={itemKey}>{content}</li>;
        });
        if (t.ordered) {
          return (
            <ol key={key} start={typeof t.start === 'number' ? t.start : undefined}>
              {items}
            </ol>
          );
        }
        return <ul key={key}>{items}</ul>;
      }
      case 'table': {
        const t = token as Tokens.Table;
        return (
          <div key={key} className="md-table-wrap">
            <table className="md-table">
              <thead>
                <tr>
                  {t.header.map((cell, ci) => (
                    <th key={`${key}-th-${ci}`} style={{ textAlign: cell.align ?? undefined }}>
                      {renderInlineTokens(cell.tokens, `${key}-th-${ci}`, ctx)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {t.rows.map((row, ri) => (
                  <tr key={`${key}-tr-${ri}`}>
                    {row.map((cell, ci) => (
                      <td
                        key={`${key}-td-${ri}-${ci}`}
                        style={{ textAlign: cell.align ?? undefined }}
                      >
                        {renderInlineTokens(cell.tokens, `${key}-td-${ri}-${ci}`, ctx)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
      }
      case 'text': {
        const t = token as Tokens.Text;
        if (t.tokens && t.tokens.length > 0) {
          return <Fragment key={key}>{renderInlineTokens(t.tokens, key, ctx)}</Fragment>;
        }
        return <Fragment key={key}>{t.text}</Fragment>;
      }
      case 'html': {
        // SECURITY: Render raw HTML blocks strictly as safe escaped text, never executable DOM.
        const t = token as Tokens.HTML;
        return (
          <p key={key} className="md-escaped-html">
            {t.text}
          </p>
        );
      }
      case 'def':
        return null;
      default: {
        const raw = 'text' in token && typeof token.text === 'string' ? token.text : token.raw;
        return raw ? <p key={key}>{raw}</p> : null;
      }
    }
  });
}

export interface MarkdownViewProps {
  content: string;
  conversationId?: string;
  className?: string;
  onOpenImage?: (image: LightboxImage) => void;
}

/**
 * XSS-safe Markdown renderer built on `marked.lexer` -> React elements
 * (zero `dangerouslySetInnerHTML`, strict URL protocol filtering, local media rewriting,
 * and tap-to-zoom lightbox support).
 */
export const MarkdownView = memo(function MarkdownView({
  content,
  conversationId,
  className,
  onOpenImage,
}: MarkdownViewProps) {
  const [localLightbox, setLocalLightbox] = useState<LightboxImage | null>(null);

  const handleOpenImage = useCallback(
    (img: LightboxImage) => {
      if (onOpenImage) {
        onOpenImage(img);
      } else {
        setLocalLightbox(img);
      }
    },
    [onOpenImage],
  );

  const tokens = useMemo(() => {
    if (!content) return [];
    try {
      return marked.lexer(content, { gfm: true, breaks: true });
    } catch {
      return [
        {
          type: 'paragraph',
          raw: content,
          text: content,
          tokens: [{ type: 'text', raw: content, text: content }],
        } as Token,
      ];
    }
  }, [content]);

  const ctx = useMemo<RenderContext>(
    () => ({ conversationId, onOpenImage: handleOpenImage }),
    [conversationId, handleOpenImage],
  );

  return (
    <>
      <div className={className ? `md-body ${className}` : 'md-body'}>
        {renderBlockTokens(tokens, 'md', ctx)}
      </div>
      {!onOpenImage && (
        <ImageLightbox image={localLightbox} onClose={() => setLocalLightbox(null)} />
      )}
    </>
  );
});
