/**
 * Frozen protocol constants, routes, headers, close codes, and security defaults.
 *
 * Stage 2 workers MUST treat this file as read-only unless coordinated via @coordinator.
 */

export const PLUGIN_NAME = 'agy-mobile-bridge';
export const PLUGIN_DISPLAY_NAME = 'Mobile Connect';
export const PLUGIN_GITHUB_REPO = 'teleJa/agy-mobile-bridge';
export const PLUGIN_GITHUB_URL = 'https://github.com/teleJa/agy-mobile-bridge';
export const SIDECAR_ID = 'agy-mobile-bridge/bridge';
export const MCP_SERVER_KEY = 'mobile';
export const MCP_SERVER_FULL_NAME = `${PLUGIN_NAME}_${MCP_SERVER_KEY}`;

export const MCP_APP_RESOURCE_URI = 'ui://agy-mobile-bridge/panel.html';
export const MCP_APP_MIME_TYPE = 'text/html;profile=mcp-app';

/** Tool names exposed on the MCP server. */
export const MCP_TOOLS = {
  OPEN_PANEL: 'open_mobile_connect',
  GET_STATUS: 'mobile_connect_get_status',
  START_BRIDGE: 'mobile_connect_start',
  STOP_BRIDGE: 'mobile_connect_stop',
  REGENERATE_QR: 'mobile_connect_regenerate_qr',
  SET_READ_ONLY: 'mobile_connect_set_read_only',
  SET_AUTO_START: 'mobile_connect_set_auto_start',
  SET_DEFAULT_MODEL: 'mobile_connect_set_default_model',
  REVOKE_DEVICE: 'mobile_connect_revoke_device',
  SET_UPDATE_SETTINGS: 'mobile_bridge_set_update_settings',
  CHECK_PLUGIN_UPDATE: 'mobile_bridge_check_plugin_update',
  INSTALL_PLUGIN_UPDATE: 'mobile_bridge_install_plugin_update',
} as const;

// ---------------------------------------------------------------------------
// Default settings & built-in model catalog
// ---------------------------------------------------------------------------

export const DEFAULT_MODEL_ID = 'pro';
export const DEFAULT_PROJECT_MODE = 'remember_last' as const;

export const MODEL_CATALOG = [
  { id: 'pro', label: 'Pro', badge: '强推理', description: '深度推理与复杂编码，架构排障首选', group: 'tier' },
  { id: 'flash', label: 'Flash', badge: '均衡快速', description: '速度与质量兼顾，适合日常开发协作', group: 'tier' },
  { id: 'flash_lite', label: 'Flash Lite', badge: '极速轻量', description: '极速低延迟响应，适合快速问答微调', group: 'tier' },
  { id: 'claude-sonnet-5-5-high', label: 'Claude Sonnet 5.5 (High)', description: '高质量工程代码实现与精细重构', group: 'specific' },
  { id: 'claude-opus-5-5-high', label: 'Claude Opus 5.5 (High)', description: '旗舰深度推理，适合高难度系统设计', group: 'specific' },
  { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)', description: '超长上下文高速推理，适合跨仓库分析', group: 'specific' },
  { id: 'gemini-4-neon-xhigh', label: 'Gemini 4 Neon (XHigh)', description: '极限推理深度，适合复杂多步系统任务', group: 'specific' },
] as const;

// ---------------------------------------------------------------------------
// Persistent files under `${PLUGIN_DATA}` (all written with mode 0600)
// ---------------------------------------------------------------------------

export const DATA_FILES = {
  CONTROL_INFO: 'bridge-control.json',
  DEVICES: 'devices.json',
  SETTINGS: 'settings.json',
  AUDIT_LOG: 'audit.jsonl',
  UPDATES_DIR: 'updates',
  PLUGIN_UPDATE_STATE: 'plugin-update-state.json',
} as const;

// ---------------------------------------------------------------------------
// Control API (loopback 127.0.0.1 only, between MCP Server & Bridge Sidecar)
// ---------------------------------------------------------------------------

