import {
  base64ToBytes,
  createStreamAssembler,
  decodeTunnelToDaemonFrame,
  encodeResponseFrames,
  encodeTunnelToRelayFrame,
  MAX_RELAY_BODY_BYTES,
  RELAY_CLOSE_CODES,
  RELAY_KEEPALIVE,
  type TunnelHttpMethod,
} from '@iui-for-t3code/protocol/relay';
import * as Option from 'effect/Option';
import type { RoundRequest, RoundResponse } from './round-handler';

const KEEPALIVE_INTERVAL_MS = 25_000;
const PONG_TIMEOUT_MS = 62_500;
// Reconnect proactively before the hosted relay's 6h Polar re-auth window so idle sockets do not
// fail the first generic fetch() after 6 hours with a retryable 503.
export const PROACTIVE_RECONNECT_MS = 5 * 60 * 60 * 1000;
const INITIAL_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 30_000;
const AUTH_ERROR_BACKOFF_MS = 60_000;
const PONG_TIMEOUT_CLOSE_CODE = 4003;

type NodeWebSocketCtor = new (
  url: string,
  options?: { readonly headers?: Record<string, string> },
) => WebSocket;

const openAuthenticatedWebSocket = (url: string, token: string): WebSocket => {
  // Node 26's built-in undici WebSocket accepts `{ headers }` as its 2nd argument while the DOM
  // lib type declares only subprotocols.
  const Ctor = WebSocket as unknown as NodeWebSocketCtor;
  return new Ctor(url, {
    headers: { Authorization: `Bearer ${token}` },
  });
};

export const toRelayWebSocketUrl = (relayBaseUrl: string, machineId: string): string => {
  const parsed = new URL(relayBaseUrl);
  parsed.protocol = parsed.protocol === 'https:' ? 'wss:' : 'ws:';
  const cleanPath = parsed.pathname.replace(/\/+$/u, '');
  parsed.pathname = `${cleanPath}/v1/machines/${encodeURIComponent(machineId)}/ws`;
  parsed.search = '';
  parsed.hash = '';
  return parsed.toString();
};

const toRelayStatusUrl = (relayBaseUrl: string, machineId: string): string => {
  const parsed = new URL(relayBaseUrl);
  const cleanPath = parsed.pathname.replace(/\/+$/u, '');
  parsed.pathname = `${cleanPath}/v1/machines/${encodeURIComponent(machineId)}/status`;
  parsed.search = '';
  parsed.hash = '';
  return parsed.toString();
};

type StreamMeta = {
  readonly method: TunnelHttpMethod;
  readonly path: string;
  readonly query: string;
  readonly contentType?: string;
  readonly authorization?: string;
};

export type RelayClient = {
  readonly start: () => void;
  readonly stop: () => void;
  readonly getState: () => {
    readonly enabled: true;
    readonly connected: boolean;
    readonly url: string;
    readonly lastError: string | null;
  };
};

