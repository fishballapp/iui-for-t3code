import {
  base64ToBytes,
  createStreamAssembler,
  decodeTunnelToDaemonFrame,
  encodeResponseFrames,
  encodeTunnelToRelayFrame,
  RELAY_CLOSE_CODES,
} from '@iui-for-t3code/protocol/relay';
import * as Effect from 'effect/Effect';
import * as HttpRouter from 'effect/http/HttpRouter';
import * as Layer from 'effect/Layer';
import * as Option from 'effect/Option';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createMemoryAuthCache,
  POLAR_CACHE_TTL_MS,
  POLAR_NEGATIVE_CACHE_TTL_MS,
  parseAuthConfig,
  verifyDaemonBearerToken,
} from './auth';
import { Relays } from './relays';
import { RelayRoutes } from './routes';
import {
  createMachineTunnel,
  type DaemonSocketPort,
  sanitizeRelayedResponseHeaders,
} from './tunnel';

const MACHINE_ID = '0123456789abcdef0123456789abcdef';

afterEach(() => {
  vi.useRealTimers();
});

describe('verifyDaemonBearerToken', () => {
  it('fails closed when neither RELAY_TOKEN nor Polar config is provided', async () => {
    const result = await verifyDaemonBearerToken({
      token: 'anything',
      config: parseAuthConfig({}),
      cache: createMemoryAuthCache(),
      nowMs: 1_000,
    });
    expect(result).toEqual({
      ok: false,
      status: 503,
      error: 'Relay auth is not configured',
    });
  });

  it('accepts matching static RELAY_TOKEN and rejects mismatches', async () => {
    const config = parseAuthConfig({ RELAY_TOKEN: 'static-secret-xyz' });
    const cache = createMemoryAuthCache();

    const good = await verifyDaemonBearerToken({
      token: 'static-secret-xyz',
      config,
      cache,
      nowMs: 1_000,
    });
    expect(good.ok).toBe(true);
    if (good.ok) {
      expect(good.kind).toBe('static');
      expect(good.revalidateAfterMs).toBe(Number.POSITIVE_INFINITY);
    }

    const bad = await verifyDaemonBearerToken({
      token: 'wrong-secret',
      config,
      cache,
      nowMs: 1_000,
    });
    expect(bad).toEqual({ ok: false, status: 401, error: 'Invalid relay token' });
  });

  it('validates Polar license keys against benefit_id, caches grants, and honors grace on 429', async () => {
    const calls: Array<{ url: string; body: unknown }> = [];
    let polarResponse = () =>
      new Response(JSON.stringify({ status: 'granted', expires_at: null }), { status: 200 });

    const fetchFn: typeof fetch = async (input, init) => {
      calls.push({
        url: String(input),
        body: JSON.parse(String(init?.body ?? 'null')),
      });
      return polarResponse();
    };

    const config = parseAuthConfig({
      POLAR_API_URL: 'https://api.polar.sh',
      POLAR_ORGANIZATION_ID: 'org-fishball',
      POLAR_BENEFIT_ID: 'ben-relay',
    });
    const cache = createMemoryAuthCache();
    const t0 = 1_700_000_000_000;

    // Malformed / too-short keys are rejected locally without hitting Polar.
    const shortKey = await verifyDaemonBearerToken({
      token: 'short',
      config,
      cache,
      nowMs: t0,
      fetchFn,
    });
    expect(shortKey).toEqual({
      ok: false,
      status: 401,
      error: 'Invalid or inactive license key',
    });
    expect(calls).toHaveLength(0);

    const first = await verifyDaemonBearerToken({
      token: 'IUI-polar-key-valid',
      config,
      cache,
      nowMs: t0,
      fetchFn,
    });
    expect(first.ok).toBe(true);
    expect(calls).toEqual([
      {
        url: 'https://api.polar.sh/v1/customer-portal/license-keys/validate',
        body: {
          key: 'IUI-polar-key-valid',
          organization_id: 'org-fishball',
          benefit_id: 'ben-relay',
        },
      },
    ]);

    // Within 1h TTL: served from cache with no second Polar call.
    const cached = await verifyDaemonBearerToken({
      token: 'IUI-polar-key-valid',
      config,
      cache,
      nowMs: t0 + POLAR_CACHE_TTL_MS - 1,
      fetchFn,
    });
    expect(cached.ok).toBe(true);
    expect(calls).toHaveLength(1);

    // After 1h TTL when Polar rate-limits (429): honors 24h grace window.
    polarResponse = () => new Response('rate limited', { status: 429 });
    const graced = await verifyDaemonBearerToken({
      token: 'IUI-polar-key-valid',
      config,
      cache,
      nowMs: t0 + POLAR_CACHE_TTL_MS + 10_000,
      fetchFn,
    });
    expect(graced.ok).toBe(true);
    expect(calls).toHaveLength(2);

    // Revoked key (404) is rejected and negatively cached for 60s.
    polarResponse = () => new Response('not found', { status: 404 });
    const revoked = await verifyDaemonBearerToken({
      token: 'IUI-polar-key-revoked',
      config,
      cache,
      nowMs: t0,
      fetchFn,
    });
    expect(revoked).toEqual({
      ok: false,
      status: 401,
      error: 'Invalid or inactive license key',
    });
    expect(calls).toHaveLength(3);

    const negCached = await verifyDaemonBearerToken({
      token: 'IUI-polar-key-revoked',
      config,
      cache,
      nowMs: t0 + POLAR_NEGATIVE_CACHE_TTL_MS - 1,
      fetchFn,
    });
    expect(negCached.ok).toBe(false);
    expect(calls).toHaveLength(3);
  });
});

