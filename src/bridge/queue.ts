import { randomBytes } from 'node:crypto';
import {
  MOBILE_MESSAGE_TITLE,
  SECURITY,
  UPLOAD_IMAGE_FILENAME_RE,
} from '../shared/protocol.js';
import type {
  ConversationQueueState,
  ConversationRunState,
  EnqueueMessageRequest,
  QueuedMessage,
  SendMessageResponse,
  UpdateQueuedMessageRequest,
} from '../shared/types.js';
import type { SessionBackend } from './backends/types.js';

export interface ConversationQueueManagerOptions {
  backend: SessionBackend;
  isReadOnly: () => boolean;
  onChange: (state: ConversationQueueState) => void;
  now?: () => number;
  postSendGraceMs?: number;
  maxItemsPerConversation?: number;
}

interface QueueBucket {
  conversationId: string;
  items: QueuedMessage[];
  paused: boolean;
  lastError: string | null;
  draining: boolean;
  inFlightItemId: string | null;
  unsubscribe: (() => void) | null;
  graceTimer: NodeJS.Timeout | null;
  lastObservedRunState: ConversationRunState;
  sentAtMs: number;
  sawRunningSinceSend: boolean;
}

function createCodedError(code: string, message: string): Error & { code: string } {
  const err = new Error(message) as Error & { code: string };
  err.code = code;
  return err;
}

function validateMessagePayload(
  rawContent: unknown,
  rawAttachments: unknown,
): { content: string; attachments?: string[] } {
  const content = typeof rawContent === 'string' ? rawContent.trim() : '';

  let attachments: string[] | undefined;
  if (rawAttachments !== undefined) {
    if (!Array.isArray(rawAttachments)) {
      throw createCodedError('INVALID_ARGUMENT', 'attachments must be an array');
    }
    if (rawAttachments.length > SECURITY.MAX_ATTACHMENTS_PER_MESSAGE) {
      throw createCodedError(
        'INVALID_ARGUMENT',
        `At most ${SECURITY.MAX_ATTACHMENTS_PER_MESSAGE} attachments are allowed per message`,
      );
    }
    const deduped: string[] = [];
    const seen = new Set<string>();
    for (const item of rawAttachments) {
      if (typeof item !== 'string' || !UPLOAD_IMAGE_FILENAME_RE.test(item)) {
        throw createCodedError('INVALID_ARGUMENT', 'Invalid attachment file name');
      }
      if (!seen.has(item)) {
        seen.add(item);
        deduped.push(item);
      }
    }
    if (deduped.length > 0) {
      attachments = deduped;
    }
  }

  if (content.length === 0 && (!attachments || attachments.length === 0)) {
    throw createCodedError('INVALID_ARGUMENT', 'content or attachments is required');
  }

  return attachments ? { content, attachments } : { content };
}

function cloneItem(item: QueuedMessage): QueuedMessage {
  return {
    id: item.id,
    conversationId: item.conversationId,
    content: item.content,
    ...(item.attachments ? { attachments: [...item.attachments] } : {}),
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
  };
}

function isRunStateBusy(state: ConversationRunState): boolean {
  return state === 'RUN_STATE_RUNNING' || state === 'RUN_STATE_CANCELLING';
}

export class ConversationQueueManager {
  private readonly backend: SessionBackend;
  private readonly isReadOnly: () => boolean;
  private readonly onChange: (state: ConversationQueueState) => void;
  private readonly now: () => number;
  private readonly postSendGraceMs: number;
  private readonly maxItemsPerConversation: number;
  private readonly buckets = new Map<string, QueueBucket>();
  private disposed = false;

  constructor(options: ConversationQueueManagerOptions) {
    this.backend = options.backend;
    this.isReadOnly = options.isReadOnly;
    this.onChange = options.onChange;
    this.now = options.now ?? (() => Date.now());
    this.postSendGraceMs = options.postSendGraceMs ?? 2500;
    this.maxItemsPerConversation =
      options.maxItemsPerConversation ?? SECURITY.MAX_QUEUED_MESSAGES_PER_CONVERSATION;
  }

  private snapshotBucket(bucket: QueueBucket): ConversationQueueState {
    return {
      conversationId: bucket.conversationId,
      items: bucket.items.map(cloneItem),
      paused: bucket.paused,
      lastError: bucket.lastError,
    };
  }

  private emptyState(conversationId: string): ConversationQueueState {
    return {
      conversationId,
      items: [],
      paused: false,
      lastError: null,
    };
  }