export const CONTROL_AUTH_HEADER = 'x-agy-bridge-control-token';

export const CONTROL_ROUTES = {
  HEALTH: '/control/health',
  STATUS: '/control/status',
  START: '/control/start',
  STOP: '/control/stop',
  REGENERATE_QR: '/control/qr/regenerate',
  SET_READ_ONLY: '/control/settings/read-only',
  SET_AUTO_START: '/control/settings/auto-start',
  SET_DEFAULT_MODEL: '/control/settings/default-model',
  REVOKE_DEVICE: '/control/devices/revoke',
  DEVICES: '/control/devices',
  UPDATE_SETTINGS: '/control/update-settings',
  UPDATE_CHECK: '/control/update-check',
  UPDATE_INSTALL: '/control/update-install',
} as const;

// ---------------------------------------------------------------------------
// Mobile HTTP API routes (served behind Tailscale Serve or loopback test mode)
// ---------------------------------------------------------------------------

export const MOBILE_ROUTES = {
  HEALTH: '/health',
  PAIR_PAGE: '/pair',
  PAIR_EXCHANGE: '/api/pair/exchange',
  SESSION_ME: '/api/session/me',
  SESSION_LOGOUT: '/api/session/logout',
  SETTINGS: '/api/settings',
  PROJECTS: '/api/projects',
  CONVERSATIONS: '/api/conversations',
  CONVERSATION_DETAIL: '/api/conversations/:id',
  CONVERSATION_TRANSCRIPT: '/api/conversations/:id/transcript',
  CONVERSATION_MESSAGES: '/api/conversations/:id/messages',
  CONVERSATION_CANCEL: '/api/conversations/:id/cancel',
  CONVERSATION_QUEUE: '/api/conversations/:id/queue',
  CONVERSATION_QUEUE_ITEM: '/api/conversations/:id/queue/:itemId',
  CONVERSATION_QUEUE_SEND_NOW: '/api/conversations/:id/queue/:itemId/send-now',
  CONVERSATION_ARTIFACTS: '/api/conversations/:id/artifacts',
  CONVERSATION_ARTIFACT_CONTENT: '/api/conversations/:id/artifacts/content',
  CONVERSATION_MEDIA: '/api/conversations/:id/media',
  CONVERSATION_UPLOADS: '/api/conversations/:id/uploads',
  PROJECT_GIT_DIFF: '/api/projects/:id/git-diff',
  APP_UPDATE_LATEST: '/api/app-update/latest',
  APP_UPDATE_APK: '/api/app-update/apk',
} as const;

export const mobileRouteHelpers = {
  conversationDetail: (id: string): string =>
    `/api/conversations/${encodeURIComponent(id)}`,
  conversationTranscript: (id: string): string =>
    `/api/conversations/${encodeURIComponent(id)}/transcript`,
  conversationMessages: (id: string): string =>
    `/api/conversations/${encodeURIComponent(id)}/messages`,
  conversationCancel: (id: string): string =>
    `/api/conversations/${encodeURIComponent(id)}/cancel`,
  conversationQueue: (id: string): string =>
    `/api/conversations/${encodeURIComponent(id)}/queue`,
  conversationQueueItem: (id: string, itemId: string): string =>
    `/api/conversations/${encodeURIComponent(id)}/queue/${encodeURIComponent(itemId)}`,
  conversationQueueSendNow: (id: string, itemId: string): string =>
    `/api/conversations/${encodeURIComponent(id)}/queue/${encodeURIComponent(itemId)}/send-now`,
  conversationArtifacts: (id: string): string =>
    `/api/conversations/${encodeURIComponent(id)}/artifacts`,
  conversationArtifactContent: (id: string, relativePath: string): string =>
    `/api/conversations/${encodeURIComponent(id)}/artifacts/content?path=${encodeURIComponent(relativePath)}`,
  conversationMedia: (id: string, src: string): string =>
    `/api/conversations/${encodeURIComponent(id)}/media?src=${encodeURIComponent(src)}`,
  conversationUploads: (id: string): string =>
    `/api/conversations/${encodeURIComponent(id)}/uploads`,
  projectGitDiff: (projectId: string): string =>
    `/api/projects/${encodeURIComponent(projectId)}/git-diff`,
} as const;

