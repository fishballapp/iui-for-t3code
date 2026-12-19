import {
  isAllowedRelaySubpath,
  MAX_RELAY_BODY_BYTES,
  MachineIdSchema,
  type TunnelHttpMethod,
} from '@iui-for-t3code/protocol/relay';
import * as Effect from 'effect/Effect';
import * as HttpRouter from 'effect/http/HttpRouter';
import * as HttpServerRequest from 'effect/http/HttpServerRequest';
import * as HttpServerResponse from 'effect/http/HttpServerResponse';
import * as Layer from 'effect/Layer';
import * as Option from 'effect/Option';
import * as Schema from 'effect/Schema';
import { Relays } from './relays';

const CORS_HEADERS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers': 'Content-Type, Authorization',
  'cache-control': 'no-store',
  'content-security-policy': "default-src 'none'; sandbox",
  'x-content-type-options': 'nosniff',
} as const;

const MAX_HEALTH_QUERY_LENGTH = 128;
const MAX_CONTENT_TYPE_LENGTH = 256;
const MAX_AUTHORIZATION_LENGTH = 512;

const MachineParamsSchema = Schema.Struct({
  machineId: MachineIdSchema,
});

const decodeMachineId = Schema.decodeUnknownOption(MachineIdSchema);

const jsonWithCors = (status: number, payload: Record<string, unknown>) =>
  HttpServerResponse.jsonUnsafe(payload, { status, headers: CORS_HEADERS });

const withCorsHeaders = (upstream: Response): Response => {
  const headers = new Headers(upstream.headers);
  for (const [key, value] of Object.entries(CORS_HEADERS)) {
    headers.set(key, value);
  }
  return new Response(upstream.body, { status: upstream.status, headers });
};

const RootRoute = HttpRouter.add(
  'GET',
  '/',
  Effect.gen(function* () {
    const relays = yield* Relays;
    return jsonWithCors(200, {
      ok: true,
      service: 'iui-for-t3code-relay',
      docs: 'https://github.com/fishballapp/iui-for-t3code',
      ...(relays.checkoutUrl !== undefined && { checkoutUrl: relays.checkoutUrl }),
    });
  }),
);

const HealthRoute = HttpRouter.add(
  'GET',
  '/health',
  Effect.succeed(jsonWithCors(200, { ok: true, service: 'iui-for-t3code-relay' })),
);

const CatchAllRoute = HttpRouter.add(
  '*',
  '/*',
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    if (request.method === 'OPTIONS') {
      return HttpServerResponse.empty({
        status: 204,
        headers: {
          ...CORS_HEADERS,
          'access-control-max-age': '600',
        },
      });
    }
    return jsonWithCors(404, { ok: false, error: 'Not found' });
  }),
);

const DaemonWsRoute = HttpRouter.add(
  'GET',
  '/v1/machines/:machineId/ws',
  Effect.gen(function* () {
    const { machineId } = yield* HttpRouter.schemaPathParams(MachineParamsSchema);
    const request = yield* HttpServerRequest.HttpServerRequest;
    if (request.headers.upgrade?.toLowerCase() !== 'websocket') {
      return jsonWithCors(426, { ok: false, error: 'Expected WebSocket upgrade' });
    }
    const webRequest = yield* HttpServerRequest.toWeb(request).pipe(Effect.orDie);
    const response = yield* (yield* Relays).connectDaemon(machineId, webRequest);
    if (response.status === 101) return HttpServerResponse.raw(response);
    return HttpServerResponse.raw(withCorsHeaders(response));
  }).pipe(
    Effect.catchTag('SchemaError', () =>
      Effect.succeed(jsonWithCors(400, { ok: false, error: 'Invalid machineId' })),
    ),
  ),
);

