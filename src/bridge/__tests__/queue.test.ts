import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type {
  BackendCapabilities,
  ConversationRunState,
  ConversationSummary,
  SendMessageResponse,
} from '../../shared/types.js';
import type {
  SessionBackend,
  TranscriptSubscriptionListener,
} from '../backends/types.js';
import { ConversationQueueManager } from '../queue.js';

function makeCapabilities(): BackendCapabilities {
  return {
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
}

function createFakeQueueBackend() {
  const runStates = new Map<string, ConversationRunState>();
  const listeners = new Map<string, Set<TranscriptSubscriptionListener>>();
  const sent: Array<{ conversationId: string; content: string; attachments?: string[] }> = [];
  let subscribeCount = 0;
  let unsubscribeCount = 0;
  let nextSendImpl:
    | ((
        conversationId: string,
        content: string,
        opts?: { attachments?: string[] },
      ) => Promise<SendMessageResponse>)
    | null = null;

  const backend: SessionBackend = {
    id: 'fake-queue',
    name: 'Fake Queue Backend',
    capabilities: makeCapabilities(),
    async listProjects() {
      return [];
    },
    async listConversations() {
      return { conversations: [] };
    },
    async getConversation(conversationId): Promise<ConversationSummary | null> {
      return {
        id: conversationId,
        projectId: 'proj-1',
        title: 'Test',
        summary: 'Test',
        runState: runStates.get(conversationId) ?? 'RUN_STATE_IDLE',
        createTime: '2026-01-01T00:00:00Z',
        updateTime: '2026-01-01T00:00:00Z',
        archived: false,
        pinned: false,
        starred: false,
        tags: [],
      };
    },
    async getTranscript(conversationId) {
      return {
        conversationId,
        entries: [],
        runState: runStates.get(conversationId) ?? 'RUN_STATE_IDLE',
        totalCount: 0,
        hasMore: false,
      };
    },
    subscribeTranscript(conversationId, listener) {
      subscribeCount += 1;
      let set = listeners.get(conversationId);
      if (!set) {
        set = new Set();
        listeners.set(conversationId, set);
      }
      set.add(listener);
      return () => {
        unsubscribeCount += 1;
        set?.delete(listener);
      };
    },
    async createConversation() {
      throw new Error('unused');
    },
    async sendMessage(conversationId, content, opts) {
      if (nextSendImpl) {
        return nextSendImpl(conversationId, content, opts);
      }
      sent.push({
        conversationId,
        content,
        ...(opts?.attachments ? { attachments: [...opts.attachments] } : {}),
      });
      return {
        conversationId,
        delivered: true,
        sentAt: new Date().toISOString(),
      };
    },
    async listArtifacts() {
      return [];
    },
    async readArtifact() {
      throw new Error('unused');
    },
    async readMedia() {
      throw new Error('unused');
    },
    async getGitDiff() {
      throw new Error('unused');
    },
  };

  function emitState(conversationId: string, runState: ConversationRunState) {
    runStates.set(conversationId, runState);
    const set = listeners.get(conversationId);
    if (!set) return;
    for (const listener of Array.from(set)) {
      listener({ conversationId, entries: [], runState });
    }
  }

  return {
    backend,
    sent,
    runStates,
    emitState,
    setNextSendImpl(fn: typeof nextSendImpl) {
      nextSendImpl = fn;
    },
    getSubscribeCount: () => subscribeCount,
    getUnsubscribeCount: () => unsubscribeCount,
    getActiveWatcherCount: () => subscribeCount - unsubscribeCount,
  };
}

async function flushMicrotasks(turns = 6): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

describe('ConversationQueueManager', () => {
  it('supports enqueue, update, delete, and cleans up watcher when empty', async () => {
    const fake = createFakeQueueBackend();
    fake.runStates.set('c1', 'RUN_STATE_RUNNING');
    const events: number[] = [];
    const manager = new ConversationQueueManager({
      backend: fake.backend,
      isReadOnly: () => false,
      onChange: (state) => events.push(state.items.length),
      postSendGraceMs: 50,
    });

    try {
      const first = await manager.enqueue('c1', { content: '  first msg  ' });
      assert.equal(first.item.content, 'first msg');
      assert.equal(manager.hasPendingQueues(), true);
      assert.equal(fake.getActiveWatcherCount(), 1);

      const second = await manager.enqueue('c1', {
        content: '',
        attachments: ['mobile_1_abcdef12.png'],
      });
      assert.deepEqual(second.item.attachments, ['mobile_1_abcdef12.png']);
      assert.equal(second.state.items.length, 2);

      const updated = manager.updateItem('c1', first.item.id, { content: 'edited first' });
      assert.equal(updated.items[0]?.content, 'edited first');

      const afterDelete = manager.deleteItem('c1', second.item.id);
      assert.equal(afterDelete.items.length, 1);
      assert.equal(fake.getActiveWatcherCount(), 1);

      const afterEmpty = manager.deleteItem('c1', first.item.id);
      assert.equal(afterEmpty.items.length, 0);
      assert.equal(manager.hasPendingQueues(), false);
      assert.equal(fake.getActiveWatcherCount(), 0);
      assert.ok(events.length >= 4);
    } finally {
      manager.dispose();
    }
  });

  it('validates empty content, bad attachments, and enforces max queue limit', async () => {
    const fake = createFakeQueueBackend();
    fake.runStates.set('c1', 'RUN_STATE_RUNNING');
    const manager = new ConversationQueueManager({
      backend: fake.backend,
      isReadOnly: () => false,
      onChange: () => {},
      maxItemsPerConversation: 2,
    });

    try {
      await assert.rejects(
        () => manager.enqueue('c1', { content: '   ' }),
        (err: { code?: string }) => err.code === 'INVALID_ARGUMENT',
      );
      await assert.rejects(
        () => manager.enqueue('c1', { content: 'ok', attachments: ['../evil.png'] }),
        (err: { code?: string }) => err.code === 'INVALID_ARGUMENT',
      );
      await manager.enqueue('c1', { content: 'one' });
      await manager.enqueue('c1', { content: 'two' });
      await assert.rejects(
        () => manager.enqueue('c1', { content: 'three' }),
        (err: { code?: string }) => err.code === 'QUEUE_FULL',
      );
    } finally {
      manager.dispose();
    }
  });

  it('drains FIFO on RUNNING -> IDLE and guards against stale IDLE double-fire', async () => {
    const fake = createFakeQueueBackend();
    fake.runStates.set('c1', 'RUN_STATE_RUNNING');
    let clock = 1000;
    const manager = new ConversationQueueManager({
      backend: fake.backend,
      isReadOnly: () => false,
      onChange: () => {},
      now: () => clock,
      postSendGraceMs: 120,
    });

    try {
      await manager.enqueue('c1', { content: 'step 1' });
      await manager.enqueue('c1', { content: 'step 2' });
      await flushMicrotasks();
      assert.equal(fake.sent.length, 0);

      // Transition RUNNING -> IDLE: should send ONLY item #1
      fake.emitState('c1', 'RUN_STATE_IDLE');
      await flushMicrotasks();
      assert.deepEqual(
        fake.sent.map((m) => m.content),
        ['step 1'],
      );
      assert.equal(manager.getState('c1').items.length, 1);

      // Immediate stale IDLE before grace window expires must NOT fire item #2
      clock += 20;
      fake.emitState('c1', 'RUN_STATE_IDLE');
      await flushMicrotasks();
      assert.equal(fake.sent.length, 1);

      // Once desktop observes RUNNING then returns IDLE, item #2 fires cleanly
      fake.emitState('c1', 'RUN_STATE_RUNNING');
      fake.emitState('c1', 'RUN_STATE_IDLE');
      await flushMicrotasks();
      assert.deepEqual(
        fake.sent.map((m) => m.content),
        ['step 1', 'step 2'],
      );
      assert.equal(manager.getState('c1').items.length, 0);
      assert.equal(fake.getActiveWatcherCount(), 0);
    } finally {
      manager.dispose();
    }
  });

  it('pauses on read-only mode during auto-drain and resumes cleanly', async () => {
    const fake = createFakeQueueBackend();
    fake.runStates.set('c1', 'RUN_STATE_RUNNING');
    let readOnly = false;
    const manager = new ConversationQueueManager({
      backend: fake.backend,
      isReadOnly: () => readOnly,
      onChange: () => {},
      postSendGraceMs: 20,
    });

    try {
      await manager.enqueue('c1', { content: 'queued while writable' });
      readOnly = true;
      fake.emitState('c1', 'RUN_STATE_IDLE');
      await flushMicrotasks();

      assert.equal(fake.sent.length, 0);
      const pausedState = manager.getState('c1');
      assert.equal(pausedState.paused, true);
      assert.ok(pausedState.lastError);

      readOnly = false;
      manager.setPaused('c1', false);
      await flushMicrotasks();
      assert.deepEqual(
        fake.sent.map((m) => m.content),
        ['queued while writable'],
      );
      assert.equal(manager.getState('c1').items.length, 0);
    } finally {
      manager.dispose();
    }
  });

  it('keeps head item and pauses queue when auto-drain send fails, then retries on resume', async () => {
    const fake = createFakeQueueBackend();
    fake.runStates.set('c1', 'RUN_STATE_RUNNING');
    const manager = new ConversationQueueManager({
      backend: fake.backend,
      isReadOnly: () => false,
      onChange: () => {},
      postSendGraceMs: 20,
    });

    try {
      await manager.enqueue('c1', { content: 'flaky msg' });
      fake.setNextSendImpl(async () => {
        throw new Error('upstream timeout');
      });
      fake.emitState('c1', 'RUN_STATE_IDLE');
      await flushMicrotasks();

      const afterFail = manager.getState('c1');
      assert.equal(afterFail.items.length, 1);
      assert.equal(afterFail.paused, true);
      assert.match(afterFail.lastError ?? '', /upstream timeout/);

      fake.setNextSendImpl(null);
      manager.setPaused('c1', false);
      await flushMicrotasks();
      assert.deepEqual(
        fake.sent.map((m) => m.content),
        ['flaky msg'],
      );
      assert.equal(manager.getState('c1').items.length, 0);
    } finally {
      manager.dispose();
    }
  });

  it('rejects mutations while item is in flight and supports sendNow and pauseForStop', async () => {
    const fake = createFakeQueueBackend();
    fake.runStates.set('c1', 'RUN_STATE_RUNNING');
    let resolveSend!: (v: SendMessageResponse) => void;
    const sendGate = new Promise<SendMessageResponse>((resolve) => {
      resolveSend = resolve;
    });

    const manager = new ConversationQueueManager({
      backend: fake.backend,
      isReadOnly: () => false,
      onChange: () => {},
      postSendGraceMs: 20,
    });

    try {
      const a = await manager.enqueue('c1', { content: 'first' });
      const b = await manager.enqueue('c1', { content: 'second' });

      const stopped = manager.pauseForStop('c1');
      assert.equal(stopped.paused, true);

      // Even on IDLE, paused queue does not auto-send
      fake.emitState('c1', 'RUN_STATE_IDLE');
      await flushMicrotasks();
      assert.equal(fake.sent.length, 0);

      // Send item #2 now while paused, holding send in-flight
      fake.setNextSendImpl((convId, content) => {
        fake.sent.push({ conversationId: convId, content });
        return sendGate;
      });

      const sendPromise = manager.sendNow('c1', b.item.id);
      await flushMicrotasks(2);

      assert.throws(
        () => manager.updateItem('c1', b.item.id, { content: 'mutated' }),
        (err: { code?: string }) => err.code === 'ITEM_IN_FLIGHT',
      );
      assert.throws(
        () => manager.deleteItem('c1', b.item.id),
        (err: { code?: string }) => err.code === 'ITEM_IN_FLIGHT',
      );

      resolveSend({ conversationId: 'c1', delivered: true, sentAt: new Date().toISOString() });
      const result = await sendPromise;
      assert.equal(result.state.items.length, 1);
      assert.equal(result.state.items[0]?.id, a.item.id);
      assert.deepEqual(
        fake.sent.map((m) => m.content),
        ['second'],
      );
    } finally {
      manager.dispose();
    }
  });
});
