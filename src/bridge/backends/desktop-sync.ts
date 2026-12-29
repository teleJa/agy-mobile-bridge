import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  watch,
  writeFileSync,
  type FSWatcher,
} from 'node:fs';
import http from 'node:http';
import { homedir } from 'node:os';
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  MOBILE_MESSAGE_TITLE,
  mobileRouteHelpers,
  SECURITY,
  UPLOAD_IMAGE_FILENAME_RE,
} from '../../shared/protocol.js';
import type {
  ArtifactContent,
  ArtifactSummary,
  BackendCapabilities,
  ConversationRunState,
  ConversationSummary,
  CreateConversationRequest,
  GitChangedFile,
  GitFolderDiff,
  GitStatusDiff,
  ProjectFolder,
  ProjectSummary,
  SendMessageResponse,
  TranscriptEntry,
  TranscriptEntryType,
  TranscriptImage,
  TranscriptPageResponse,
  TranscriptRole,
  TranscriptSource,
  TranscriptTokenUsage,
  TranscriptToolCall,
  UploadedImageInfo,
} from '../../shared/types.js';
import type {
  GetTranscriptOptions,
  ListConversationsOptions,
  ListConversationsResult,
  MediaFileResult,
  SendMessageOptions,
  SessionBackend,
  SubscribeTranscriptOptions,
  TranscriptSubscriptionListener,
  UploadMediaOptions,
} from './types.js';

const execFileAsync = promisify(execFile);

const MAX_FULL_FIELD_BYTES = 64 * 1024;
const MAX_ARTIFACT_WALK_DEPTH = 3;
const DEFAULT_TRANSCRIPT_LIMIT = 100;
const LS_REQUEST_TIMEOUT_MS = 15_000;
const LIST_CONVERSATIONS_TIMEOUT_MS = 45_000;
const SUBAGENT_LOOKUP_TIMEOUT_MS = 5_000;
const SUBAGENT_LIST_CACHE_TTL_MS = 8_000;
const SUBAGENT_MAX_DEPTH = 3;
const SUBAGENT_CONCURRENCY = 12;
const LIST_CONVERSATIONS_LS_FALLBACK_LIMIT = 3;
const LIST_CONVERSATIONS_LS_FALLBACK_WINDOW_MS = 15 * 60 * 1000;
const MAX_TRANSCRIPT_SCAN_BYTES = 16 * 1024 * 1024;
const MAX_FULL_TRANSCRIPT_MEDIA_SCAN_BYTES = 32 * 1024 * 1024;
const MAX_SUBAGENT_CACHE_ENTRIES = 200;
const MAX_REFERENCED_MEDIA_CACHE_ENTRIES = 100;
const AGENTAPI_TIMEOUT_MS = 30_000;
const GIT_TIMEOUT_MS = 10_000;

export const DESKTOP_SYNC_CAPABILITIES: BackendCapabilities = {
  listProjects: true,
  listConversations: true,
  readTranscript: true,
  liveStreaming: 'step',
  createConversation: true,
  sendMessage: true,
  cancelTurn: false,
  selectModelOnCreate: true,
  switchModelMidThread: false,
  readArtifacts: true,
  readGitDiff: true,
  toolApprovals: false,
  interactiveQuestions: false,
  uploadImage: true,
};

export interface DesktopSyncOptions {
  lsAddress?: string;
  csrfToken?: string;
  agentApiExe?: string;
  appDataDir?: string;
  configDir?: string;
  runStatePollMs?: number;
  watchFallbackPollMs?: number;
  subagentCacheTtlMs?: number;
}

// ---------------------------------------------------------------------------
// Validation & pure parsing helpers (exported for unit tests)
// ---------------------------------------------------------------------------

const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function assertSafeId(id: string, label: string): string {
  const trimmed = String(id ?? '').trim();
  if (!trimmed || trimmed.includes('..') || !SAFE_ID_RE.test(trimmed)) {
    throw new Error(`Invalid ${label}: "${id}"`);
  }
  return trimmed;
}

export function unwrapUserRequest(raw: string): string {
  const reqMatch = /<USER_REQUEST>\r?\n?([\s\S]*?)\r?\n?<\/USER_REQUEST>/.exec(raw);
  if (reqMatch) {
    return reqMatch[1].trim();
  }
  return raw
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, '')
    .trim();
}

export function extractUploadedImages(raw: string): TranscriptImage[] {
  const images: TranscriptImage[] = [];
  const seen = new Set<string>();
  const metaRe = /<ADDITIONAL_METADATA>([\s\S]*?)<\/ADDITIONAL_METADATA>/g;
  let metaMatch: RegExpExecArray | null;
  while ((metaMatch = metaRe.exec(raw)) !== null) {
    const block = metaMatch[1] ?? '';
    const lines = block.split(/\r?\n/);
    let inUploadedList = false;
    for (const line of lines) {
      const trimmed = line.trim();
      if (/^The user has uploaded \d+ image\(s\):/i.test(trimmed)) {
        inUploadedList = true;
        continue;
      }
      if (!inUploadedList) continue;
      if (trimmed.startsWith('- ')) {
        const candidate = trimmed.slice(2).trim();
        const cleanPath = candidate.replace(/^`(.+)`$/, '$1').trim();
        if (cleanPath && getMediaMimeType(cleanPath) && !seen.has(cleanPath)) {
          seen.add(cleanPath);
          images.push({
            src: cleanPath,
            alt: basename(cleanPath),
          });
        }
      } else if (trimmed.length > 0) {
        inUploadedList = false;
      }
    }
  }
  return images;
}

export function extractMobileAttachedImages(raw: string): TranscriptImage[] {
  const images: TranscriptImage[] = [];
  const seen = new Set<string>();
  const blockRe = /<MOBILE_ATTACHED_IMAGES>([\s\S]*?)<\/MOBILE_ATTACHED_IMAGES>/g;
  let blockMatch: RegExpExecArray | null;
  while ((blockMatch = blockRe.exec(raw)) !== null) {
    const block = blockMatch[1] ?? '';
    for (const line of block.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('- ')) continue;
      const candidate = trimmed.slice(2).trim();
      const cleanPath = candidate.replace(/^`(.+)`$/, '$1').trim();
      if (cleanPath && getMediaMimeType(cleanPath) && !seen.has(cleanPath)) {
        seen.add(cleanPath);
        images.push({
          src: cleanPath,
          alt: basename(cleanPath),
        });
      }
    }
  }
  return images;
}

export function stripMobileAttachedImages(text: string): string {
  if (!text.includes('<MOBILE_ATTACHED_IMAGES>')) return text;
  return text
    .replace(/(?:\r?\n)*<MOBILE_ATTACHED_IMAGES>[\s\S]*?<\/MOBILE_ATTACHED_IMAGES>(?:\r?\n)*/g, '\n')
    .trim();
}

function mergeTranscriptImages(...lists: TranscriptImage[][]): TranscriptImage[] {
  const merged: TranscriptImage[] = [];
  const seen = new Set<string>();
  for (const list of lists) {
    for (const img of list) {
      if (!seen.has(img.src)) {
        seen.add(img.src);
        merged.push(img);
      }
    }
  }
  return merged;
}

export function parseMobileSystemMessage(
  raw: string,
): { isMobile: boolean; content: string } | null {
  const sysMatch = /(?:^|\r?\n)<SYSTEM_MESSAGE>\r?\n([\s\S]*?)\r?\n?<\/SYSTEM_MESSAGE>/.exec(
    raw,
  );
  if (!sysMatch) return null;
  const inner = sysMatch[1].trim();

  // Check empirical agentapi send-message format:
  // [Message] timestamp=... sender=... priority=... content=<text>
  // or with title/prefix mentioning Mobile Connect or agy-mobile-bridge.
  const escapedTitle = MOBILE_MESSAGE_TITLE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const titleOrSenderRe = new RegExp(
    `(?:title=${escapedTitle}|\\[${escapedTitle}\\]|${escapedTitle}|sender=agy-mobile-bridge\\b)`,
    'i',
  );
  const isMobile = titleOrSenderRe.test(inner);

  const msgContentMatch = /\[Message\][^\n]*?\bcontent=([\s\S]*)$/.exec(inner);
  if (msgContentMatch) {
    const body = msgContentMatch[1].trim();
    return { isMobile, content: body };
  }

  if (isMobile) {
    // Strip optional leading title line if formatted as header + body
    const lines = inner.split(/\r?\n/);
    if (lines.length > 1 && titleOrSenderRe.test(lines[0])) {
      return { isMobile: true, content: lines.slice(1).join('\n').trim() };
    }
    return { isMobile: true, content: inner };
  }

  return { isMobile: false, content: inner };
}

function parseJsonStringValue(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

function parseToolCalls(rawToolCalls: unknown): TranscriptToolCall[] | undefined {
  if (!Array.isArray(rawToolCalls) || rawToolCalls.length === 0) return undefined;
  const calls: TranscriptToolCall[] = [];
  for (const item of rawToolCalls) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const name = typeof obj.name === 'string' ? obj.name : 'unknown_tool';
    const call: TranscriptToolCall = { name };
    if (obj.args && typeof obj.args === 'object' && !Array.isArray(obj.args)) {
      const parsedArgs: Record<string, unknown> = {};
      const rawArgs: Record<string, string> = {};
      for (const [k, v] of Object.entries(obj.args as Record<string, unknown>)) {
        rawArgs[k] = typeof v === 'string' ? v : JSON.stringify(v);
        parsedArgs[k] = parseJsonStringValue(v);
      }
      call.args = parsedArgs;
      call.rawArgs = rawArgs;
    }
    calls.push(call);
  }
  return calls.length > 0 ? calls : undefined;
}

function extractErrorText(rawError: unknown): string | undefined {
  if (rawError === undefined || rawError === null) return undefined;
  if (typeof rawError === 'string') return rawError.trim() || undefined;
  if (typeof rawError === 'object') {
    const obj = rawError as Record<string, unknown>;
    if (typeof obj.message === 'string' && obj.message.trim()) return obj.message.trim();
    if (typeof obj.userMessage === 'string' && obj.userMessage.trim()) return obj.userMessage.trim();
    try {
      return JSON.stringify(rawError);
    } catch {
      return String(rawError);
    }
  }
  return String(rawError);
}

function normalizeEntryType(rawType: unknown): TranscriptEntryType {
  switch (rawType) {
    case 'USER_INPUT':
    case 'PLANNER_RESPONSE':
    case 'GENERIC':
    case 'SYSTEM_MESSAGE':
    case 'ERROR_MESSAGE':
      return rawType;
    default:
      return 'UNKNOWN';
  }
}

function normalizeSource(rawSource: unknown): TranscriptSource {
  switch (rawSource) {
    case 'USER_EXPLICIT':
    case 'MODEL':
    case 'SYSTEM':
      return rawSource;
    default:
      return 'UNKNOWN';
  }
}

function parseUsage(obj: Record<string, unknown>): TranscriptTokenUsage | undefined {
  const usage: TranscriptTokenUsage = {};
  if (typeof obj.input_tokens === 'number') usage.inputTokens = obj.input_tokens;
  if (typeof obj.output_tokens === 'number') usage.outputTokens = obj.output_tokens;
  if (typeof obj.cache_read_tokens === 'number') usage.cacheReadTokens = obj.cache_read_tokens;
  if (typeof obj.thinking_tokens === 'number') usage.thinkingTokens = obj.thinking_tokens;
  return Object.keys(usage).length > 0 ? usage : undefined;
}

