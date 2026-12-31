/**
 * The part of a Durable Object's `ctx.storage` that the driver and the host
 * use. `DurableObjectStorage` from `@cloudflare/workers-types` satisfies it.
 */
export interface DurableObjectStorageLike {
  sql: {
    exec(query: string, ...bindings: any[]): { toArray(): any[] };
  };
  transactionSync<R>(closure: () => R): R;
  getAlarm(): Promise<number | null>;
  setAlarm(scheduledTime: number | Date): Promise<void>;
  deleteAlarm(): Promise<void>;
  /** Resolves when every write so far is durable. Awaited before a delivery runs in the object. */
  sync?(): Promise<void>;
}

/** The part of a Durable Object's `ctx` that the host uses. */
export interface DurableObjectStateLike {
  storage: DurableObjectStorageLike;
  waitUntil(promise: Promise<unknown>): void;
  /** The object's ID, which a dispatcher sends with its deliveries. */
  id: { toString(): string; jurisdiction?: string };
  /** Called to stop a delivery that this instance runs for a dispatcher. */
  abort?(reason?: string): void;
  /** The exports of the Worker's main module, as bindings. */
  readonly exports?: object;
}

/** The part of a `WorkerEntrypoint`'s `ctx` that this package uses. */
export interface EntrypointContextLike {
  waitUntil(promise: Promise<unknown>): void;
  readonly exports?: object;
  readonly props?: unknown;
}

/** The part of a Durable Object namespace that the destinations and the delivery classes use. */
export interface DurableObjectNamespaceLike {
  idFromString(id: string): unknown;
  idFromName(name: string): unknown;
  get(id: unknown): unknown;
  jurisdiction?(jurisdiction: string): DurableObjectNamespaceLike;
}

/**
 * Returns `binding`. Throws a `TypeError` if `binding` is missing or has no
 * method called `method`. This happens, for example, when the function that
 * reads the binding from `env` uses a name that the Worker does not have.
 * Without this check, every delivery would fail and be retried, and only the
 * logs would show the reason.
 */
export function requireBinding<T>(binding: T, method: string, description: string): T {
  if (typeof (binding as Record<string, unknown> | undefined)?.[method] !== "function") {
    throw new TypeError(
      `${description} is missing or has no ${method} method. ` +
        "Check the binding name that is read from env, and the bindings in the Wrangler config."
    );
  }
  return binding;
}
