# @notation/durable/cloudflare

`@notation/durable/cloudflare` runs Notation Durable on Cloudflare Workers by backing `SqliteRuntime` with a Durable Object's SQLite storage and claiming due [executions]{term} on the object's alarm. It also exports `RuntimeObject` and `runtimeFetch` for hosting [Cloudflare coordination](../environments/cloudflare-coordination.md). For setup and destination trade-offs, see [Cloudflare Execution](../environments/cloudflare-execution.md).

```ts [src/worker.ts]
import { DispatcherObject, inDispatcher } from "@notation/durable/cloudflare";
import { router } from "./workflows/router";

export class Dispatcher extends DispatcherObject({ workflows: inDispatcher(router) }) {}
```

## DispatcherObject

Returns a Durable Object class extending `DurableObject` from `cloudflare:workers`:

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

| Option | Description |
| :--- | :--- |
| `workflows` | Required destination or per-workflow destination map for `Router` |
| `logger` | Pino-compatible logger |
| `basePath` | Path prefix for the HTTP routes |
| `middleware` | Middleware running before [admission]{term} on `/trigger` |
| `observationMiddleware` | Middleware running before `/poll`, `/wait`, `/list`, `/events`, and `/cancel` |
| `maxWait` | Longest time a `/wait` request stays open in milliseconds |

`logger` defaults to a console logger, `basePath` defaults to `""`, `middleware` and `observationMiddleware` default to empty arrays, and `maxWait` defaults to 8,000 ms.

When `workflows` is a map, triggering an unmapped workflow returns `400 INVALID_EXECUTION_EVENT` on HTTP and local SDK calls, and throws `WorkflowStartError` with code `INVALID_START_PARAMETERS` from `step.start`. Map entries sharing the same destination object share its limits.

| Member | Behavior |
| :--- | :--- |
| `durable` | Host object exposing `runtime`, `invoker`, `deliveries`, `fetch`, and `alarm` |
| `fetch` | Serves the Durable [HTTP routes](./http.md) and returns `404` or `405` otherwise |
| `alarm` | Claims due executions and starts [deliveries]{term} on the object's alarm |

Reading `durable` for the first time initializes the SQLite tables and validates destination bindings, throwing `TypeError` if a required binding is missing. The binding of `toService` is an exception, because it is read for each delivery. `DispatcherObject` throws `RangeError` when any destination limit is out of range.

The generated class reserves four RPC methods for remote deliveries: `durableBeginDelivery`, `durableDeliveryCall`, `durableRenewDelivery`, and `durableReportDelivery`. Do not define subclass methods with those names.