const DaemonStatusRoute = HttpRouter.add(
  'GET',
  '/v1/machines/:machineId/status',
  Effect.gen(function* () {
    const { machineId } = yield* HttpRouter.schemaPathParams(MachineParamsSchema);
    const request = yield* HttpServerRequest.HttpServerRequest;
    const webRequest = yield* HttpServerRequest.toWeb(request).pipe(Effect.orDie);
    const response = yield* (yield* Relays).daemonStatus(machineId, webRequest);
    return HttpServerResponse.raw(withCorsHeaders(response));
  }).pipe(
    Effect.catchTag('SchemaError', () =>
      Effect.succeed(jsonWithCors(400, { ok: false, error: 'Invalid machineId' })),
    ),
  ),
);

const handleBrowserRelay = (method: TunnelHttpMethod) =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const webRequest = yield* HttpServerRequest.toWeb(request).pipe(Effect.orDie);
    const parsedUrl = new URL(webRequest.url);

    // Expect `/v1/r/:machineId/<subpath>`
    const match = /^\/v1\/r\/([^/]+)(\/.*)$/u.exec(parsedUrl.pathname);
    if (match === null) {
      return jsonWithCors(404, { ok: false, error: 'Not found' });
    }
    const rawMachineId = match[1];
    const subpath = match[2];
    if (rawMachineId === undefined || subpath === undefined) {
      return jsonWithCors(404, { ok: false, error: 'Not found' });
    }

    const machineId = decodeMachineId(rawMachineId);
    if (Option.isNone(machineId)) {
      return jsonWithCors(400, { ok: false, error: 'Invalid machineId' });
    }
    if (!isAllowedRelaySubpath(method, subpath)) {
      return jsonWithCors(404, { ok: false, error: 'Route not allowed through relay' });
    }

    const contentLengthHeader = webRequest.headers.get('content-length');
    if (contentLengthHeader !== null) {
      const declaredLength = Number(contentLengthHeader);
      if (Number.isFinite(declaredLength) && declaredLength > MAX_RELAY_BODY_BYTES) {
        return jsonWithCors(413, { ok: false, error: 'Payload too large (max 20 MiB)' });
      }
    }

    const relayQuery = subpath === '/health' ? parsedUrl.search : '';
    if (relayQuery.length > MAX_HEALTH_QUERY_LENGTH) {
      return jsonWithCors(414, { ok: false, error: 'Query string too long' });
    }
    const contentType = webRequest.headers.get('content-type');
    if (contentType !== null && contentType.length > MAX_CONTENT_TYPE_LENGTH) {
      return jsonWithCors(400, { ok: false, error: 'Content-Type header too long' });
    }
    const authorization = webRequest.headers.get('authorization');
    if (authorization !== null && authorization.length > MAX_AUTHORIZATION_LENGTH) {
      return jsonWithCors(400, { ok: false, error: 'Authorization header too long' });
    }

    const forwardHeaders = new Headers();
    forwardHeaders.set('x-relay-path', subpath);
    forwardHeaders.set('x-relay-query', relayQuery);
    if (contentType !== null) forwardHeaders.set('content-type', contentType);
    if (authorization !== null) forwardHeaders.set('authorization', authorization);

    const body =
      method === 'POST'
        ? yield* Effect.tryPromise(() => webRequest.arrayBuffer()).pipe(Effect.orDie)
        : undefined;
    if (body !== undefined && body.byteLength > MAX_RELAY_BODY_BYTES) {
      return jsonWithCors(413, { ok: false, error: 'Payload too large (max 20 MiB)' });
    }

    const forwardRequest = new Request('https://machine-relay.internal/internal/forward', {
      method,
      headers: forwardHeaders,
      ...(body !== undefined && { body }),
    });

    const upstream = yield* (yield* Relays).forwardBrowser(machineId.value, forwardRequest);
    return HttpServerResponse.raw(withCorsHeaders(upstream));
  });

const BrowserGetRoute = HttpRouter.add('GET', '/v1/r/*', handleBrowserRelay('GET'));
const BrowserPostRoute = HttpRouter.add('POST', '/v1/r/*', handleBrowserRelay('POST'));

export const RelayRoutes = Layer.mergeAll(
  RootRoute,
  HealthRoute,
  DaemonWsRoute,
  DaemonStatusRoute,
  BrowserGetRoute,
  BrowserPostRoute,
  CatchAllRoute,
);