// ---------------------------------------------------------------------------
// WebSocket protocol
// ---------------------------------------------------------------------------

export const WS_PATH = '/ws';

export const WS_CLOSE_CODES = {
  UNAUTHORIZED: 4001,
  REVOKED: 4002,
  BRIDGE_STOPPING: 4003,
  POLICY_VIOLATION: 4008,
  MESSAGE_TOO_BIG: 4009,
  TOO_MANY_CONNECTIONS: 4013,
} as const;

export const WS_HEARTBEAT_INTERVAL_MS = 30_000;
export const WS_MAX_PAYLOAD_BYTES = 256 * 1024;
export const WS_MAX_CONNECTIONS = 16;

// ---------------------------------------------------------------------------
// Security, pairing & transport constants
// ---------------------------------------------------------------------------

export const SESSION_COOKIE_NAME = 'agy_mobile_session';
export const CSRF_HEADER_NAME = 'x-csrf-token';

export const SECURITY = {
  PAIR_CODE_BYTES: 32,
  PAIR_CODE_TTL_SECONDS: 180,
  PAIR_MAX_FAILED_ATTEMPTS: 5,
  PAIR_RATE_LIMIT_WINDOW_MS: 60_000,
  PAIR_RATE_LIMIT_MAX_PER_IP: 5,
  SESSION_TOKEN_BYTES: 32,
  CSRF_TOKEN_BYTES: 24,
  SESSION_IDLE_TTL_MS: 30 * 24 * 60 * 60 * 1000,
  SESSION_MAX_TTL_MS: 90 * 24 * 60 * 60 * 1000,
  SESSION_SLIDING_RENEW_THRESHOLD_MS: 60 * 60 * 1000,
  WS_TOUCH_THROTTLE_MS: 5 * 60 * 1000,
  MAX_HTTP_BODY_BYTES: 256 * 1024,
  MAX_DIFF_BYTES: 256 * 1024,
  MAX_ARTIFACT_BYTES: 2 * 1024 * 1024,
  MAX_MEDIA_BYTES: 20 * 1024 * 1024,
  MAX_UPLOAD_IMAGE_BYTES: 10 * 1024 * 1024,
  MAX_ATTACHMENTS_PER_MESSAGE: 4,
  MAX_QUEUED_MESSAGES_PER_CONVERSATION: 20,
  AUDIT_MAX_BYTES: 5 * 1024 * 1024,
} as const;

export const MAX_UPLOAD_IMAGE_BYTES = SECURITY.MAX_UPLOAD_IMAGE_BYTES;
export const MAX_ATTACHMENTS_PER_MESSAGE = SECURITY.MAX_ATTACHMENTS_PER_MESSAGE;
export const UPLOAD_IMAGE_FILENAME_RE = /^mobile_\d+_[a-f0-9]{8,16}\.(png|jpg|webp|gif)$/;

export const DEFAULT_TAILSCALE_HTTPS_PORT = 8443;

export const TAILSCALE_HTTPS_FALLBACK_PORTS = [
  8443, 8444, 8445, 8446, 8447, 8448, 8449, 8450, 10000, 18443,
] as const;

/** Internal environment variable unlocking `loopback` transport strictly for automated local tests. */
export const ENV_ALLOW_LOOPBACK = 'AGY_MOBILE_ALLOW_LOOPBACK';

/** Title passed to `agentapi send-message --title=...` so Mobile Connect messages are identifiable in transcript.jsonl. */
export const MOBILE_MESSAGE_TITLE = 'Mobile Connect';
