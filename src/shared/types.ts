/**
 * Frozen shared domain, Control IPC, Mobile HTTP, and WebSocket contracts.
 *
 * Stage 2 workers (bridge backend, MCP server + desktop UI, mobile PWA) MUST
 * treat this file as read-only unless coordinated via @coordinator.
 */

// ---------------------------------------------------------------------------
// Backend capabilities & transport
// ---------------------------------------------------------------------------

export interface BackendCapabilities {
  listProjects: boolean;
  listConversations: boolean;
  readTranscript: boolean;
  liveStreaming: 'step' | 'token' | 'none';
  createConversation: boolean;
  sendMessage: boolean;
  cancelTurn: boolean;
  selectModelOnCreate: boolean;
  switchModelMidThread: boolean;
  readArtifacts: boolean;
  readGitDiff: boolean;
  toolApprovals: boolean;
  interactiveQuestions: boolean;
  uploadImage: boolean;
}

export type BridgeState = 'stopped' | 'starting' | 'running' | 'stopping' | 'error';

export type TransportMode = 'tailscale' | 'loopback';

export type DefaultProjectMode = 'remember_last' | 'none';

export type UpdateChannel = 'stable' | 'beta';

export type PluginUpdateState =
  | 'idle'
  | 'checking'
  | 'current'
  | 'available'
  | 'installing'
  | 'installed'
  | 'rate_limited'
  | 'error';

export interface PluginUpdateStatus {
  channel: UpdateChannel;
  autoCheck: boolean;
  autoInstall: boolean;
  state: PluginUpdateState;
  currentVersion: string;
  latestVersion?: string;
  releaseUrl?: string;
  releaseNotes?: string;
  prerelease?: boolean;
  canInstall: boolean;
  checkedAt?: string;
  installedVersion?: string;
  installedAt?: string;
  lastError?: string | null;
}

export interface ModelOption {
  id: string;
  label: string;
  badge?: string;
  description: string;
  group: 'tier' | 'specific';
}

export interface TransportInfo {
  mode: TransportMode;
  /** External origin reachable by mobile (e.g. "https://host.tailxxxx.ts.net:8443"). */
  origin: string;
  /** WebSocket endpoint URL (e.g. "wss://host.tailxxxx.ts.net:8443/ws"). */
  wsUrl: string;
  /** Allowed Host header value (hostname or hostname:port). */
  host: string;
  /** Loopback port the bridge HTTP/WS server listens on (127.0.0.1:<localPort>). */
  localPort: number;
  /** Tailscale Serve HTTPS port when mode === "tailscale" (default 8443). */
  httpsPort?: number;
  isHttps: boolean;
  tailscaleNode?: string;
  tailscaleIp?: string;
}

// ---------------------------------------------------------------------------
// QR pairing & device sessions
// ---------------------------------------------------------------------------

export interface PairingQrInfo {
  /** Full pairing URL containing `#c=<code_base64url>`. Never log this field. */
  pairUrl: string;
  /** Self-contained inline SVG string rendered with `uqr` (safe under strict MCP App CSP). */
  qrSvg: string;
  createdAt: string;
  expiresAt: string;
  ttlSeconds: number;
  burned: boolean;
  failedAttempts: number;
}

export interface DeviceRecord {
  deviceId: string;
  name: string;
  userAgent: string;
  transport: TransportMode;
  pairedAt: string;
  lastSeenAt: string;
  lastIp: string;
  expiresAt: string;
  connected: boolean;
  /** Optional Tailscale identity (`tailscale-user-login`) when paired over Tailscale Serve. */
  tailscaleUser?: string;
}

export interface BridgeStatus {
  state: BridgeState;
  version: string;
  pid: number;
  startedAt: string | null;
  readOnly: boolean;
  autoStart: boolean;
  defaultModel: string;
  defaultProjectMode: DefaultProjectMode;
  transport: TransportInfo | null;
  pairing: PairingQrInfo | null;
  devices: DeviceRecord[];
  activeWsCount: number;
  backend: {
    id: string;
    name: string;
    lsAddress: string | null;
    capabilities: BackendCapabilities;
  };
  tailscaleAvailable: boolean;
  tailscaleDnsName: string | null;
  tailscaleError: string | null;
  loopbackAllowed: boolean;
  lastError: string | null;
  pluginUpdate: PluginUpdateStatus;
}

// ---------------------------------------------------------------------------
// Projects, conversations, transcripts, artifacts, git diffs
// ---------------------------------------------------------------------------

export interface ProjectFolder {
  uri: string;
  path: string;
  isGit: boolean;
  defaultBranch?: string;
}

export interface ProjectSummary {
  id: string;
  name: string;
  folders: ProjectFolder[];
  isSidecarProject?: boolean;
}

export type ConversationRunState =
  | 'RUN_STATE_IDLE'
  | 'RUN_STATE_RUNNING'
  | 'RUN_STATE_CANCELLING'
  | 'RUN_STATE_UNKNOWN';

