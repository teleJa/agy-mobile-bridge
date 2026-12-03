import {
  WS_CLOSE_CODES,
  WS_HEARTBEAT_INTERVAL_MS,
  WS_PATH,
} from '../shared/protocol.js';
import type { WsClientEvent, WsServerEvent } from '../shared/types.js';

export type WsConnectionStatus = 'connecting' | 'connected' | 'reconnecting' | 'offline';

export interface MobileWsCallbacks {
  onStatusChange: (status: WsConnectionStatus) => void;
  onEvent: (event: WsServerEvent) => void;
  onAuthFailure: (reason: 'revoked' | 'unauthorized', detail?: string) => void;
}

interface ActiveSubscription {
  conversationId: string;
  afterStepIndex?: number;
}

/**
 * Manages the authenticated `/ws` connection with automatic reconnect,
 * exponential backoff, visibility/online resume, and conversation re-subscription.
 */
export class MobileWsClient {
  private ws: WebSocket | null = null;
  private status: WsConnectionStatus = 'offline';
  private stopped = true;
  private reconnectAttempt = 0;
  private reconnectTimer: number | null = null;
  private heartbeatTimer: number | null = null;
  private subscription: ActiveSubscription | null = null;
  private readonly callbacks: MobileWsCallbacks;

  constructor(callbacks: MobileWsCallbacks) {
    this.callbacks = callbacks;
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.reconnectAttempt = 0;
    window.addEventListener('online', this.handleOnline);
    document.addEventListener('visibilitychange', this.handleVisibility);
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    this.subscription = null;
    window.removeEventListener('online', this.handleOnline);
    document.removeEventListener('visibilitychange', this.handleVisibility);
    this.clearTimers();
    if (this.ws) {
      const sock = this.ws;
      this.ws = null;
      try {
        sock.close(1000, 'client_stop');
      } catch {
        // ignore
      }
    }
    this.setStatus('offline');
  }

  subscribe(conversationId: string, afterStepIndex?: number): void {
    const prev = this.subscription;
    if (prev && prev.conversationId !== conversationId) {
      this.send({ type: 'unsubscribe', conversationId: prev.conversationId });
    }
    this.subscription = { conversationId, afterStepIndex };
    this.send({
      type: 'subscribe',
      conversationId,
      ...(afterStepIndex !== undefined ? { afterStepIndex } : {}),
    });
  }

  updateSubscriptionCursor(conversationId: string, afterStepIndex: number): void {
    if (this.subscription && this.subscription.conversationId === conversationId) {
      this.subscription.afterStepIndex = afterStepIndex;
    }
  }

  unsubscribe(conversationId: string): void {
    if (this.subscription && this.subscription.conversationId === conversationId) {
      this.subscription = null;
    }
    this.send({ type: 'unsubscribe', conversationId });
  }

  reconnectNow(): void {
    if (this.stopped) return;
    this.clearTimers();
    if (this.ws) {
      const sock = this.ws;
      this.ws = null;
      try {
        sock.close(1000, 'manual_reconnect');
      } catch {
        // ignore
      }
    }
    this.reconnectAttempt = 0;
    this.connect();
  }

  private setStatus(next: WsConnectionStatus): void {
    if (this.status === next) return;
    this.status = next;
    this.callbacks.onStatusChange(next);
  }

  private getWsUrl(): string {
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${proto}//${window.location.host}${WS_PATH}`;
  }

  private connect(): void {
    if (this.stopped) return;
    this.clearTimers();
    this.setStatus(this.reconnectAttempt === 0 ? 'connecting' : 'reconnecting');

    let sock: WebSocket;
    try {
      sock = new WebSocket(this.getWsUrl());
    } catch {
      this.scheduleReconnect();
      return;
    }
    this.ws = sock;

    sock.addEventListener('open', () => {
      if (this.ws !== sock || this.stopped) {
        sock.close(1000);
        return;
      }
      this.reconnectAttempt = 0;
      this.setStatus('connected');
      this.startHeartbeat();

      if (this.subscription) {
        this.send({
          type: 'subscribe',
          conversationId: this.subscription.conversationId,
          ...(this.subscription.afterStepIndex !== undefined
            ? { afterStepIndex: this.subscription.afterStepIndex }
            : {}),
        });
      }
    });

    sock.addEventListener('message', (evt) => {
      if (this.ws !== sock || this.stopped) return;
      if (typeof evt.data !== 'string') return;
      let parsed: WsServerEvent;
      try {
        parsed = JSON.parse(evt.data) as WsServerEvent;
      } catch {
        return;
      }

      if (parsed.type === 'revoked') {
        this.stopped = true;
        this.clearTimers();
        this.setStatus('offline');
        this.callbacks.onAuthFailure('revoked', parsed.reason);
        return;
      }

      this.callbacks.onEvent(parsed);
    });

    sock.addEventListener('close', (evt) => {
      if (this.ws !== sock) return;
      this.ws = null;
      this.clearHeartbeat();

      if (this.stopped) {
        this.setStatus('offline');
        return;
      }

      if (evt.code === WS_CLOSE_CODES.REVOKED) {
        this.stopped = true;
        this.setStatus('offline');
        this.callbacks.onAuthFailure('revoked', evt.reason || '设备已被桌面端撤销');
        return;
      }

      if (evt.code === WS_CLOSE_CODES.UNAUTHORIZED) {
        this.stopped = true;
        this.setStatus('offline');
        this.callbacks.onAuthFailure('unauthorized', evt.reason || '登录会话已失效');
        return;
      }

      if (evt.code === WS_CLOSE_CODES.BRIDGE_STOPPING) {
        this.setStatus('offline');
        this.scheduleReconnect(4000);
        return;
      }

      this.scheduleReconnect();
    });

    sock.addEventListener('error', () => {
      // The browser will follow up with a close event.
    });
  }

  private send(event: WsClientEvent): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      try {
        this.ws.send(JSON.stringify(event));
      } catch {
        // ignore transient send errors
      }
    }
  }

  private startHeartbeat(): void {
    this.clearHeartbeat();
    this.heartbeatTimer = window.setInterval(() => {
      this.send({ type: 'ping', ts: Date.now() });
    }, WS_HEARTBEAT_INTERVAL_MS);
  }

  private clearHeartbeat(): void {
    if (this.heartbeatTimer !== null) {
      window.clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private clearTimers(): void {
    this.clearHeartbeat();
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private scheduleReconnect(minDelayMs?: number): void {
    if (this.stopped) return;
    this.clearTimers();
    this.setStatus('reconnecting');

    const exp = Math.min(15_000, 1000 * Math.pow(2, this.reconnectAttempt));
    const jitter = Math.floor(Math.random() * 400);
    const delay = Math.max(minDelayMs ?? 0, exp + jitter);
    this.reconnectAttempt = Math.min(this.reconnectAttempt + 1, 5);

    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  private readonly handleOnline = (): void => {
    if (!this.stopped && this.status !== 'connected' && this.status !== 'connecting') {
      this.reconnectAttempt = 0;
      this.connect();
    }
  };

  private readonly handleVisibility = (): void => {
    if (
      !this.stopped &&
      document.visibilityState === 'visible' &&
      this.status !== 'connected' &&
      this.status !== 'connecting'
    ) {
      this.reconnectAttempt = 0;
      this.connect();
    }
  };
}
