import { DEFAULT_MODEL_ID, MODEL_CATALOG } from '../shared/protocol.js';
import type {
  DefaultProjectMode,
  ModelOption,
  ProjectSummary,
} from '../shared/types.js';

export type ThemeMode = 'auto' | 'dark' | 'light';

export const UNASSOCIATED_PROJECT_ID = 'outside-of-project';

const MODEL_SHORT_LABELS: Record<string, string> = {
  pro: 'Pro',
  flash: 'Flash',
  flash_lite: 'Flash Lite',
  'claude-sonnet-5-5-high': 'Sonnet 5.5',
  'claude-opus-5-5-high': 'Opus 5.5',
  'gemini-4-neon-high': 'Gemini 4 Neon',
  'gemini-4-neon-xhigh': 'Gemini 4 XHigh',
};

export function isRealProjectId(projectId?: string | null): boolean {
  return Boolean(projectId && projectId.trim() && projectId !== UNASSOCIATED_PROJECT_ID);
}

export function isValidDraftProjectId(
  projectId: string,
  projects: readonly Pick<ProjectSummary, 'id'>[],
): boolean {
  if (!isRealProjectId(projectId)) return false;
  return projects.length === 0 || projects.some((p) => p.id === projectId);
}

/**
 * When the user selects a specific project folder in the left HistoryDrawer,
 * immediately sync the New Chat draft project to match so they do not have to
 * pick the same folder a second time in the bottom-left composer pill.
 * Selecting "全部" ('') only widens the history filter and keeps the current draft project.
 */
export function resolveDraftProjectAfterFilterChange(
  filterProjectId: string,
  currentDraftProjectId: string,
): string {
  return isRealProjectId(filterProjectId) ? filterProjectId : currentDraftProjectId;
}

export interface ResolveNewChatProjectParams {
  source: 'drawer' | 'header';
  drawerFilterProjectId: string;
  currentDraftProjectId: string;
  lastProjectId: string;
  defaultProjectMode: DefaultProjectMode;
  projects: readonly Pick<ProjectSummary, 'id'>[];
}

export function resolveNewChatDraftProjectId({
  source,
  drawerFilterProjectId,
  currentDraftProjectId,
  lastProjectId,
  defaultProjectMode,
  projects,
}: ResolveNewChatProjectParams): string {
  const validDrawer = isValidDraftProjectId(drawerFilterProjectId, projects)
    ? drawerFilterProjectId
    : '';

  if (source === 'drawer' && validDrawer) {
    return validDrawer;
  }

  if (defaultProjectMode === 'none') {
    return validDrawer;
  }

  if (isValidDraftProjectId(lastProjectId, projects)) {
    return lastProjectId;
  }
  if (isValidDraftProjectId(currentDraftProjectId, projects)) {
    return currentDraftProjectId;
  }
  return '';
}

export function getModelOption(id?: string | null): ModelOption | undefined {
  const key = id?.trim();
  if (!key) return undefined;
  return (MODEL_CATALOG as readonly ModelOption[]).find((m) => m.id === key);
}

export function getModelShortLabel(id?: string | null): string {
  const key = id?.trim() || DEFAULT_MODEL_ID;
  if (MODEL_SHORT_LABELS[key]) {
    return MODEL_SHORT_LABELS[key];
  }
  const found = getModelOption(key);
  if (found) return found.label;
  return key;
}

export function getModelDisplayLabel(id?: string | null): string {
  const key = id?.trim() || DEFAULT_MODEL_ID;
  const found = getModelOption(key);
  if (found) return found.label;
  return key;
}

export function isSameLocalDay(iso?: string | null): boolean {
  if (!iso) return false;
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return false;
  const d = new Date(ts);
  const now = new Date();
  return (
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate()
  );
}

export function getConversationTimeGroup(conv: {
  runState: string;
  updateTime?: string;
  createTime?: string;
}): 'running' | 'today' | 'earlier' {
  if (conv.runState === 'RUN_STATE_RUNNING' || conv.runState === 'RUN_STATE_CANCELLING') {
    return 'running';
  }
  if (isSameLocalDay(conv.updateTime || conv.createTime)) {
    return 'today';
  }
  return 'earlier';
}

export function getHostDisplayLabel(): string {
  if (typeof window !== 'undefined' && window.location?.host) {
    return window.location.host;
  }
  return '桌面 Antigravity';
}

/**
 * Pure frontend helpers: UA device naming, pairing hash parsing, formatting,
 * clipboard copying, and strict URL protocol validation.
 */

export function parsePairCodeFromHash(hash: string): string | null {
  if (!hash) return null;
  const trimmed = hash.startsWith('#') ? hash.slice(1) : hash;
  if (!trimmed) return null;
  const params = new URLSearchParams(trimmed);
  const code = params.get('c');
  if (code && code.trim().length > 0) {
    return code.trim();
  }
  return null;
}

