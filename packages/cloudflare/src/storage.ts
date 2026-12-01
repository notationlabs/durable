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
  id?: { toString(): string; jurisdiction?: string };
  /** Called to stop a delivery that this instance runs for a dispatcher. */
  abort?(reason?: string): void;
}

/** The part of a Durable Object namespace that the destinations and the delivery classes use. */
export interface DurableObjectNamespaceLike {
  idFromString(id: string): unknown;
  idFromName(name: string): unknown;
  get(id: unknown): unknown;
  jurisdiction?(jurisdiction: string): DurableObjectNamespaceLike;
}
