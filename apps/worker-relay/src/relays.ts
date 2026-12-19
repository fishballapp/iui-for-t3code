import * as Context from 'effect/Context';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import type { Env } from './env';

export type RelayMeta = {
  readonly checkoutUrl?: string;
};

/** Platform edge over `MachineRelay` Durable Objects and public metadata. */
export class Relays extends Context.Service<
  Relays,
  {
    readonly checkoutUrl: string | undefined;
    readonly connectDaemon: (machineId: string, request: Request) => Effect.Effect<Response>;
    readonly daemonStatus: (machineId: string, request: Request) => Effect.Effect<Response>;
    readonly forwardBrowser: (machineId: string, request: Request) => Effect.Effect<Response>;
  }
>()('@iui-for-t3code/worker-relay/Relays') {
  static readonly layer = (namespace: Env['MACHINE_RELAY'], meta: RelayMeta = {}) =>
    Layer.succeed(
      Relays,
      Relays.of({
        checkoutUrl: meta.checkoutUrl,
        connectDaemon: Effect.fn('Relays.connectDaemon')(function* (machineId, request) {
          const headers = new Headers(request.headers);
          const stub = namespace.get(namespace.idFromName(machineId));
          const upstream = yield* Effect.tryPromise(() =>
            stub.fetch('https://machine-relay.internal/internal/ws', {
              method: 'GET',
              headers,
            }),
          ).pipe(Effect.orDie);
          if (upstream.status === 101 && upstream.webSocket !== null) {
            return new Response(null, {
              status: 101,
              headers: upstream.headers,
              webSocket: upstream.webSocket,
            });
          }
          return new Response(upstream.body, {
            status: upstream.status,
            headers: upstream.headers,
          });
        }),
        daemonStatus: Effect.fn('Relays.daemonStatus')(function* (machineId, request) {
          const headers = new Headers();
          const auth = request.headers.get('authorization');
          if (auth !== null) headers.set('authorization', auth);
          const stub = namespace.get(namespace.idFromName(machineId));
          const upstream = yield* Effect.tryPromise(() =>
            stub.fetch('https://machine-relay.internal/internal/status', {
              method: 'GET',
              headers,
            }),
          ).pipe(Effect.orDie);
          return new Response(upstream.body, {
            status: upstream.status,
            headers: upstream.headers,
          });
        }),
        forwardBrowser: Effect.fn('Relays.forwardBrowser')(function* (machineId, request) {
          const stub = namespace.get(namespace.idFromName(machineId));
          const upstream = yield* Effect.tryPromise(() => stub.fetch(request)).pipe(Effect.orDie);
          return new Response(upstream.body, {
            status: upstream.status,
            headers: upstream.headers,
          });
        }),
      }),
    );
}