export interface ConversationSummary {
  id: string;
  projectId: string;
  projectName?: string;
  title: string;
  summary: string;
  runState: ConversationRunState;
  /** Number of active (running/cancelling) descendant subagent conversations when known. */
  activeSubagentCount?: number;
  /** True when the main conversation itself is idle while waiting on active subagents. */
  waitingForSubagents?: boolean;
  createTime: string;
  updateTime: string;
  archived: boolean;
  pinned: boolean;
  starred: boolean;
  tags: string[];
  parentConversationId?: string;
}

export type TranscriptEntryType =
  | 'USER_INPUT'
  | 'PLANNER_RESPONSE'
  | 'GENERIC'
  | 'SYSTEM_MESSAGE'
  | 'ERROR_MESSAGE'
  | 'UNKNOWN';

export type TranscriptSource =
  | 'USER_EXPLICIT'
  | 'MODEL'
  | 'SYSTEM'
  | 'UNKNOWN';

export type TranscriptRole = 'user' | 'assistant' | 'tool' | 'system' | 'error';

export interface TranscriptToolCall {
  name: string;
  args?: Record<string, unknown>;
  rawArgs?: Record<string, string>;
}

export interface TranscriptTokenUsage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  thinkingTokens?: number;
}

export interface TranscriptImage {
  src: string;
  alt?: string;
}

export interface TranscriptEntry {
  stepIndex: number;
  type: TranscriptEntryType;
  source: TranscriptSource;
  role: TranscriptRole;
  status: string;
  createdAt: string;
  /** Display-ready content (unwraps `<USER_REQUEST>` and Mobile Connect `agentapi` envelopes). */
  content: string;
  /** Raw unmodified content when distinct from `content`. */
  rawContent?: string;
  /** True when the entry originated from Mobile Connect (`agentapi send-message`). */
  viaMobile?: boolean;
  /** Local image attachments extracted from `<ADDITIONAL_METADATA>` (e.g. user-uploaded photos). */
  images?: TranscriptImage[];
  thinking?: string;
  model?: string;
  toolCalls?: TranscriptToolCall[];
  error?: string;
  usage?: TranscriptTokenUsage;
  truncatedFields?: string[];
}

export interface TranscriptPageResponse {
  conversationId: string;
  entries: TranscriptEntry[];
  runState: ConversationRunState;
  activeSubagentCount?: number;
  waitingForSubagents?: boolean;
  totalCount: number;
  hasMore: boolean;
  /** Pass as `beforeStepIndex` to load older entries, or `afterStepIndex` for incremental sync. */
  nextCursor?: number;
}

export interface ArtifactSummary {
  name: string;
  relativePath: string;
  sizeBytes: number;
  updatedAt: string;
  mimeType: string;
  isMarkdown: boolean;
  isImage: boolean;
}

export interface ArtifactContent {
  artifact: ArtifactSummary;
  content: string;
  encoding: 'utf8' | 'base64';
}

export interface GitChangedFile {
  path: string;
  status: string;
  staged: boolean;
  unstaged: boolean;
  untracked: boolean;
}

export interface GitFolderDiff {
  folderPath: string;
  branch: string;
  headCommit: string;
  clean: boolean;
  files: GitChangedFile[];
  diff: string;
  truncated: boolean;
}

export interface GitStatusDiff {
  projectId: string;
  projectName: string;
  generatedAt: string;
  folders: GitFolderDiff[];
}

// ---------------------------------------------------------------------------
// Control API (MCP Server <-> Bridge Sidecar loopback IPC)
// ---------------------------------------------------------------------------

/** Persisted at `${PLUGIN_DATA}/bridge-control.json` (mode 0600) by the sidecar. */
export interface ControlBridgeInfo {
  pid: number;
  port: number;
  token: string;
  startedAt: string;
  version: string;
}

export interface ControlStartRequest {
  mode?: TransportMode;
  httpsPort?: number;
  readOnly?: boolean;
}

export interface ControlStopRequest {
  revokeAll?: boolean;
}

export interface ControlSetReadOnlyRequest {
  readOnly: boolean;
}

export interface ControlSetAutoStartRequest {
  autoStart: boolean;
}

export interface ControlSetDefaultModelRequest {
  defaultModel?: string;
  defaultProjectMode?: DefaultProjectMode;
}

export interface ControlRevokeDeviceRequest {
  deviceId?: string;
  all?: boolean;
}

export interface ControlSetUpdateSettingsRequest {
  updateChannel?: UpdateChannel;
  autoCheckUpdates?: boolean;
  autoInstallUpdates?: boolean;
}

export type ControlApiRequest =
  | { action: 'status' }
  | { action: 'start'; params?: ControlStartRequest }
  | { action: 'stop'; params?: ControlStopRequest }
  | { action: 'regenerate_qr' }
  | { action: 'set_read_only'; params: ControlSetReadOnlyRequest }
  | { action: 'set_auto_start'; params: ControlSetAutoStartRequest }
  | { action: 'set_default_model'; params: ControlSetDefaultModelRequest }
  | { action: 'revoke_device'; params: ControlRevokeDeviceRequest }
  | { action: 'set_update_settings'; params: ControlSetUpdateSettingsRequest }
  | { action: 'update_check' }
  | { action: 'update_install' };

