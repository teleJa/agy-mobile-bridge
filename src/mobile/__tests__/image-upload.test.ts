import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { SECURITY } from '../../shared/protocol.js';
import { ApiError, getFriendlyErrorMessage } from '../api.js';
import {
  extractClipboardImageFiles,
  getUserBubbleLayout,
  inferAllowedImageMimeType,
  prepareImageForUpload,
  revokePendingImages,
  validateAndFilterImageFiles,
} from '../utils/image-upload.js';

function makeFile(name: string, type: string, size = 1024): File {
  const bytes = new Uint8Array(size);
  return new File([bytes], name, { type });
}

describe('image-upload validation & filtering', () => {
  it('accepts PNG, JPEG, WebP, and GIF with standard MIME types', () => {
    const files = [
      makeFile('a.png', 'image/png'),
      makeFile('b.jpg', 'image/jpeg'),
      makeFile('c.webp', 'image/webp'),
      makeFile('d.gif', 'image/gif'),
    ];
    const res = validateAndFilterImageFiles(files, 0);
    assert.equal(res.accepted.length, 4);
    assert.deepEqual(res.warnings, []);
  });

  it('handles missing MIME type via extension fallback (.png/.jpg/.jpeg/.webp/.gif)', () => {
    const files = [
      makeFile('shot.PNG', ''),
      makeFile('photo.jpeg', ''),
      makeFile('anim.gif', 'application/octet-stream'),
      makeFile('pic.webp', ''),
    ];
    assert.equal(inferAllowedImageMimeType(files[0]), 'image/png');
    assert.equal(inferAllowedImageMimeType(files[1]), 'image/jpeg');
    assert.equal(inferAllowedImageMimeType(files[2]), 'image/gif');
    assert.equal(inferAllowedImageMimeType(files[3]), 'image/webp');

    const res = validateAndFilterImageFiles(files, 0);
    assert.equal(res.accepted.length, 4);
    assert.deepEqual(res.warnings, []);
  });

  it('explicitly rejects SVG (by MIME or extension) and non-image files with Chinese warnings', () => {
    const svgMime = makeFile('icon.svg', 'image/svg+xml');
    const svgExt = makeFile('vector.svg', '');
    const spoofedSvg = makeFile('looks-safe.png', 'image/svg+xml');
    const pdf = makeFile('report.pdf', 'application/pdf');
    const txt = makeFile('readme.txt', 'text/plain');
    const validPng = makeFile('ok.png', 'image/png');

    const res = validateAndFilterImageFiles(
      [svgMime, svgExt, spoofedSvg, pdf, txt, validPng],
      0,
    );
    assert.equal(res.accepted.length, 1);
    assert.equal(res.accepted[0].name, 'ok.png');
    assert.ok(res.warnings.some((w) => w.includes('SVG')));
    assert.ok(res.warnings.some((w) => w.includes('仅支持 PNG / JPG / WebP / GIF')));
  });

  it('rejects 0-byte empty image files', () => {
    const emptyPng = makeFile('empty.png', 'image/png', 0);
    const res = validateAndFilterImageFiles([emptyPng], 0);
    assert.equal(res.accepted.length, 0);
    assert.ok(res.warnings.some((w) => w.includes('为空')));
  });

  it('enforces max 4 total attachments per message across initial and incremental selections', () => {
    const sixPngs = Array.from({ length: 6 }, (_, i) =>
      makeFile(`img-${i + 1}.png`, 'image/png'),
    );
    const first = validateAndFilterImageFiles(sixPngs, 0);
    assert.equal(first.accepted.length, SECURITY.MAX_ATTACHMENTS_PER_MESSAGE);
    assert.ok(first.warnings.some((w) => w.includes('最多添加 4 张图片')));

    const second = validateAndFilterImageFiles(sixPngs.slice(0, 3), 2);
    assert.equal(second.accepted.length, 2);
    assert.ok(second.warnings.some((w) => w.includes('最多添加 4 张图片')));

    const full = validateAndFilterImageFiles([makeFile('extra.png', 'image/png')], 4);
    assert.equal(full.accepted.length, 0);
    assert.ok(full.warnings.some((w) => w.includes('最多添加 4 张图片')));
  });
});