export function parseTranscriptLine(rawLine: string): TranscriptEntry | null {
  const trimmed = rawLine.trim();
  if (!trimmed) return null;
  let obj: Record<string, unknown>;
  try {
    const parsed = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    obj = parsed as Record<string, unknown>;
  } catch {
    return null;
  }

  const type = normalizeEntryType(obj.type);
  const source = normalizeSource(obj.source);
  const stepIndex = typeof obj.step_index === 'number' ? obj.step_index : -1;
  const status = typeof obj.status === 'string' ? obj.status : 'DONE';
  const createdAt = typeof obj.created_at === 'string' ? obj.created_at : '';
  const rawContentStr =
    typeof obj.content === 'string'
      ? obj.content
      : obj.content !== undefined && obj.content !== null
        ? JSON.stringify(obj.content)
        : '';

  const errorText = extractErrorText(obj.error);
  const thinking = typeof obj.thinking === 'string' ? obj.thinking : undefined;
  const model = typeof obj.model === 'string' ? obj.model : undefined;
  const toolCalls = parseToolCalls(obj.tool_calls);
  const usage = parseUsage(obj);
  const truncatedFields = Array.isArray(obj.truncated_fields)
    ? obj.truncated_fields.filter((f): f is string => typeof f === 'string')
    : undefined;

  let role: TranscriptRole = 'system';
  let content = rawContentStr;
  let rawContent: string | undefined;
  let viaMobile: boolean | undefined;
  let images: TranscriptImage[] | undefined;

  if (type === 'USER_INPUT') {
    role = 'user';
    const unwrapped = unwrapUserRequest(rawContentStr);
    const cleaned = stripMobileAttachedImages(unwrapped);
    content = cleaned;
    if (cleaned !== rawContentStr) {
      rawContent = rawContentStr;
    }
    const mobileImages = extractMobileAttachedImages(rawContentStr);
    if (mobileImages.length > 0 || rawContentStr.includes('<MOBILE_ATTACHED_IMAGES>')) {
      viaMobile = true;
    }
    const mergedImages = mergeTranscriptImages(
      extractUploadedImages(rawContentStr),
      mobileImages,
    );
    if (mergedImages.length > 0) {
      images = mergedImages;
    }
  } else if (type === 'SYSTEM_MESSAGE') {
    const parsedSys = parseMobileSystemMessage(rawContentStr);
    if (parsedSys && parsedSys.isMobile) {
      role = 'user';
      viaMobile = true;
      content = stripMobileAttachedImages(parsedSys.content);
      rawContent = rawContentStr;
      const mergedImages = mergeTranscriptImages(
        extractUploadedImages(rawContentStr),
        extractMobileAttachedImages(rawContentStr),
      );
      if (mergedImages.length > 0) {
        images = mergedImages;
      }
    } else {
      role = 'system';
      content = parsedSys ? parsedSys.content : rawContentStr;
      if (parsedSys && parsedSys.content !== rawContentStr) {
        rawContent = rawContentStr;
      }
    }
  } else if (type === 'PLANNER_RESPONSE') {
    role = status === 'ERROR' && !rawContentStr && !toolCalls ? 'error' : 'assistant';
    content = rawContentStr;
  } else if (type === 'GENERIC') {
    role = 'tool';
    content = rawContentStr;
  } else if (type === 'ERROR_MESSAGE') {
    role = 'error';
    content = errorText || rawContentStr || 'Unknown error';
  } else {
    role = source === 'USER_EXPLICIT' ? 'user' : source === 'MODEL' ? 'assistant' : 'system';
  }

  const entry: TranscriptEntry = {
    stepIndex,
    type,
    source,
    role,
    status,
    createdAt,
    content,
  };
  if (rawContent !== undefined) entry.rawContent = rawContent;
  if (viaMobile !== undefined) entry.viaMobile = viaMobile;
  if (images !== undefined) entry.images = images;
  if (thinking !== undefined) entry.thinking = thinking;
  if (model !== undefined) entry.model = model;
  if (toolCalls !== undefined) entry.toolCalls = toolCalls;
  if (errorText !== undefined) entry.error = errorText;
  if (usage !== undefined) entry.usage = usage;
  if (truncatedFields && truncatedFields.length > 0) entry.truncatedFields = truncatedFields;

  return entry;
}

export function parseTranscriptJsonl(text: string): TranscriptEntry[] {
  const entries: TranscriptEntry[] = [];
  for (const line of text.split(/\r?\n/)) {
    const entry = parseTranscriptLine(line);
    if (entry) entries.push(entry);
  }
  return entries;
}

/**
 * Resolves a relative artifact path inside `convBrainDir`, strictly preventing
 * path traversal, forbidden internal dirs (`.system_generated`, `scratch`),
 * and symlink escapes outside `convBrainDir`.
 */
export function safeResolveArtifactPath(convBrainDir: string, relativePath: string): string {
  const clean = String(relativePath ?? '').trim();
  if (!clean || clean.includes('\0')) {
    throw new Error('Invalid artifact path');
  }
  if (clean.startsWith('/') || clean.startsWith('\\') || /^[A-Za-z]:/.test(clean)) {
    throw new Error('Absolute artifact paths are not allowed');
  }
  const segments = clean.split(/[/\\]+/).filter(Boolean);
  if (segments.length === 0) {
    throw new Error('Empty artifact path');
  }
  for (const seg of segments) {
    if (seg === '.' || seg === '..' || seg.startsWith('.') || seg === 'scratch') {
      throw new Error(`Disallowed path segment in artifact path: "${seg}"`);
    }
  }
  if (!existsSync(convBrainDir)) {
    throw new Error('Conversation artifact directory not found');
  }
  const realBase = realpathSync(convBrainDir);
  const candidate = resolve(realBase, segments.join(sep));
  const prefix = realBase.endsWith(sep) ? realBase : `${realBase}${sep}`;
  if (!candidate.startsWith(prefix)) {
    throw new Error('Artifact path escapes conversation directory');
  }
  if (!existsSync(candidate)) {
    throw new Error('Artifact not found');
  }
  const realTarget = realpathSync(candidate);
  if (!realTarget.startsWith(prefix)) {
    throw new Error('Artifact symlink escapes conversation directory');
  }
  return realTarget;
}

// ---------------------------------------------------------------------------
// MIME & file helpers
// ---------------------------------------------------------------------------

export const MEDIA_IMAGE_MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.avif': 'image/avif',
  '.svg': 'image/svg+xml',
};

const MD_LINK_OR_IMAGE_RE = /!?\[[^\]]*\]\(([^)\r\n]+)\)/g;
const BACKTICK_PATH_RE = /`([^`\r\n]+)`/g;
const FILE_URL_IMAGE_RE =
  /file:\/\/[^\s"'`<>)\]]+\.(?:png|jpe?g|webp|gif|bmp|ico|avif|svg)(?:[?#][^\s"'`<>)\]]*)?/gi;
const ABS_LOCAL_IMAGE_RE =
  /(?:^|[\s"'`([<,=：（）【】「」、，；])((?:\/[^/\s"'`<>)\]]|[A-Za-z]:[\\/])[^\s"'`<>)\]]*\.(?:png|jpe?g|webp|gif|bmp|ico|avif|svg))/gi;

function normalizeExtractedLocalImagePath(rawCandidate: string): string[] {
  let cleaned = String(rawCandidate ?? '').trim();
  if (!cleaned) return [];
  if (cleaned.startsWith('<') && cleaned.endsWith('>')) {
    cleaned = cleaned.slice(1, -1).trim();
  }
  // Strip optional Markdown link title (`url "title"` or `url 'title'`) when present
  const titleSplit = /\s+["'][^"']*["']$/.exec(cleaned);
  if (titleSplit) {
    cleaned = cleaned.slice(0, titleSplit.index).trim();
  }
  cleaned = cleaned.replace(/[?#].*$/, '').trim();
  if (!cleaned || cleaned.includes('\0')) return [];

  const results: string[] = [];
  if (/^file:/i.test(cleaned)) {
    try {
      const localPath = fileURLToPath(cleaned);
      if (localPath && !localPath.includes('\0') && getMediaMimeType(localPath)) {
        results.push(localPath);
      }
    } catch {
      // Ignore malformed file URL
    }
    return results;
  }

  if (
    !cleaned.startsWith('//') &&
    (cleaned.startsWith('/') || cleaned.startsWith('\\') || /^[A-Za-z]:[\\/]/.test(cleaned))
  ) {
    if (getMediaMimeType(cleaned)) {
      results.push(cleaned);
    }
    if (cleaned.includes('%')) {
      try {
        const decoded = decodeURIComponent(cleaned);
        if (decoded && decoded !== cleaned && !decoded.includes('\0') && getMediaMimeType(decoded)) {
          results.push(decoded);
        }
      } catch {
        // Ignore invalid percent encoding
      }
    }
  }
  return results;
}

/**
 * Extracts explicit absolute local image paths referenced inside a conversation
 * transcript or Markdown artifact so `readMedia` can safely allow viewing images
 * explicitly shared by the agent outside `brain/` / `projectRoots` without
 * opening arbitrary filesystem reads.
 */
export function extractReferencedLocalImagePathsFromText(text: string): string[] {
  if (!text) return [];
  const found = new Set<string>();
  const addCandidate = (raw: string): void => {
    for (const p of normalizeExtractedLocalImagePath(raw)) {
      found.add(p);
    }
  };

  MD_LINK_OR_IMAGE_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = MD_LINK_OR_IMAGE_RE.exec(text)) !== null) {
    if (match[1]) addCandidate(match[1]);
  }

  BACKTICK_PATH_RE.lastIndex = 0;
  while ((match = BACKTICK_PATH_RE.exec(text)) !== null) {
    if (match[1]) addCandidate(match[1]);
  }

  FILE_URL_IMAGE_RE.lastIndex = 0;
  while ((match = FILE_URL_IMAGE_RE.exec(text)) !== null) {
    if (match[0]) addCandidate(match[0]);
  }

  ABS_LOCAL_IMAGE_RE.lastIndex = 0;
  while ((match = ABS_LOCAL_IMAGE_RE.exec(text)) !== null) {
    if (match[1]) addCandidate(match[1]);
  }

  return Array.from(found);
}

export function getMediaMimeType(filePath: string): string | null {
  const ext = extname(filePath).toLowerCase();
  return MEDIA_IMAGE_MIME_BY_EXT[ext] ?? null;
}

export class UnsupportedMediaTypeError extends Error {
  readonly code = 'UNSUPPORTED_MEDIA_TYPE' as const;

  constructor(message: string) {
    super(message);
    this.name = 'UnsupportedMediaTypeError';
  }
}

export interface DetectedImageFormat {
  ext: 'png' | 'jpg' | 'gif' | 'webp';
  mimeType: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';
}

export function detectUploadedImageType(data: Buffer): DetectedImageFormat {
  if (!Buffer.isBuffer(data) || data.length === 0) {
    throw new UnsupportedMediaTypeError(
      'Unsupported or empty image payload. Only PNG, JPEG, GIF, and WebP images are allowed.',
    );
  }
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    data.length >= 8 &&
    data[0] === 0x89 &&
    data[1] === 0x50 &&
    data[2] === 0x4e &&
    data[3] === 0x47 &&
    data[4] === 0x0d &&
    data[5] === 0x0a &&
    data[6] === 0x1a &&
    data[7] === 0x0a
  ) {
    return { ext: 'png', mimeType: 'image/png' };
  }
  // JPEG: FF D8 FF
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) {
    return { ext: 'jpg', mimeType: 'image/jpeg' };
  }
  // GIF: GIF87a or GIF89a
  if (data.length >= 6) {
    const header6 = data.subarray(0, 6).toString('ascii');
    if (header6 === 'GIF87a' || header6 === 'GIF89a') {
      return { ext: 'gif', mimeType: 'image/gif' };
    }
  }
  // WebP: RIFF....WEBP
  if (
    data.length >= 12 &&
    data.subarray(0, 4).toString('ascii') === 'RIFF' &&
    data.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return { ext: 'webp', mimeType: 'image/webp' };
  }
  throw new UnsupportedMediaTypeError(
    'Unsupported image format. Only PNG, JPEG, GIF, and WebP images are allowed.',
  );
}

function createCodedError(code: string, message: string): Error & { code: string } {
  const err = new Error(message) as Error & { code: string };
  err.code = code;
  return err;
}

function resolvePathCanonical(targetPath: string): string {
  const abs = resolve(targetPath);
  if (existsSync(abs)) {
    return realpathSync(abs);
  }
  const missingSegments: string[] = [];
  let cursor = abs;
  while (!existsSync(cursor)) {
    const parent = dirname(cursor);
    if (parent === cursor) break;
    missingSegments.unshift(basename(cursor));
    cursor = parent;
  }
  const realAncestor = existsSync(cursor) ? realpathSync(cursor) : cursor;
  return join(realAncestor, ...missingSegments);
}

function isStrictlyInside(target: string, root: string): boolean {
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
  return target.startsWith(prefix);
}

const MIME_BY_EXT: Record<string, string> = {
  '.md': 'text/markdown; charset=utf-8',
  '.markdown': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.jsonl': 'application/x-ndjson; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.ts': 'text/typescript; charset=utf-8',
  '.yaml': 'text/yaml; charset=utf-8',
  '.yml': 'text/yaml; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  ...MEDIA_IMAGE_MIME_BY_EXT,
  '.pdf': 'application/pdf',
};

const BINARY_IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.ico', '.avif']);

function mimeForFile(fileName: string): { mimeType: string; isMarkdown: boolean; isImage: boolean } {
  const ext = extname(fileName).toLowerCase();
  const mimeType = MIME_BY_EXT[ext] ?? 'application/octet-stream';
  const isMarkdown = ext === '.md' || ext === '.markdown';
  const isImage = BINARY_IMAGE_EXTS.has(ext) || ext === '.svg';
  return { mimeType, isMarkdown, isImage };
}

function stripProxyEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...env, NODE_USE_ENV_PROXY: '0' };
  for (const key of [
    'http_proxy',
    'https_proxy',
    'HTTP_PROXY',
    'HTTPS_PROXY',
    'all_proxy',
    'ALL_PROXY',
  ]) {
    delete out[key];
  }
  return out;
}

// ---------------------------------------------------------------------------
// Direct loopback Connect HTTP+JSON client for ConversationService
// ---------------------------------------------------------------------------

function parseLsAddress(lsAddress: string): { hostname: string; port: number } {
  const cleaned = lsAddress.replace(/^https?:\/\//i, '').replace(/\/.*$/, '').trim();
  if (!cleaned) {
    throw new Error('ANTIGRAVITY_LS_ADDRESS is not configured');
  }
  // Handle IPv6 like [::1]:5387
  if (cleaned.startsWith('[')) {
    const closeBracket = cleaned.indexOf(']');
    if (closeBracket < 0) throw new Error(`Invalid ANTIGRAVITY_LS_ADDRESS: ${lsAddress}`);
    const hostname = cleaned.slice(1, closeBracket);
    const portStr = cleaned.slice(closeBracket + 2);
    const port = Number(portStr);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error(`Invalid port in ANTIGRAVITY_LS_ADDRESS: ${lsAddress}`);
    }
    return { hostname, port };
  }
  const lastColon = cleaned.lastIndexOf(':');
  if (lastColon < 0) {
    throw new Error(`Missing port in ANTIGRAVITY_LS_ADDRESS: ${lsAddress}`);
  }
  const hostname = cleaned.slice(0, lastColon);
  const port = Number(cleaned.slice(lastColon + 1));
  if (!hostname || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid ANTIGRAVITY_LS_ADDRESS: ${lsAddress}`);
  }
  return { hostname, port };
}

interface ConnectRpcError extends Error {
  httpStatus?: number;
  connectCode?: string;
}

function callConversationService<T>(
  lsAddress: string,
  csrfToken: string,
  method: string,
  payload: Record<string, unknown>,
  timeoutMs: number = LS_REQUEST_TIMEOUT_MS,
): Promise<T> {
  const { hostname, port } = parseLsAddress(lsAddress);
  const body = JSON.stringify(payload);
  return new Promise((resolvePromise, reject) => {
    const req = http.request(
      {
        hostname,
        port,
        path: `/product.v1.ConversationService/${method}`,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
          'Connect-Protocol-Version': '1',
          'x-antigravity-csrf-token': csrfToken,
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          const status = res.statusCode ?? 0;
          let parsed: unknown = {};
          if (text.trim()) {
            try {
              parsed = JSON.parse(text);
            } catch {
              if (status >= 200 && status < 300) {
                reject(new Error(`Invalid JSON from ConversationService/${method}`));
                return;
              }
            }
          }
          if (status < 200 || status >= 300) {
            const errObj =
              parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
            const code = typeof errObj.code === 'string' ? errObj.code : undefined;
            const msg =
              typeof errObj.message === 'string'
                ? errObj.message
                : text.slice(0, 200) || `HTTP ${status}`;
            const err: ConnectRpcError = new Error(
              `ConversationService/${method} failed (${status}${code ? ` ${code}` : ''}): ${msg}`,
            );
            err.httpStatus = status;
            err.connectCode = code;
            reject(err);
            return;
          }
          resolvePromise(parsed as T);
        });
      },
    );
    req.on('timeout', () => {
      req.destroy(new Error(`ConversationService/${method} timed out after ${timeoutMs}ms`));
    });
    req.on('error', (err) => reject(err));
    req.end(body);
  });
}

