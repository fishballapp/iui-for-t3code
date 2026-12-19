/** The only module that reads `env`: wires the MachineRelay binding into the HTTP router. */
import { env } from 'cloudflare:workers';
import * as HttpRouter from 'effect/http/HttpRouter';
import * as Layer from 'effect/Layer';
import * as Logger from 'effect/Logger';
import type { Env } from './env';
import { Relays } from './relays';
import { RelayRoutes } from './routes';

export { MachineRelay } from './machine-relay';

const checkoutUrl = env.CHECKOUT_URL?.trim() || undefined;

const { handler } = HttpRouter.toWebHandler(
  RelayRoutes.pipe(
    Layer.provideMerge(
      Relays.layer(env.MACHINE_RELAY, {
        ...(checkoutUrl !== undefined && { checkoutUrl }),
      }),
    ),
    Layer.provideMerge(Logger.layer([Logger.consoleJson])),
  ),
  { disableLogger: true },
);

export default {
  fetch: request => handler(request),
} satisfies ExportedHandler<Env>;