A remote delivery can read and write only the steps of its own execution. The dispatcher refuses a step call about another execution. A delivery of `toDurableObject` or `toService` cannot use the lease of another delivery, because its [`DispatcherConnection`](#dispatcherconnection) always uses its own. A Queue consumer has a binding to the namespace of the dispatcher, so it can call every dispatcher with any lease. The dispatcher checks only step calls in this way. A delivery can use every store of its dispatcher, and its other calls can name another execution. So give code that you do not trust [a dispatcher and an isolate of its own](../environments/cloudflare-execution.md#the-connection-to-the-dispatcher).

Remote destinations start only from `alarm` in its first turn so chains of calls do not hit Cloudflare's subrequest depth limit. `inDispatcher` deliveries start in the same turn as a write.

## DispatcherConnection

The `WorkerEntrypoint` class through which a delivery of [`toDurableObject`](#todurableobject) or [`toService`](#toservice) calls its dispatcher. Export it from the main module of the dispatcher's Worker, under this name:

```ts [src/worker.ts]
export { DispatcherConnection } from "@notation/durable/cloudflare";
```

The dispatcher makes a connection for each delivery from [`ctx.exports`](https://developers.cloudflare.com/workers/runtime-apis/context/#exports), which needs a compatibility date of 2025-11-17 or later. The connection calls only that dispatcher, only under the lease of that delivery, and only to use the runtime, to renew the lease and to report the outcome. It works after the dispatcher has been reset.

If the Worker does not export the class, the first read of `durable` throws `TypeError`. `inDispatcher` and `toQueue` do not use it.

## Destination limits

Every destination helper accepts a `DestinationLimits` object as its last argument:

```ts [@notation/durable/cloudflare]
export type DestinationLimits = {
  concurrency?: number;
  leaseDuration?: number;
  maxExpiredDeliveries?: number;
};

export interface WorkflowDestination<Router extends WorkflowRouter = WorkflowRouter> {
  readonly router?: Router;
  readonly limits?: DestinationLimits;
  readonly deliveryLimitHint?: string;
  connect(dispatcher: DispatcherContext): Destination;
}
```

| Option | Description |
| :--- | :--- |
| `concurrency` | Positive integer capping simultaneous [leased]{term="lease"} deliveries for this destination |
| `leaseDuration` | Positive lease lifetime in milliseconds unless renewed |
| `maxExpiredDeliveries` | Positive integer capping consecutive expired deliveries before failing with `DeliveryLimitError` |

`concurrency` defaults to 10. `leaseDuration` defaults to 60,000 ms (renewed every third of the lease) and is omitted on `toService`, which uses a fixed non-renewing 35,000 ms lease. `maxExpiredDeliveries` defaults to 3 on `toService` and unlimited on other destinations.

`deliveryLimitHint` appends destination-specific guidance to `DeliveryLimitError` messages. `connect` is called once per dispatcher instance.

## inDispatcher

Runs deliveries in the dispatcher's own isolate:

```ts [@notation/durable/cloudflare]
export function inDispatcher<Router extends WorkflowRouter>(
  router: Router,
  limits?: DestinationLimits
): WorkflowDestination<Router>;
```

One step exceeding the CPU limit resets the dispatcher and every delivery in it. Each delivery awaits `ctx.storage.sync()` before running workflow code so a CPU reset still counts as an expired delivery.

## toDurableObject

Runs each delivery in a pooled [`WorkflowObject`](#workflowobject) instance:

```ts [@notation/durable/cloudflare]
export function toDurableObject<Router extends WorkflowRouter>(
  binding: (env: any) => DurableObjectNamespaceLike,
  limits?: DestinationLimits
): WorkflowDestination<Router>;
```

`binding` reads the `WorkflowObject` namespace from the dispatcher's `env`. The dispatcher starts the delivery without waiting for it to finish.

- **Instance pool** – Instances are named `` `${dispatcherId}/${slot}` `` using the lowest free slot number across all `toDurableObject` destinations on the dispatcher, in the dispatcher's jurisdiction when set.
- **Lease renewal** – Deliveries renew every third of `leaseDuration`. Keep `leaseDuration` at 180,000 ms or less so renewals keep long-waiting steps alive past Cloudflare's inactivity timeout.
- **Stopping** – When a lease is lost, cancelled, or expired, the dispatcher calls `durableStopDelivery` without waiting, and the instance aborts itself when its current lease matches.
- **Step replay** – Up to one million characters of recorded step results are sent with the start request; remaining records are fetched from the dispatcher on demand.

## WorkflowObject

Returns the Durable Object class that executes `toDurableObject` deliveries:

```ts [@notation/durable/cloudflare]
export function WorkflowObject<Router extends WorkflowRouter>(options: {
  router: Router;
  logger?: Logger;
}): new (ctx: any, env: any) => DurableObject & WorkflowObjectMethods;
```

| Option | Description |
| :--- | :--- |
| `router` | Workflow router executed by this Durable Object |
| `logger` | Pino-compatible logger |

`logger` defaults to a `console` logger. Instances store no local state and run deliveries under `ctx.waitUntil` with no `handOverAfter` cap.

The class defines `durableStartDelivery(request, dispatcher)` and `durableStopDelivery(lease)`. Do not override those method names. `durableStartDelivery` throws [`DeliveryProtocolError`](#deliveryprotocolerror) on protocol mismatch.

## toService

Runs each delivery in a stateless Worker exporting [`WorkflowService`](#workflowservice):

```ts [@notation/durable/cloudflare]
export function toService<Router extends WorkflowRouter>(
  binding: (env: any, delivery: ServiceDelivery) => DeliveryStarter,
  limits?: Omit<DestinationLimits, "leaseDuration">
): WorkflowDestination<Router>;

export type ServiceDelivery = {
  ctx: any;
  workflowId: string;
  executionId: string;
};
```

`binding` returns the service binding for one delivery. `env` and `ctx` are those of the dispatcher. `toService` calls `binding` for each delivery, so it can [choose another Worker for each one](../environments/cloudflare-execution.md#a-worker-for-each-delivery). It must return synchronously. If it returns no binding, the delivery fails to start with a `TypeError` in the log, and the dispatcher tries again later.

- **Fixed lease** – Leases last 35,000 ms without renewal because Cloudflare stops service deliveries after 30 s.
- **Default expiry cap** – `maxExpiredDeliveries` defaults to 3 so steps exceeding 30 s fail with a `DeliveryLimitError` recommending `toQueue` or `toDurableObject`.
- **Stopping** – The dispatcher cannot abort a running service delivery directly; replies to step calls inform the delivery when its lease is no longer valid.

## WorkflowService

Returns the `WorkerEntrypoint` class that executes `toService` deliveries:

```ts [@notation/durable/cloudflare]
export function WorkflowService<Router extends WorkflowRouter>(options: {
  router: Router;
  handOverAfter?: number;
  logger?: Logger;
}): new (ctx: any, env: any) => WorkerEntrypoint & DeliveryStarter;
```

| Option | Description |
| :--- | :--- |
| `router` | Workflow router executed by this Worker |
| `handOverAfter` | Milliseconds before handing over at the next step boundary |
| `logger` | Pino-compatible logger |

`handOverAfter` defaults to 15,000 ms and must be between 0 and 30,000 (exclusive), or `WorkflowService` throws `RangeError`. `logger` defaults to a console logger.

The class defines `durableStartDelivery`, which schedules execution under `ctx.waitUntil` and returns immediately. It throws [`DeliveryProtocolError`](#deliveryprotocolerror) on protocol mismatch. One service Worker can serve any number of dispatchers.

## toQueue

Sends one Queue message per delivery to be executed by [`workflowQueueConsumer`](#workflowqueueconsumer):

```ts [@notation/durable/cloudflare]
export function toQueue<Router extends WorkflowRouter>(
  queue: (env: any) => QueueLike,
  limits?: DestinationLimits
): WorkflowDestination<Router>;

export interface QueueLike {
  send(message: DeliveryMessage): Promise<unknown>;
}

export type DeliveryMessage = {
  dispatcherId: string;
  lease: ExecutionLease;
};
```

`queue` returns the Queue producer binding from the dispatcher's `env`. Each message carries only `dispatcherId` and `lease`; the consumer calls the dispatcher with [`DELIVERY_PROTOCOL`](#delivery_protocol) to begin the delivery and receive the event and step records. Duplicate Queue deliveries for the same lease are ignored once the lease has begun.

## workflowQueueConsumer

Returns the `queue` handler for a Worker consuming a `toQueue` Queue:

```ts [@notation/durable/cloudflare]
export function workflowQueueConsumer<Env = any>(options: {
  router: WorkflowRouter;
  dispatcher: (env: Env) => DurableObjectNamespaceLike;
  handOverAfter?: number;
  logger?: Logger;
}): (batch: { messages: readonly QueueMessageLike[] }, env: Env) => Promise<void>;
```

| Option | Description |
| :--- | :--- |
| `router` | Workflow router executed by this consumer |
| `dispatcher` | Function returning the dispatcher namespace from `env` |
| `handOverAfter` | Milliseconds before handing over at the next step boundary |
| `logger` | Pino-compatible logger |

`handOverAfter` defaults to 600,000 ms and must be between 0 and 900,000 (exclusive), or `workflowQueueConsumer` throws `RangeError`. `logger` defaults to a console logger.

The handler executes every message in the batch concurrently and acknowledges each message once its delivery finishes. It calls `retry` only when the initial begin call fails with a non-protocol error; interrupted deliveries recover via lease expiration instead of Queue retries. The handler throws `TypeError` when `dispatcher` returns no namespace.

Configure the consumer with `max_batch_timeout: 0` and `max_batch_size` above 1, and create the Queue in the dispatcher's jurisdiction.

## DELIVERY_PROTOCOL

Protocol version carried on every call between a dispatcher and a remote delivery:

```ts [@notation/durable/cloudflare]
export const DELIVERY_PROTOCOL: number;
```

Releases increment this number only when call shapes or semantics change, as noted in the changelog. See [Deploying changes](../environments/cloudflare-execution.md#deploying-changes).

## DeliveryProtocolError

Thrown and logged at error level when a dispatcher and a remote delivery disagree on `DELIVERY_PROTOCOL`:

```ts [@notation/durable/cloudflare]
export class DeliveryProtocolError extends Error {
  constructor(versions: { dispatcher: unknown; delivery: unknown });
  static is(error: unknown): boolean;
}
```

The message begins with `Delivery protocol mismatch:` and reports both versions.

| Receiver | Behavior |
| :--- | :--- |
| Delivery start on Worker or object | Rejects without running workflow code; dispatcher releases the lease |
| Delivery call on dispatcher | Rejects without writing; dispatcher releases the lease and stops `WorkflowObject` |
| Queue begin call on dispatcher | Rejects and consumer acknowledges; dispatcher releases the lease unless already running |

Released leases do not count toward `maxExpiredDeliveries` and redeliver with exponential backoff from 1 s up to 5 minutes. Use `DeliveryProtocolError.is(error)` across Worker boundaries because RPC errors lose their prototype.

## createDispatcherObject

Builds the host used internally by `DispatcherObject`, running deliveries in the calling Durable Object's isolate:

```ts [@notation/durable/cloudflare]
export function createDispatcherObject<Router extends WorkflowRouter>(
  ctx: DurableObjectStateLike,
  options: Omit<DispatcherObjectOptions<Router>, "workflows"> &
    DestinationLimits & { router: Router }
): {
  runtime: SqliteRuntime;
  invoker: Pick<WorkflowInvoker, "workflowEndEmitter">;
  fetch(request: Request): Promise<Response>;
  alarm(): Promise<void>;
};
```

| Member | Behavior |
| :--- | :--- |
| `runtime` | `SqliteRuntime` over the object's SQLite storage |
| `invoker` | Outcome notifier passed to `createLocalSdk` so `wait` resolves immediately |
| `deliveries` | Dispatcher handler for remote delivery RPC calls |
| `fetch` | HTTP route handler matching `DispatcherObject` |
| `alarm` | Alarm handler matching `DispatcherObject` |

Call `createDispatcherObject` inside your Durable Object constructor or field initializer and forward `fetch` and `alarm` to it. Destination limit options apply to `inDispatcher` execution.

## RuntimeObject

Returns the Durable Object class backing [Cloudflare coordination](../environments/cloudflare-coordination.md):

```ts [@notation/durable/cloudflare]
export function RuntimeObject(): RuntimeObjectClass;

export type RuntimeObjectClass = new (ctx: any, env: any) => DurableObject & {
  fetch(request: Request): Promise<Response>;
  webSocketMessage(socket: unknown, message: string | ArrayBuffer): Promise<void>;
  webSocketClose(socket: unknown, code: number, reason: string): Promise<void>;
  webSocketError(socket: unknown, error: unknown): Promise<void>;
};
```

Export a subclass under a `new_sqlite_classes` migration in `wrangler.jsonc`:

```ts [src/state-worker.ts]
export class State extends RuntimeObject() {}
```

| Member | Behavior |
| :--- | :--- |
| `fetch` | Accepts Hibernation API WebSocket upgrades and rejects mismatched `protocol` with close code `4000` |
| `webSocketMessage` | Executes one runtime call at a time and sends its reply |
| `webSocketClose` | Closes the socket without releasing active leases |
| `webSocketError` | Closes the socket without releasing active leases |

`fetch` responds `426` to non-upgrade requests. Auto-response replies `pong` to `ping` without waking the object from hibernation, and leases use the object's clock.

Write-call replies are persisted for up to one hour until confirmed so retried calls return the stored reply without re-executing. If a stored reply would exceed 2 MB, the object rolls back the write and rejects the call with an `Error`; see [Size limit of replies](../environments/cloudflare-coordination.md#size-limit-of-replies).

## runtimeFetch

Returns a Worker `fetch` handler that authenticates WebSocket upgrades and routes each deployment ID path to its `RuntimeObject` via `idFromName(deploymentId)`:

```ts [@notation/durable/cloudflare]
export function runtimeFetch(
  options: RuntimeFetchOptions
): (request: Request, env: any) => Promise<Response>;

export type RuntimeFetchOptions = {
  namespace: (env: any) => DurableObjectNamespaceLike;
  token: (env: any) => string | undefined;
};
```

| Option | Description |
| :--- | :--- |
| `namespace` | Function returning the `RuntimeObject` namespace from `env` |
| `token` | Function returning the shared bearer token from `env` |

Requests are validated in order before reaching a Durable Object:

::table{stack=false}

| Validation check | Failure status |
| :--- | :--- |
| Worker token is configured and non-empty | `500` |
| Bearer authorization header matches token in constant time | `401` |
| Request is a WebSocket upgrade | `426` |
| Path contains no extra slash after the leading slash | `400` |
| Path is valid URI encoding | `400` |
| Path is non-empty | `404` |

::

Encode any `/` inside a deployment ID as `%2F`.

## RUNTIME_PROTOCOL

Wire protocol version exchanged between `connectRemoteRuntime` and `RuntimeObject`:

```ts [@notation/durable/cloudflare]
export const RUNTIME_PROTOCOL: number;
```

See [The protocol version](../environments/cloudflare-coordination.md#the-protocol-version).

## DurableObjectSqliteDriver

Construct directly to run `SqliteRuntime` on Durable Object storage with custom dispatching:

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

Differences from the Bun and Node SQLite drivers:

- **Positional parameters** – Rewrites `$name` parameters to `?` and orders bindings to match Durable Object SQL.
- **Transactions** – Uses `ctx.storage.transactionSync` because Durable Object SQL rejects `BEGIN` and `COMMIT`.
- **Commit hook** – Invokes `onCommit` after each committed transaction or standalone write, before the caller's next `await`.

## Storage types

Structural interfaces matching `@cloudflare/workers-types` so `@notation/durable/cloudflare` does not require that types package:

```ts [@notation/durable/cloudflare]
export interface DurableObjectStorageLike {
  sql: { exec(query: string, ...bindings: any[]): { toArray(): any[] } };
  transactionSync<R>(closure: () => R): R;
  getAlarm(): Promise<number | null>;
  setAlarm(scheduledTime: number | Date): Promise<void>;
  deleteAlarm(): Promise<void>;
  sync?(): Promise<void>;
}

export interface DurableObjectStateLike {
  storage: DurableObjectStorageLike;
  waitUntil(promise: Promise<unknown>): void;
  id: { toString(): string; jurisdiction?: string };
  abort?(reason?: string): void;
}

export interface DurableObjectNamespaceLike {
  idFromString(id: string): unknown;
  idFromName(name: string): unknown;
  get(id: unknown): unknown;
  jurisdiction?(jurisdiction: string): DurableObjectNamespaceLike;
}
```