// ---------------------------------------------------------------------------
// Raw ConversationService response mapping
// ---------------------------------------------------------------------------

interface RawConversation {
  id?: string;
  metadata?: {
    createTime?: string;
    projectId?: string;
    environmentId?: string;
    parentConversationId?: string;
    rootConversationId?: string;
    tags?: string[];
  };
  annotations?: {
    title?: string;
    tags?: string[];
    archived?: boolean;
    pinned?: boolean;
    starred?: boolean;
    conversationGroupId?: string;
  };
  state?: {
    summary?: string;
    runState?: string;
    updateTime?: string;
  };
}

function normalizeRunState(raw?: string): ConversationRunState {
  switch (raw) {
    case 'RUN_STATE_IDLE':
    case 'RUN_STATE_RUNNING':
    case 'RUN_STATE_CANCELLING':
      return raw;
    default:
      return 'RUN_STATE_UNKNOWN';
  }
}

function mapConversation(
  raw: RawConversation,
  projectNames: Map<string, string>,
): ConversationSummary {
  const id = String(raw.id ?? '');
  const rawProjectId =
    typeof raw.metadata?.projectId === 'string' ? raw.metadata.projectId.trim() : '';
  const projectId = rawProjectId || 'outside-of-project';
  const summary = raw.state?.summary || '';
  const title = raw.annotations?.title || summary || id.slice(0, 8);
  const metaTags = Array.isArray(raw.metadata?.tags) ? raw.metadata.tags : [];
  const annTags = Array.isArray(raw.annotations?.tags) ? raw.annotations.tags : [];
  const tags = Array.from(new Set([...metaTags, ...annTags]));

  const mapped: ConversationSummary = {
    id,
    projectId,
    projectName:
      projectNames.get(projectId) ??
      projectNames.get(projectId.toLowerCase()) ??
      (projectId === 'outside-of-project' ? '未归属项目' : undefined),
    title,
    summary,
    runState: normalizeRunState(raw.state?.runState),
    createTime: raw.metadata?.createTime || '',
    updateTime: raw.state?.updateTime || raw.metadata?.createTime || '',
    archived: Boolean(raw.annotations?.archived),
    pinned: Boolean(raw.annotations?.pinned),
    starred: Boolean(raw.annotations?.starred),
    tags,
  };
  if (raw.metadata?.parentConversationId) {
    mapped.parentConversationId = raw.metadata.parentConversationId;
  }
  return mapped;
}

// ---------------------------------------------------------------------------
// Lazy enrichment from transcript_full.jsonl for truncated tool outputs
// ---------------------------------------------------------------------------

function enrichFromFullTranscript(entries: TranscriptEntry[], fullPath: string): void {
  const needIndices = new Set<number>();
  for (const entry of entries) {
    if (entry.truncatedFields && entry.truncatedFields.length > 0 && entry.stepIndex >= 0) {
      needIndices.add(entry.stepIndex);
    }
  }
  if (needIndices.size === 0 || !existsSync(fullPath)) return;

  let stat;
  try {
    stat = statSync(fullPath);
  } catch {
    return;
  }
  // Avoid reading absurdly large full transcripts (> 32 MiB) synchronously
  if (stat.size > 32 * 1024 * 1024) return;

  let rawFull: string;
  try {
    rawFull = readFileSync(fullPath, 'utf8');
  } catch {
    return;
  }

  const fullByStep = new Map<number, Record<string, unknown>>();
  for (const line of rawFull.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const obj = JSON.parse(line) as Record<string, unknown>;
      if (typeof obj.step_index === 'number' && needIndices.has(obj.step_index)) {
        fullByStep.set(obj.step_index, obj);
      }
    } catch {
      // Ignore torn line
    }
  }

  for (const entry of entries) {
    const fullObj = fullByStep.get(entry.stepIndex);
    if (!fullObj) continue;
    if (entry.truncatedFields?.includes('content') && typeof fullObj.content === 'string') {
      const rawText = fullObj.content;
      let text = rawText;
      if (entry.type === 'USER_INPUT') {
        text = stripMobileAttachedImages(unwrapUserRequest(rawText));
        if (rawText.includes('<MOBILE_ATTACHED_IMAGES>')) {
          entry.viaMobile = true;
        }
      } else if (entry.type === 'SYSTEM_MESSAGE') {
        const parsedSys = parseMobileSystemMessage(rawText);
        if (parsedSys && parsedSys.isMobile) {
          entry.role = 'user';
          entry.viaMobile = true;
          entry.rawContent = rawText;
          text = stripMobileAttachedImages(parsedSys.content);
        } else if (entry.viaMobile) {
          text = stripMobileAttachedImages(parsedSys ? parsedSys.content : rawText);
        } else if (parsedSys) {
          text = parsedSys.content;
        }
      }
      entry.content =
        text.length > MAX_FULL_FIELD_BYTES
          ? `${text.slice(0, MAX_FULL_FIELD_BYTES)}\n... [truncated at ${MAX_FULL_FIELD_BYTES} bytes]`
          : text;
      if (entry.type === 'USER_INPUT' || (entry.type === 'SYSTEM_MESSAGE' && entry.viaMobile)) {
        const mergedImages = mergeTranscriptImages(
          extractUploadedImages(rawText),
          extractMobileAttachedImages(rawText),
        );
        if (mergedImages.length > 0) {
          entry.images = mergedImages;
        }
      }
    }
    if (entry.truncatedFields?.includes('thinking') && typeof fullObj.thinking === 'string') {
      const text = fullObj.thinking;
      entry.thinking =
        text.length > MAX_FULL_FIELD_BYTES
          ? `${text.slice(0, MAX_FULL_FIELD_BYTES)}\n... [truncated]`
          : text;
    }
  }
}

// ---------------------------------------------------------------------------
// DesktopSyncBackend factory
// ---------------------------------------------------------------------------

interface ResolvedRunState {
  runState: ConversationRunState;
  activeSubagentCount: number;
  waitingForSubagents: boolean;
}

const TRANSCRIPT_CHILD_CONVERSATION_ID_RE =
  /(?:\\"|")conversationId(?:\\"|")\s*:\s*(?:\\"|")([a-zA-Z0-9._-]{1,128})(?:\\"|")/g;

function isActiveRunState(state: ConversationRunState): boolean {
  return state === 'RUN_STATE_RUNNING' || state === 'RUN_STATE_CANCELLING';
}

function isDescendantConversation(
  raw: RawConversation,
  parentId: string,
  rootId: string,
): boolean {
  const childId = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!childId || childId === parentId || childId === rootId) return false;
  const rawParent =
    typeof raw.metadata?.parentConversationId === 'string'
      ? raw.metadata.parentConversationId.trim()
      : '';
  const rawRoot =
    typeof raw.metadata?.rootConversationId === 'string'
      ? raw.metadata.rootConversationId.trim()
      : '';
  if (rawParent === parentId) return true;
  if (rawParent.length > 0 && rawRoot === rootId) return true;
  return false;
}

function applyResolvedRunStateToSummary(
  summary: ConversationSummary,
  resolved: ResolvedRunState,
): ConversationSummary {
  summary.runState = resolved.runState;
  if (resolved.activeSubagentCount > 0) {
    summary.activeSubagentCount = resolved.activeSubagentCount;
  } else {
    delete summary.activeSubagentCount;
  }
  if (resolved.waitingForSubagents) {
    summary.waitingForSubagents = true;
  } else {
    delete summary.waitingForSubagents;
  }
  return summary;
}

async function runWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  const limit = Math.max(1, Math.min(concurrency, items.length));
  let cursor = 0;

  async function next(): Promise<void> {
    while (true) {
      const idx = cursor;
      cursor += 1;
      if (idx >= items.length) return;
      results[idx] = await worker(items[idx]);
    }
  }

  await Promise.all(Array.from({ length: limit }, () => next()));
  return results;
}