  private getOrCreateBucket(conversationId: string): QueueBucket {
    let bucket = this.buckets.get(conversationId);
    if (!bucket) {
      bucket = {
        conversationId,
        items: [],
        paused: false,
        lastError: null,
        draining: false,
        inFlightItemId: null,
        unsubscribe: null,
        graceTimer: null,
        lastObservedRunState: 'RUN_STATE_UNKNOWN',
        sentAtMs: 0,
        sawRunningSinceSend: false,
      };
      this.buckets.set(conversationId, bucket);
    }
    return bucket;
  }

  private clearGraceTimer(bucket: QueueBucket): void {
    if (bucket.graceTimer) {
      clearTimeout(bucket.graceTimer);
      bucket.graceTimer = null;
    }
  }

  private detachWatcher(bucket: QueueBucket): void {
    this.clearGraceTimer(bucket);
    if (bucket.unsubscribe) {
      const unsub = bucket.unsubscribe;
      bucket.unsubscribe = null;
      try {
        unsub();
      } catch {
        // ignore unsubscribe errors
      }
    }
  }

  private cleanupIfEmpty(bucket: QueueBucket): void {
    if (bucket.items.length > 0 || bucket.draining || bucket.inFlightItemId !== null) {
      return;
    }
    this.detachWatcher(bucket);
    this.buckets.delete(bucket.conversationId);
  }

  private emit(conversationId: string, state: ConversationQueueState): void {
    if (this.disposed) return;
    try {
      this.onChange({
        conversationId,
        items: state.items.map(cloneItem),
        paused: state.paused,
        lastError: state.lastError ?? null,
      });
    } catch {
      // listener errors must not break queue lifecycle
    }
  }

  private ensureWatcher(bucket: QueueBucket): void {
    if (this.disposed || bucket.unsubscribe || bucket.items.length === 0) {
      return;
    }
    try {
      bucket.unsubscribe = this.backend.subscribeTranscript(
        bucket.conversationId,
        (event) => {
          if (this.disposed) return;
          const activeBucket = this.buckets.get(bucket.conversationId);
          if (!activeBucket || activeBucket !== bucket) return;

          activeBucket.lastObservedRunState = event.runState;
          if (isRunStateBusy(event.runState)) {
            if (activeBucket.sentAtMs > 0) {
              activeBucket.sawRunningSinceSend = true;
            }
            this.clearGraceTimer(activeBucket);
            return;
          }

          if (event.runState === 'RUN_STATE_IDLE') {
            this.handleIdleObservation(activeBucket);
          }
        },
      );
    } catch {
      bucket.unsubscribe = null;
    }
  }

  private remainingGraceMs(bucket: QueueBucket): number {
    if (bucket.sentAtMs <= 0 || bucket.sawRunningSinceSend) {
      return 0;
    }
    const elapsed = this.now() - bucket.sentAtMs;
    return Math.max(0, this.postSendGraceMs - elapsed);
  }

  private scheduleGraceCheck(bucket: QueueBucket, delayMs: number): void {
    if (this.disposed || bucket.graceTimer) return;
    const timer = setTimeout(() => {
      bucket.graceTimer = null;
      if (this.disposed) return;
      const activeBucket = this.buckets.get(bucket.conversationId);
      if (!activeBucket || activeBucket !== bucket) return;
      void this.checkAndDrainIfIdle(activeBucket.conversationId);
    }, Math.max(0, delayMs));
    timer.unref?.();
    bucket.graceTimer = timer;
  }

  private handleIdleObservation(bucket: QueueBucket): void {
    if (this.disposed || bucket.paused || bucket.draining || bucket.items.length === 0) {
      return;
    }
    const remaining = this.remainingGraceMs(bucket);
    if (remaining > 0) {
      this.scheduleGraceCheck(bucket, remaining);
      return;
    }
    this.clearGraceTimer(bucket);
    void this.drainNext(bucket);
  }

  private async checkAndDrainIfIdle(conversationId: string): Promise<void> {
    if (this.disposed) return;
    const bucket = this.buckets.get(conversationId);
    if (!bucket || bucket.paused || bucket.draining || bucket.items.length === 0) {
      return;
    }
    const remaining = this.remainingGraceMs(bucket);
    if (remaining > 0) {
      this.scheduleGraceCheck(bucket, remaining);
      return;
    }
    try {
      const conv = await this.backend.getConversation(conversationId);
      if (this.disposed) return;
      const activeBucket = this.buckets.get(conversationId);
      if (!activeBucket || activeBucket !== bucket || activeBucket.paused || activeBucket.draining) {
        return;
      }
      if (!conv) {
        return;
      }
      activeBucket.lastObservedRunState = conv.runState;
      if (isRunStateBusy(conv.runState)) {
        if (activeBucket.sentAtMs > 0) {
          activeBucket.sawRunningSinceSend = true;
        }
        return;
      }
      if (conv.runState === 'RUN_STATE_IDLE') {
        this.handleIdleObservation(activeBucket);
      }
    } catch {
      // Leave watcher active to retry on next runState update
    }
  }

