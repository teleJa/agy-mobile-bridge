import { SECURITY } from '../../shared/protocol.js';
import type { TranscriptImage } from '../../shared/types.js';

export interface PendingImageItem {
  id: string;
  file: File;
  previewUrl: string;
  name: string;
  sizeBytes: number;
  uploadedFileName?: string;
  uploadedMediaUrl?: string;
  status: 'ready' | 'uploading' | 'uploaded' | 'error';
  error?: string;
}

export interface PreparedUploadImage {
  blob: Blob;
  mimeType: string;
  fileName: string;
}

export interface ImageFileValidationResult {
  accepted: File[];
  warnings: string[];
}

export interface UserBubbleLayout {
  images: TranscriptImage[];
  hasImages: boolean;
  trimmedText: string;
  hasText: boolean;
  isImageOnly: boolean;
}

const COMPRESS_SIZE_THRESHOLD_BYTES = 2 * 1024 * 1024;
const MAX_IMAGE_DIMENSION = 2048;
const JPEG_ENCODE_QUALITY = 0.86;

const ALLOWED_MIME_MAP: Readonly<Record<string, string>> = {
  'image/png': 'image/png',
  'image/jpeg': 'image/jpeg',
  'image/jpg': 'image/jpeg',
  'image/webp': 'image/webp',
  'image/gif': 'image/gif',
};

const EXT_TO_MIME_MAP: Readonly<Record<string, string>> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
};

let pendingImageSeq = 0;

function getLowerExtension(fileName: string): string {
  const trimmed = (fileName || '').trim();
  const dotIdx = trimmed.lastIndexOf('.');
  if (dotIdx <= 0 || dotIdx === trimmed.length - 1) return '';
  return trimmed.slice(dotIdx + 1).toLowerCase();
}

function isSvgFile(file: Pick<File, 'type' | 'name'>): boolean {
  const mime = (file.type || '').trim().toLowerCase();
  if (mime === 'image/svg+xml' || mime.includes('svg')) {
    return true;
  }
  if (!mime || mime === 'application/octet-stream') {
    return getLowerExtension(file.name) === 'svg';
  }
  return false;
}

/**
 * Resolves a validated raster MIME type (`image/png`, `image/jpeg`, `image/webp`, `image/gif`).
 * Falls back to extension matching ONLY when the browser omits `file.type` (or sends `application/octet-stream`).
 * Returns `null` for SVG or any unsupported file type.
 */
export function inferAllowedImageMimeType(file: Pick<File, 'type' | 'name'>): string | null {
  const rawMime = (file.type || '').trim().toLowerCase();
  if (rawMime && rawMime !== 'application/octet-stream') {
    return ALLOWED_MIME_MAP[rawMime] ?? null;
  }
  const ext = getLowerExtension(file.name);
  return EXT_TO_MIME_MAP[ext] ?? null;
}

function pushUniqueWarning(warnings: string[], message: string): void {
  if (!warnings.includes(message)) {
    warnings.push(message);
  }
}

export function validateAndFilterImageFiles(
  files: FileList | File[],
  existingCount: number,
): ImageFileValidationResult {
  const list = Array.from(files ?? []);
  const accepted: File[] = [];
  const warnings: string[] = [];

  const maxTotal = SECURITY.MAX_ATTACHMENTS_PER_MESSAGE;
  const safeExisting = Math.max(0, Math.floor(existingCount));
  let remaining = Math.max(0, maxTotal - safeExisting);
  let validCandidates = 0;

  for (const file of list) {
    if (!file) continue;

    if (isSvgFile(file)) {
      pushUniqueWarning(warnings, '暂不支持 SVG 图片，请选择 PNG / JPG / WebP / GIF 格式');
      continue;
    }

    const mime = inferAllowedImageMimeType(file);
    if (!mime) {
      pushUniqueWarning(warnings, '仅支持 PNG / JPG / WebP / GIF 图片，已忽略不支持的文件');
      continue;
    }

    if (typeof file.size === 'number' && file.size <= 0) {
      pushUniqueWarning(warnings, '图片文件为空，已忽略');
      continue;
    }

    validCandidates += 1;
    if (remaining > 0) {
      accepted.push(file);
      remaining -= 1;
    }
  }

  if (validCandidates > accepted.length) {
    pushUniqueWarning(
      warnings,
      accepted.length === 0
        ? `每条消息最多添加 ${maxTotal} 张图片`
        : `每条消息最多添加 ${maxTotal} 张图片，已忽略超出部分`,
    );
  }

  return { accepted, warnings };
}

