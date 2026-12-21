import {
  CSRF_HEADER_NAME,
  MOBILE_ROUTES,
  mobileRouteHelpers,
} from '../shared/protocol.js';
import type {
  ArtifactContent,
  ArtifactSummary,
  CancelTurnResponse,
  ConversationQueueState,
  ConversationSummary,
  CreateConversationRequest,
  EnqueueMessageRequest,
  GitStatusDiff,
  MobileApiResponse,
  MobileSettingsResponse,
  MobileUpdateSettingsRequest,
  PairExchangeRequest,
  PairExchangeResponse,
  ProjectSummary,
  QueuedMessage,
  SendMessageRequest,
  SendMessageResponse,
  SessionMeResponse,
  TranscriptPageResponse,
  UpdateQueueControlRequest,
  UpdateQueuedMessageRequest,
  UploadedImageInfo,
} from '../shared/types.js';

export class ApiError extends Error {
  readonly status: number;
  readonly code?: string;

  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

export interface ListConversationsResponse {
  conversations: ConversationSummary[];
  nextPageToken?: string;
}

/**
 * Memory-only CSRF token holder.
 * SECURITY: NEVER persist csrfToken to localStorage or sessionStorage.
 */
let memoryCsrfToken: string | null = null;
let unauthorizedHandler: ((reason?: string) => void) | null = null;

export function setCsrfToken(token: string | null): void {
  memoryCsrfToken = token;
}

export function getCsrfToken(): string | null {
  return memoryCsrfToken;
}

export function setUnauthorizedHandler(handler: ((reason?: string) => void) | null): void {
  unauthorizedHandler = handler;
}

async function requestJson<T>(
  url: string,
  options: {
    method?: 'GET' | 'POST' | 'PATCH' | 'DELETE';
    body?: unknown;
    requireCsrf?: boolean;
    notifyOn401?: boolean;
    signal?: AbortSignal;
  } = {},
): Promise<T> {
  const {
    method = 'GET',
    body,
    requireCsrf = method !== 'GET',
    notifyOn401 = true,
    signal,
  } = options;

  const headers: Record<string, string> = {
    Accept: 'application/json',
  };

  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }

  if (requireCsrf && memoryCsrfToken) {
    headers[CSRF_HEADER_NAME] = memoryCsrfToken;
  }

  let res: Response;
  try {
    res = await fetch(url, {
      method,
      headers,
      credentials: 'same-origin',
      cache: 'no-store',
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal,
    });
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      throw err;
    }
    throw new ApiError('无法连接到桌面端桥接服务，请检查 Tailscale 或网络状态', 0, 'NETWORK_ERROR');
  }

  let payload: MobileApiResponse<T> | null = null;
  try {
    payload = (await res.json()) as MobileApiResponse<T>;
  } catch {
    payload = null;
  }

  if (!res.ok || !payload || !payload.ok) {
    const code = payload && !payload.ok ? payload.code : undefined;
    const rawMessage =
      payload && !payload.ok && payload.error
        ? payload.error
        : `请求失败 (${res.status})`;

    if (res.status === 401 && notifyOn401 && unauthorizedHandler) {
      unauthorizedHandler(code);
    }

    throw new ApiError(rawMessage, res.status, code);
  }

  return payload.data;
}

export type SessionCheckErrorClassification =
  | {
      kind: 'unpaired';
      noticeKind: 'revoked' | 'expired';
      message: string;
    }
  | {
      kind: 'unreachable';
      status: number;
      code: string;
      message: string;
    };

/**
 * Distinguishes genuine auth failures (401 / UNAUTHORIZED / REVOKED) from
 * transport or upstream bridge unavailability (5xx / 502 UPSTREAM_UNREACHABLE /
 * network errors) so Mobile PWA never falsely tells users they are unpaired
 * when the desktop bridge is simply stopped or unreachable.
 */