describe('createMachineTunnel', () => {
  it('enforces tenant isolation on active machine sockets and supersedes same-owner reconnects', () => {
    const tunnel = createMachineTunnel();
    const closed: Array<{ code?: number; reason?: string }> = [];
    const existing: DaemonSocketPort = {
      attachment: {
        ownerKeyHash: 'owner-a',
        authKind: 'polar',
        revalidateAfterMs: 9_999_999,
      },
      send: () => {},
      close: (code, reason) => closed.push({ code, reason }),
    };

    const hijack = tunnel.checkDaemonUpgrade({
      ownerKeyHash: 'owner-b',
      existingSockets: [existing],
    });
    expect(hijack).toEqual({
      ok: false,
      status: 403,
      error: 'Machine ID is actively connected with a different relay key',
    });
    expect(closed).toHaveLength(0);

    const reconnect = tunnel.checkDaemonUpgrade({
      ownerKeyHash: 'owner-a',
      existingSockets: [existing],
    });
    expect(reconnect).toEqual({ ok: true });
    expect(closed).toEqual([
      { code: RELAY_CLOSE_CODES.superseded, reason: 'Superseded by newer daemon connection' },
    ]);
  });

  it('streams chunked requests and responses across the tunnel without persisting data', async () => {
    const tunnel = createMachineTunnel({ chunkBytes: 48, nextRequestId: () => 'req-chunked' });
    const reqAssembler = createStreamAssembler<{ path: string }>(4096);

    const bigRequest = new Uint8Array(180);
    for (let i = 0; i < bigRequest.length; i++) bigRequest[i] = i & 0xff;
    const bigResponse = new Uint8Array(210);
    for (let i = 0; i < bigResponse.length; i++) bigResponse[i] = (255 - i) & 0xff;

    let receivedBody: Uint8Array | null = null;
    const daemonSocket: DaemonSocketPort = {
      attachment: {
        ownerKeyHash: 'owner-a',
        authKind: 'static',
        revalidateAfterMs: Number.POSITIVE_INFINITY,
      },
      close: () => {},
      send: raw => {
        const decoded = decodeTunnelToDaemonFrame(raw);
        if (Option.isNone(decoded)) throw new Error('Invalid daemon frame');
        const frame = decoded.value;
        if (frame.type === 'req-start') {
          reqAssembler.start(frame.id, { path: frame.path }, frame.totalChunks);
        } else if (frame.type === 'req-chunk') {
          reqAssembler.chunk(frame.id, frame.seq, frame.dataB64);
        } else if (frame.type === 'req-end') {
          const assembled = reqAssembler.end(frame.id);
          if (assembled.kind !== 'complete') throw new Error('Expected assembled request');
          receivedBody = assembled.body;
          const responseFrames = encodeResponseFrames(
            {
              id: frame.id,
              status: 200,
              contentType: 'image/png',
              body: bigResponse,
            },
            48,
          );
          for (const rf of responseFrames) {
            tunnel.handleDaemonMessage(encodeTunnelToRelayFrame(rf));
          }
        } else if (frame.type === 'req') {
          receivedBody = base64ToBytes(frame.bodyB64);
        }
      },
    };

    const result = await tunnel.forwardRequest({
      activeSocket: daemonSocket,
      method: 'POST',
      path: '/sessions/abcd1234/rounds/1/submit',
      query: '',
      contentType: 'text/plain;charset=UTF-8',
      body: bigRequest,
      nowMs: 1_000,
    });

    expect(receivedBody).toEqual(bigRequest);
    expect(result.status).toBe(200);
    expect(result.contentType).toBe('image/png');
    expect(result.body).toEqual(bigResponse);
    expect(tunnel.pendingCount()).toBe(0);
  });

  it('closes Polar sockets for re-authentication when revalidateAfterMs has elapsed', async () => {
    const tunnel = createMachineTunnel();
    const closed: number[] = [];
    const socket: DaemonSocketPort = {
      attachment: {
        ownerKeyHash: 'owner-polar',
        authKind: 'polar',
        revalidateAfterMs: 5_000,
      },
      send: () => {},
      close: code => {
        if (code !== undefined) closed.push(code);
      },
    };

    const response = await tunnel.forwardRequest({
      activeSocket: socket,
      method: 'GET',
      path: '/health',
      query: '',
      body: new Uint8Array(0),
      nowMs: 5_000,
    });

    expect(response.status).toBe(503);
    const body = JSON.parse(new TextDecoder().decode(response.body)) as {
      offline?: boolean;
      retryable?: boolean;
    };
    expect(body.offline).toBe(false);
    expect(body.retryable).toBe(true);
    expect(closed).toEqual([RELAY_CLOSE_CODES.reauthenticate]);
  });

  it('sanitizes relayed response content types to prevent active script execution on relay origin', () => {
    expect(sanitizeRelayedResponseHeaders('application/json; charset=utf-8')).toEqual({
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    });
    expect(sanitizeRelayedResponseHeaders('image/png')).toEqual({
      'content-type': 'image/png',
      'cache-control': 'no-store',
    });
    expect(sanitizeRelayedResponseHeaders('image/svg+xml')).toEqual({
      'content-type': 'application/octet-stream',
      'content-disposition': 'attachment',
      'cache-control': 'no-store',
    });
    expect(sanitizeRelayedResponseHeaders('text/html; charset=utf-8')).toEqual({
      'content-type': 'application/octet-stream',
      'content-disposition': 'attachment',
      'cache-control': 'no-store',
    });
  });

  it('ignores late chunk frames for request ids that are no longer pending', () => {
    const tunnel = createMachineTunnel();
    tunnel.handleDaemonMessage(
      encodeTunnelToRelayFrame({
        type: 'res-start',
        id: 'stale-id',
        status: 200,
        contentType: 'application/json',
        totalChunks: 2,
      }),
    );
    tunnel.handleDaemonMessage(
      encodeTunnelToRelayFrame({
        type: 'res-chunk',
        id: 'stale-id',
        seq: 0,
        dataB64: 'AAAA',
      }),
    );
    expect(tunnel.pendingCount()).toBe(0);
  });

  it('returns 503 when daemon disconnects mid-request and 504 on timeout', async () => {
    vi.useFakeTimers();
    const tunnel = createMachineTunnel({ requestTimeoutMs: 500 });
    const silentSocket: DaemonSocketPort = {
      attachment: {
        ownerKeyHash: 'owner-a',
        authKind: 'static',
        revalidateAfterMs: Number.POSITIVE_INFINITY,
      },
      send: () => {},
      close: () => {},
    };

    const disconnectPromise = tunnel.forwardRequest({
      activeSocket: silentSocket,
      method: 'GET',
      path: '/health',
      query: '',
      body: new Uint8Array(0),
      nowMs: 1_000,
    });
    tunnel.handleDaemonDisconnect(0);
    const disconnectRes = await disconnectPromise;
    expect(disconnectRes.status).toBe(503);

    const timeoutPromise = tunnel.forwardRequest({
      activeSocket: silentSocket,
      method: 'GET',
      path: '/health',
      query: '',
      body: new Uint8Array(0),
      nowMs: 1_000,
    });
    await vi.advanceTimersByTimeAsync(500);
    const timeoutRes = await timeoutPromise;
    expect(timeoutRes.status).toBe(504);
    expect(tunnel.pendingCount()).toBe(0);
  });
});