export function createPendingImageItems(files: File[]): PendingImageItem[] {
  const canCreateObjectUrl =
    typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function';

  return files.map((file) => {
    pendingImageSeq += 1;
    const id = `img-${Date.now()}-${pendingImageSeq}`;
    const previewUrl = canCreateObjectUrl ? URL.createObjectURL(file) : '';
    return {
      id,
      file,
      previewUrl,
      name: file.name || `image-${pendingImageSeq}.png`,
      sizeBytes: file.size,
      status: 'ready',
    };
  });
}

export function revokePendingImages(items: readonly PendingImageItem[]): void {
  if (typeof URL === 'undefined' || typeof URL.revokeObjectURL !== 'function') {
    return;
  }
  for (const item of items) {
    if (item?.previewUrl && item.previewUrl.startsWith('blob:')) {
      try {
        URL.revokeObjectURL(item.previewUrl);
      } catch {
        // Ignore already-revoked or invalid object URLs
      }
    }
  }
}

function replaceExtensionWithJpg(fileName: string): string {
  const base = (fileName || 'image').trim() || 'image';
  if (/\.[a-z0-9]+$/i.test(base)) {
    return base.replace(/\.[a-z0-9]+$/i, '.jpg');
  }
  return `${base}.jpg`;
}

function computeTargetDimensions(
  width: number,
  height: number,
  maxDimension: number,
): { width: number; height: number; scaled: boolean } {
  const maxSide = Math.max(width, height);
  if (maxSide <= maxDimension || maxSide <= 0) {
    return { width, height, scaled: false };
  }
  const scale = maxDimension / maxSide;
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
    scaled: true,
  };
}

interface DecodedImageSource {
  source: CanvasImageSource;
  width: number;
  height: number;
  cleanup: () => void;
}

async function decodeImageForCanvas(file: File): Promise<DecodedImageSource | null> {
  if (typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(file);
      return {
        source: bitmap,
        width: bitmap.width,
        height: bitmap.height,
        cleanup: () => {
          try {
            bitmap.close();
          } catch {
            // ignore
          }
        },
      };
    } catch {
      // Fall through to HTMLImageElement decode
    }
  }

  if (
    typeof Image === 'undefined' ||
    typeof URL === 'undefined' ||
    typeof URL.createObjectURL !== 'function'
  ) {
    return null;
  }

  const tempUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('decode failed'));
      el.src = tempUrl;
    });
    return {
      source: img,
      width: img.naturalWidth || img.width,
      height: img.naturalHeight || img.height,
      cleanup: () => {
        try {
          URL.revokeObjectURL(tempUrl);
        } catch {
          // ignore
        }
      },
    };
  } catch {
    try {
      URL.revokeObjectURL(tempUrl);
    } catch {
      // ignore
    }
    return null;
  }
}

async function encodeCanvasAsJpeg(
  source: CanvasImageSource,
  width: number,
  height: number,
): Promise<Blob | null> {
  if (typeof document !== 'undefined' && typeof document.createElement === 'function') {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(source, 0, 0, width, height);
    return new Promise<Blob | null>((resolve) => {
      try {
        canvas.toBlob(
          (blob) => {
            canvas.width = 0;
            canvas.height = 0;
            resolve(blob);
          },
          'image/jpeg',
          JPEG_ENCODE_QUALITY,
        );
      } catch {
        canvas.width = 0;
        canvas.height = 0;
        resolve(null);
      }
    });
  }

  if (typeof OffscreenCanvas !== 'undefined') {
    try {
      const canvas = new OffscreenCanvas(width, height);
      const ctx = canvas.getContext('2d');
      if (!ctx) return null;
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, width, height);
      ctx.drawImage(source, 0, 0, width, height);
      return await canvas.convertToBlob({
        type: 'image/jpeg',
        quality: JPEG_ENCODE_QUALITY,
      });
    } catch {
      return null;
    }
  }

  return null;
}

