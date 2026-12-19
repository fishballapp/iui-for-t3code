import { bindings, defineConfig, exports } from 'cf/config';

export default defineConfig(({ mode }) => ({
  accountId: 'ef1db00eff7bafcb12e7acb5754d1377',
  worker: {
    name: 'iui-for-t3code-relay',
    entrypoint: './src/index.ts',
    compatibilityDate: '2026-12-01',
    // Prevent incoming Request.signal aborts from interrupting Effect request fibers (default
    // flipped on 2026-11-17). `nodejs_compat` is on by default from 2026-08-04.
    compatibilityFlags: ['disable_request_signal'],
    // Attached on production builds only so `cf dev` answers local requests on localhost.
    ...(mode !== 'development' && mode !== 'test' && { domains: ['iui-for-t3code.fsh.ba'] }),
    workersDev: false,
    previewUrls: false,
    // Keep invocation logs off so client IPs and request metadata are not retained in telemetry.
    observability: {
      enabled: true,
      logs: { invocationLogs: false },
    },
    exports: {
      MachineRelay: exports.durableObject({ storage: 'sqlite' }),
    },
    env: {
      // One live-only tunnel coordinator per machineId: holds the daemon's hibernated WebSocket.
      MACHINE_RELAY: bindings.durableObject({
        worker: 'iui-for-t3code-relay',
        exportName: 'MachineRelay',
      }),
      POLAR_API_URL: bindings.text('https://api.polar.sh'),
      // Optional runtime secrets (loaded via baymutt/varlock in prod, .dev.vars locally).
      RELAY_TOKEN: bindings.secret(),
      POLAR_ORGANIZATION_ID: bindings.secret(),
      POLAR_BENEFIT_ID: bindings.secret(),
      CHECKOUT_URL: bindings.secret(),
    },
  },
}));