export function classifySessionCheckError(err: unknown): SessionCheckErrorClassification {
  if (err instanceof ApiError) {
    if (err.code === 'REVOKED') {
      return {
        kind: 'unpaired',
        noticeKind: 'revoked',
        message: '该设备已在桌面端被撤销访问权限。',
      };
    }
    if (err.status === 401 || err.code === 'UNAUTHORIZED') {
      return {
        kind: 'unpaired',
        noticeKind: 'expired',
        message: '会话已过期或未配对，请在桌面端打开 Mobile Connect 重新扫码。',
      };
    }
    if (
      err.status >= 500 ||
      err.status === 0 ||
      err.code === 'UPSTREAM_UNREACHABLE' ||
      err.code === 'NETWORK_ERROR' ||
      err.code === 'NOT_READY'
    ) {
      return {
        kind: 'unreachable',
        status: err.status,
        code: err.code ?? (err.status >= 500 ? `HTTP_${err.status}` : 'NETWORK_ERROR'),
        message: err.message,
      };
    }
    return {
      kind: 'unreachable',
      status: err.status,
      code: err.code ?? `HTTP_${err.status}`,
      message: err.message,
    };
  }

  return {
    kind: 'unreachable',
    status: 0,
    code: 'NETWORK_ERROR',
    message: err instanceof Error ? err.message : '无法连接到桌面 Antigravity 服务',
  };
}

export function getFriendlyErrorMessage(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.status === 429 || err.code === 'RATE_LIMITED') {
      return '尝试过于频繁，请稍等一分钟后再试，或在桌面端重新生成二维码。';
    }
    if (err.code === 'PAIR_EXPIRED') {
      return '二维码已过期或已被使用，请在桌面端点击「重新生成二维码」后再次扫码。';
    }
    if (err.code === 'PAIR_BURNED') {
      return '由于多次校验失败，该二维码已自动作废，请在桌面端点击「重新生成二维码」。';
    }
    if (err.code === 'INVALID_PAIR_CODE') {
      return '配对码无效，请在桌面端确认最新二维码后重新扫码。';
    }
    if (err.status === 413 || err.code === 'PAYLOAD_TOO_LARGE') {
      return '图片超过 10MB 上限，请选择较小的图片。';
    }
    if (err.status === 415 || err.code === 'UNSUPPORTED_MEDIA_TYPE') {
      return '仅支持 PNG / JPG / WebP / GIF 图片。';
    }
    if (err.code === 'QUEUE_FULL') {
      return '待发送队列已满（最多 20 条），请先处理或删除部分排队消息。';
    }
    if (err.code === 'ITEM_IN_FLIGHT') {
      return '该排队消息正在发送中，请稍候再操作。';
    }
    if (err.status === 403 && err.code === 'READ_ONLY') {
      return '桌面端当前开启了只读监控模式，请先关闭只读后再操作。';
    }
    if (
      err.status === 403 &&
      (err.code === 'INVALID_CSRF' ||
        err.code === 'CSRF_INVALID' ||
        err.code === 'CSRF_MISSING')
    ) {
      return '安全校验已失效，请刷新页面后重试。';
    }
    if (err.status === 401) {
      return '设备登录状态已失效或已被桌面端撤销，请重新扫码配对。';
    }
    return err.message;
  }
  if (err instanceof Error) {
    return err.message;
  }
  return '操作失败，请稍后重试。';
}

export async function pairExchange(req: PairExchangeRequest): Promise<PairExchangeResponse> {
  const data = await requestJson<PairExchangeResponse>(MOBILE_ROUTES.PAIR_EXCHANGE, {
    method: 'POST',
    body: req,
    requireCsrf: false,
    notifyOn401: false,
  });
  setCsrfToken(data.csrfToken);
  return data;
}

export async function getSessionMe(): Promise<SessionMeResponse> {
  const data = await requestJson<SessionMeResponse>(MOBILE_ROUTES.SESSION_ME, {
    method: 'GET',
    requireCsrf: false,
    notifyOn401: false,
  });
  setCsrfToken(data.csrfToken);
  return data;
}

export async function logoutSession(): Promise<void> {
  try {
    await requestJson<unknown>(MOBILE_ROUTES.SESSION_LOGOUT, {
      method: 'POST',
      body: {},
      requireCsrf: true,
      notifyOn401: false,
    });
  } finally {
    setCsrfToken(null);
  }
}

export async function updateSettings(
  req: MobileUpdateSettingsRequest,
): Promise<MobileSettingsResponse> {
  return requestJson<MobileSettingsResponse>(MOBILE_ROUTES.SETTINGS, {
    method: 'PATCH',
    body: req,
    requireCsrf: true,
  });
}

export async function listProjects(): Promise<ProjectSummary[]> {
  const data = await requestJson<ProjectSummary[] | { projects: ProjectSummary[] }>(
    MOBILE_ROUTES.PROJECTS,
  );
  if (Array.isArray(data)) return data;
  if (data && Array.isArray(data.projects)) return data.projects;
  return [];
}

