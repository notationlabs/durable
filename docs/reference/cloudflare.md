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

## toDurableObject

```ts [@notation/durable/cloudflare]
export function toDurableObject<Router extends WorkflowRouter>(
  binding: (env: any) => DurableObjectNamespaceLike,
  limits?: DestinationLimits
): WorkflowDestination<Router>;
```

Runs each delivery in an instance of a [`WorkflowObject`](#workflowobject) class. `binding` returns the namespace of that class from the dispatcher's `env`. The dispatcher calls the instance once to start the delivery and does not wait for it.

- **Names** – The dispatcher gets each instance with `idFromName` from its own ID and a slot number. A dispatcher in a jurisdiction creates its instances in the same one.
- **Pool** – An instance runs one delivery at a time, and the dispatcher uses the lowest free slot. An instance that still runs a delivery refuses a new one, and the dispatcher tries the next slot. This happens after the dispatcher restarts, because a new instance of the dispatcher does not know which slots are busy.
- **Lease** – The delivery renews its lease every third of `leaseDuration`. These calls also keep the instance running while a step waits.
- **Stopping** – When a reply from the dispatcher says that the lease is lost or that the execution was cancelled, the instance aborts itself. The dispatcher also aborts the instance of a delivery whose lease it finds lost, cancelled or expired, before it uses the slot again.
- **Step records** – The dispatcher sends the execution's step records with each delivery, up to one million characters of them, so the instance replays finished steps without a call. It reads the records beyond that from the dispatcher, one call each.
- **A reset** – When Cloudflare resets an instance, such as after a CPU limit, its delivery reports nothing. The lease expires, which counts towards `maxExpiredDeliveries`.

## WorkflowObject

```ts [@notation/durable/cloudflare]
export function WorkflowObject<Router extends WorkflowRouter>(options: {
  router: Router;
  dispatcher: (env: any) => DurableObjectNamespaceLike;
  logger?: Logger;
}): new (ctx: any, env: any) => DurableObject & WorkflowObjectMethods;
```

Returns the Durable Object class that runs the deliveries of `toDurableObject`. `router` holds the workflows that it runs, and `dispatcher` returns the namespace of the dispatcher's class from this class's `env`. An instance stores nothing: every step result goes to the dispatcher. The delivery runs under `ctx.waitUntil` after the call that started it has returned.

The class has two methods, `durableStartDelivery` and `durableStopDelivery`, which the dispatcher calls. A subclass must not define methods with these names.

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
  // Used by destinations outside the dispatcher and by WorkflowObject.
  id?: { toString(): string; jurisdiction?: string };
  abort?(reason?: string): void;
}
```
