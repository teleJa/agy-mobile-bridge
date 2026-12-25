import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { mobileRouteHelpers } from '../../shared/protocol.js';
import {
  extractImageLabel,
  resolveImageSrc,
  resolveInlineCodeImagePath,
  resolveLocalImageLink,
} from '../components/MarkdownView.js';

describe('MarkdownView image URL resolution (resolveImageSrc)', () => {
  const convId = 'conv-demo-123';

  it('rewrites file:// URIs via conversationMedia helper', () => {
    const raw = 'file:///Users/demo/brain/conv-demo-123/preview-shot.png';
    assert.equal(
      resolveImageSrc(raw, convId),
      mobileRouteHelpers.conversationMedia(convId, raw),
    );
  });

  it('rewrites absolute POSIX and Windows paths via conversationMedia helper', () => {
    const posix = '/Users/demo/brain/conv-demo-123/screenshot.png';
    assert.equal(
      resolveImageSrc(posix, convId),
      mobileRouteHelpers.conversationMedia(convId, posix),
    );

    const win = 'C:\\Users\\demo\\brain\\shot.webp';
    assert.equal(
      resolveImageSrc(win, convId),
      mobileRouteHelpers.conversationMedia(convId, win),
    );
  });

  it('rewrites bare relative filenames and ./ or ../ relative paths via conversationMedia helper', () => {
    assert.equal(
      resolveImageSrc('preview-shot.png', convId),
      mobileRouteHelpers.conversationMedia(convId, 'preview-shot.png'),
    );
    assert.equal(
      resolveImageSrc('./assets/shot.webp', convId),
      mobileRouteHelpers.conversationMedia(convId, './assets/shot.webp'),
    );
    assert.equal(
      resolveImageSrc('../scratch/preview.jpg', convId),
      mobileRouteHelpers.conversationMedia(convId, '../scratch/preview.jpg'),
    );
  });

  it('allows safe raster data:image base64 and blob: URLs as-is', () => {
    const dataUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    assert.equal(resolveImageSrc(dataUrl, convId), dataUrl);

    const blobUrl = 'blob:https://demo.tailnet.ts.net:8443/12345678-1234-1234-1234-123456789abc';
    assert.equal(resolveImageSrc(blobUrl, convId), blobUrl);
  });

  it('enforces same-origin on http(s) URLs when currentOrigin is provided', () => {
    const origin = 'https://demo.tailnet.ts.net:8443';
    assert.equal(
      resolveImageSrc('https://demo.tailnet.ts.net:8443/api/conversations/c1/media?src=a.png', convId, origin),
      'https://demo.tailnet.ts.net:8443/api/conversations/c1/media?src=a.png',
    );
    assert.equal(
      resolveImageSrc('https://external.example.invalid/tracker.png', convId, origin),
      null,
    );
  });

  it('does not double-wrap already-rewritten bridge media URLs', () => {
    const already = mobileRouteHelpers.conversationMedia(convId, 'preview-shot.png');
    assert.equal(resolveImageSrc(already, convId), already);
  });

  it('rejects javascript:, vbscript:, unsafe data:, protocol-relative //, and empty URLs', () => {
    assert.equal(resolveImageSrc('javascript:alert(1)', convId), null);
    assert.equal(resolveImageSrc('  JaVaScRiPt:alert(1)', convId), null);
    assert.equal(resolveImageSrc('java\nscript:alert(1)', convId), null);
    assert.equal(resolveImageSrc('vbscript:msgbox(1)', convId), null);
    assert.equal(resolveImageSrc('data:text/html,<script>alert(1)</script>', convId), null);
    assert.equal(resolveImageSrc('data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=', convId), null);
    assert.equal(resolveImageSrc('//evil.example.invalid/pic.png', convId), null);
    assert.equal(resolveImageSrc('#section', convId), null);
    assert.equal(resolveImageSrc('   ', convId), null);
  });

  it('returns null for local paths when conversationId is missing', () => {
    assert.equal(resolveImageSrc('/Users/demo/shot.png'), null);
    assert.equal(resolveImageSrc('file:///Users/demo/shot.png'), null);
    assert.equal(resolveImageSrc('preview-shot.png', ''), null);
  });
});

describe('MarkdownView local image link helper (resolveLocalImageLink)', () => {
  const convId = 'conv-demo-456';

  it('resolves local image links (file://, absolute, relative) for lightbox opening', () => {
    assert.equal(
      resolveLocalImageLink('file:///Users/demo/preview-shot.png', convId),
      mobileRouteHelpers.conversationMedia(convId, 'file:///Users/demo/preview-shot.png'),
    );
    assert.equal(
      resolveLocalImageLink('/Users/demo/diagram.svg#L1', convId),
      mobileRouteHelpers.conversationMedia(convId, '/Users/demo/diagram.svg'),
    );
    assert.equal(
      resolveLocalImageLink('preview-shot.png', convId),
      mobileRouteHelpers.conversationMedia(convId, 'preview-shot.png'),
    );
  });

  it('returns null for non-image local files and external/unsafe URLs', () => {
    assert.equal(resolveLocalImageLink('file:///Users/demo/notes.md', convId), null);
    assert.equal(resolveLocalImageLink('/Users/demo/src/app.ts', convId), null);
    assert.equal(resolveLocalImageLink('https://example.com/pic.png', convId), null);
    assert.equal(resolveLocalImageLink('javascript:alert(1)//pic.png', convId), null);
    assert.equal(resolveLocalImageLink('mailto:demo@example.com?file=a.png', convId), null);
  });
});

describe('extractImageLabel', () => {
  it('prefers explicit alt text and falls back to decoded filename', () => {
    assert.equal(extractImageLabel('/Users/demo/shot.png', '首页截图'), '首页截图');
    assert.equal(
      extractImageLabel('file:///Users/demo/sample%20preview.png'),
      'sample preview.png',
    );
    assert.equal(extractImageLabel('data:image/png;base64,AAAA'), '图片');
  });
});

describe('MarkdownView inline code local image path helper (resolveInlineCodeImagePath)', () => {
  const convId = 'conv-code-789';

  it('resolves explicit absolute local image paths in inline code spans', () => {
    assert.equal(
      resolveInlineCodeImagePath('/Users/demo/Downloads/showcase.jpg', convId),
      mobileRouteHelpers.conversationMedia(convId, '/Users/demo/Downloads/showcase.jpg'),
    );
    assert.equal(
      resolveInlineCodeImagePath('file:///Users/demo/shot.png', convId),
      mobileRouteHelpers.conversationMedia(convId, 'file:///Users/demo/shot.png'),
    );
    assert.equal(
      resolveInlineCodeImagePath('C:\\Users\\demo\\shot.webp', convId),
      mobileRouteHelpers.conversationMedia(convId, 'C:\\Users\\demo\\shot.webp'),
    );
  });

  it('ignores relative filenames, non-image paths, URLs, and multi-line snippets', () => {
    assert.equal(resolveInlineCodeImagePath('shot.png', convId), null);
    assert.equal(resolveInlineCodeImagePath('/Users/demo/notes.md', convId), null);
    assert.equal(resolveInlineCodeImagePath('https://example.com/a.png', convId), null);
    assert.equal(resolveInlineCodeImagePath('/Users/demo/a.png\n/Users/demo/b.png', convId), null);
    assert.equal(resolveInlineCodeImagePath('/Users/demo/a.png'), null);
  });
});
