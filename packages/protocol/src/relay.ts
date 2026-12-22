import type * as Option from 'effect/Option';
import * as Schema from 'effect/Schema';

export const DEFAULT_RELAY_URL = 'https://iui-for-t3code.fsh.ba';
export const MAX_RELAY_BODY_BYTES = 20 * 1024 * 1024;
/** 512 KiB raw per chunk (~683 KiB base64), safely under Cloudflare DO's 1 MiB WebSocket frame cap. */
export const RELAY_CHUNK_BYTES = 512 * 1024;
export const RELAY_REQUEST_TIMEOUT_MS = 25_000;
export const RELAY_MAX_CHUNKS = Math.ceil(MAX_RELAY_BODY_BYTES / RELAY_CHUNK_BYTES) + 1;

export const RELAY_KEEPALIVE = {
  ping: 'ping',
  pong: 'pong',
} as const;

export const RELAY_CLOSE_CODES = {
  superseded: 4000,
  unauthorized: 4001,
  reauthenticate: 4002,
} as const;

export const MACHINE_ID_PATTERN = /^[a-f0-9]{16,64}$/u;
export const SESSION_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{2,39}$/iu;
export const CALLBACK_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{2,39}$/iu;
export const ASSET_FILE_PATTERN = /^[a-zA-Z0-9._-]+$/u;

export const MachineIdSchema = Schema.String.check(Schema.isPattern(MACHINE_ID_PATTERN));
export const SessionIdSchema = Schema.String.check(Schema.isPattern(SESSION_ID_PATTERN));

export const TunnelHttpMethodSchema = Schema.Literals(['GET', 'POST']);
export type TunnelHttpMethod = typeof TunnelHttpMethodSchema.Type;

export const TunnelRequestSingleSchema = Schema.Struct({
  type: Schema.Literal('req'),
  id: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)),
  method: TunnelHttpMethodSchema,
  path: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(512)),
  query: Schema.String.check(Schema.isMaxLength(512)),
  contentType: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(256))),
  authorization: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(512))),
  bodyB64: Schema.String,
});

export const TunnelRequestStartSchema = Schema.Struct({
  type: Schema.Literal('req-start'),
  id: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)),
  method: TunnelHttpMethodSchema,
  path: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(512)),
  query: Schema.String.check(Schema.isMaxLength(512)),
  contentType: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(256))),
  authorization: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(512))),
  totalChunks: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: RELAY_MAX_CHUNKS })),
});

export const TunnelRequestChunkSchema = Schema.Struct({
  type: Schema.Literal('req-chunk'),
  id: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)),
  seq: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: RELAY_MAX_CHUNKS })),
  dataB64: Schema.String,
});

export const TunnelRequestEndSchema = Schema.Struct({
  type: Schema.Literal('req-end'),
  id: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)),
});

export const TunnelToDaemonFrameSchema = Schema.Union([
  TunnelRequestSingleSchema,
  TunnelRequestStartSchema,
  TunnelRequestChunkSchema,
  TunnelRequestEndSchema,
]);
export type TunnelToDaemonFrame = typeof TunnelToDaemonFrameSchema.Type;

export const TunnelResponseSingleSchema = Schema.Struct({
  type: Schema.Literal('res'),
  id: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)),
  status: Schema.Int.check(Schema.isBetween({ minimum: 100, maximum: 599 })),
  contentType: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)),
  bodyB64: Schema.String,
});

export const TunnelResponseStartSchema = Schema.Struct({
  type: Schema.Literal('res-start'),
  id: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)),
  status: Schema.Int.check(Schema.isBetween({ minimum: 100, maximum: 599 })),
  contentType: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)),
  totalChunks: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: RELAY_MAX_CHUNKS })),
});

export const TunnelResponseChunkSchema = Schema.Struct({
  type: Schema.Literal('res-chunk'),
  id: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)),
  seq: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: RELAY_MAX_CHUNKS })),
  dataB64: Schema.String,
});

export const TunnelResponseEndSchema = Schema.Struct({
  type: Schema.Literal('res-end'),
  id: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)),
});

export const TunnelToRelayFrameSchema = Schema.Union([
  TunnelResponseSingleSchema,
  TunnelResponseStartSchema,
  TunnelResponseChunkSchema,
  TunnelResponseEndSchema,
]);
export type TunnelToRelayFrame = typeof TunnelToRelayFrameSchema.Type;

export type TunnelHttpRequest = {
  readonly id: string;
  readonly method: TunnelHttpMethod;
  readonly path: string;
  readonly query: string;
  readonly contentType?: string;
  readonly authorization?: string;
  readonly body: Uint8Array;
};