export async function listConversations(params?: {
  projectId?: string;
  pageSize?: number;
  pageToken?: string;
  signal?: AbortSignal;
}): Promise<ListConversationsResponse> {
  const qs = new URLSearchParams();
  if (params?.projectId) qs.set('projectId', params.projectId);
  if (params?.pageSize) qs.set('pageSize', String(params.pageSize));
  if (params?.pageToken) qs.set('pageToken', params.pageToken);
  const query = qs.toString();
  const url = query ? `${MOBILE_ROUTES.CONVERSATIONS}?${query}` : MOBILE_ROUTES.CONVERSATIONS;

  const data = await requestJson<ListConversationsResponse | ConversationSummary[]>(url, {
    signal: params?.signal,
  });
  if (Array.isArray(data)) {
    return { conversations: data };
  }
  return {
    conversations: Array.isArray(data?.conversations) ? data.conversations : [],
    nextPageToken: data?.nextPageToken,
  };
}

export async function getConversation(conversationId: string): Promise<ConversationSummary> {
  const data = await requestJson<ConversationSummary | { conversation: ConversationSummary }>(
    mobileRouteHelpers.conversationDetail(conversationId),
  );
  if ('conversation' in data && data.conversation) {
    return data.conversation;
  }
  return data as ConversationSummary;
}

export async function createConversation(
  req: CreateConversationRequest,
): Promise<ConversationSummary> {
  const data = await requestJson<ConversationSummary | { conversation: ConversationSummary }>(
    MOBILE_ROUTES.CONVERSATIONS,
    {
      method: 'POST',
      body: req,
      requireCsrf: true,
    },
  );
  if ('conversation' in data && data.conversation) {
    return data.conversation;
  }
  return data as ConversationSummary;
}

export async function getTranscript(
  conversationId: string,
  params?: {
    afterStepIndex?: number;
    beforeStepIndex?: number;
    limit?: number;
  },
): Promise<TranscriptPageResponse> {
  const qs = new URLSearchParams();
  if (params?.afterStepIndex !== undefined) {
    qs.set('afterStepIndex', String(params.afterStepIndex));
  }
  if (params?.beforeStepIndex !== undefined) {
    qs.set('beforeStepIndex', String(params.beforeStepIndex));
  }
  if (params?.limit !== undefined) {
    qs.set('limit', String(params.limit));
  }
  const query = qs.toString();
  const base = mobileRouteHelpers.conversationTranscript(conversationId);
  const url = query ? `${base}?${query}` : base;

  return requestJson<TranscriptPageResponse>(url);
}

function sanitizeUploadFileName(raw?: string): string | null {
  if (!raw) return null;
  // eslint-disable-next-line no-control-regex
  const cleaned = raw.replace(/[\u0000-\u001f\u007f/\\]+/g, '_').trim();
  if (!cleaned) return null;
  return cleaned.slice(0, 120);
}

export async function uploadConversationImage(
  conversationId: string,
  blob: Blob,
  opts?: { mimeType?: string; fileName?: string; signal?: AbortSignal },
): Promise<UploadedImageInfo> {
  const url = mobileRouteHelpers.conversationUploads(conversationId);
  const headers: Record<string, string> = {
    Accept: 'application/json',
    'Content-Type': opts?.mimeType || blob.type || 'application/octet-stream',
  };

  if (memoryCsrfToken) {
    headers[CSRF_HEADER_NAME] = memoryCsrfToken;
  }

  const sanitizedName = sanitizeUploadFileName(opts?.fileName);
  if (sanitizedName) {
    headers['X-File-Name'] = encodeURIComponent(sanitizedName);
  }

  let res: Response;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers,
      credentials: 'same-origin',
      cache: 'no-store',
      body: blob,
      signal: opts?.signal,
    });
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      throw err;
    }
    throw new ApiError('无法连接到桌面端桥接服务，请检查 Tailscale 或网络状态', 0, 'NETWORK_ERROR');
  }

  let payload: MobileApiResponse<UploadedImageInfo> | null = null;
  try {
    payload = (await res.json()) as MobileApiResponse<UploadedImageInfo>;
  } catch {
    payload = null;
  }

  if (!res.ok || !payload || !payload.ok) {
    const code = payload && !payload.ok ? payload.code : undefined;
    const rawMessage =
      payload && !payload.ok && payload.error
        ? payload.error
        : `上传图片失败 (${res.status})`;

    if (res.status === 401 && unauthorizedHandler) {
      unauthorizedHandler(code);
    }

    throw new ApiError(rawMessage, res.status, code);
  }

  return payload.data;
}

