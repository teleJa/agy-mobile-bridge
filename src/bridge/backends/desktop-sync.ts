import { execFile } from 'node:child_process';
import {
  closeSync,
  existsSync,
  fstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
  watch,
  type FSWatcher,
} from 'node:fs';
import http from 'node:http';
import { homedir } from 'node:os';
import { basename, extname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { MOBILE_MESSAGE_TITLE, SECURITY } from '../../shared/protocol.js';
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
  TranscriptPageResponse,
  TranscriptRole,
  TranscriptSource,
  TranscriptTokenUsage,
  TranscriptToolCall,
} from '../../shared/types.js';
import type {
  GetTranscriptOptions,
  ListConversationsOptions,
  ListConversationsResult,
  SendMessageOptions,
  SessionBackend,
  SubscribeTranscriptOptions,
  TranscriptSubscriptionListener,
} from './types.js';

const execFileAsync = promisify(execFile);

const MAX_FULL_FIELD_BYTES = 64 * 1024;
const MAX_ARTIFACT_WALK_DEPTH = 3;
const DEFAULT_TRANSCRIPT_LIMIT = 100;
const LS_REQUEST_TIMEOUT_MS = 15_000;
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
};

export interface DesktopSyncOptions {
  lsAddress?: string;
  csrfToken?: string;
  agentApiExe?: string;
  appDataDir?: string;
  configDir?: string;
  runStatePollMs?: number;
  watchFallbackPollMs?: number;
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

  if (type === 'USER_INPUT') {
    role = 'user';
    const unwrapped = unwrapUserRequest(rawContentStr);
    content = unwrapped;
    if (unwrapped !== rawContentStr) {
      rawContent = rawContentStr;
    }
  } else if (type === 'SYSTEM_MESSAGE') {
    const parsedSys = parseMobileSystemMessage(rawContentStr);
    if (parsedSys && parsedSys.isMobile) {
      role = 'user';
      viaMobile = true;
      content = parsedSys.content;
      rawContent = rawContentStr;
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
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.pdf': 'application/pdf',
};

const BINARY_IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);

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
        timeout: LS_REQUEST_TIMEOUT_MS,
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
      req.destroy(new Error(`ConversationService/${method} timed out after ${LS_REQUEST_TIMEOUT_MS}ms`));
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
  const projectId = raw.metadata?.projectId || 'outside-of-project';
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
      const text = fullObj.content;
      entry.content =
        text.length > MAX_FULL_FIELD_BYTES
          ? `${text.slice(0, MAX_FULL_FIELD_BYTES)}\n... [truncated at ${MAX_FULL_FIELD_BYTES} bytes]`
          : text;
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

  const activeCleanups = new Set<() => void>();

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
    }
    return map;
  }

  async function listConversations(
    opts: ListConversationsOptions = {},
  ): Promise<ListConversationsResult> {
    const body: Record<string, unknown> = {
      pageSize: Math.min(100, Math.max(1, opts.pageSize ?? 50)),
      includeArchived: Boolean(opts.includeArchived),
    };
    if (opts.projectId) body.projectId = opts.projectId;
    if (opts.pageToken) body.pageToken = opts.pageToken;

    const [res, projectNames] = await Promise.all([
      callConversationService<{ conversations?: RawConversation[]; nextPageToken?: string }>(
        lsAddress,
        csrfToken,
        'ListConversations',
        body,
      ),
      buildProjectNameMap(),
    ]);

    const conversations = (res.conversations ?? []).map((c) => mapConversation(c, projectNames));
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
      return mapConversation(raw, projectNames);
    } catch (err) {
      const rpcErr = err as ConnectRpcError;
      if (rpcErr.httpStatus === 404 || rpcErr.connectCode === 'not_found') {
        return null;
      }
      throw err;
    }
  }

  async function fetchRunStateSafe(conversationId: string): Promise<ConversationRunState> {
    if (!lsAddress) return 'RUN_STATE_UNKNOWN';
    try {
      const conv = await getConversation(conversationId);
      return conv?.runState ?? 'RUN_STATE_UNKNOWN';
    } catch {
      return 'RUN_STATE_UNKNOWN';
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
      const runState = await fetchRunStateSafe(safeId);
      const nextCursor = slice.length > 0 ? slice[slice.length - 1].stepIndex : after;
      return { conversationId: safeId, entries: slice, runState, totalCount, hasMore, nextCursor };
    }

    if (typeof opts.beforeStepIndex === 'number') {
      const before = opts.beforeStepIndex;
      filtered = allEntries.filter((e) => e.stepIndex < before);
    }

    const hasMore = filtered.length > limit;
    const slice = hasMore ? filtered.slice(filtered.length - limit) : filtered;
    enrichFromFullTranscript(slice, fullPath);
    const runState = await fetchRunStateSafe(safeId);
    const nextCursor = hasMore && slice.length > 0 ? slice[0].stepIndex : undefined;

    const response: TranscriptPageResponse = {
      conversationId: safeId,
      entries: slice,
      runState,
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

    function tickFileOnly(): void {
      if (disposed) return;
      const { entries, reset } = readDelta();
      if (entries.length > 0 || reset) {
        listener({
          conversationId: safeId,
          entries,
          runState: lastRunState,
          ...(reset ? { reset: true } : {}),
        });
      }
    }

    async function tickRunState(): Promise<void> {
      if (disposed || runStateCheckInFlight || !lsAddress) return;
      runStateCheckInFlight = true;
      try {
        const nextRunState = await fetchRunStateSafe(safeId);
        if (disposed) return;
        const changed = nextRunState !== lastRunState;
        lastRunState = nextRunState;
        const { entries, reset } = readDelta();
        if (entries.length > 0 || reset || changed) {
          listener({
            conversationId: safeId,
            entries,
            runState: lastRunState,
            ...(reset ? { reset: true } : {}),
          });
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
    if (!promptText) {
      throw new Error('Prompt cannot be empty');
    }
    const body: Record<string, unknown> = {
      model: request.model?.trim() || 'flash',
      prompt: [{ text: promptText }],
    };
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
    if (!trimmedContent) {
      throw new Error('Message content cannot be empty');
    }

    const title = opts.title?.trim() || MOBILE_MESSAGE_TITLE;
    const file = agentApiExe || 'agentapi';
    const args = [
      ...(agentApiExe ? ['agentapi'] : []),
      'send-message',
      '--title',
      title,
      safeId,
      trimmedContent,
    ];

    const env = stripProxyEnv(process.env);
    if (lsAddress) env.ANTIGRAVITY_LS_ADDRESS = lsAddress;
    if (csrfToken) env.ANTIGRAVITY_CSRF_TOKEN = csrfToken;
    if (opts.projectId) env.ANTIGRAVITY_PROJECT_ID = opts.projectId;

    await execFileAsync(file, args, {
      encoding: 'utf8',
      timeout: AGENTAPI_TIMEOUT_MS,
      env,
      maxBuffer: 2 * 1024 * 1024,
    });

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
    getGitDiff,
    dispose,
  };
}
