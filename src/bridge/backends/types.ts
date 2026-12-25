/**
 * Frozen backend abstraction for driving Antigravity sessions.
 *
 * MVP implements `DesktopSyncBackend` (ConversationService + agentapi +
 * transcript.jsonl + brain/ artifacts + read-only git diff). A future
 * `AcpBackend` (`agy acp`) can implement this exact interface without touching
 * the HTTP/WS server, pairing layer, or mobile PWA.
 */

import type {
  ArtifactContent,
  ArtifactSummary,
  BackendCapabilities,
  ConversationRunState,
  ConversationSummary,
  CreateConversationRequest,
  GitStatusDiff,
  ProjectSummary,
  SendMessageResponse,
  TranscriptEntry,
  TranscriptPageResponse,
  UploadedImageInfo,
} from '../../shared/types.js';

export type { BackendCapabilities };

export interface ListConversationsOptions {
  projectId?: string;
  pageSize?: number;
  pageToken?: string;
  includeArchived?: boolean;
}

export interface ListConversationsResult {
  conversations: ConversationSummary[];
  nextPageToken?: string;
}

export interface GetTranscriptOptions {
  /** Return entries strictly after this step index (incremental catch-up). */
  afterStepIndex?: number;
  /** Return entries strictly before this step index (older history pagination). */
  beforeStepIndex?: number;
  /** Maximum number of entries to return (default 100). */
  limit?: number;
}

export interface TranscriptUpdateEvent {
  conversationId: string;
  entries: TranscriptEntry[];
  runState: ConversationRunState;
  activeSubagentCount?: number;
  waitingForSubagents?: boolean;
  /** True when the underlying transcript was truncated/rewritten and clients should replace local state. */
  reset?: boolean;
}

export interface SubscribeTranscriptOptions {
  afterStepIndex?: number;
}

export type TranscriptSubscriptionListener = (event: TranscriptUpdateEvent) => void;

export interface SendMessageOptions {
  title?: string;
  projectId?: string;
  attachments?: string[];
}

export interface UploadMediaOptions {
  contentType?: string;
  originalName?: string;
}

export interface MediaFileResult {
  filePath: string;
  mimeType: string;
  sizeBytes: number;
  fileName: string;
}

export interface SessionBackend {
  readonly id: string;
  readonly name: string;
  readonly capabilities: BackendCapabilities;

  listProjects(): Promise<ProjectSummary[]>;

  listConversations(options?: ListConversationsOptions): Promise<ListConversationsResult>;

  getConversation(conversationId: string): Promise<ConversationSummary | null>;

  getTranscript(
    conversationId: string,
    options?: GetTranscriptOptions,
  ): Promise<TranscriptPageResponse>;

  /**
   * Subscribe to incremental transcript and runState updates for a conversation.
   * Returns an unsubscribe function that releases watchers/timers.
   */
  subscribeTranscript(
    conversationId: string,
    listener: TranscriptSubscriptionListener,
    options?: SubscribeTranscriptOptions,
  ): () => void;

  createConversation(request: CreateConversationRequest): Promise<ConversationSummary>;

  sendMessage(
    conversationId: string,
    content: string,
    options?: SendMessageOptions,
  ): Promise<SendMessageResponse>;

  listArtifacts(conversationId: string): Promise<ArtifactSummary[]>;

  readArtifact(conversationId: string, relativePath: string): Promise<ArtifactContent>;

  readMedia(conversationId: string, src: string): Promise<MediaFileResult>;

  uploadMedia?(
    conversationId: string,
    data: Buffer,
    options?: UploadMediaOptions,
  ): Promise<UploadedImageInfo>;

  getGitDiff(projectId: string): Promise<GitStatusDiff>;

  /** Optional future capability (e.g. AcpBackend `session/cancel`). */
  cancelTurn?(conversationId: string): Promise<void>;

  /** Release any background watchers or subprocesses cleanly on shutdown. */
  dispose?(): Promise<void>;
}
