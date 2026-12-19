import { DurableObject } from 'cloudflare:workers';
import {
  MAX_RELAY_BODY_BYTES,
  RELAY_KEEPALIVE,
  type TunnelHttpMethod,
} from '@iui-for-t3code/protocol/relay';
import * as Option from 'effect/Option';
import * as Schema from 'effect/Schema';
import {
  AuthCacheEntrySchema,
  type AuthCacheStore,
  extractBearerToken,
  parseAuthConfig,
  verifyDaemonBearerToken,
} from './auth';
import type { Env } from './env';
import {
  createMachineTunnel,
  type DaemonSocketAttachment,
  type DaemonSocketPort,
  sanitizeRelayedResponseHeaders,
} from './tunnel';

const DAEMON_TAG = 'daemon';
const AUTH_CACHE_PREFIX = 'auth:';
const OWNER_STORAGE_KEY = 'owner:keyHash';
const MAX_NEGATIVE_CACHE_ENTRIES = 512;

const AttachmentSchema = Schema.Struct({
  ownerKeyHash: Schema.String,
  authKind: Schema.Literals(['static', 'polar']),
  revalidateAfterMs: Schema.Number,
});

const decodeAttachment = Schema.decodeUnknownOption(AttachmentSchema);
const encodeAttachment = Schema.encodeSync(AttachmentSchema);
const decodeCacheEntry = Schema.decodeUnknownOption(AuthCacheEntrySchema);
const encodeCacheEntry = Schema.encodeSync(AuthCacheEntrySchema);

const toPort = (ws: WebSocket): DaemonSocketPort => {
  const decoded = decodeAttachment(ws.deserializeAttachment());
  const attachment: DaemonSocketAttachment | null = Option.isSome(decoded) ? decoded.value : null;
  return {
    attachment,
    send: payload => ws.send(payload),
    close: (code, reason) => ws.close(code, reason),
  };
};

const jsonResponse = (status: number, payload: Record<string, unknown>): Response =>
  new Response(JSON.stringify(payload), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  });

/**
 * Live-only relay Durable Object, one per `machineId`.
 * Only lightweight hashed Polar auth cache entries touch storage; zero user payloads are persisted.
 */