describe('RelayRoutes', () => {
  const buildHandler = (
    forwardMock: (machineId: string, request: Request) => Promise<Response>,
  ) => {
    const fakeRelays = Layer.succeed(
      Relays,
      Relays.of({
        connectDaemon: () => {
          throw new Error('unexpected connectDaemon');
        },
        daemonStatus: () => {
          throw new Error('unexpected daemonStatus');
        },
        forwardBrowser: (machineId, request) =>
          Effect.promise(() => forwardMock(machineId, request)),
      }),
    );
    return HttpRouter.toWebHandler(RelayRoutes.pipe(Layer.provideMerge(fakeRelays)), {
      disableLogger: true,
    }).handler;
  };

  it('redirects GET / to the GitHub repository page', async () => {
    const handler = buildHandler(async () => new Response('{}', { status: 200 }));
    const res = await handler(new Request('https://iui-for-t3code.fsh.ba/'));
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('https://github.com/fishballapp/iui-for-t3code');
  });

  it('rejects disallowed subpaths like /shutdown and forwards allowed round routes with CORS', async () => {
    let forwardedCount = 0;
    const handler = buildHandler(async (machineId, req) => {
      forwardedCount += 1;
      expect(machineId).toBe(MACHINE_ID);
      expect(req.headers.get('x-relay-path')).toBe('/sessions/abcd1234/rounds/1/submit');
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    const blocked = await handler(
      new Request(`https://iui-for-t3code.fsh.ba/v1/r/${MACHINE_ID}/shutdown`, { method: 'POST' }),
    );
    expect(blocked.status).toBe(404);
    expect(forwardedCount).toBe(0);

    const badMachine = await handler(
      new Request('https://iui-for-t3code.fsh.ba/v1/r/not-hex/health', { method: 'GET' }),
    );
    expect(badMachine.status).toBe(400);
    expect(forwardedCount).toBe(0);

    const allowed = await handler(
      new Request(
        `https://iui-for-t3code.fsh.ba/v1/r/${MACHINE_ID}/sessions/abcd1234/rounds/1/submit?token=leaked`,
        {
          method: 'POST',
          headers: { 'content-type': 'text/plain;charset=UTF-8' },
          body: JSON.stringify({ token: 'tok', answers: {} }),
        },
      ),
    );
    expect(allowed.status).toBe(200);
    expect(allowed.headers.get('access-control-allow-origin')).toBe('*');
    expect(allowed.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox");
    expect(forwardedCount).toBe(1);

    const tooLongHeader = await handler(
      new Request(
        `https://iui-for-t3code.fsh.ba/v1/r/${MACHINE_ID}/sessions/abcd1234/rounds/1/submit`,
        {
          method: 'POST',
          headers: { 'content-type': 'x'.repeat(300) },
          body: '{}',
        },
      ),
    );
    expect(tooLongHeader.status).toBe(400);
    expect(forwardedCount).toBe(1);
  });

  it('strips query strings on relayed session paths while preserving /health query', async () => {
    const seenQueries: Array<{ path: string | null; query: string | null }> = [];
    const handler = buildHandler(async (_machineId, req) => {
      seenQueries.push({
        path: req.headers.get('x-relay-path'),
        query: req.headers.get('x-relay-query'),
      });
      return new Response('{}', {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    await handler(
      new Request(
        `https://iui-for-t3code.fsh.ba/v1/r/${MACHINE_ID}/health?machineId=${MACHINE_ID}`,
      ),
    );
    await handler(
      new Request(
        `https://iui-for-t3code.fsh.ba/v1/r/${MACHINE_ID}/sessions/abcd1234/rounds/1/assets/pic.png?token=should-strip`,
      ),
    );

    expect(seenQueries).toEqual([
      { path: '/health', query: `?machineId=${MACHINE_ID}` },
      { path: '/sessions/abcd1234/rounds/1/assets/pic.png', query: '' },
    ]);
  });

  it('forwards POST /callbacks/:id with query stripped and headers preserved, and blocks non-POST or subpaths', async () => {
    const forwarded: Array<{
      path: string | null;
      query: string | null;
      contentType: string | null;
      authorization: string | null;
      body: Uint8Array;
    }> = [];
    const handler = buildHandler(async (_machineId, req) => {
      forwarded.push({
        path: req.headers.get('x-relay-path'),
        query: req.headers.get('x-relay-query'),
        contentType: req.headers.get('content-type'),
        authorization: req.headers.get('authorization'),
        body: new Uint8Array(await req.arrayBuffer()),
      });
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    const getBlocked = await handler(
      new Request(`https://iui-for-t3code.fsh.ba/v1/r/${MACHINE_ID}/callbacks/cb-a1b2c3d4e5f6`, {
        method: 'GET',
      }),
    );
    expect(getBlocked.status).toBe(404);

    const subpathBlocked = await handler(
      new Request(
        `https://iui-for-t3code.fsh.ba/v1/r/${MACHINE_ID}/callbacks/cb-a1b2c3d4e5f6/status`,
        { method: 'POST' },
      ),
    );
    expect(subpathBlocked.status).toBe(404);

    const rawBytes = new Uint8Array([0x00, 0x01, 0xfe, 0xff]);
    const allowed = await handler(
      new Request(
        `https://iui-for-t3code.fsh.ba/v1/r/${MACHINE_ID}/callbacks/cb-a1b2c3d4e5f6?token=leaked`,
        {
          method: 'POST',
          headers: {
            authorization: 'Bearer cb-secret-token',
            'content-type': 'application/octet-stream',
          },
          body: rawBytes,
        },
      ),
    );
    expect(allowed.status).toBe(200);
    expect(allowed.headers.get('access-control-allow-origin')).toBe('*');
    expect(allowed.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox");
    expect(forwarded).toEqual([
      {
        path: '/callbacks/cb-a1b2c3d4e5f6',
        query: '',
        contentType: 'application/octet-stream',
        authorization: 'Bearer cb-secret-token',
        body: rawBytes,
      },
    ]);
  });
});
