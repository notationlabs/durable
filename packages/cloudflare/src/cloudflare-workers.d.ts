declare module "cloudflare:workers" {
  // Declare only the parts of these classes that this package uses. A
  // Worker's own types declare the whole module, and the published types of
  // this package import from that declaration.
  export abstract class DurableObject<Env = unknown> {
    protected ctx: import("./storage").DurableObjectStateLike;
    protected env: Env;
    constructor(ctx: import("./storage").DurableObjectStateLike, env: Env);
  }

  export abstract class WorkerEntrypoint<Env = unknown> {
    protected ctx: { waitUntil(promise: Promise<unknown>): void };
    protected env: Env;
    constructor(ctx: { waitUntil(promise: Promise<unknown>): void }, env: Env);
  }
}