  private async drainNext(bucket: QueueBucket): Promise<void> {
    if (this.disposed || bucket.paused || bucket.draining || bucket.items.length === 0) {
      return;
    }
    if (this.isReadOnly()) {
      bucket.paused = true;
      bucket.lastError = '桌面端已切换为只读模式，待发队列已暂停';
      this.clearGraceTimer(bucket);
      this.emit(bucket.conversationId, this.snapshotBucket(bucket));
      return;
    }

    const head = bucket.items[0];
    if (!head) return;

    bucket.draining = true;
    bucket.inFlightItemId = head.id;
    this.clearGraceTimer(bucket);

    try {
      await this.backend.sendMessage(bucket.conversationId, head.content, {
        title: MOBILE_MESSAGE_TITLE,
        ...(head.attachments && head.attachments.length > 0
          ? { attachments: [...head.attachments] }
          : {}),
      });

      const idx = bucket.items.findIndex((it) => it.id === head.id);
      if (idx >= 0) {
        bucket.items.splice(idx, 1);
      }
      bucket.lastError = null;
      bucket.sentAtMs = this.now();
      bucket.sawRunningSinceSend = false;
      bucket.lastObservedRunState = 'RUN_STATE_RUNNING';
      bucket.inFlightItemId = null;
      bucket.draining = false;

      const snapshot = this.snapshotBucket(bucket);
      if (bucket.items.length === 0) {
        bucket.paused = false;
        this.cleanupIfEmpty(bucket);
      }
      this.emit(bucket.conversationId, snapshot);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      bucket.inFlightItemId = null;
      bucket.draining = false;
      bucket.paused = true;
      bucket.lastError = message || '排队消息发送失败';
      this.clearGraceTimer(bucket);
      this.emit(bucket.conversationId, this.snapshotBucket(bucket));
    }
  }

  getState(conversationId: string): ConversationQueueState {
    const bucket = this.buckets.get(conversationId);
    if (!bucket) {
      return this.emptyState(conversationId);
    }
    return this.snapshotBucket(bucket);
  }

  hasPendingQueues(): boolean {
    for (const bucket of this.buckets.values()) {
      if (bucket.items.length > 0 || bucket.draining || bucket.inFlightItemId !== null) {
        return true;
      }
    }
    return false;
  }

