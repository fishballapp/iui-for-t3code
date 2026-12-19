import {
  base64ToBytes,
  bytesToBase64,
  createStreamAssembler,
  decodeTunnelToRelayFrame,
  encodeTunnelToDaemonFrame,
  MAX_RELAY_BODY_BYTES,
  RELAY_CHUNK_BYTES,
  RELAY_CLOSE_CODES,
  RELAY_KEEPALIVE,
  RELAY_REQUEST_TIMEOUT_MS,
  type TunnelHttpMethod,
} from '@iui-for-t3code/protocol/relay';
import * as Option from 'effect/Option';
import type { AuthKind } from './auth';

export type DaemonSocketAttachment = {
  readonly ownerKeyHash: string;
  readonly authKind: AuthKind;
  readonly revalidateAfterMs: number;
};

export type DaemonSocketPort = {
  readonly attachment: DaemonSocketAttachment | null;
  readonly send: (payload: string) => void;
  readonly close: (code?: number, reason?: string) => void;
};

export type ForwardedResponse = {
  readonly status: number;
  readonly contentType: string;
  readonly body: Uint8Array;
};

type PendingRequest = {
  readonly resolve: (response: ForwardedResponse) => void;
  readonly timer: ReturnType<typeof setTimeout>;
};

const SAFE_RELAY_CONTENT_TYPES = new Map<string, string>([
  ['application/json', 'application/json; charset=utf-8'],
  ['image/png', 'image/png'],
  ['image/jpeg', 'image/jpeg'],
  ['image/webp', 'image/webp'],
  ['image/gif', 'image/gif'],
  ['image/avif', 'image/avif'],
]);

export const sanitizeRelayedResponseHeaders = (rawContentType: string): Record<string, string> => {
  const essence = rawContentType.split(';')[0]?.trim().toLowerCase() ?? '';
  const safeType = SAFE_RELAY_CONTENT_TYPES.get(essence);
  if (safeType !== undefined) {
    return {
      'content-type': safeType,
      'cache-control': 'no-store',
    };
  }
  return {
    'content-type': 'application/octet-stream',
    'content-disposition': 'attachment',
    'cache-control': 'no-store',
  };
};

const jsonResponse = (status: number, payload: Record<string, unknown>): ForwardedResponse => ({
  status,
  contentType: 'application/json; charset=utf-8',
  body: new TextEncoder().encode(JSON.stringify(payload)),
});

/**
 * Live-only tunnel state machine owned by one `MachineRelay` Durable Object.
 * Holds zero user payloads at rest: every request and response lives in memory only while in flight.
 */