export function inferDeviceName(ua: string = navigator.userAgent): string {
  const s = ua || '';

  const isIPhone = /iPhone/i.test(s);
  const isIPad = /iPad/i.test(s) || (/Macintosh/i.test(s) && /Mobile/i.test(s));
  const isAndroid = /Android/i.test(s);
  const isMac = /Macintosh/i.test(s) && !isIPad;
  const isWin = /Windows/i.test(s);

  let browser = 'Browser';
  if (/CriOS|Chrome/i.test(s) && !/Edg|EdgA|EdgiOS|OPR/i.test(s)) {
    browser = 'Chrome';
  } else if (/FxiOS|Firefox/i.test(s)) {
    browser = 'Firefox';
  } else if (/Edg|EdgA|EdgiOS/i.test(s)) {
    browser = 'Edge';
  } else if (/MicroMessenger/i.test(s)) {
    browser = 'WeChat';
  } else if (/Safari/i.test(s)) {
    browser = 'Safari';
  }

  if (isIPhone) return `iPhone ${browser}`;
  if (isIPad) return `iPad ${browser}`;
  if (isAndroid) return `Android ${browser}`;
  if (isMac) return `Mac ${browser}`;
  if (isWin) return `Windows ${browser}`;
  return `Mobile ${browser}`;
}

export function formatRelativeTime(iso?: string | null): string {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return '';

  const diffSec = Math.floor((Date.now() - ts) / 1000);
  if (diffSec < 0) return '刚刚';
  if (diffSec < 45) return '刚刚';

  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}分钟前`;

  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour}小时前`;

  const diffDay = Math.floor(diffHour / 24);
  if (diffDay < 7) return `${diffDay}天前`;

  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  const now = new Date();
  if (d.getFullYear() === now.getFullYear()) {
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function formatClockTime(iso?: string | null): string {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return '';
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(kb >= 100 ? 0 : 1)} KB`;
  const mb = kb / 1024;
  return `${mb.toFixed(mb >= 100 ? 0 : 2)} MB`;
}

export function formatCompactNumber(n?: number): string {
  if (typeof n !== 'number' || !Number.isFinite(n)) return '';
  if (n < 1000) return String(n);
  if (n < 100_000) return `${(n / 1000).toFixed(1)}k`;
  return `${Math.round(n / 1000)}k`;
}

export function shortId(id: string): string {
  return id.length > 8 ? id.slice(0, 8) : id;
}

export function firstLine(text?: string | null): string {
  if (!text) return '';
  const line = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  return line ?? '';
}

export function getConversationDisplayTitle(conv: {
  id: string;
  title?: string;
  summary?: string;
}): string {
  const t = conv.title?.trim();
  if (t) return t;
  const s = firstLine(conv.summary);
  if (s) return s;
  return `对话 #${shortId(conv.id)}`;
}

/**
 * Strictly validates URLs for links and images to prevent javascript:/data: XSS.
 */
export function sanitizeUrl(raw: string, allowDataImage = false): string | null {
  const trimmed = (raw || '').trim();
  if (!trimmed) return null;

  // Reject ASCII control chars or whitespace tricks before protocol
  // eslint-disable-next-line no-control-regex
  const cleaned = trimmed.replace(/[\u0000-\u001f\u007f]+/g, '');

  if (cleaned.startsWith('/') && !cleaned.startsWith('//')) {
    return cleaned;
  }
  if (cleaned.startsWith('#')) {
    return cleaned;
  }

  if (allowDataImage && /^data:image\/(png|jpeg|jpg|gif|webp|avif);base64,[a-z0-9+/=\s]+$/i.test(cleaned)) {
    return cleaned;
  }

  try {
    const parsed = new URL(cleaned, 'https://example.invalid');
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:' || parsed.protocol === 'mailto:') {
      // Only allow absolute http/https/mailto if the input actually specified a protocol
      if (/^(https?:|mailto:)/i.test(cleaned)) {
        return cleaned;
      }
    }
  } catch {
    return null;
  }

  return null;
}

export async function copyToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to legacy textarea copy
  }

  try {
    const el = document.createElement('textarea');
    el.value = text;
    el.setAttribute('readonly', 'true');
    el.style.position = 'fixed';
    el.style.opacity = '0';
    el.style.pointerEvents = 'none';
    document.body.appendChild(el);
    el.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(el);
    return ok;
  } catch {
    return false;
  }
}

export function safeJsonPretty(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

export function getRunStateLabel(
  state: string,
  options?: {
    waitingForSubagents?: boolean;
    activeSubagentCount?: number;
  },
): string {
  switch (state) {
    case 'RUN_STATE_RUNNING': {
      if (options?.waitingForSubagents) {
        const count = options.activeSubagentCount ?? 0;
        return count > 1 ? `等待子代理 (${count})` : '等待子代理';
      }
      return '运行中';
    }
    case 'RUN_STATE_CANCELLING':
      return '取消中';
    case 'RUN_STATE_IDLE':
      return '空闲';
    default:
      return '未知';
  }
}