function setBoundedMapEntry<K, V>(map: Map<K, V>, key: K, value: V, maxEntries: number): void {
  if (map.has(key)) {
    map.delete(key);
  }
  map.set(key, value);
  while (map.size > maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function isAsUserUnsupportedError(err: unknown): boolean {
  const parts: string[] = [];
  if (err instanceof Error && err.message) parts.push(err.message);
  if (typeof err === 'object' && err !== null) {
    const rec = err as Record<string, unknown>;
    if (typeof rec.stderr === 'string') parts.push(rec.stderr);
    if (typeof rec.stdout === 'string') parts.push(rec.stdout);
  }
  const combined = parts.join('\n');
  return /(?:only be used by a sidecar|unknown flag[^\n]*as-user|flag provided but not defined[^\n]*as-user|unrecognized[^\n]*as-user|--as-user[^\n]*(?:not supported|unknown|invalid|only))/i.test(
    combined,
  );
}

export function createDesktopSyncBackend(options: DesktopSyncOptions = {}): SessionBackend {
  const lsAddress = options.lsAddress ?? process.env.ANTIGRAVITY_LS_ADDRESS ?? '';
  const csrfToken = options.csrfToken ?? process.env.ANTIGRAVITY_CSRF_TOKEN ?? '';
  const agentApiExe = options.agentApiExe ?? process.env.ANTIGRAVITY_AGENTAPI_EXE ?? '';
  const appDataDir =
    options.appDataDir ??
    process.env.ANTIGRAVITY_APP_DATA_DIR ??
    join(homedir(), '.gemini', 'antigravity');
  const configDir = options.configDir ?? join(homedir(), '.gemini', 'config');
  const runStatePollMs = options.runStatePollMs ?? 1500;
  const watchFallbackPollMs = options.watchFallbackPollMs ?? 1000;
  const subagentCacheTtlMs = options.subagentCacheTtlMs ?? SUBAGENT_LIST_CACHE_TTL_MS;

  const activeCleanups = new Set<() => void>();
  const transcriptChildCache = new Map<
    string,
    { mtimeMs: number; size: number; childIds: string[] }
  >();
  const lsChildrenCache = new Map<string, { fetchedAt: number; childIds: string[] }>();
  const referencedMediaCache = new Map<string, { signature: string; paths: Set<string> }>();

  function getBrainDir(conversationId: string): string {
    const safeId = assertSafeId(conversationId, 'conversationId');
    return join(appDataDir, 'brain', safeId);
  }

  function getTranscriptPaths(conversationId: string): {
    logsDir: string;
    compactPath: string;
    fullPath: string;
  } {
    const brainDir = getBrainDir(conversationId);
    const logsDir = join(brainDir, '.system_generated', 'logs');
    return {
      logsDir,
      compactPath: join(logsDir, 'transcript.jsonl'),
      fullPath: join(logsDir, 'transcript_full.jsonl'),
    };
  }

  async function listProjects(): Promise<ProjectSummary[]> {
    const projectsDir = join(configDir, 'projects');
    if (!existsSync(projectsDir)) return [];
    let files: string[];
    try {
      files = readdirSync(projectsDir).filter((f) => f.endsWith('.json'));
    } catch {
      return [];
    }

    const projects: ProjectSummary[] = [];
    for (const file of files) {
      const fullPath = join(projectsDir, file);
      try {
        const raw = JSON.parse(readFileSync(fullPath, 'utf8')) as Record<string, unknown>;
        if (!raw || typeof raw !== 'object') continue;
        const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : basename(file, '.json');
        const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : id;
        const isSidecarProject = Boolean(
          raw.sidecar &&
            typeof raw.sidecar === 'object' &&
            (raw.sidecar as Record<string, unknown>).sidecarId,
        );

        const folders: ProjectFolder[] = [];
        const projectResources = raw.projectResources as
          | { resources?: Array<Record<string, unknown>> }
          | undefined;
        const resources = Array.isArray(projectResources?.resources)
          ? projectResources.resources
          : [];

        for (const res of resources) {
          if (!res || typeof res !== 'object') continue;
          const gitFolder = res.gitFolder as Record<string, unknown> | undefined;
          const localFolder = res.localFolder as Record<string, unknown> | undefined;
          const genericFolder = res.folder as Record<string, unknown> | undefined;
          const sourceObj = gitFolder || localFolder || genericFolder || res;
          const uri =
            typeof sourceObj.folderUri === 'string'
              ? sourceObj.folderUri
              : typeof sourceObj.uri === 'string'
                ? sourceObj.uri
                : '';
          if (!uri) continue;

          let folderPath = uri;
          if (uri.startsWith('file://')) {
            try {
              folderPath = fileURLToPath(uri);
            } catch {
              folderPath = decodeURIComponent(uri.replace(/^file:\/\//, ''));
            }
          }
          const isGit = Boolean(gitFolder) || existsSync(join(folderPath, '.git'));
          const defaultBranch =
            typeof sourceObj.defaultBranch === 'string' ? sourceObj.defaultBranch : undefined;
          const folder: ProjectFolder = { uri, path: folderPath, isGit };
          if (defaultBranch) folder.defaultBranch = defaultBranch;
          folders.push(folder);
        }

        const summary: ProjectSummary = { id, name, folders };
        if (isSidecarProject) summary.isSidecarProject = true;
        projects.push(summary);
      } catch {
        // Gracefully skip corrupt or unreadable project files
      }
    }

    projects.sort((a, b) => {
      if (Boolean(a.isSidecarProject) !== Boolean(b.isSidecarProject)) {
        return a.isSidecarProject ? 1 : -1;
      }
      return a.name.localeCompare(b.name);
    });
    return projects;
  }

  async function buildProjectNameMap(): Promise<Map<string, string>> {
    const map = new Map<string, string>();
    const projects = await listProjects();
    for (const p of projects) {
      map.set(p.id, p.name);
      map.set(p.id.toLowerCase(), p.name);
    }
    return map;
  }

  function getTranscriptFileSignature(conversationId: string): string {
    try {
      const { compactPath } = getTranscriptPaths(conversationId);
      if (!existsSync(compactPath)) return '';
      const st = statSync(compactPath);
      return `${st.mtimeMs}:${st.size}`;
    } catch {
      return '';
    }
  }

  function extractChildIdsFromTranscript(conversationId: string): string[] {
    let compactPath: string;
    try {
      compactPath = getTranscriptPaths(conversationId).compactPath;
    } catch {
      return [];
    }
    if (!existsSync(compactPath)) {
      transcriptChildCache.delete(conversationId);
      return [];
    }
    let st;
    try {
      st = statSync(compactPath);
    } catch {
      return [];
    }
    const cached = transcriptChildCache.get(conversationId);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
      return cached.childIds;
    }
    if (st.size > MAX_TRANSCRIPT_SCAN_BYTES) {
      return cached?.childIds ?? [];
    }
    let rawText: string;
    try {
      rawText = readFileSync(compactPath, 'utf8');
    } catch {
      return cached?.childIds ?? [];
    }
    const found = new Set<string>();
    TRANSCRIPT_CHILD_CONVERSATION_ID_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = TRANSCRIPT_CHILD_CONVERSATION_ID_RE.exec(rawText)) !== null) {
      const candidate = match[1]?.trim();
      if (candidate && candidate !== conversationId) {
        found.add(candidate);
      }
    }
    const childIds = Array.from(found);
    setBoundedMapEntry(
      transcriptChildCache,
      conversationId,
      { mtimeMs: st.mtimeMs, size: st.size, childIds },
      MAX_SUBAGENT_CACHE_ENTRIES,
    );
    return childIds;
  }

  async function fetchRawConversationSafe(conversationId: string): Promise<RawConversation | null> {
    if (!lsAddress) return null;
    let safeId: string;
    try {
      safeId = assertSafeId(conversationId, 'conversationId');
    } catch {
      return null;
    }
    try {
      const raw = await callConversationService<RawConversation>(
        lsAddress,
        csrfToken,
        'GetConversation',
        { conversationId: safeId },
        SUBAGENT_LOOKUP_TIMEOUT_MS,
      );
      return raw && raw.id ? raw : null;
    } catch {
      return null;
    }
  }

  async function discoverDirectChildrenFromLs(
    parentId: string,
    rootId: string,
    forceRefresh: boolean,
  ): Promise<{ childIds: string[]; freshById: Map<string, RawConversation> }> {
    const freshById = new Map<string, RawConversation>();
    if (!lsAddress) return { childIds: [], freshById };

    const now = Date.now();
    const cached = lsChildrenCache.get(parentId);
    if (!forceRefresh && cached && now - cached.fetchedAt < subagentCacheTtlMs) {
      return { childIds: cached.childIds, freshById };
    }

    try {
      const res = await callConversationService<{ conversations?: RawConversation[] }>(
        lsAddress,
        csrfToken,
        'ListConversations',
        {
          parentConversationId: parentId,
          pageSize: 50,
          includeArchived: false,
        },
        SUBAGENT_LOOKUP_TIMEOUT_MS,
      );
      const validChildren = (res.conversations ?? []).filter((c) =>
        isDescendantConversation(c, parentId, rootId),
      );
      const childIds: string[] = [];
      for (const child of validChildren) {
        const cid = String(child.id ?? '').trim();
        if (!cid) continue;
        childIds.push(cid);
        freshById.set(cid, child);
      }
      setBoundedMapEntry(
        lsChildrenCache,
        parentId,
        { fetchedAt: now, childIds },
        MAX_SUBAGENT_CACHE_ENTRIES,
      );
      return { childIds, freshById };
    } catch {
      return { childIds: cached?.childIds ?? [], freshById };
    }
  }

  async function countActiveDescendantsForRaw(
    raw: RawConversation,
    opts: { forceRefreshLs?: boolean; allowLsDiscovery?: boolean } = {},
  ): Promise<number> {
    const convId = typeof raw.id === 'string' ? raw.id.trim() : '';
    if (!convId || !lsAddress) return 0;
    const rootId =
      typeof raw.metadata?.rootConversationId === 'string' && raw.metadata.rootConversationId.trim()
        ? raw.metadata.rootConversationId.trim()
        : convId;

    const visited = new Set<string>([convId]);
    const directCandidates = new Set<string>(extractChildIdsFromTranscript(convId));
    const freshById = new Map<string, RawConversation>();

    if (opts.allowLsDiscovery !== false) {
      const lsRes = await discoverDirectChildrenFromLs(
        convId,
        rootId,
        Boolean(opts.forceRefreshLs),
      );
      for (const cid of lsRes.childIds) {
        directCandidates.add(cid);
      }
      for (const [cid, childRaw] of lsRes.freshById) {
        freshById.set(cid, childRaw);
      }
    } else {
      const cached = lsChildrenCache.get(convId);
      if (cached) {
        for (const cid of cached.childIds) {
          directCandidates.add(cid);
        }
      }
    }

    if (directCandidates.size === 0) return 0;

    let activeCount = 0;
    const expectedParentById = new Map<string, string>();
    let currentLayer = Array.from(directCandidates).filter((cid) => !visited.has(cid));
    for (const cid of currentLayer) {
      expectedParentById.set(cid, convId);
    }

    for (let depth = 1; depth <= SUBAGENT_MAX_DEPTH && currentLayer.length > 0; depth += 1) {
      for (const cid of currentLayer) visited.add(cid);

      const toFetch = currentLayer.filter((cid) => !freshById.has(cid));
      if (toFetch.length > 0) {
        const fetched = await runWithConcurrency(toFetch, SUBAGENT_CONCURRENCY, (cid) =>
          fetchRawConversationSafe(cid),
        );
        for (let i = 0; i < toFetch.length; i += 1) {
          const fetchedRaw = fetched[i];
          if (fetchedRaw) {
            freshById.set(toFetch[i], fetchedRaw);
          }
        }
      }

      const nextLayerSet = new Set<string>();
      for (const cid of currentLayer) {
        const childRaw = freshById.get(cid);
        const expectedParent = expectedParentById.get(cid) ?? convId;
        if (!childRaw || !isDescendantConversation(childRaw, expectedParent, rootId)) {
          continue;
        }
        const childState = normalizeRunState(childRaw.state?.runState);
        if (isActiveRunState(childState)) {
          activeCount += 1;
        } else if (depth < SUBAGENT_MAX_DEPTH) {
          for (const grandChildId of extractChildIdsFromTranscript(cid)) {
            if (!visited.has(grandChildId)) {
              nextLayerSet.add(grandChildId);
              if (!expectedParentById.has(grandChildId)) {
                expectedParentById.set(grandChildId, cid);
              }
            }
          }
        }
      }

      currentLayer = Array.from(nextLayerSet);
    }

    return activeCount;
  }

  async function resolveEffectiveRunState(
    raw: RawConversation,
    opts: { forceRefreshLs?: boolean; allowLsDiscovery?: boolean } = {},
  ): Promise<ResolvedRunState> {
    const ownRunState = normalizeRunState(raw.state?.runState);
    if (ownRunState !== 'RUN_STATE_IDLE') {
      return {
        runState: ownRunState,
        activeSubagentCount: 0,
        waitingForSubagents: false,
      };
    }
    const activeSubagentCount = await countActiveDescendantsForRaw(raw, opts);
    if (activeSubagentCount > 0) {
      return {
        runState: 'RUN_STATE_RUNNING',
        activeSubagentCount,
        waitingForSubagents: true,
      };
    }
    return {
      runState: 'RUN_STATE_IDLE',
      activeSubagentCount: 0,
      waitingForSubagents: false,
    };
  }

  async function enrichConversationListWithSubagents(
    rawConversations: RawConversation[],
    mappedConversations: ConversationSummary[],
  ): Promise<void> {
    if (!lsAddress || rawConversations.length === 0) return;

    const now = Date.now();
    const fallbackCandidates: Array<{ index: number; raw: RawConversation; rootId: string }> = [];
    const candidateChildIdsByParentIndex = new Map<number, Set<string>>();
    const rootIdByParentIndex = new Map<number, string>();
    const allChildIdsToFetch = new Set<string>();
    const freshById = new Map<string, RawConversation>();

    for (let i = 0; i < rawConversations.length; i += 1) {
      const raw = rawConversations[i];
      const mapped = mappedConversations[i];
      if (!raw?.id || !mapped || mapped.runState !== 'RUN_STATE_IDLE') continue;

      const rootId =
        typeof raw.metadata?.rootConversationId === 'string' &&
        raw.metadata.rootConversationId.trim()
          ? raw.metadata.rootConversationId.trim()
          : mapped.id;
      rootIdByParentIndex.set(i, rootId);

      const childIds = new Set<string>(extractChildIdsFromTranscript(mapped.id));
      const cached = lsChildrenCache.get(mapped.id);
      if (cached) {
        for (const cid of cached.childIds) {
          childIds.add(cid);
        }
      }

      if (childIds.size > 0) {
        candidateChildIdsByParentIndex.set(i, childIds);
        for (const cid of childIds) {
          allChildIdsToFetch.add(cid);
        }
      } else if (fallbackCandidates.length < LIST_CONVERSATIONS_LS_FALLBACK_LIMIT) {
        const updatedMs = Date.parse(mapped.updateTime || mapped.createTime || '');
        if (!Number.isNaN(updatedMs) && now - updatedMs <= LIST_CONVERSATIONS_LS_FALLBACK_WINDOW_MS) {
          fallbackCandidates.push({ index: i, raw, rootId });
        }
      }
    }

    if (fallbackCandidates.length > 0) {
      await runWithConcurrency(fallbackCandidates, LIST_CONVERSATIONS_LS_FALLBACK_LIMIT, async (item) => {
        const lsRes = await discoverDirectChildrenFromLs(item.raw.id!, item.rootId, false);
        if (lsRes.childIds.length > 0) {
          const set = candidateChildIdsByParentIndex.get(item.index) ?? new Set<string>();
          for (const cid of lsRes.childIds) {
            set.add(cid);
            if (!lsRes.freshById.has(cid)) {
              allChildIdsToFetch.add(cid);
            }
          }
          candidateChildIdsByParentIndex.set(item.index, set);
          for (const [cid, childRaw] of lsRes.freshById) {
            freshById.set(cid, childRaw);
          }
        }
      });
    }

    if (candidateChildIdsByParentIndex.size === 0) return;

    const toFetch = Array.from(allChildIdsToFetch).filter((cid) => !freshById.has(cid));
    if (toFetch.length > 0) {
      const fetched = await runWithConcurrency(toFetch, SUBAGENT_CONCURRENCY, (cid) =>
        fetchRawConversationSafe(cid),
      );
      for (let i = 0; i < toFetch.length; i += 1) {
        const fetchedRaw = fetched[i];
        if (fetchedRaw) {
          freshById.set(toFetch[i], fetchedRaw);
        }
      }
    }

    for (const [idx, directIds] of candidateChildIdsByParentIndex.entries()) {
      const mapped = mappedConversations[idx];
      const rootId = rootIdByParentIndex.get(idx) ?? mapped.id;
      const visited = new Set<string>([mapped.id]);
      const expectedParentById = new Map<string, string>();
      let activeCount = 0;
      let currentLayer = Array.from(directIds).filter((cid) => !visited.has(cid));
      for (const cid of currentLayer) {
        expectedParentById.set(cid, mapped.id);
      }

      for (let depth = 1; depth <= SUBAGENT_MAX_DEPTH && currentLayer.length > 0; depth += 1) {
        for (const cid of currentLayer) visited.add(cid);

        const missing = currentLayer.filter((cid) => !freshById.has(cid));
        if (missing.length > 0) {
          const fetched = await runWithConcurrency(missing, SUBAGENT_CONCURRENCY, (cid) =>
            fetchRawConversationSafe(cid),
          );
          for (let i = 0; i < missing.length; i += 1) {
            const fetchedRaw = fetched[i];
            if (fetchedRaw) {
              freshById.set(missing[i], fetchedRaw);
            }
          }
        }

        const nextLayerSet = new Set<string>();
        for (const cid of currentLayer) {
          const childRaw = freshById.get(cid);
          const expectedParent = expectedParentById.get(cid) ?? mapped.id;
          if (!childRaw || !isDescendantConversation(childRaw, expectedParent, rootId)) {
            continue;
          }
          const childState = normalizeRunState(childRaw.state?.runState);
          if (isActiveRunState(childState)) {
            activeCount += 1;
          } else if (depth < SUBAGENT_MAX_DEPTH) {
            for (const grandChildId of extractChildIdsFromTranscript(cid)) {
              if (!visited.has(grandChildId)) {
                nextLayerSet.add(grandChildId);
                if (!expectedParentById.has(grandChildId)) {
                  expectedParentById.set(grandChildId, cid);
                }
              }
            }
          }
        }
        currentLayer = Array.from(nextLayerSet);
      }

      if (activeCount > 0) {
        applyResolvedRunStateToSummary(mapped, {
          runState: 'RUN_STATE_RUNNING',
          activeSubagentCount: activeCount,
          waitingForSubagents: true,
        });
      }
    }
  }

  async function listConversations(
    opts: ListConversationsOptions = {},
  ): Promise<ListConversationsResult> {
    const body: Record<string, unknown> = {
      pageSize: Math.min(100, Math.max(1, opts.pageSize ?? 50)),
      includeArchived: Boolean(opts.includeArchived),
    };
    const trimmedProjectId = typeof opts.projectId === 'string' ? opts.projectId.trim() : '';
    const trimmedPageToken = typeof opts.pageToken === 'string' ? opts.pageToken.trim() : '';
    if (trimmedProjectId) body.projectId = trimmedProjectId;
    if (trimmedPageToken) body.pageToken = trimmedPageToken;

    const [res, projectNames] = await Promise.all([
      callConversationService<{ conversations?: RawConversation[]; nextPageToken?: string }>(
        lsAddress,
        csrfToken,
        'ListConversations',
        body,
        LIST_CONVERSATIONS_TIMEOUT_MS,
      ),
      buildProjectNameMap(),
    ]);

    const rawList = res.conversations ?? [];
    const conversations = rawList.map((c) => mapConversation(c, projectNames));
    try {
      await enrichConversationListWithSubagents(rawList, conversations);
    } catch {
      // Never fail listConversations if subagent probing fails
    }
    const result: ListConversationsResult = { conversations };
    if (res.nextPageToken) result.nextPageToken = res.nextPageToken;
    return result;
  }

  async function getConversation(conversationId: string): Promise<ConversationSummary | null> {
    const safeId = assertSafeId(conversationId, 'conversationId');
    try {
      const [raw, projectNames] = await Promise.all([
        callConversationService<RawConversation>(lsAddress, csrfToken, 'GetConversation', {
          conversationId: safeId,
        }),
        buildProjectNameMap(),
      ]);
      if (!raw || !raw.id) return null;
      const mapped = mapConversation(raw, projectNames);
      if (mapped.runState === 'RUN_STATE_IDLE') {
        try {
          const resolved = await resolveEffectiveRunState(raw, { allowLsDiscovery: true });
          applyResolvedRunStateToSummary(mapped, resolved);
        } catch {
          // Keep ownRunState on subagent probe failure
        }
      }
      return mapped;
    } catch (err) {
      const rpcErr = err as ConnectRpcError;
      if (rpcErr.httpStatus === 404 || rpcErr.connectCode === 'not_found') {
        return null;
      }
      throw err;
    }
  }

  async function fetchResolvedRunStateSafe(
    conversationId: string,
    opts: { forceRefreshLs?: boolean } = {},
  ): Promise<{ ownRunState: ConversationRunState; resolved: ResolvedRunState }> {
    const fallback: ResolvedRunState = {
      runState: 'RUN_STATE_UNKNOWN',
      activeSubagentCount: 0,
      waitingForSubagents: false,
    };
    if (!lsAddress) return { ownRunState: 'RUN_STATE_UNKNOWN', resolved: fallback };
    try {
      const safeId = assertSafeId(conversationId, 'conversationId');
      const raw = await callConversationService<RawConversation>(
        lsAddress,
        csrfToken,
        'GetConversation',
        { conversationId: safeId },
      );
      if (!raw || !raw.id) {
        return { ownRunState: 'RUN_STATE_UNKNOWN', resolved: fallback };
      }
      const ownRunState = normalizeRunState(raw.state?.runState);
      const resolved = await resolveEffectiveRunState(raw, {
        allowLsDiscovery: true,
        forceRefreshLs: Boolean(opts.forceRefreshLs),
      });
      return { ownRunState, resolved };
    } catch {
      return { ownRunState: 'RUN_STATE_UNKNOWN', resolved: fallback };
    }
  }

  async function getTranscript(
    conversationId: string,
    opts: GetTranscriptOptions = {},
  ): Promise<TranscriptPageResponse> {
    const safeId = assertSafeId(conversationId, 'conversationId');
    const { compactPath, fullPath } = getTranscriptPaths(safeId);
    const limit = Math.min(500, Math.max(1, opts.limit ?? DEFAULT_TRANSCRIPT_LIMIT));

    let allEntries: TranscriptEntry[] = [];
    if (existsSync(compactPath)) {
      const rawText = readFileSync(compactPath, 'utf8');
      allEntries = parseTranscriptJsonl(rawText);
    }

    const totalCount = allEntries.length;
    let filtered = allEntries;

    if (typeof opts.afterStepIndex === 'number') {
      const after = opts.afterStepIndex;
      filtered = allEntries.filter((e) => e.stepIndex > after);
      const hasMore = filtered.length > limit;
      const slice = hasMore ? filtered.slice(0, limit) : filtered;
      enrichFromFullTranscript(slice, fullPath);
      const { resolved } = await fetchResolvedRunStateSafe(safeId);
      const nextCursor = slice.length > 0 ? slice[slice.length - 1].stepIndex : after;
      return {
        conversationId: safeId,
        entries: slice,
        runState: resolved.runState,
        ...(resolved.activeSubagentCount > 0
          ? { activeSubagentCount: resolved.activeSubagentCount }
          : {}),
        ...(resolved.waitingForSubagents ? { waitingForSubagents: true } : {}),
        totalCount,
        hasMore,
        nextCursor,
      };
    }

    if (typeof opts.beforeStepIndex === 'number') {
      const before = opts.beforeStepIndex;
      filtered = allEntries.filter((e) => e.stepIndex < before);
    }

    const hasMore = filtered.length > limit;
    const slice = hasMore ? filtered.slice(filtered.length - limit) : filtered;
    enrichFromFullTranscript(slice, fullPath);
    const { resolved } = await fetchResolvedRunStateSafe(safeId);
    const nextCursor = hasMore && slice.length > 0 ? slice[0].stepIndex : undefined;

    const response: TranscriptPageResponse = {
      conversationId: safeId,
      entries: slice,
      runState: resolved.runState,
      ...(resolved.activeSubagentCount > 0
        ? { activeSubagentCount: resolved.activeSubagentCount }
        : {}),
      ...(resolved.waitingForSubagents ? { waitingForSubagents: true } : {}),
      totalCount,
      hasMore,
    };
    if (nextCursor !== undefined) response.nextCursor = nextCursor;
    return response;
  }

  function subscribeTranscript(
    conversationId: string,
    listener: TranscriptSubscriptionListener,
    opts: SubscribeTranscriptOptions = {},
  ): () => void {
    const safeId = assertSafeId(conversationId, 'conversationId');
    const brainDir = getBrainDir(safeId);
    const { logsDir, compactPath, fullPath } = getTranscriptPaths(safeId);

    let disposed = false;
    let ino = -1;
    let offset = 0;
    let remainder = '';
    let lastEmittedStepIndex =
      typeof opts.afterStepIndex === 'number' ? opts.afterStepIndex : -1;
    let lastRunState: ConversationRunState = 'RUN_STATE_UNKNOWN';
    let lastOwnRunState: ConversationRunState = 'RUN_STATE_UNKNOWN';
    let lastActiveSubagentCount = 0;
    let lastWaitingForSubagents = false;
    let lastTranscriptSig = getTranscriptFileSignature(safeId);
    let initialized = false;
    let runStateCheckInFlight = false;
    let watcher: FSWatcher | null = null;
    let watcherTarget: string | null = null;

    function readDelta(forceResetCheck = false): {
      entries: TranscriptEntry[];
      reset: boolean;
    } {
      if (!existsSync(compactPath)) {
        if (initialized && offset > 0) {
          ino = -1;
          offset = 0;
          remainder = '';
          lastEmittedStepIndex = -1;
          return { entries: [], reset: true };
        }
        return { entries: [], reset: false };
      }

      let fd = -1;
      try {
        fd = openSync(compactPath, 'r');
        const st = fstatSync(fd);
        const needsReset =
          !initialized ||
          ino !== st.ino ||
          st.size < offset ||
          forceResetCheck;

        if (needsReset && (!initialized || ino !== st.ino || st.size < offset)) {
          const isTrueReset = initialized && (ino !== st.ino || st.size < offset);
          const buf = Buffer.allocUnsafe(st.size);
          let readTotal = 0;
          while (readTotal < st.size) {
            const n = readSync(fd, buf, readTotal, st.size - readTotal, readTotal);
            if (n <= 0) break;
            readTotal += n;
          }
          ino = st.ino;
          const text = buf.subarray(0, readTotal).toString('utf8');
          const lastNl = text.lastIndexOf('\n');
          const completeText = lastNl >= 0 ? text.slice(0, lastNl + 1) : '';
          remainder = lastNl >= 0 ? text.slice(lastNl + 1) : text;
          offset = Buffer.byteLength(completeText, 'utf8');
          initialized = true;

          const parsed = parseTranscriptJsonl(completeText);
          const fresh = isTrueReset
            ? parsed
            : parsed.filter((e) => e.stepIndex > lastEmittedStepIndex);
          if (parsed.length > 0) {
            lastEmittedStepIndex = parsed[parsed.length - 1].stepIndex;
          } else if (isTrueReset) {
            lastEmittedStepIndex = -1;
          }
          if (fresh.length > 0) {
            enrichFromFullTranscript(fresh, fullPath);
          }
          return { entries: fresh, reset: isTrueReset };
        }

        if (st.size === offset) {
          return { entries: [], reset: false };
        }

        const deltaLen = st.size - offset;
        const buf = Buffer.allocUnsafe(deltaLen);
        let readTotal = 0;
        while (readTotal < deltaLen) {
          const n = readSync(fd, buf, readTotal, deltaLen - readTotal, offset + readTotal);
          if (n <= 0) break;
          readTotal += n;
        }
        const chunkText = buf.subarray(0, readTotal).toString('utf8');
        const combined = remainder + chunkText;
        const lastNl = combined.lastIndexOf('\n');
        if (lastNl < 0) {
          // Incomplete line still being written
          return { entries: [], reset: false };
        }
        const completeText = combined.slice(0, lastNl + 1);
        const consumedFromChunk =
          Buffer.byteLength(completeText, 'utf8') - Buffer.byteLength(remainder, 'utf8');
        offset += Math.max(0, consumedFromChunk);
        remainder = combined.slice(lastNl + 1);

        const parsed = parseTranscriptJsonl(completeText).filter(
          (e) => e.stepIndex > lastEmittedStepIndex,
        );
        if (parsed.length > 0) {
          lastEmittedStepIndex = parsed[parsed.length - 1].stepIndex;
          enrichFromFullTranscript(parsed, fullPath);
        }
        return { entries: parsed, reset: false };
      } catch {
        return { entries: [], reset: false };
      } finally {
        if (fd >= 0) {
          try {
            closeSync(fd);
          } catch {
            // ignore
          }
        }
      }
    }

    function ensureWatcher(): void {
      if (disposed) return;
      const desired = existsSync(logsDir) ? logsDir : existsSync(brainDir) ? brainDir : null;
      if (!desired || desired === watcherTarget) return;
      if (watcher) {
        try {
          watcher.close();
        } catch {
          // ignore
        }
        watcher = null;
      }
      try {
        watcher = watch(desired, { persistent: false }, () => {
          if (disposed) return;
          if (watcherTarget !== logsDir && existsSync(logsDir)) {
            ensureWatcher();
          }
          tickFileOnly();
        });
        watcher.on('error', () => {
          // Fallback interval timer will continue polling
        });
        watcherTarget = desired;
      } catch {
        watcher = null;
        watcherTarget = null;
      }
    }

    function emitEvent(entries: TranscriptEntry[], reset: boolean): void {
      listener({
        conversationId: safeId,
        entries,
        runState: lastRunState,
        ...(lastActiveSubagentCount > 0 ? { activeSubagentCount: lastActiveSubagentCount } : {}),
        ...(lastWaitingForSubagents ? { waitingForSubagents: true } : {}),
        ...(reset ? { reset: true } : {}),
      });
    }

    function tickFileOnly(): void {
      if (disposed) return;
      const { entries, reset } = readDelta();
      if (entries.length > 0 || reset) {
        emitEvent(entries, reset);
      }
    }

    async function tickRunState(): Promise<void> {
      if (disposed || runStateCheckInFlight || !lsAddress) return;
      runStateCheckInFlight = true;
      try {
        const currentSig = getTranscriptFileSignature(safeId);
        const transcriptChanged = currentSig !== lastTranscriptSig;
        lastTranscriptSig = currentSig;
        const forceRefreshLs =
          transcriptChanged || lastOwnRunState === 'RUN_STATE_RUNNING';

        const { ownRunState, resolved } = await fetchResolvedRunStateSafe(safeId, {
          forceRefreshLs,
        });
        if (disposed) return;
        const changed =
          resolved.runState !== lastRunState ||
          resolved.activeSubagentCount !== lastActiveSubagentCount ||
          resolved.waitingForSubagents !== lastWaitingForSubagents;
        lastOwnRunState = ownRunState;
        lastRunState = resolved.runState;
        lastActiveSubagentCount = resolved.activeSubagentCount;
        lastWaitingForSubagents = resolved.waitingForSubagents;
        const { entries, reset } = readDelta();
        if (entries.length > 0 || reset || changed) {
          emitEvent(entries, reset);
        }
      } finally {
        runStateCheckInFlight = false;
      }
    }

    // Prime initial file offset without replaying entries <= afterStepIndex
    ensureWatcher();
    const initial = readDelta();
    if (initial.entries.length > 0) {
      // Emit catch-up entries asynchronously so callers can finish wiring listeners
      queueMicrotask(() => {
        if (!disposed) {
          listener({
            conversationId: safeId,
            entries: initial.entries,
            runState: lastRunState,
          });
        }
      });
    }
    void tickRunState();

    const fileTimer = setInterval(() => {
      if (disposed) return;
      ensureWatcher();
      tickFileOnly();
    }, watchFallbackPollMs);
    fileTimer.unref?.();

    const stateTimer = setInterval(() => {
      if (disposed) return;
      void tickRunState();
    }, runStatePollMs);
    stateTimer.unref?.();

    const cleanup = () => {
      if (disposed) return;
      disposed = true;
      clearInterval(fileTimer);
      clearInterval(stateTimer);
      if (watcher) {
        try {
          watcher.close();
        } catch {
          // ignore
        }
        watcher = null;
      }
      activeCleanups.delete(cleanup);
    };

    activeCleanups.add(cleanup);
    return cleanup;
  }

  async function createConversation(
    request: CreateConversationRequest,
  ): Promise<ConversationSummary> {
    const promptText = String(request.prompt ?? '').trim();
    const deferInitialPrompt = request.deferInitialPrompt === true;
    if (!promptText && !deferInitialPrompt) {
      throw createCodedError('INVALID_ARGUMENT', 'Prompt cannot be empty');
    }
    const body: Record<string, unknown> = {
      model: request.model?.trim() || 'flash',
    };
    if (promptText) {
      body.prompt = [{ text: promptText }];
    }
    if (request.projectId && request.projectId !== 'outside-of-project') {
      body.projectId = request.projectId;
    }
    if (request.title?.trim()) {
      body.title = request.title.trim();
    }

    const [res, projectNames] = await Promise.all([
      callConversationService<{ conversation?: RawConversation }>(
        lsAddress,
        csrfToken,
        'CreateConversation',
        body,
      ),
      buildProjectNameMap(),
    ]);

    if (!res.conversation?.id) {
      throw new Error('ConversationService/CreateConversation returned no conversation ID');
    }
    return mapConversation(res.conversation, projectNames);
  }

  async function sendMessage(
    conversationId: string,
    content: string,
    opts: SendMessageOptions = {},
  ): Promise<SendMessageResponse> {
    const safeId = assertSafeId(conversationId, 'conversationId');
    const trimmedContent = String(content ?? '').trim();

    const resolvedAttachmentPaths: string[] = [];
    if (opts.attachments !== undefined) {
      if (!Array.isArray(opts.attachments)) {
        throw createCodedError('INVALID_ARGUMENT', 'attachments must be an array');
      }
      if (opts.attachments.length > SECURITY.MAX_ATTACHMENTS_PER_MESSAGE) {
        throw createCodedError(
          'INVALID_ARGUMENT',
          `At most ${SECURITY.MAX_ATTACHMENTS_PER_MESSAGE} attachments are allowed per message`,
        );
      }
      if (opts.attachments.length > 0) {
        const uploadDir = join(getBrainDir(safeId), '.user_uploaded');
        if (!existsSync(uploadDir)) {
          throw createCodedError('INVALID_ARGUMENT', 'Attachment file not found');
        }
        const realUploadDir = realpathSync(uploadDir);
        const seenPaths = new Set<string>();
        for (const rawName of opts.attachments) {
          if (typeof rawName !== 'string' || !UPLOAD_IMAGE_FILENAME_RE.test(rawName)) {
            throw createCodedError(
              'INVALID_ARGUMENT',
              `Invalid attachment file name: "${String(rawName)}"`,
            );
          }
          const candidate = resolve(realUploadDir, rawName);
          if (!isStrictlyInside(candidate, realUploadDir)) {
            throw createCodedError('INVALID_ARGUMENT', `Invalid attachment path: "${rawName}"`);
          }
          if (!existsSync(candidate)) {
            throw createCodedError('INVALID_ARGUMENT', `Attachment file not found: "${rawName}"`);
          }
          const realTarget = realpathSync(candidate);
          if (!isStrictlyInside(realTarget, realUploadDir)) {
            throw createCodedError(
              'INVALID_ARGUMENT',
              `Attachment escapes upload directory: "${rawName}"`,
            );
          }
          const st = statSync(realTarget);
          if (!st.isFile()) {
            throw createCodedError(
              'INVALID_ARGUMENT',
              `Attachment is not a regular file: "${rawName}"`,
            );
          }
          if (!seenPaths.has(realTarget)) {
            seenPaths.add(realTarget);
            resolvedAttachmentPaths.push(realTarget);
          }
        }
      }
    }

    if (!trimmedContent && resolvedAttachmentPaths.length === 0) {
      throw createCodedError('INVALID_ARGUMENT', 'Message content cannot be empty');
    }

    let deliveredContent = trimmedContent;
    if (resolvedAttachmentPaths.length > 0) {
      const listLines = resolvedAttachmentPaths.map((p) => `- ${p}`).join('\n');
      if (trimmedContent.length > 0) {
        deliveredContent = [
          trimmedContent,
          '',
          '<MOBILE_ATTACHED_IMAGES>',
          `The user attached ${resolvedAttachmentPaths.length} image(s) from Mobile Connect. Use \`read_file\` on each absolute path below to inspect them:`,
          listLines,
          '</MOBILE_ATTACHED_IMAGES>',
        ].join('\n');
      } else {
        deliveredContent = [
          '<MOBILE_ATTACHED_IMAGES>',
          `The user sent ${resolvedAttachmentPaths.length} image(s) from Mobile Connect without extra text. Use \`read_file\` on each absolute path below to inspect them:`,
          listLines,
          '</MOBILE_ATTACHED_IMAGES>',
        ].join('\n');
      }
    }

    const title = opts.title?.trim() || MOBILE_MESSAGE_TITLE;
    const file = agentApiExe || 'agentapi';
    const baseArgs = [...(agentApiExe ? ['agentapi'] : []), 'send-message'];
    // Send as an interactive user message (--as-user, available to sidecars) so
    // desktop Antigravity displays the mobile message as a normal user bubble
    // instead of a hidden <SYSTEM_MESSAGE>. Note: --title is rejected when
    // combined with --as-user.
    const asUserArgs = [...baseArgs, '--as-user', safeId, deliveredContent];
    const legacyArgs = [...baseArgs, '--title', title, safeId, deliveredContent];

    const env = stripProxyEnv(process.env);
    if (lsAddress) env.ANTIGRAVITY_LS_ADDRESS = lsAddress;
    if (csrfToken) env.ANTIGRAVITY_CSRF_TOKEN = csrfToken;
    if (opts.projectId) env.ANTIGRAVITY_PROJECT_ID = opts.projectId;

    const execOpts = {
      encoding: 'utf8' as const,
      timeout: AGENTAPI_TIMEOUT_MS,
      env,
      maxBuffer: 2 * 1024 * 1024,
    };

    try {
      await execFileAsync(file, asUserArgs, execOpts);
    } catch (err) {
      if (!isAsUserUnsupportedError(err)) {
        throw err;
      }
      // Graceful fallback for older Antigravity versions or non-sidecar runs
      // that do not support `--as-user`.
      await execFileAsync(file, legacyArgs, execOpts);
    }

    return {
      conversationId: safeId,
      delivered: true,
      sentAt: new Date().toISOString(),
    };
  }

  async function listArtifacts(conversationId: string): Promise<ArtifactSummary[]> {
    const brainDir = getBrainDir(conversationId);
    if (!existsSync(brainDir)) return [];

    let realBase: string;
    try {
      realBase = realpathSync(brainDir);
    } catch {
      return [];
    }
    const basePrefix = realBase.endsWith(sep) ? realBase : `${realBase}${sep}`;
    const artifacts: ArtifactSummary[] = [];

    function walk(currentDir: string, depth: number): void {
      if (depth > MAX_ARTIFACT_WALK_DEPTH) return;
      let entries;
      try {
        entries = readdirSync(currentDir, { withFileTypes: true });
      } catch {
        return;
      }

      for (const entry of entries) {
        if (entry.name.startsWith('.') || entry.name === 'scratch') continue;
        const full = join(currentDir, entry.name);
        let realFull: string;
        try {
          realFull = realpathSync(full);
        } catch {
          continue;
        }
        if (!realFull.startsWith(basePrefix)) continue;

        let st;
        try {
          st = statSync(realFull);
        } catch {
          continue;
        }
        if (st.isDirectory()) {
          walk(realFull, depth + 1);
        } else if (st.isFile()) {
          const relPosix = relative(realBase, realFull).split(sep).join('/');
          const { mimeType, isMarkdown, isImage } = mimeForFile(entry.name);
          artifacts.push({
            name: entry.name,
            relativePath: relPosix,
            sizeBytes: st.size,
            updatedAt: st.mtime.toISOString(),
            mimeType,
            isMarkdown,
            isImage,
          });
        }
      }
    }

    walk(realBase, 0);
    artifacts.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return artifacts;
  }

  async function readArtifact(
    conversationId: string,
    relativePath: string,
  ): Promise<ArtifactContent> {
    const brainDir = getBrainDir(conversationId);
    const realTarget = safeResolveArtifactPath(brainDir, relativePath);
    const st = statSync(realTarget);
    if (!st.isFile()) {
      throw new Error('Artifact path is not a regular file');
    }
    if (st.size > SECURITY.MAX_ARTIFACT_BYTES) {
      throw new Error(
        `Artifact exceeds maximum size of ${SECURITY.MAX_ARTIFACT_BYTES} bytes`,
      );
    }

    const name = basename(realTarget);
    const { mimeType, isMarkdown, isImage } = mimeForFile(name);
    const ext = extname(name).toLowerCase();
    const isBinary = BINARY_IMAGE_EXTS.has(ext) || ext === '.pdf' || mimeType === 'application/octet-stream';
    const rawBuf = readFileSync(realTarget);

    const artifact: ArtifactSummary = {
      name,
      relativePath: relative(realpathSync(brainDir), realTarget).split(sep).join('/'),
      sizeBytes: st.size,
      updatedAt: st.mtime.toISOString(),
      mimeType,
      isMarkdown,
      isImage,
    };

    return {
      artifact,
      content: isBinary ? rawBuf.toString('base64') : rawBuf.toString('utf8'),
      encoding: isBinary ? 'base64' : 'utf8',
    };
  }

  async function getConversationProjectFolderRoots(safeConvId: string): Promise<string[]> {
    if (!lsAddress) return [];
    let conv: ConversationSummary | null = null;
    try {
      conv = await getConversation(safeConvId);
    } catch {
      return [];
    }
    if (!conv?.projectId || conv.projectId === 'outside-of-project') {
      return [];
    }
    const projects = await listProjects();
    const targetPidLower = conv.projectId.toLowerCase();
    const project = projects.find(
      (p) => p.id === conv.projectId || p.id.toLowerCase() === targetPidLower,
    );
    if (!project) return [];

    const roots: string[] = [];
    for (const folder of project.folders) {
      if (!folder.path) continue;
      try {
        roots.push(resolvePathCanonical(folder.path));
      } catch {
        // Ignore unresolvable project folder paths
      }
    }
    return roots;
  }

  function validateAndBuildMediaResult(
    candidatePath: string,
    allowedRoots: string[],
  ): MediaFileResult {
    if (!existsSync(candidatePath)) {
      throw createCodedError('NOT_FOUND', 'Media file not found');
    }
    const realTarget = realpathSync(candidatePath);
    if (!allowedRoots.some((root) => isStrictlyInside(realTarget, root))) {
      throw createCodedError('FORBIDDEN', 'Media symlink escapes allowed directories');
    }
    const mimeType = getMediaMimeType(realTarget);
    if (!mimeType) {
      throw createCodedError('FORBIDDEN', 'Only image files are allowed');
    }
    const st = statSync(realTarget);
    if (!st.isFile()) {
      throw createCodedError('FORBIDDEN', 'Media path is not a regular file');
    }
    if (st.size > SECURITY.MAX_MEDIA_BYTES) {
      throw createCodedError(
        'PAYLOAD_TOO_LARGE',
        `Media file exceeds maximum size of ${SECURITY.MAX_MEDIA_BYTES} bytes`,
      );
    }
    return {
      filePath: realTarget,
      mimeType,
      sizeBytes: st.size,
      fileName: basename(realTarget),
    };
  }

  function getConversationReferencedMediaPaths(safeConvId: string): Set<string> {
    const brainDir = getBrainDir(safeConvId);
    const { compactPath, fullPath } = getTranscriptPaths(safeConvId);

    const filesToScan: Array<{ path: string; kind: 'jsonl' | 'text'; maxBytes: number }> = [];
    const sigParts: string[] = [];

    const addFileIfPresent = (
      filePath: string,
      kind: 'jsonl' | 'text',
      maxBytes: number,
    ): void => {
      if (!existsSync(filePath)) return;
      try {
        const st = statSync(filePath);
        if (!st.isFile() || st.size > maxBytes) return;
        sigParts.push(`${filePath}:${st.mtimeMs}:${st.size}`);
        filesToScan.push({ path: filePath, kind, maxBytes });
      } catch {
        // Ignore unreadable file
      }
    };

    addFileIfPresent(compactPath, 'jsonl', MAX_TRANSCRIPT_SCAN_BYTES);
    addFileIfPresent(fullPath, 'jsonl', MAX_FULL_TRANSCRIPT_MEDIA_SCAN_BYTES);

    // Also include Markdown artifacts under brain/<convId> (excluding hidden dirs & scratch)
    if (existsSync(brainDir)) {
      let realBase = '';
      try {
        realBase = realpathSync(brainDir);
      } catch {
        realBase = '';
      }
      if (realBase) {
        const basePrefix = realBase.endsWith(sep) ? realBase : `${realBase}${sep}`;
        const walkMd = (dir: string, depth: number): void => {
          if (depth > MAX_ARTIFACT_WALK_DEPTH) return;
          let entries;
          try {
            entries = readdirSync(dir, { withFileTypes: true });
          } catch {
            return;
          }
          for (const entry of entries) {
            if (entry.name.startsWith('.') || entry.name === 'scratch') continue;
            const full = join(dir, entry.name);
            let realFull: string;
            try {
              realFull = realpathSync(full);
            } catch {
              continue;
            }
            if (!realFull.startsWith(basePrefix)) continue;
            try {
              const st = statSync(realFull);
              if (st.isDirectory()) {
                walkMd(realFull, depth + 1);
              } else if (st.isFile() && /\.(?:md|markdown)$/i.test(entry.name)) {
                addFileIfPresent(realFull, 'text', SECURITY.MAX_ARTIFACT_BYTES);
              }
            } catch {
              continue;
            }
          }
        };
        walkMd(realBase, 0);
      }
    }

    const signature = sigParts.join('|');
    const cached = referencedMediaCache.get(safeConvId);
    if (cached && cached.signature === signature) {
      return cached.paths;
    }

    const canonicalPaths = new Set<string>();
    const collectFromText = (text: string): void => {
      for (const extracted of extractReferencedLocalImagePathsFromText(text)) {
        try {
          canonicalPaths.add(resolvePathCanonical(extracted));
        } catch {
          // Ignore unresolvable path
        }
      }
    };

    for (const file of filesToScan) {
      let rawText: string;
      try {
        rawText = readFileSync(file.path, 'utf8');
      } catch {
        continue;
      }
      if (file.kind === 'jsonl') {
        for (const line of rawText.split(/\r?\n/)) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          try {
            const obj = JSON.parse(trimmed) as Record<string, unknown>;
            if (typeof obj.content === 'string') {
              collectFromText(obj.content);
            }
          } catch {
            // Fall back to scanning malformed/partial line text
            collectFromText(trimmed);
          }
        }
      } else {
        collectFromText(rawText);
      }
    }

    setBoundedMapEntry(
      referencedMediaCache,
      safeConvId,
      { signature, paths: canonicalPaths },
      MAX_REFERENCED_MEDIA_CACHE_ENTRIES,
    );
    return canonicalPaths;
  }

  function validateAndBuildReferencedMediaResult(
    candidatePath: string,
    expectedCanonical: string,
  ): MediaFileResult {
    if (!existsSync(candidatePath)) {
      throw createCodedError('NOT_FOUND', 'Media file not found');
    }
    const realTarget = realpathSync(candidatePath);
    if (realTarget !== expectedCanonical) {
      throw createCodedError('FORBIDDEN', 'Media symlink escapes referenced file');
    }
    const mimeType = getMediaMimeType(realTarget);
    if (!mimeType) {
      throw createCodedError('FORBIDDEN', 'Only image files are allowed');
    }
    const st = statSync(realTarget);
    if (!st.isFile()) {
      throw createCodedError('FORBIDDEN', 'Media path is not a regular file');
    }
    if (st.size > SECURITY.MAX_MEDIA_BYTES) {
      throw createCodedError(
        'PAYLOAD_TOO_LARGE',
        `Media file exceeds maximum size of ${SECURITY.MAX_MEDIA_BYTES} bytes`,
      );
    }
    return {
      filePath: realTarget,
      mimeType,
      sizeBytes: st.size,
      fileName: basename(realTarget),
    };
  }

  async function readMedia(conversationId: string, src: string): Promise<MediaFileResult> {
    const safeId = assertSafeId(conversationId, 'conversationId');
    const rawSrc = String(src ?? '').trim();
    if (!rawSrc || rawSrc.includes('\0')) {
      throw createCodedError('INVALID_ARGUMENT', 'Invalid media source');
    }

    let isAbsoluteInput = false;
    let fromFileUrl = false;
    let parsedPath = rawSrc;

    if (/^file:/i.test(rawSrc)) {
      fromFileUrl = true;
      isAbsoluteInput = true;
      try {
        parsedPath = fileURLToPath(rawSrc);
      } catch {
        throw createCodedError('FORBIDDEN', 'Invalid or disallowed file URL');
      }
    } else if (/^[a-zA-Z]:[\\/]/.test(rawSrc)) {
      isAbsoluteInput = true;
      parsedPath = rawSrc;
    } else if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(rawSrc)) {
      throw createCodedError('FORBIDDEN', 'Non-local media schemes are not allowed');
    } else if (rawSrc.startsWith('/') || rawSrc.startsWith('\\')) {
      isAbsoluteInput = true;
      parsedPath = rawSrc;
    }

    if (parsedPath.includes('\0')) {
      throw createCodedError('INVALID_ARGUMENT', 'Invalid media source');
    }

    const realBrainRoot = resolvePathCanonical(join(appDataDir, 'brain'));

    if (isAbsoluteInput) {
      if (!getMediaMimeType(parsedPath)) {
        throw createCodedError('FORBIDDEN', 'Only image files are allowed');
      }

      let candidatePath = parsedPath;
      if (!fromFileUrl && !existsSync(candidatePath) && candidatePath.includes('%')) {
        try {
          const decoded = decodeURIComponent(candidatePath);
          if (!decoded.includes('\0') && getMediaMimeType(decoded) && existsSync(decoded)) {
            candidatePath = decoded;
          }
        } catch {
          // Keep original literal path
        }
      }

      const canonical = resolvePathCanonical(candidatePath);
      if (isStrictlyInside(canonical, realBrainRoot)) {
        return validateAndBuildMediaResult(candidatePath, [realBrainRoot]);
      }

      const projectRoots = await getConversationProjectFolderRoots(safeId);
      const allowedRoots = [realBrainRoot, ...projectRoots];
      if (allowedRoots.some((root) => isStrictlyInside(canonical, root))) {
        return validateAndBuildMediaResult(candidatePath, allowedRoots);
      }

      // Allow viewing local images explicitly referenced in this conversation's
      // transcript or Markdown artifacts (e.g., ~/Downloads, /tmp, worktrees),
      // while still blocking arbitrary unreferenced filesystem paths.
      const referencedPaths = getConversationReferencedMediaPaths(safeId);
      if (referencedPaths.has(canonical)) {
        return validateAndBuildReferencedMediaResult(candidatePath, canonical);
      }

      throw createCodedError('FORBIDDEN', 'Media path is outside allowed directories');
    }

    // Relative media path
    if (parsedPath.includes('\\')) {
      throw createCodedError('FORBIDDEN', 'Disallowed path separator in relative media path');
    }
    const rawSegments = parsedPath.split('/').filter(Boolean);
    if (rawSegments.length === 0) {
      throw createCodedError('INVALID_ARGUMENT', 'Empty media path');
    }
    if (rawSegments.some((seg) => seg === '..')) {
      throw createCodedError('FORBIDDEN', 'Path traversal is not allowed in media path');
    }
    const cleanSegments = rawSegments.filter((seg) => seg !== '.');
    if (cleanSegments.length === 0) {
      throw createCodedError('INVALID_ARGUMENT', 'Empty media path');
    }
    if (!getMediaMimeType(cleanSegments[cleanSegments.length - 1])) {
      throw createCodedError('FORBIDDEN', 'Only image files are allowed');
    }

    let decodedSegments: string[] | null = null;
    if (cleanSegments.some((seg) => seg.includes('%'))) {
      let candidateDecoded: string[];
      try {
        candidateDecoded = cleanSegments.map((seg) => decodeURIComponent(seg));
      } catch {
        candidateDecoded = [];
      }
      if (candidateDecoded.length > 0) {
        const hasTraversalOrSep = candidateDecoded.some(
          (seg) => seg === '..' || seg.includes('/') || seg.includes('\\') || seg.includes('\0'),
        );
        if (hasTraversalOrSep) {
          throw createCodedError('FORBIDDEN', 'Path traversal is not allowed in media path');
        }
        const filteredDecoded = candidateDecoded.filter((seg) => seg && seg !== '.');
        if (
          filteredDecoded.length > 0 &&
          getMediaMimeType(filteredDecoded[filteredDecoded.length - 1])
        ) {
          decodedSegments = filteredDecoded;
        }
      }
    }

    const tryBase = (baseDir: string, allowedRoots: string[]): MediaFileResult | null => {
      if (!existsSync(baseDir)) return null;
      const realBase = realpathSync(baseDir);
      const segmentVariants = decodedSegments ? [cleanSegments, decodedSegments] : [cleanSegments];
      for (const segs of segmentVariants) {
        const candidate = resolve(realBase, ...segs);
        if (!isStrictlyInside(candidate, realBase)) {
          throw createCodedError('FORBIDDEN', 'Media path escapes allowed directory');
        }
        if (existsSync(candidate)) {
          return validateAndBuildMediaResult(candidate, allowedRoots);
        }
      }
      return null;
    };

    const convBrainDir = getBrainDir(safeId);
    const brainBases = [
      convBrainDir,
      join(convBrainDir, 'scratch'),
      join(convBrainDir, '.user_uploaded'),
    ];
    for (const baseDir of brainBases) {
      const found = tryBase(baseDir, [realBrainRoot]);
      if (found) return found;
    }

    const projectRoots = await getConversationProjectFolderRoots(safeId);
    for (const projRoot of projectRoots) {
      const found = tryBase(projRoot, [projRoot]);
      if (found) return found;
    }

    throw createCodedError('NOT_FOUND', 'Media file not found');
  }

  async function uploadMedia(
    conversationId: string,
    data: Buffer,
    options?: UploadMediaOptions,
  ): Promise<UploadedImageInfo> {
    const safeId = assertSafeId(conversationId, 'conversationId');
    if (data.length > SECURITY.MAX_UPLOAD_IMAGE_BYTES) {
      throw createCodedError(
        'PAYLOAD_TOO_LARGE',
        `Uploaded image exceeds maximum size of ${SECURITY.MAX_UPLOAD_IMAGE_BYTES} bytes`,
      );
    }

    const declaredType = options?.contentType?.split(';')[0]?.trim().toLowerCase();
    if (declaredType === 'image/svg+xml') {
      throw new UnsupportedMediaTypeError('SVG image uploads are not allowed.');
    }

    const detected = detectUploadedImageType(data);

    const conv = await getConversation(safeId);
    if (!conv) {
      throw createCodedError('NOT_FOUND', `Conversation not found: ${safeId}`);
    }

    const brainDir = getBrainDir(safeId);
    const uploadDir = join(brainDir, '.user_uploaded');
    mkdirSync(uploadDir, { recursive: true, mode: 0o700 });

    const fileName = `mobile_${Date.now()}_${randomBytes(6).toString('hex')}.${detected.ext}`;
    const targetPath = join(uploadDir, fileName);
    const tmpPath = join(uploadDir, `.tmp.${randomBytes(8).toString('hex')}`);

    try {
      writeFileSync(tmpPath, data, { mode: 0o600 });
      renameSync(tmpPath, targetPath);
    } catch (err) {
      try {
        if (existsSync(tmpPath)) {
          unlinkSync(tmpPath);
        }
      } catch {
        // Ignore cleanup failure
      }
      throw err;
    }

    return {
      fileName,
      mimeType: detected.mimeType,
      sizeBytes: data.length,
      mediaUrl: mobileRouteHelpers.conversationMedia(safeId, fileName),
    };
  }

  async function readSingleGitFolderDiff(folderPath: string): Promise<GitFolderDiff> {
    const gitOpts = {
      cwd: folderPath,
      encoding: 'utf8' as const,
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: 4 * 1024 * 1024,
    };

    const { stdout: statusOut } = await execFileAsync(
      'git',
      ['status', '--porcelain=v1', '-b'],
      gitOpts,
    );

    const lines = statusOut.split(/\r?\n/).filter((l) => l.length > 0);
    let branch = 'HEAD';
    const files: GitChangedFile[] = [];

    for (const line of lines) {
      if (line.startsWith('## ')) {
        const header = line.slice(3).trim();
        const dotIdx = header.indexOf('...');
        branch = (dotIdx >= 0 ? header.slice(0, dotIdx) : header)
          .replace(/^No commits yet on /, '')
          .trim();
        continue;
      }
      if (line.length < 4) continue;
      const xy = line.slice(0, 2);
      const filePath = line.slice(3).trim();
      const untracked = xy === '??';
      const staged = !untracked && xy[0] !== ' ';
      const unstaged = !untracked && xy[1] !== ' ';
      files.push({ path: filePath, status: xy, staged, unstaged, untracked });
    }

    let headCommit = '';
    let hasHead = true;
    try {
      const { stdout: revOut } = await execFileAsync(
        'git',
        ['rev-parse', '--short', 'HEAD'],
        gitOpts,
      );
      headCommit = revOut.trim();
    } catch {
      hasHead = false;
      headCommit = '(no commits)';
    }

    let diff = '';
    try {
      const diffArgs = hasHead ? ['diff', 'HEAD'] : ['diff'];
      const { stdout: diffOut } = await execFileAsync('git', diffArgs, gitOpts);
      diff = diffOut;
    } catch {
      diff = '';
    }

    let truncated = false;
    const diffBuf = Buffer.from(diff, 'utf8');
    if (diffBuf.byteLength > SECURITY.MAX_DIFF_BYTES) {
      truncated = true;
      diff = diffBuf.subarray(0, SECURITY.MAX_DIFF_BYTES).toString('utf8');
    }

    return {
      folderPath,
      branch,
      headCommit,
      clean: files.length === 0,
      files,
      diff,
      truncated,
    };
  }

  async function getGitDiff(projectId: string): Promise<GitStatusDiff> {
    const safeProjId = assertSafeId(projectId, 'projectId');
    if (safeProjId === 'outside-of-project') {
      return {
        projectId: 'outside-of-project',
        projectName: '未归属项目',
        generatedAt: new Date().toISOString(),
        folders: [],
      };
    }
    const projects = await listProjects();
    const project = projects.find((p) => p.id === safeProjId);
    if (!project) {
      throw new Error(`Project not found: ${safeProjId}`);
    }

    const folders: GitFolderDiff[] = [];
    for (const folder of project.folders) {
      if (!folder.isGit || !existsSync(folder.path)) continue;
      try {
        folders.push(await readSingleGitFolderDiff(folder.path));
      } catch {
        // Skip unreadable or broken git folder cleanly
      }
    }

    return {
      projectId: project.id,
      projectName: project.name,
      generatedAt: new Date().toISOString(),
      folders,
    };
  }

  async function dispose(): Promise<void> {
    for (const cleanup of Array.from(activeCleanups)) {
      cleanup();
    }
    activeCleanups.clear();
  }

  return {
    id: 'desktop-sync',
    name: 'Desktop Antigravity Sync',
    capabilities: DESKTOP_SYNC_CAPABILITIES,
    listProjects,
    listConversations,
    getConversation,
    getTranscript,
    subscribeTranscript,
    createConversation,
    sendMessage,
    listArtifacts,
    readArtifact,
    readMedia,
    uploadMedia,
    getGitDiff,
    dispose,
  };
}
