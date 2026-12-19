export type Env = {
  readonly MACHINE_RELAY: DurableObjectNamespace;
  readonly RELAY_TOKEN?: string;
  readonly POLAR_API_URL?: string;
  readonly POLAR_ORGANIZATION_ID?: string;
  readonly POLAR_BENEFIT_ID?: string;
  readonly CHECKOUT_URL?: string;
};

declare global {
  namespace Cloudflare {
    interface Env extends WorkerBindings {}
  }
}
type WorkerBindings = Env;