export const createRelayClient = ({
  relayUrl,
  relayToken,
  machineId,
  handleRequest,
  onActivity,
  keepaliveIntervalMs = KEEPALIVE_INTERVAL_MS,
  proactiveReconnectMs = PROACTIVE_RECONNECT_MS,
  createSocket = openAuthenticatedWebSocket,
}: {
  readonly relayUrl: string;
  readonly relayToken: string;
  readonly machineId: string;
  readonly handleRequest: (req: RoundRequest) => Promise<RoundResponse>;
  readonly onActivity: () => void;
  readonly keepaliveIntervalMs?: number;
  readonly proactiveReconnectMs?: number;
  readonly createSocket?: (url: string, token: string) => WebSocket;
}): RelayClient => {
  const wsUrl = toRelayWebSocketUrl(relayUrl, machineId);
  const statusUrl = toRelayStatusUrl(relayUrl, machineId);
  const assembler = createStreamAssembler<StreamMeta>(MAX_RELAY_BODY_BYTES);

  let socket: WebSocket | null = null;
  let isStopped = false;
  let isConnected = false;
  let lastError: string | null = null;
  let backoffMs = INITIAL_BACKOFF_MS;
  let inFlightCount = 0;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let keepaliveTimer: ReturnType<typeof setInterval> | null = null;

  const inspectHandshakeFailure = async (): Promise<{
    readonly authFailed: boolean;
    readonly message: string | null;
  }> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    timer.unref();
    try {
      const res = await fetch(statusUrl, {
        headers: { Authorization: `Bearer ${relayToken}` },
        signal: controller.signal,
      });
      const json: unknown = await res.json().catch(() => null);
      const errMsg =
        typeof json === 'object' &&
        json !== null &&
        'error' in json &&
        typeof (json as { error?: unknown }).error === 'string'
          ? (json as { error: string }).error
          : null;
      return {
        authFailed: res.status === 401 || res.status === 403,
        message: errMsg ?? (res.ok ? null : `Relay rejected connection (HTTP ${res.status})`),
      };
    } catch {
      return { authFailed: false, message: null };
    } finally {
      clearTimeout(timer);
    }
  };

  const clearTimers = (): void => {
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (keepaliveTimer !== null) {
      clearInterval(keepaliveTimer);
      keepaliveTimer = null;
    }
  };

  const sendResponse = (ws: WebSocket, id: string, response: RoundResponse): void => {
    if (ws.readyState !== WebSocket.OPEN) return;
    const frames = encodeResponseFrames({
      id,
      status: response.status,
      contentType: response.contentType,
      body: response.body,
    });
    for (const frame of frames) {
      if (ws.readyState !== WebSocket.OPEN) return;
      ws.send(encodeTunnelToRelayFrame(frame));
    }
  };

  const dispatchRequest = async (
    ws: WebSocket,
    id: string,
    meta: StreamMeta,
    body: Uint8Array,
  ): Promise<void> => {
    onActivity();
    inFlightCount += 1;
    try {
      const response = await handleRequest({
        method: meta.method,
        path: meta.path,
        query: meta.query,
        ...(meta.contentType !== undefined && { contentType: meta.contentType }),
        ...(meta.authorization !== undefined && { authorization: meta.authorization }),
        body,
        isLocal: false,
      });
      sendResponse(ws, id, response);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Internal error';
      sendResponse(ws, id, {
        status: 500,
        contentType: 'application/json; charset=utf-8',
        body: new TextEncoder().encode(JSON.stringify({ ok: false, error: message })),
      });
    } finally {
      inFlightCount = Math.max(0, inFlightCount - 1);
    }
  };

  const scheduleReconnect = (delayMs: number): void => {
    if (isStopped) return;
    if (reconnectTimer !== null) clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, delayMs);
    reconnectTimer.unref();
  };

  const connect = (): void => {
    if (isStopped) return;
    clearTimers();
    assembler.clear();

    let ws: WebSocket;
    try {
      ws = createSocket(wsUrl, relayToken);
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      scheduleReconnect(backoffMs);
      backoffMs = Math.min(MAX_BACKOFF_MS, backoffMs * 2);
      return;
    }

    socket = ws;
    let openedOnce = false;
    let openedAt = Date.now();
    let lastActivityAt = openedAt;

    // Detach immediately before calling ws.close so a silent peer never leaves the socket stuck in CLOSING.
    const detachAndReconnect = (
      code: number,
      reason: string,
      delayMs: number,
      errorMessage: string | null = null,
    ): void => {
      if (socket !== ws) return;
      socket = null;
      isConnected = false;
      if (errorMessage !== null) lastError = errorMessage;
      clearTimers();
      assembler.clear();
      try {
        ws.close(code, reason);
      } catch {
        // Ignore close errors on already-closing sockets.
      }
      if (!isStopped) scheduleReconnect(delayMs);
    };

    ws.addEventListener('open', () => {
      if (socket !== ws) return;
      openedOnce = true;
      openedAt = Date.now();
      lastActivityAt = openedAt;
      isConnected = true;
      lastError = null;
      backoffMs = INITIAL_BACKOFF_MS;
      keepaliveTimer = setInterval(() => {
        if (socket !== ws || ws.readyState !== WebSocket.OPEN) return;
        const nowMs = Date.now();
        if (nowMs - lastActivityAt > PONG_TIMEOUT_MS) {
          const delay = backoffMs;
          backoffMs = Math.min(MAX_BACKOFF_MS, backoffMs * 2);
          detachAndReconnect(
            PONG_TIMEOUT_CLOSE_CODE,
            'Keepalive pong timeout',
            delay,
            'Relay keepalive timed out',
          );
          return;
        }
        if (
          proactiveReconnectMs > 0 &&
          inFlightCount === 0 &&
          assembler.pendingCount() === 0 &&
          nowMs - openedAt >= proactiveReconnectMs
        ) {
          detachAndReconnect(1000, 'Proactive periodic reconnect', 250);
          return;
        }
        try {
          ws.send(RELAY_KEEPALIVE.ping);
        } catch {
          // Close event will trigger reconnect.
        }
      }, keepaliveIntervalMs);
      keepaliveTimer.unref();
    });

    ws.addEventListener('message', event => {
      if (socket !== ws || typeof event.data !== 'string') return;
      lastActivityAt = Date.now();
      if (event.data === RELAY_KEEPALIVE.ping) {
        if (ws.readyState === WebSocket.OPEN) ws.send(RELAY_KEEPALIVE.pong);
        return;
      }
      if (event.data === RELAY_KEEPALIVE.pong) return;

      const decoded = decodeTunnelToDaemonFrame(event.data);
      if (Option.isNone(decoded)) return;
      const frame = decoded.value;

      if (frame.type === 'req') {
        const body = base64ToBytes(frame.bodyB64);
        if (body === null) {
          sendResponse(ws, frame.id, {
            status: 400,
            contentType: 'application/json; charset=utf-8',
            body: new TextEncoder().encode(JSON.stringify({ ok: false, error: 'Bad base64' })),
          });
          return;
        }
        void dispatchRequest(
          ws,
          frame.id,
          {
            method: frame.method,
            path: frame.path,
            query: frame.query,
            ...(frame.contentType !== undefined && { contentType: frame.contentType }),
            ...(frame.authorization !== undefined && { authorization: frame.authorization }),
          },
          body,
        );
        return;
      }

      if (frame.type === 'req-start') {
        assembler.start(
          frame.id,
          {
            method: frame.method,
            path: frame.path,
            query: frame.query,
            ...(frame.contentType !== undefined && { contentType: frame.contentType }),
            ...(frame.authorization !== undefined && { authorization: frame.authorization }),
          },
          frame.totalChunks,
        );
        return;
      }

      if (frame.type === 'req-chunk') {
        assembler.chunk(frame.id, frame.seq, frame.dataB64);
        return;
      }

      if (frame.type === 'req-end') {
        const assembled = assembler.end(frame.id);
        if (assembled.kind === 'complete') {
          void dispatchRequest(ws, frame.id, assembled.meta, assembled.body);
        } else if (assembled.kind === 'error') {
          sendResponse(ws, frame.id, {
            status: 400,
            contentType: 'application/json; charset=utf-8',
            body: new TextEncoder().encode(JSON.stringify({ ok: false, error: assembled.reason })),
          });
        }
      }
    });

    ws.addEventListener('error', () => {
      if (socket !== ws) return;
      if (!isConnected && lastError === null) {
        lastError = 'Relay WebSocket connection failed';
      }
    });

    ws.addEventListener('close', event => {
      if (socket !== ws) return;
      socket = null;
      isConnected = false;
      clearTimers();
      assembler.clear();
      if (isStopped) return;

      if (event.code === RELAY_CLOSE_CODES.reauthenticate) {
        // Polar periodic re-auth: reconnect immediately with fresh Bearer header.
        scheduleReconnect(250);
        return;
      }
      if (event.code === RELAY_CLOSE_CODES.superseded) {
        lastError = event.reason || 'Superseded by another daemon using the same machineId';
        scheduleReconnect(MAX_BACKOFF_MS);
        return;
      }
      if (event.code === RELAY_CLOSE_CODES.unauthorized) {
        lastError = event.reason || 'Relay authorization failed';
        scheduleReconnect(AUTH_ERROR_BACKOFF_MS);
        return;
      }
      if (!openedOnce) {
        void inspectHandshakeFailure().then(diag => {
          if (isStopped || socket !== null) return;
          if (diag.message) lastError = diag.message;
          if (diag.authFailed) {
            scheduleReconnect(AUTH_ERROR_BACKOFF_MS);
            return;
          }
          const delay = backoffMs;
          backoffMs = Math.min(MAX_BACKOFF_MS, backoffMs * 2);
          scheduleReconnect(delay);
        });
        return;
      }
      if (event.reason) lastError = event.reason;
      const delay = backoffMs;
      backoffMs = Math.min(MAX_BACKOFF_MS, backoffMs * 2);
      scheduleReconnect(delay);
    });
  };

  return {
    start: () => {
      isStopped = false;
      connect();
    },
    stop: () => {
      isStopped = true;
      isConnected = false;
      clearTimers();
      assembler.clear();
      if (socket !== null) {
        try {
          socket.close(1000, 'Daemon stopping');
        } catch {
          // Ignore close errors during shutdown.
        }
        socket = null;
      }
    },
    getState: () => ({
      enabled: true,
      connected: isConnected,
      url: relayUrl,
      lastError,
    }),
  };
};