export const createMachineTunnel = ({
  requestTimeoutMs = RELAY_REQUEST_TIMEOUT_MS,
  chunkBytes = RELAY_CHUNK_BYTES,
  maxBodyBytes = MAX_RELAY_BODY_BYTES,
  nextRequestId = () => crypto.randomUUID(),
}: {
  readonly requestTimeoutMs?: number;
  readonly chunkBytes?: number;
  readonly maxBodyBytes?: number;
  readonly nextRequestId?: () => string;
} = {}) => {
  const pending = new Map<string, PendingRequest>();
  const assembler = createStreamAssembler<{
    readonly status: number;
    readonly contentType: string;
  }>(maxBodyBytes);

  const settle = (id: string, response: ForwardedResponse): void => {
    const entry = pending.get(id);
    if (entry === undefined) return;
    pending.delete(id);
    clearTimeout(entry.timer);
    assembler.drop(id);
    entry.resolve(response);
  };

  const failAllPending = (error: string): void => {
    const ids = [...pending.keys()];
    for (const id of ids) {
      settle(id, jsonResponse(503, { ok: false, offline: true, error }));
    }
    assembler.clear();
  };

  const checkDaemonUpgrade = ({
    ownerKeyHash,
    existingSockets,
  }: {
    readonly ownerKeyHash: string;
    readonly existingSockets: readonly DaemonSocketPort[];
  }):
    | { readonly ok: true }
    | { readonly ok: false; readonly status: 403; readonly error: string } => {
    for (const socket of existingSockets) {
      if (socket.attachment !== null && socket.attachment.ownerKeyHash !== ownerKeyHash) {
        return {
          ok: false,
          status: 403,
          error: 'Machine ID is actively connected with a different relay key',
        };
      }
    }
    for (const socket of existingSockets) {
      try {
        socket.close(RELAY_CLOSE_CODES.superseded, 'Superseded by newer daemon connection');
      } catch {
        // Closing an already-closing socket is harmless.
      }
    }
    if (existingSockets.length > 0) {
      failAllPending('Host daemon reconnected');
    }
    return { ok: true };
  };

  const forwardRequest = async ({
    activeSocket,
    method,
    path,
    query,
    contentType,
    authorization,
    body,
    nowMs,
  }: {
    readonly activeSocket: DaemonSocketPort | null;
    readonly method: TunnelHttpMethod;
    readonly path: string;
    readonly query: string;
    readonly contentType?: string;
    readonly authorization?: string;
    readonly body: Uint8Array;
    readonly nowMs: number;
  }): Promise<ForwardedResponse> => {
    if (activeSocket === null) {
      return jsonResponse(503, { ok: false, offline: true, error: 'Host daemon is offline' });
    }
    if (body.byteLength > maxBodyBytes) {
      return jsonResponse(413, { ok: false, error: 'Payload too large (max 20 MiB)' });
    }
    if (
      activeSocket.attachment !== null &&
      activeSocket.attachment.authKind === 'polar' &&
      nowMs >= activeSocket.attachment.revalidateAfterMs
    ) {
      try {
        activeSocket.close(RELAY_CLOSE_CODES.reauthenticate, 'Re-authenticate license key');
      } catch {
        // Ignore close errors.
      }
      failAllPending('Host daemon re-authenticating');
      return jsonResponse(503, {
        ok: false,
        offline: false,
        retryable: true,
        error: 'Host daemon is re-authenticating; retry shortly',
      });
    }

    const id = nextRequestId();
    const { promise, resolve } = Promise.withResolvers<ForwardedResponse>();
    const timer = setTimeout(() => {
      settle(id, jsonResponse(504, { ok: false, error: 'Host daemon timed out' }));
    }, requestTimeoutMs);

    pending.set(id, { resolve, timer });

    try {
      if (body.byteLength <= chunkBytes) {
        activeSocket.send(
          encodeTunnelToDaemonFrame({
            type: 'req',
            id,
            method,
            path,
            query,
            ...(contentType !== undefined && { contentType }),
            ...(authorization !== undefined && { authorization }),
            bodyB64: bytesToBase64(body),
          }),
        );
      } else {
        const totalChunks = Math.ceil(body.byteLength / chunkBytes);
        activeSocket.send(
          encodeTunnelToDaemonFrame({
            type: 'req-start',
            id,
            method,
            path,
            query,
            ...(contentType !== undefined && { contentType }),
            ...(authorization !== undefined && { authorization }),
            totalChunks,
          }),
        );
        for (let seq = 0; seq < totalChunks; seq += 1) {
          const slice = body.subarray(seq * chunkBytes, (seq + 1) * chunkBytes);
          activeSocket.send(
            encodeTunnelToDaemonFrame({
              type: 'req-chunk',
              id,
              seq,
              dataB64: bytesToBase64(slice),
            }),
          );
        }
        activeSocket.send(encodeTunnelToDaemonFrame({ type: 'req-end', id }));
      }
    } catch {
      settle(id, jsonResponse(503, { ok: false, offline: true, error: 'Host daemon unavailable' }));
    }

    return promise;
  };

  const handleDaemonMessage = (raw: string): void => {
    if (raw === RELAY_KEEPALIVE.ping || raw === RELAY_KEEPALIVE.pong) return;
    const decoded = decodeTunnelToRelayFrame(raw);
    if (Option.isNone(decoded)) return;
    const frame = decoded.value;
    if (!pending.has(frame.id)) return;

    if (frame.type === 'res') {
      const body = base64ToBytes(frame.bodyB64);
      if (body === null) {
        settle(frame.id, jsonResponse(502, { ok: false, error: 'Malformed daemon response body' }));
        return;
      }
      settle(frame.id, { status: frame.status, contentType: frame.contentType, body });
      return;
    }

    if (frame.type === 'res-start') {
      const result = assembler.start(
        frame.id,
        { status: frame.status, contentType: frame.contentType },
        frame.totalChunks,
      );
      if (result.kind === 'error') {
        settle(frame.id, jsonResponse(502, { ok: false, error: result.reason }));
      }
      return;
    }

    if (frame.type === 'res-chunk') {
      const result = assembler.chunk(frame.id, frame.seq, frame.dataB64);
      if (result.kind === 'error') {
        settle(frame.id, jsonResponse(502, { ok: false, error: result.reason }));
      }
      return;
    }

    if (frame.type === 'res-end') {
      const result = assembler.end(frame.id);
      if (result.kind === 'complete') {
        settle(frame.id, {
          status: result.meta.status,
          contentType: result.meta.contentType,
          body: result.body,
        });
      } else if (result.kind === 'error') {
        settle(frame.id, jsonResponse(502, { ok: false, error: result.reason }));
      }
    }
  };

  const handleDaemonDisconnect = (remainingOpenCount: number): void => {
    if (remainingOpenCount === 0) {
      failAllPending('Host daemon disconnected');
    }
  };

  return {
    checkDaemonUpgrade,
    forwardRequest,
    handleDaemonMessage,
    handleDaemonDisconnect,
    pendingCount: () => pending.size,
  };
};