export async function sendMessage(
  conversationId: string,
  content: string,
  opts?: { attachments?: string[] },
): Promise<SendMessageResponse> {
  const body: SendMessageRequest = { content };
  if (opts?.attachments && opts.attachments.length > 0) {
    body.attachments = opts.attachments;
  }
  return requestJson<SendMessageResponse>(
    mobileRouteHelpers.conversationMessages(conversationId),
    {
      method: 'POST',
      body,
      requireCsrf: true,
    },
  );
}

export async function getConversationQueue(
  conversationId: string,
): Promise<ConversationQueueState> {
  return requestJson<ConversationQueueState>(
    mobileRouteHelpers.conversationQueue(conversationId),
  );
}

export async function enqueueMessage(
  conversationId: string,
  content: string,
  opts?: { attachments?: string[] },
): Promise<{ item: QueuedMessage; state: ConversationQueueState }> {
  const body: EnqueueMessageRequest = { content };
  if (opts?.attachments && opts.attachments.length > 0) {
    body.attachments = opts.attachments;
  }
  return requestJson<{ item: QueuedMessage; state: ConversationQueueState }>(
    mobileRouteHelpers.conversationQueue(conversationId),
    {
      method: 'POST',
      body,
      requireCsrf: true,
    },
  );
}

export async function updateQueuedMessage(
  conversationId: string,
  itemId: string,
  content: string,
  opts?: { attachments?: string[] },
): Promise<ConversationQueueState> {
  const body: UpdateQueuedMessageRequest = { content };
  if (opts?.attachments !== undefined) {
    body.attachments = opts.attachments;
  }
  return requestJson<ConversationQueueState>(
    mobileRouteHelpers.conversationQueueItem(conversationId, itemId),
    {
      method: 'PATCH',
      body,
      requireCsrf: true,
    },
  );
}

export async function deleteQueuedMessage(
  conversationId: string,
  itemId: string,
): Promise<ConversationQueueState> {
  return requestJson<ConversationQueueState>(
    mobileRouteHelpers.conversationQueueItem(conversationId, itemId),
    {
      method: 'DELETE',
      requireCsrf: true,
    },
  );
}

export async function sendQueuedMessageNow(
  conversationId: string,
  itemId: string,
): Promise<{ delivered: SendMessageResponse; state: ConversationQueueState }> {
  return requestJson<{ delivered: SendMessageResponse; state: ConversationQueueState }>(
    mobileRouteHelpers.conversationQueueSendNow(conversationId, itemId),
    {
      method: 'POST',
      body: {},
      requireCsrf: true,
    },
  );
}

export async function updateQueueControl(
  conversationId: string,
  req: UpdateQueueControlRequest,
): Promise<ConversationQueueState> {
  return requestJson<ConversationQueueState>(
    mobileRouteHelpers.conversationQueue(conversationId),
    {
      method: 'PATCH',
      body: req,
      requireCsrf: true,
    },
  );
}

export async function cancelConversationTurn(
  conversationId: string,
): Promise<CancelTurnResponse> {
  return requestJson<CancelTurnResponse>(
    mobileRouteHelpers.conversationCancel(conversationId),
    {
      method: 'POST',
      body: {},
      requireCsrf: true,
    },
  );
}

export async function listArtifacts(conversationId: string): Promise<ArtifactSummary[]> {
  const data = await requestJson<ArtifactSummary[] | { artifacts: ArtifactSummary[] }>(
    mobileRouteHelpers.conversationArtifacts(conversationId),
  );
  if (Array.isArray(data)) return data;
  if (data && Array.isArray(data.artifacts)) return data.artifacts;
  return [];
}

export async function readArtifactContent(
  conversationId: string,
  relativePath: string,
): Promise<ArtifactContent> {
  return requestJson<ArtifactContent>(
    mobileRouteHelpers.conversationArtifactContent(conversationId, relativePath),
  );
}

export async function getProjectGitDiff(projectId: string): Promise<GitStatusDiff> {
  return requestJson<GitStatusDiff>(mobileRouteHelpers.projectGitDiff(projectId));
}