export type TunnelHttpResponse = {
  readonly id: string;
  readonly status: number;
  readonly contentType: string;
  readonly body: Uint8Array;
};

const decodeToDaemonFrameJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(TunnelToDaemonFrameSchema),
);
const encodeToDaemonFrameJson = Schema.encodeSync(Schema.fromJsonString(TunnelToDaemonFrameSchema));

const decodeToRelayFrameJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(TunnelToRelayFrameSchema),
);
const encodeToRelayFrameJson = Schema.encodeSync(Schema.fromJsonString(TunnelToRelayFrameSchema));

export const decodeTunnelToDaemonFrame = (raw: string): Option.Option<TunnelToDaemonFrame> =>
  decodeToDaemonFrameJson(raw);

export const encodeTunnelToDaemonFrame = (frame: TunnelToDaemonFrame): string =>
  encodeToDaemonFrameJson(frame);

export const decodeTunnelToRelayFrame = (raw: string): Option.Option<TunnelToRelayFrame> =>
  decodeToRelayFrameJson(raw);

export const encodeTunnelToRelayFrame = (frame: TunnelToRelayFrame): string =>
  encodeToRelayFrameJson(frame);

const ROUND_ACTION_PATH_RE =
  /^\/sessions\/([a-z0-9][a-z0-9_-]{2,39})\/rounds\/(\d{1,4})\/(state|draft|submit)$/iu;
const ROUND_ASSET_PATH_RE =
  /^\/sessions\/([a-z0-9][a-z0-9_-]{2,39})\/rounds\/(\d{1,4})\/assets\/([a-zA-Z0-9._-]+)$/iu;
const CALLBACK_PATH_RE = /^\/callbacks\/([a-z0-9][a-z0-9_-]{2,39})$/iu;

/**
 * Only browser-facing round routes, headless callbacks, and `/health` may cross the relay tunnel;
 * local-only endpoints such as `/shutdown` and `/full/*` are rejected at the edge.
 */
export const isAllowedRelaySubpath = (method: TunnelHttpMethod, subpath: string): boolean => {
  if (subpath === '/health') return method === 'GET';
  if (CALLBACK_PATH_RE.test(subpath)) return method === 'POST';
  const actionMatch = ROUND_ACTION_PATH_RE.exec(subpath);
  if (actionMatch !== null) {
    const round = Number(actionMatch[2]);
    const action = actionMatch[3];
    if (!Number.isInteger(round) || round < 1 || round > 9999) return false;
    if (action === 'state') return method === 'GET' || method === 'POST';
    return method === 'POST';
  }
  const assetMatch = ROUND_ASSET_PATH_RE.exec(subpath);
  if (assetMatch !== null) {
    const round = Number(assetMatch[2]);
    if (!Number.isInteger(round) || round < 1 || round > 9999) return false;
    return method === 'GET' || method === 'POST';
  }
  return false;
};