export async function prepareImageForUpload(file: File): Promise<PreparedUploadImage> {
  const mimeType = inferAllowedImageMimeType(file);
  if (!mimeType) {
    throw new Error('仅支持 PNG / JPG / WebP / GIF 图片');
  }

  const fallbackName = file.name || 'image';
  let finalBlob: Blob = file;
  let finalMimeType = mimeType;
  let finalFileName = fallbackName;

  // Preserve GIF animations — never re-encode GIF through canvas.
  if (mimeType !== 'image/gif') {
    try {
      const decoded = await decodeImageForCanvas(file);
      if (decoded) {
        try {
          const { width, height, scaled } = computeTargetDimensions(
            decoded.width,
            decoded.height,
            MAX_IMAGE_DIMENSION,
          );
          const needsCompress =
            file.size > COMPRESS_SIZE_THRESHOLD_BYTES || scaled;

          if (needsCompress) {
            const encoded = await encodeCanvasAsJpeg(decoded.source, width, height);
            if (encoded && encoded.size > 0 && encoded.size < file.size) {
              finalBlob = encoded;
              finalMimeType = 'image/jpeg';
              finalFileName = replaceExtensionWithJpg(fallbackName);
            }
          }
        } finally {
          decoded.cleanup();
        }
      }
    } catch {
      // Gracefully fall back to the raw file if canvas/decode fails.
      finalBlob = file;
      finalMimeType = mimeType;
      finalFileName = fallbackName;
    }
  }

  if (finalBlob.size > SECURITY.MAX_UPLOAD_IMAGE_BYTES) {
    throw new Error('图片超过 10MB 限制，请选择较小的图片');
  }

  return {
    blob: finalBlob,
    mimeType: finalMimeType,
    fileName: finalFileName,
  };
}

function isImageCandidateFile(file: File): boolean {
  const mime = (file.type || '').trim().toLowerCase();
  if (mime.startsWith('image/')) {
    return true;
  }
  if (!mime || mime === 'application/octet-stream') {
    const ext = getLowerExtension(file.name);
    return ext in EXT_TO_MIME_MAP || ext === 'svg';
  }
  return false;
}

export function extractClipboardImageFiles(clipboardData: DataTransfer | null): File[] {
  if (!clipboardData) return [];

  const extracted: File[] = [];

  if (clipboardData.items && clipboardData.items.length > 0) {
    for (let i = 0; i < clipboardData.items.length; i += 1) {
      const item = clipboardData.items[i];
      if (!item || item.kind !== 'file') continue;
      const file = typeof item.getAsFile === 'function' ? item.getAsFile() : null;
      if (file && (item.type?.toLowerCase().startsWith('image/') || isImageCandidateFile(file))) {
        extracted.push(file);
      }
    }
  }

  if (extracted.length === 0 && clipboardData.files && clipboardData.files.length > 0) {
    for (let i = 0; i < clipboardData.files.length; i += 1) {
      const file = clipboardData.files[i];
      if (file && isImageCandidateFile(file)) {
        extracted.push(file);
      }
    }
  }

  return extracted;
}

export function getUserBubbleLayout(entry: {
  content?: string | null;
  images?: TranscriptImage[] | null;
}): UserBubbleLayout {
  const images = Array.isArray(entry.images) ? entry.images : [];
  const trimmedText = (entry.content ?? '').trim();
  const hasImages = images.length > 0;
  const hasText = trimmedText.length > 0;
  return {
    images,
    hasImages,
    trimmedText,
    hasText,
    isImageOnly: hasImages && !hasText,
  };
}