export class MachineRelay extends DurableObject<Env> {
  private readonly tunnel = createMachineTunnel();
  private readonly authCache: AuthCacheStore;
  private readonly negativeAuthCache = new Map<string, { checkedAtMs: number }>();
  private ownerKeyHash: string | null = null;
  private ownerLoaded = false;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.setWebSocketAutoResponse(
      new WebSocketRequestResponsePair(RELAY_KEEPALIVE.ping, RELAY_KEEPALIVE.pong),
    );
    this.authCache = {
      get: async ownerKeyHash => {
        const negative = this.negativeAuthCache.get(ownerKeyHash);
        if (negative !== undefined) {
          return { status: 'rejected', checkedAtMs: negative.checkedAtMs, expiresAtMs: null };
        }
        const raw = await ctx.storage.get(`${AUTH_CACHE_PREFIX}${ownerKeyHash}`);
        if (raw === undefined) return null;
        const decoded = decodeCacheEntry(raw);
        return Option.isSome(decoded) ? decoded.value : null;
      },
      put: async (ownerKeyHash, entry) => {
        if (entry.status === 'rejected') {
          if (this.negativeAuthCache.size >= MAX_NEGATIVE_CACHE_ENTRIES) {
            const oldestKey = this.negativeAuthCache.keys().next().value;
            if (oldestKey !== undefined) this.negativeAuthCache.delete(oldestKey);
          }
          this.negativeAuthCache.set(ownerKeyHash, { checkedAtMs: entry.checkedAtMs });
          return;
        }
        this.negativeAuthCache.delete(ownerKeyHash);
        await ctx.storage.put(`${AUTH_CACHE_PREFIX}${ownerKeyHash}`, encodeCacheEntry(entry));
      },
    };
  }

  private async getPersistedOwnerKeyHash(): Promise<string | null> {
    if (this.ownerLoaded) return this.ownerKeyHash;
    const raw = await this.ctx.storage.get<string>(OWNER_STORAGE_KEY);
    if (!this.ownerLoaded) {
      this.ownerKeyHash = typeof raw === 'string' && raw.length > 0 ? raw : null;
      this.ownerLoaded = true;
    }
    return this.ownerKeyHash;
  }

  private openDaemonSockets(): WebSocket[] {
    return this.ctx.getWebSockets(DAEMON_TAG).filter(ws => ws.readyState === WebSocket.OPEN);
  }

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const nowMs = Temporal.Now.instant().epochMilliseconds;

    if (url.pathname === '/internal/ws') {
      if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
        return jsonResponse(426, { ok: false, error: 'Expected WebSocket upgrade' });
      }
      const auth = await verifyDaemonBearerToken({
        token: extractBearerToken(request.headers.get('authorization')),
        config: parseAuthConfig(this.env),
        cache: this.authCache,
        nowMs,
      });
      if (!auth.ok) {
        return jsonResponse(auth.status, { ok: false, error: auth.error });
      }

      const persistedOwner = await this.getPersistedOwnerKeyHash();
      if (persistedOwner !== null && persistedOwner !== auth.ownerKeyHash) {
        return jsonResponse(403, {
          ok: false,
          error: 'Machine ID is bound to a different relay key',
        });
      }

      const existing = this.openDaemonSockets().map(toPort);
      const check = this.tunnel.checkDaemonUpgrade({
        ownerKeyHash: auth.ownerKeyHash,
        existingSockets: existing,
      });
      if (!check.ok) {
        return jsonResponse(check.status, { ok: false, error: check.error });
      }

      if (this.ownerKeyHash === null) {
        this.ownerKeyHash = auth.ownerKeyHash;
        this.ownerLoaded = true;
        await this.ctx.storage.put(OWNER_STORAGE_KEY, auth.ownerKeyHash);
      }

      const { 0: client, 1: server } = new WebSocketPair();
      this.ctx.acceptWebSocket(server, [DAEMON_TAG]);
      server.serializeAttachment(
        encodeAttachment({
          ownerKeyHash: auth.ownerKeyHash,
          authKind: auth.kind,
          revalidateAfterMs: auth.revalidateAfterMs,
        }),
      );
      return new Response(null, { status: 101, webSocket: client });
    }

    if (url.pathname === '/internal/status') {
      const auth = await verifyDaemonBearerToken({
        token: extractBearerToken(request.headers.get('authorization')),
        config: parseAuthConfig(this.env),
        cache: this.authCache,
        nowMs,
      });
      if (!auth.ok) {
        return jsonResponse(auth.status, { ok: false, error: auth.error });
      }
      const open = this.openDaemonSockets().map(toPort);
      const connectedByOwner = open.some(
        socket => socket.attachment?.ownerKeyHash === auth.ownerKeyHash,
      );
      return jsonResponse(200, {
        ok: true,
        authKind: auth.kind,
        connected: connectedByOwner,
      });
    }

    if (url.pathname === '/internal/forward') {
      const method = request.method === 'GET' || request.method === 'POST' ? request.method : null;
      if (method === null) {
        return jsonResponse(405, { ok: false, error: 'Method not allowed' });
      }
      const targetPath = request.headers.get('x-relay-path') ?? '';
      const targetQuery = request.headers.get('x-relay-query') ?? '';
      const contentType = request.headers.get('content-type') ?? undefined;
      const authorization = request.headers.get('authorization') ?? undefined;

      const bodyBuffer =
        method === 'POST' ? new Uint8Array(await request.arrayBuffer()) : new Uint8Array(0);
      if (bodyBuffer.byteLength > MAX_RELAY_BODY_BYTES) {
        return jsonResponse(413, { ok: false, error: 'Payload too large (max 20 MiB)' });
      }

      const open = this.openDaemonSockets();
      const lastOpen = open.at(-1);
      const active = lastOpen !== undefined ? toPort(lastOpen) : null;

      const forwarded = await this.tunnel.forwardRequest({
        activeSocket: active,
        method: method satisfies TunnelHttpMethod,
        path: targetPath,
        query: targetQuery,
        ...(contentType !== undefined && { contentType }),
        ...(authorization !== undefined && { authorization }),
        body: bodyBuffer,
        nowMs,
      });

      const bodyBytes = new Uint8Array(forwarded.body);
      return new Response(bodyBytes, {
        status: forwarded.status,
        headers: sanitizeRelayedResponseHeaders(forwarded.contentType),
      });
    }

    return jsonResponse(404, { ok: false, error: 'Not found' });
  }

  override async webSocketMessage(_ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (typeof message !== 'string') return;
    this.tunnel.handleDaemonMessage(message);
  }

  override async webSocketClose(ws: WebSocket): Promise<void> {
    try {
      ws.close();
    } catch {
      // Ignore already-closed sockets.
    }
    const remaining = this.openDaemonSockets().filter(socket => socket !== ws).length;
    this.tunnel.handleDaemonDisconnect(remaining);
  }

  override async webSocketError(ws: WebSocket): Promise<void> {
    try {
      ws.close();
    } catch {
      // Ignore close errors.
    }
    const remaining = this.openDaemonSockets().filter(socket => socket !== ws).length;
    this.tunnel.handleDaemonDisconnect(remaining);
  }
}