export type ControlApiResponse<T = BridgeStatus> =
  | { ok: true; data: T }
  | { ok: false; error: string; code?: string };

// ---------------------------------------------------------------------------
// Mobile HTTP API payloads
// ---------------------------------------------------------------------------

export type MobileApiResponse<T> =
  | { ok: true; data: T }
  | { ok: false; error: string; code?: string };

export interface PairExchangeRequest {
  code: string;
  deviceName?: string;
}

export interface PairExchangeResponse {
  device: DeviceRecord;
  csrfToken: string;
  readOnly: boolean;
  defaultModel: string;
  defaultProjectMode: DefaultProjectMode;
  transport: TransportMode;
  capabilities: BackendCapabilities;
}

export interface SessionMeResponse {
  device: DeviceRecord;
  csrfToken: string;
  readOnly: boolean;
  defaultModel: string;
  defaultProjectMode: DefaultProjectMode;
  transport: TransportMode;
  capabilities: BackendCapabilities;
}

export interface MobileUpdateSettingsRequest {
  defaultModel?: string;
  defaultProjectMode?: DefaultProjectMode;
}

export interface MobileSettingsResponse {
  readOnly: boolean;
  defaultModel: string;
  defaultProjectMode: DefaultProjectMode;
}

export interface UploadedImageInfo {
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  mediaUrl: string;
}

export interface CreateConversationRequest {
  projectId?: string;
  title?: string;
  model?: string;
  prompt: string;
  /** When true, `prompt` may be empty so mobile can upload images first and send via `sendMessage`. */
  deferInitialPrompt?: boolean;
}

export interface SendMessageRequest {
  content: string;
  /** Server-issued file names uploaded via `POST /api/conversations/:id/uploads` (max 4). */
  attachments?: string[];
}

export interface SendMessageResponse {
  conversationId: string;
  delivered: boolean;
  sentAt: string;
}

export interface QueuedMessage {
  id: string;
  conversationId: string;
  content: string;
  attachments?: string[];
  createdAt: string;
  updatedAt: string;
}

export interface ConversationQueueState {
  conversationId: string;
  items: QueuedMessage[];
  paused: boolean;
  lastError?: string | null;
}

export interface EnqueueMessageRequest {
  content: string;
  attachments?: string[];
}

export interface UpdateQueuedMessageRequest {
  content: string;
  attachments?: string[];
}

export interface UpdateQueueControlRequest {
  paused?: boolean;
}

export interface CancelTurnResponse {
  conversationId: string;
  cancelled: boolean;
  runState: ConversationRunState;
  queuePaused: boolean;
  queuedCount: number;
  reason?: string;
}

// ---------------------------------------------------------------------------
// Built-in Android APK update contract
// ---------------------------------------------------------------------------

export interface AppUpdateManifest {
  schemaVersion: 1;
  packageName: string;
  versionCode: number;
  versionName: string;
  minSdk: number;
  abi: string;
  sizeBytes: number;
  sha256: string;
  certSha256: string;
  publishedAt: string;
  notes: string;
  apkFile: string;
}

export type AppUpdateLatestResponse =
  | { available: false }
  | {
      available: true;
      manifest: AppUpdateManifest;
      downloadPath: string;
    };

// ---------------------------------------------------------------------------
// Mobile WebSocket protocol
// ---------------------------------------------------------------------------

export type WsClientEvent =
  | { type: 'ping'; ts?: number }
  | { type: 'subscribe'; conversationId: string; afterStepIndex?: number }
  | { type: 'unsubscribe'; conversationId: string };

export type WsServerEvent =
  | {
      type: 'hello';
      deviceId: string;
      readOnly: boolean;
      defaultModel: string;
      defaultProjectMode: DefaultProjectMode;
      capabilities: BackendCapabilities;
      serverTime: string;
    }
  | { type: 'pong'; ts?: number }
  | {
      type: 'transcript_entries';
      conversationId: string;
      entries: TranscriptEntry[];
      runState: ConversationRunState;
      activeSubagentCount?: number;
      waitingForSubagents?: boolean;
      reset?: boolean;
    }
  | {
      type: 'conversation_state';
      conversationId: string;
      runState: ConversationRunState;
      activeSubagentCount?: number;
      waitingForSubagents?: boolean;
      updateTime: string;
      title?: string;
      summary?: string;
    }
  | {
      type: 'conversation_queue';
      conversationId: string;
      items: QueuedMessage[];
      paused: boolean;
      lastError?: string | null;
    }
  | {
      type: 'bridge_settings';
      readOnly: boolean;
      defaultModel: string;
      defaultProjectMode: DefaultProjectMode;
    }
  | { type: 'revoked'; reason: string }
  | { type: 'error'; code: string; message: string; conversationId?: string };
