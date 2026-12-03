import { Fragment, memo, useMemo, useState, type ReactNode } from 'react';
import { marked, type Token, type Tokens } from 'marked';
import { copyToClipboard, sanitizeUrl } from '../utils.js';
import { IconCheck, IconCopy } from './Icons.js';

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

function renderInlineTokens(tokens: Token[] | undefined, keyPrefix: string): ReactNode {
  if (!tokens || tokens.length === 0) return null;

  return tokens.map((token, idx) => {
    const key = `${keyPrefix}-${idx}`;
    switch (token.type) {
      case 'text': {
        const t = token as Tokens.Text;
        if (t.tokens && t.tokens.length > 0) {
          return <Fragment key={key}>{renderInlineTokens(t.tokens, key)}</Fragment>;
        }
        return <Fragment key={key}>{t.text}</Fragment>;
      }
      case 'escape': {
        const t = token as Tokens.Escape;
        return <Fragment key={key}>{t.text}</Fragment>;
      }
      case 'strong': {
        const t = token as Tokens.Strong;
        return <strong key={key}>{renderInlineTokens(t.tokens, key)}</strong>;
      }
      case 'em': {
        const t = token as Tokens.Em;
        return <em key={key}>{renderInlineTokens(t.tokens, key)}</em>;
      }
      case 'del': {
        const t = token as Tokens.Del;
        return <del key={key}>{renderInlineTokens(t.tokens, key)}</del>;
      }
      case 'codespan': {
        const t = token as Tokens.Codespan;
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
        const safeHref = sanitizeUrl(t.href, false);
        const label =
          t.tokens && t.tokens.length > 0 ? renderInlineTokens(t.tokens, key) : t.text;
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
        const safeSrc = sanitizeUrl(t.href, true);
        if (!safeSrc) {
          return (
            <span key={key} className="md-inline-code">
              {t.text || '[图片]'}
            </span>
          );
        }
        return (
          <img
            key={key}
            src={safeSrc}
            alt={t.text || ''}
            title={t.title ?? undefined}
            className="md-img"
            loading="lazy"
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

function renderBlockTokens(tokens: Token[], keyPrefix: string): ReactNode {
  return tokens.map((token, idx) => {
    const key = `${keyPrefix}-${idx}`;
    switch (token.type) {
      case 'space':
        return null;
      case 'heading': {
        const t = token as Tokens.Heading;
        const inner = renderInlineTokens(t.tokens, key);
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
        return <p key={key}>{renderInlineTokens(t.tokens, key)}</p>;
      }
      case 'code': {
        const t = token as Tokens.Code;
        return <CodeBlock key={key} lang={t.lang} code={t.text} />;
      }
      case 'blockquote': {
        const t = token as Tokens.Blockquote;
        return <blockquote key={key}>{renderBlockTokens(t.tokens, key)}</blockquote>;
      }
      case 'hr':
        return <hr key={key} />;
      case 'list': {
        const t = token as Tokens.List;
        const items = t.items.map((item, i) => {
          const itemKey = `${key}-li-${i}`;
          const content = renderBlockTokens(item.tokens, itemKey);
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
                      {renderInlineTokens(cell.tokens, `${key}-th-${ci}`)}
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
                        {renderInlineTokens(cell.tokens, `${key}-td-${ri}-${ci}`)}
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
          return <Fragment key={key}>{renderInlineTokens(t.tokens, key)}</Fragment>;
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
  className?: string;
}

/**
 * XSS-safe Markdown renderer built on `marked.lexer` -> React elements
 * (zero `dangerouslySetInnerHTML`, strict URL protocol filtering).
 */
export const MarkdownView = memo(function MarkdownView({ content, className }: MarkdownViewProps) {
  const tokens = useMemo(() => {
    if (!content) return [];
    try {
      return marked.lexer(content, { gfm: true, breaks: true });
    } catch {
      return [{ type: 'paragraph', raw: content, text: content, tokens: [{ type: 'text', raw: content, text: content }] } as Token];
    }
  }, [content]);

  return (
    <div className={className ? `md-body ${className}` : 'md-body'}>
      {renderBlockTokens(tokens, 'md')}
    </div>
  );
});