describe('prepareImageForUpload', () => {
  it('preserves GIF as-is without re-encoding and falls back gracefully in non-DOM environments', async () => {
    const gif = makeFile('dance.gif', 'image/gif', 2048);
    const preparedGif = await prepareImageForUpload(gif);
    assert.equal(preparedGif.blob, gif);
    assert.equal(preparedGif.mimeType, 'image/gif');
    assert.equal(preparedGif.fileName, 'dance.gif');

    const png = makeFile('screen.png', 'image/png', 4096);
    const preparedPng = await prepareImageForUpload(png);
    assert.equal(preparedPng.blob, png);
    assert.equal(preparedPng.mimeType, 'image/png');
  });

  it('throws friendly Chinese error when final image exceeds 10MB limit', async () => {
    const huge = makeFile('huge.png', 'image/png', SECURITY.MAX_UPLOAD_IMAGE_BYTES + 1);
    await assert.rejects(
      () => prepareImageForUpload(huge),
      /图片超过 10MB 限制/,
    );
  });

  it('rejects unsupported MIME types such as SVG', async () => {
    const svg = makeFile('bad.svg', 'image/svg+xml', 512);
    await assert.rejects(
      () => prepareImageForUpload(svg),
      /仅支持 PNG \/ JPG \/ WebP \/ GIF/,
    );
  });
});

describe('extractClipboardImageFiles', () => {
  it('extracts image files from clipboardData.items and ignores text items', () => {
    const pastedPng = makeFile('paste.png', 'image/png', 512);
    const mockClipboard = {
      items: [
        { kind: 'string', type: 'text/plain', getAsFile: () => null },
        { kind: 'file', type: 'image/png', getAsFile: () => pastedPng },
        {
          kind: 'file',
          type: 'application/pdf',
          getAsFile: () => makeFile('a.pdf', 'application/pdf', 512),
        },
      ],
      files: [],
    } as unknown as DataTransfer;

    const extracted = extractClipboardImageFiles(mockClipboard);
    assert.equal(extracted.length, 1);
    assert.equal(extracted[0], pastedPng);
  });

  it('falls back to clipboardData.files when items list is absent', () => {
    const pastedJpg = makeFile('clip.jpg', 'image/jpeg', 512);
    const mockClipboard = {
      items: [],
      files: [pastedJpg, makeFile('note.txt', 'text/plain', 32)],
    } as unknown as DataTransfer;

    const extracted = extractClipboardImageFiles(mockClipboard);
    assert.equal(extracted.length, 1);
    assert.equal(extracted[0], pastedJpg);
    assert.deepEqual(extractClipboardImageFiles(null), []);
  });
});

describe('getUserBubbleLayout (image-only vs text+image bubbles)', () => {
  it('marks image-only user messages (empty or whitespace content) with isImageOnly=true and hasText=false', () => {
    const emptyContent = getUserBubbleLayout({
      content: '',
      images: [{ src: '/api/conversations/c1/media?src=mobile_1_abcd1234.png' }],
    });
    assert.equal(emptyContent.isImageOnly, true);
    assert.equal(emptyContent.hasImages, true);
    assert.equal(emptyContent.hasText, false);

    const whitespaceOnly = getUserBubbleLayout({
      content: '   \n\t  ',
      images: [{ src: 'mobile_1_abcd1234.png' }],
    });
    assert.equal(whitespaceOnly.isImageOnly, true);
    assert.equal(whitespaceOnly.hasText, false);
  });

  it('renders both images and text when both are present, and text-only when no images', () => {
    const both = getUserBubbleLayout({
      content: '看看这张截图',
      images: [{ src: 'mobile_1_abcd1234.png' }],
    });
    assert.equal(both.isImageOnly, false);
    assert.equal(both.hasImages, true);
    assert.equal(both.hasText, true);

    const textOnly = getUserBubbleLayout({ content: 'hello' });
    assert.equal(textOnly.isImageOnly, false);
    assert.equal(textOnly.hasImages, false);
    assert.equal(textOnly.hasText, true);
  });
});

describe('upload error messages & revoke helper', () => {
  it('formats 413, 415, and READ_ONLY API errors cleanly in Chinese', () => {
    assert.match(
      getFriendlyErrorMessage(new ApiError('Too large', 413, 'PAYLOAD_TOO_LARGE')),
      /10MB/,
    );
    assert.match(
      getFriendlyErrorMessage(new ApiError('Unsupported', 415, 'UNSUPPORTED_MEDIA_TYPE')),
      /PNG \/ JPG \/ WebP \/ GIF/,
    );
    assert.match(
      getFriendlyErrorMessage(new ApiError('Read only', 403, 'READ_ONLY')),
      /只读/,
    );
  });

  it('safely revokes blob preview URLs without throwing on non-blob URLs', () => {
    revokePendingImages([
      {
        id: '1',
        file: makeFile('a.png', 'image/png'),
        previewUrl: '',
        name: 'a.png',
        sizeBytes: 1024,
        status: 'ready',
      },
      {
        id: '2',
        file: makeFile('b.png', 'image/png'),
        previewUrl: 'blob:https://example.invalid/00000000-0000-0000-0000-000000000000',
        name: 'b.png',
        sizeBytes: 1024,
        status: 'ready',
      },
    ]);
  });
});
