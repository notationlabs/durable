# @notation/durable/cloudflare

`@notation/durable/cloudflare` runs the SQLite runtime on a Durable Object's SQLite storage and claims executions on the object's alarm. This object is the dispatcher. The `workflows` option chooses where each delivery runs. See [Cloudflare Workers](../core/cloudflare.md) for setup.

```ts [src/worker.ts]
import { DispatcherObject, inDispatcher } from "@notation/durable/cloudflare";
import { router } from "./workflows/router";

export class Dispatcher extends DispatcherObject({ workflows: inDispatcher(router) }) {}
```

## DispatcherObject

```ts [@notation/durable/cloudflare]
export function DispatcherObject<Router extends WorkflowRouter>(
  options: DispatcherObjectOptions<Router>
): new (ctx: DurableObjectStateLike, env: any) => DurableObject & {
  readonly durable: ReturnType<typeof createDispatcherObject<Router>>;
  fetch(request: Request): Promise<Response>;
  alarm(): Promise<void>;
};

export type DispatcherObjectOptions<Router extends WorkflowRouter> = {
  workflows: WorkflowDestinations<Router>;
  logger?: Logger;
  basePath?: `/${string}`;
  middleware?: MiddlewareFunction[];
  observationMiddleware?: ObservationMiddlewareFunction[];
  maxWait?: number;
};

export type WorkflowDestinations<Router extends WorkflowRouter> =
  | WorkflowDestination<Router>
  | { [K in keyof Router & string]: WorkflowDestination<Pick<Router, K>> };
```

Returns a Durable Object class that extends `DurableObject` from `cloudflare:workers`. Export the class, or a class that extends it, under the `class_name` in `wrangler.jsonc`.