  async enqueue(
    conversationId: string,
    req: EnqueueMessageRequest,
  ): Promise<{ item: QueuedMessage; state: ConversationQueueState }> {
    const validated = validateMessagePayload(req?.content, req?.attachments);
    const bucket = this.getOrCreateBucket(conversationId);

    if (bucket.items.length >= this.maxItemsPerConversation) {
      throw createCodedError(
        'QUEUE_FULL',
        `At most ${this.maxItemsPerConversation} queued messages are allowed per conversation`,
      );
    }

    const nowIso = new Date(this.now()).toISOString();
    const item: QueuedMessage = {
      id: `q_${randomBytes(6).toString('hex')}`,
      conversationId,
      content: validated.content,
      ...(validated.attachments ? { attachments: validated.attachments } : {}),
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    bucket.items.push(item);
    bucket.lastError = null;
    this.ensureWatcher(bucket);

    const state = this.snapshotBucket(bucket);
    this.emit(conversationId, state);

    if (!bucket.paused && !bucket.draining) {
      void this.checkAndDrainIfIdle(conversationId);
    }

    return { item: cloneItem(item), state };
  }

  updateItem(
    conversationId: string,
    itemId: string,
    req: UpdateQueuedMessageRequest,
  ): ConversationQueueState {
    const bucket = this.buckets.get(conversationId);
    if (!bucket) {
      throw createCodedError('NOT_FOUND', `Queued message not found: ${itemId}`);
    }
    const target = bucket.items.find((it) => it.id === itemId);
    if (!target) {
      throw createCodedError('NOT_FOUND', `Queued message not found: ${itemId}`);
    }
    if (bucket.inFlightItemId === itemId) {
      throw createCodedError('ITEM_IN_FLIGHT', 'Queued message is currently being sent');
    }

    const validated = validateMessagePayload(
      req?.content,
      req?.attachments !== undefined ? req.attachments : target.attachments,
    );
    target.content = validated.content;
    if (validated.attachments && validated.attachments.length > 0) {
      target.attachments = validated.attachments;
    } else {
      delete target.attachments;
    }
    target.updatedAt = new Date(this.now()).toISOString();
    bucket.lastError = null;

    const state = this.snapshotBucket(bucket);
    this.emit(conversationId, state);
    return state;
  }

  deleteItem(conversationId: string, itemId: string): ConversationQueueState {
    const bucket = this.buckets.get(conversationId);
    if (!bucket) {
      throw createCodedError('NOT_FOUND', `Queued message not found: ${itemId}`);
    }
    const idx = bucket.items.findIndex((it) => it.id === itemId);
    if (idx < 0) {
      throw createCodedError('NOT_FOUND', `Queued message not found: ${itemId}`);
    }
    if (bucket.inFlightItemId === itemId) {
      throw createCodedError('ITEM_IN_FLIGHT', 'Queued message is currently being sent');
    }

    bucket.items.splice(idx, 1);
    if (bucket.items.length === 0) {
      bucket.paused = false;
      bucket.lastError = null;
      const state = this.emptyState(conversationId);
      this.cleanupIfEmpty(bucket);
      this.emit(conversationId, state);
      return state;
    }

    const state = this.snapshotBucket(bucket);
    this.emit(conversationId, state);
    return state;
  }

  async sendNow(
    conversationId: string,
    itemId: string,
  ): Promise<{ delivered: SendMessageResponse; state: ConversationQueueState }> {
    const bucket = this.buckets.get(conversationId);
    if (!bucket) {
      throw createCodedError('NOT_FOUND', `Queued message not found: ${itemId}`);
    }
    const target = bucket.items.find((it) => it.id === itemId);
    if (!target) {
      throw createCodedError('NOT_FOUND', `Queued message not found: ${itemId}`);
    }
    if (bucket.inFlightItemId === itemId) {
      throw createCodedError('ITEM_IN_FLIGHT', 'Queued message is currently being sent');
    }
    if (bucket.draining) {
      throw createCodedError('ITEM_IN_FLIGHT', 'Another queued message is currently being sent');
    }

    bucket.draining = true;
    bucket.inFlightItemId = target.id;
    this.clearGraceTimer(bucket);

    try {
      const delivered = await this.backend.sendMessage(conversationId, target.content, {
        title: MOBILE_MESSAGE_TITLE,
        ...(target.attachments && target.attachments.length > 0
          ? { attachments: [...target.attachments] }
          : {}),
      });

      const idx = bucket.items.findIndex((it) => it.id === target.id);
      if (idx >= 0) {
        bucket.items.splice(idx, 1);
      }
      bucket.lastError = null;
      bucket.sentAtMs = this.now();
      bucket.sawRunningSinceSend = false;
      bucket.lastObservedRunState = 'RUN_STATE_RUNNING';
      bucket.inFlightItemId = null;
      bucket.draining = false;

      if (bucket.items.length === 0) {
        bucket.paused = false;
        const state = this.emptyState(conversationId);
        this.cleanupIfEmpty(bucket);
        this.emit(conversationId, state);
        return { delivered, state };
      }

      const state = this.snapshotBucket(bucket);
      this.emit(conversationId, state);
      return { delivered, state };
    } catch (err) {
      bucket.inFlightItemId = null;
      bucket.draining = false;
      bucket.lastError = err instanceof Error ? err.message : String(err);
      this.emit(conversationId, this.snapshotBucket(bucket));
      throw err;
    }
  }

  setPaused(conversationId: string, paused: boolean): ConversationQueueState {
    const bucket = this.buckets.get(conversationId);
    if (!bucket || bucket.items.length === 0) {
      return this.emptyState(conversationId);
    }

    bucket.paused = paused;
    if (paused) {
      this.clearGraceTimer(bucket);
    } else {
      bucket.lastError = null;
      this.ensureWatcher(bucket);
    }

    const state = this.snapshotBucket(bucket);
    this.emit(conversationId, state);

    if (!paused && !bucket.draining) {
      void this.checkAndDrainIfIdle(conversationId);
    }
    return state;
  }

  pauseForStop(conversationId: string): ConversationQueueState {
    const bucket = this.buckets.get(conversationId);
    if (!bucket || bucket.items.length === 0) {
      return this.emptyState(conversationId);
    }
    bucket.paused = true;
    this.clearGraceTimer(bucket);
    const state = this.snapshotBucket(bucket);
    this.emit(conversationId, state);
    return state;
  }

  dispose(): void {
    this.disposed = true;
    for (const bucket of this.buckets.values()) {
      this.detachWatcher(bucket);
    }
    this.buckets.clear();
  }
}