export const bytesToBase64 = (bytes: Uint8Array): string => {
  if (bytes.byteLength === 0) return '';
  let binary = '';
  const stride = 0x8000;
  for (let offset = 0; offset < bytes.byteLength; offset += stride) {
    const slice = bytes.subarray(offset, offset + stride);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
};

export const base64ToBytes = (b64: string): Uint8Array | null => {
  if (b64 === '') return new Uint8Array(0);
  try {
    const binary = atob(b64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
};

export const sha256Hex = async (input: string): Promise<string> => {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
};

export const constantTimeEqual = async (left: string, right: string): Promise<boolean> => {
  const [leftHash, rightHash] = await Promise.all([sha256Hex(left), sha256Hex(right)]);
  let diff = left.length ^ right.length;
  for (let i = 0; i < leftHash.length; i++) {
    diff |= leftHash.charCodeAt(i) ^ rightHash.charCodeAt(i);
  }
  return diff === 0;
};

export const encodeRequestFrames = (
  request: TunnelHttpRequest,
  chunkBytes: number = RELAY_CHUNK_BYTES,
): readonly TunnelToDaemonFrame[] => {
  const { id, method, path, query, contentType, authorization, body } = request;
  if (body.byteLength <= chunkBytes) {
    return [
      {
        type: 'req',
        id,
        method,
        path,
        query,
        ...(contentType !== undefined && { contentType }),
        ...(authorization !== undefined && { authorization }),
        bodyB64: bytesToBase64(body),
      },
    ];
  }
  const totalChunks = Math.ceil(body.byteLength / chunkBytes);
  const frames: TunnelToDaemonFrame[] = [
    {
      type: 'req-start',
      id,
      method,
      path,
      query,
      ...(contentType !== undefined && { contentType }),
      ...(authorization !== undefined && { authorization }),
      totalChunks,
    },
  ];
  for (let seq = 0; seq < totalChunks; seq++) {
    const start = seq * chunkBytes;
    const chunk = body.subarray(start, Math.min(body.byteLength, start + chunkBytes));
    frames.push({
      type: 'req-chunk',
      id,
      seq,
      dataB64: bytesToBase64(chunk),
    });
  }
  frames.push({ type: 'req-end', id });
  return frames;
};

export const encodeResponseFrames = (
  response: TunnelHttpResponse,
  chunkBytes: number = RELAY_CHUNK_BYTES,
): readonly TunnelToRelayFrame[] => {
  const { id, status, contentType, body } = response;
  if (body.byteLength <= chunkBytes) {
    return [
      {
        type: 'res',
        id,
        status,
        contentType,
        bodyB64: bytesToBase64(body),
      },
    ];
  }
  const totalChunks = Math.ceil(body.byteLength / chunkBytes);
  const frames: TunnelToRelayFrame[] = [
    {
      type: 'res-start',
      id,
      status,
      contentType,
      totalChunks,
    },
  ];
  for (let seq = 0; seq < totalChunks; seq++) {
    const start = seq * chunkBytes;
    const chunk = body.subarray(start, Math.min(body.byteLength, start + chunkBytes));
    frames.push({
      type: 'res-chunk',
      id,
      seq,
      dataB64: bytesToBase64(chunk),
    });
  }
  frames.push({ type: 'res-end', id });
  return frames;
};

type PendingStream<TMeta> = {
  readonly meta: TMeta;
  readonly totalChunks: number;
  readonly chunks: Uint8Array[];
  byteLength: number;
};

export type AssemblyResult<TMeta> =
  | { readonly kind: 'pending' }
  | { readonly kind: 'complete'; readonly meta: TMeta; readonly body: Uint8Array }
  | { readonly kind: 'error'; readonly id: string; readonly reason: string };

/**
 * Stateful in-memory reassembler for chunked tunnel requests or responses.
 * Enforces sequential chunk order, exact chunk count, and MAX_RELAY_BODY_BYTES.
 */
export const createStreamAssembler = <TMeta>(maxBodyBytes: number = MAX_RELAY_BODY_BYTES) => {
  const pending = new Map<string, PendingStream<TMeta>>();

  const start = (id: string, meta: TMeta, totalChunks: number): AssemblyResult<TMeta> => {
    if (totalChunks < 1 || totalChunks > RELAY_MAX_CHUNKS) {
      return { kind: 'error', id, reason: 'Invalid chunk count' };
    }
    pending.set(id, { meta, totalChunks, chunks: [], byteLength: 0 });
    return { kind: 'pending' };
  };

  const chunk = (id: string, seq: number, dataB64: string): AssemblyResult<TMeta> => {
    const entry = pending.get(id);
    if (entry === undefined) return { kind: 'error', id, reason: 'Unknown stream id' };
    if (seq !== entry.chunks.length) {
      pending.delete(id);
      return { kind: 'error', id, reason: `Out-of-order chunk ${seq}` };
    }
    const decoded = base64ToBytes(dataB64);
    if (decoded === null) {
      pending.delete(id);
      return { kind: 'error', id, reason: 'Invalid base64 chunk' };
    }
    entry.byteLength += decoded.byteLength;
    if (entry.byteLength > maxBodyBytes) {
      pending.delete(id);
      return { kind: 'error', id, reason: 'Stream exceeded maximum body size' };
    }
    entry.chunks.push(decoded);
    return { kind: 'pending' };
  };

  const end = (id: string): AssemblyResult<TMeta> => {
    const entry = pending.get(id);
    pending.delete(id);
    if (entry === undefined) return { kind: 'error', id, reason: 'Unknown stream id' };
    if (entry.chunks.length !== entry.totalChunks) {
      return {
        kind: 'error',
        id,
        reason: `Expected ${entry.totalChunks} chunks, received ${entry.chunks.length}`,
      };
    }
    const merged = new Uint8Array(entry.byteLength);
    let offset = 0;
    for (const part of entry.chunks) {
      merged.set(part, offset);
      offset += part.byteLength;
    }
    return { kind: 'complete', meta: entry.meta, body: merged };
  };

  const drop = (id: string): void => {
    pending.delete(id);
  };

  const clear = (): void => {
    pending.clear();
  };

  const pendingCount = (): number => pending.size;

  return { start, chunk, end, drop, clear, pendingCount };
};