| Option | Default | Purpose |
| :--- | :--- | :--- |
| `workflows` | required | Where the deliveries run: one destination, such as [`inDispatcher(router)`](#indispatcher), or a map with one destination for each workflow of `Router`. With a map, `/trigger` and the local SDK reject a workflow that has no entry with `400 INVALID_EXECUTION_EVENT`. Entries that hold the same destination object share its limits |
| `logger` | writes to `console` | A pino-compatible logger |
| `basePath` | `""` | Path prefix of the HTTP routes |
| `middleware` | `[]` | Runs before admission on `/trigger` |
| `observationMiddleware` | `[]` | Runs before `/poll`, `/wait`, `/list`, `/events` and `/cancel` |
| `maxWait` | `8000` | Longest a `/wait` request stays open, in milliseconds |

| Member | Behavior |
| :--- | :--- |
| `durable` | The host, such as `this.durable.runtime` for the local SDK. It has the members that [`createDispatcherObject`](#createdispatcherobject) returns. The first read creates the runtime's tables |
| `fetch` | Serves the [HTTP routes](./http.md). Responds `404` to other paths and `405` to methods other than `POST`. A subclass can override it to serve other paths, and call `super.fetch` for the routes |
| `alarm` | Claims due executions, and resolves when no delivery in the object's isolate is in flight or after five minutes. If claiming fails, it sets the alarm to run again; it rejects only when it cannot set the alarm |

## Destination limits

Each destination takes its limits as its last argument, such as `toQueue(binding, { concurrency: 50 })`.

```ts [@notation/durable/cloudflare]
export type DestinationLimits = {
  concurrency?: number;
  leaseDuration?: number;
  maxExpiredDeliveries?: number;
};
```

| Option | Default | Purpose |
| :--- | :--- | :--- |
| `concurrency` | `10` | Most deliveries of this destination that hold a lease at once |
| `leaseDuration` | `60_000`. `toService`: `35_000`, which it does not take as an option | Lease length in milliseconds |
| `maxExpiredDeliveries` | `toService`: `3`. Others: no limit | Consecutive deliveries of one execution that may end with an expired lease before the execution is recorded `failed` |

## inDispatcher

```ts [@notation/durable/cloudflare]
export function inDispatcher<Router extends WorkflowRouter>(
  router: Router,
  limits?: DestinationLimits
): WorkflowDestination<Router>;
```

Runs every delivery in the dispatcher's own isolate. One step that exceeds the CPU limit resets the dispatcher and every delivery in it. A delivery starts after `ctx.storage.sync()`, so a reset during a CPU-bound step still counts as an expired delivery.

## inOtherInstances

```ts [@notation/durable/cloudflare]
export function inOtherInstances<Router extends WorkflowRouter>(
  router: Router,
  limits?: DestinationLimits
): WorkflowDestination<Router>;
```

Runs each delivery in another instance of the dispatcher's class, and the dispatcher waits for it. It is temporary: `toDurableObject` replaces it.

- **Names** – The dispatcher finds the namespace of its own class in `ctx.exports` or `env`, and gets each instance with `idFromName` from its own ID and a slot number. A dispatcher in a jurisdiction creates its instances in the same one.
- **Pool** – A slot runs one delivery at a time, and the dispatcher uses the lowest free slot. So the number of instances is the most deliveries that have run at once, which `concurrency` limits.
- **Storage** – An instance that runs a delivery reads and writes nothing in its own storage. Every runtime call goes to the dispatcher.
- **Stopping** – The dispatcher aborts the instance when the delivery loses its lease. The instance aborts itself when the dispatcher has stopped, which it learns from a call it makes every third of the lease duration.
- **Step records** – The dispatcher sends the execution's step records with each delivery, up to one million characters of them, so the instance replays finished steps without a call. It reads the records beyond that from the dispatcher, one call each.
- **A failed call** – When the call to an instance fails, the dispatcher logs the error. After an error that Cloudflare marks `retryable`, it stops the instance and releases the lease, so the execution is delivered again after the redelivery delay. After any other error, such as a CPU reset, it leaves the lease to expire, which counts towards `maxExpiredDeliveries`.

The class has two more methods, `durableRunDelivery` and `durableStopDelivery`, which the dispatcher calls on these instances. A subclass must not define methods with these names.

A subclass's constructor and field initializers run in every instance, the ones that run deliveries included. Code there that writes to `this.ctx.storage` creates that storage in each of them.

When the dispatcher cannot find the namespace of its own class, the first request fails with an error that says so. Every class in `durable_objects.bindings` of the Worker that exports it is found.

## createDispatcherObject

Builds the host inside `DispatcherObject`, and runs every delivery in the isolate of the object that calls it. Call it directly only to write the Durable Object class yourself. The class must forward `fetch` and `alarm` to it.

```ts [@notation/durable/cloudflare]
export function createDispatcherObject<Router extends WorkflowRouter>(
  ctx: DurableObjectStateLike,
  options: Omit<DispatcherObjectOptions<Router>, "workflows"> & DestinationLimits & { router: Router }
): {
  runtime: SqliteRuntime;
  invoker: Pick<WorkflowInvoker, "workflowEndEmitter">;
  fetch(request: Request): Promise<Response>;
  alarm(): Promise<void>;
};
```

| Member | Behavior |
| :--- | :--- |
| `runtime` | The `SqliteRuntime` over the object's storage, for the local SDK, stores and effects |
| `invoker` | The object's notifier of outcomes; pass it to `createLocalSdk` so `wait` returns as soon as an outcome is recorded |
| `fetch` | As on the class |
| `alarm` | As on the class |

`concurrency`, `leaseDuration` and `maxExpiredDeliveries` are the [limits](#destination-limits) of `inDispatcher`.

`createDispatcherObject` creates the runtime's tables when it is called, so call it in the Durable Object's constructor or a field initializer.

## DurableObjectSqliteDriver

`createDispatcherObject` builds its own driver. Construct one directly to use `SqliteRuntime` on Durable Object storage with your own dispatching:

```ts [@notation/durable/cloudflare]
export class DurableObjectSqliteDriver implements SqliteDriver {
  constructor(storage: DurableObjectStorageLike);
  onCommit: (() => void) | undefined;
  run(sql: string): void;
  query<Row>(sql: string): SqliteStatement<Row>;
  transaction<R>(fn: () => R): R;
  close(): void;
}

export function createSqliteDb(storage: DurableObjectStorageLike): DurableObjectSqliteDriver;
```

The driver differs from the Bun and Node drivers in three ways:

- **Positional parameters** – Durable Object SQL binds by position, so the driver rewrites each `$name` to `?` and orders the values to match.
- **Transactions** – Durable Object SQL rejects `BEGIN` and `COMMIT`, so `transaction` calls `ctx.storage.transactionSync`.
- **`onCommit`** – Called after each transaction commits and after each write outside a transaction, before the caller's next `await`. `createDispatcherObject` uses it to set the alarm in the same turn as the write.

## Storage types

`DurableObjectStateLike` and `DurableObjectStorageLike` list the members of `ctx` and `ctx.storage` that the package uses. `DurableObjectState` and `DurableObjectStorage` from `@cloudflare/workers-types` satisfy them, so the package does not depend on those types:

```ts [@notation/durable/cloudflare]
export interface DurableObjectStorageLike {
  sql: { exec(query: string, ...bindings: any[]): { toArray(): any[] } };
  transactionSync<R>(closure: () => R): R;
  getAlarm(): Promise<number | null>;
  setAlarm(scheduledTime: number | Date): Promise<void>;
  deleteAlarm(): Promise<void>;
  // Awaited before a delivery runs in the object, so a reset cannot discard its claim.
  sync?(): Promise<void>;
}

export interface DurableObjectStateLike {
  storage: DurableObjectStorageLike;
  waitUntil(promise: Promise<unknown>): void;
  // The three below are used only to run deliveries in other instances.
  id?: { toString(): string; jurisdiction?: string };
  exports?: object;
  abort?(reason?: string): void;
}
```
