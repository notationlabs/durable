# @notation/durable/cloudflare

`@notation/durable/cloudflare` runs the SQLite runtime on a Durable Object's SQLite storage and claims executions on the object's alarm. This object is the dispatcher. The `workflows` option chooses where each delivery runs: in the dispatcher (`inDispatcher`), in a pool of Durable Objects (`toDurableObject` and `WorkflowObject`), in a Worker called through a service binding (`toService` and `WorkflowService`), or in a Worker that consumes a Queue (`toQueue` and `workflowQueueConsumer`). See [Cloudflare Workers](../core/cloudflare.md) for setup. It also exports `RuntimeObject` and `runtimeFetch`, the Worker side of a [remote store](../core/remote-store.md).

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
| `workflows` | required | Where the deliveries run: one destination, such as [`inDispatcher(router)`](#indispatcher), or a map with one destination for each workflow of `Router`. With a map, `/trigger` and the local SDK reject a workflow that has no entry with `400 INVALID_EXECUTION_EVENT`, and `step.start` of such a workflow throws a `WorkflowStartError` with code `INVALID_START_PARAMETERS`. Entries that hold the same destination object share its limits |
| `logger` | writes to `console` | A pino-compatible logger |
| `basePath` | `""` | Path prefix of the HTTP routes |
| `middleware` | `[]` | Runs before admission on `/trigger` |
| `observationMiddleware` | `[]` | Runs before `/poll`, `/wait`, `/list`, `/events` and `/cancel` |
| `maxWait` | `8000` | Longest a `/wait` request stays open, in milliseconds |

| Member | Behavior |
| :--- | :--- |
| `durable` | The host, such as `this.durable.runtime` for the local SDK. It has the members that [`createDispatcherObject`](#createdispatcherobject) returns. The first read creates the runtime's tables |
| `fetch` | Serves the [HTTP routes](./http.md). Responds `404` to other paths and `405` to methods other than `POST`. A subclass can override it to serve other paths, and call `super.fetch` for the routes |
| `alarm` | Claims due executions and starts their deliveries. With `inDispatcher`, it then resolves when no delivery in the object's isolate is in flight, when a destination outside the dispatcher can claim, or after five minutes. It does not wait for deliveries outside the dispatcher. If claiming fails, it sets the alarm to run again; it rejects only when it cannot set the alarm |

The class also has four RPC methods that deliveries outside the dispatcher call: `durableBeginDelivery`, `durableDeliveryCall`, `durableRenewDelivery` and `durableReportDelivery`. A subclass must not define methods with these names.

**When deliveries start.** The dispatcher starts deliveries of `toDurableObject`, `toService` and `toQueue` only in `alarm`, in the handler's first turn, before it waits for any I/O. It claims for these destinations once in each run of `alarm`. A trigger, a step result, a renewal, a begin, a report or a freed slot only sets the alarm, one millisecond ahead when an execution is due and its destination has a free slot. Cloudflare fails a call when its chain of calls is about 15 calls deep, and a delivery started inside a call from another delivery would join that call's chain. With `inDispatcher`, a write starts the deliveries in the same turn.

`DispatcherObject` throws a `RangeError` when a destination's limit is out of range. The first read of `durable`, which the first request or alarm makes, throws a `TypeError` when a destination's binding is missing from `env` or lacks the method that the destination calls.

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
| `concurrency` | `10` | Most deliveries of this destination that hold a lease at once. A positive integer |
| `leaseDuration` | `60_000`. `toService`: `35_000`, which it does not take as an option | Lease length in milliseconds. Positive. A delivery renews its lease every third of it, except with `toService` |
| `maxExpiredDeliveries` | `toService`: `3`. Others: no limit | Consecutive deliveries of one execution that may end with an expired lease before the execution is recorded `failed` with a `DeliveryLimitError`. A positive integer |

```ts [@notation/durable/cloudflare]
export interface WorkflowDestination<Router extends WorkflowRouter = WorkflowRouter> {
  readonly router?: Router;
  readonly limits?: DestinationLimits;
  readonly deliveryLimitHint?: string;
  connect(dispatcher: DispatcherContext): Destination;
}
```

`inDispatcher`, `toDurableObject`, `toService` and `toQueue` return a `WorkflowDestination`. `deliveryLimitHint` is added to the message of the `DeliveryLimitError` of an execution that reaches `maxExpiredDeliveries`. `connect` is called once for each instance of the dispatcher.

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

- **Names** – The dispatcher keeps a pool of instances, and gets each one with `idFromName` from its own ID and a slot number: `` `${dispatcherId}/${slot}` ``. Each delivery gets the lowest slot that no other delivery holds. The claim stores the slot in the `lease_slot` column of the execution's row, so a new instance of the dispatcher knows which slots are busy. Every `toDurableObject` destination of the dispatcher takes slot numbers from one shared set, so the pool of one namespace can grow to the sum of their `concurrency`. For a while it can grow beyond that, because the dispatcher can hold one lease more than `concurrency`, and because a claim does not give a delivery the slot of a lease that expired in the same alarm. A dispatcher in a jurisdiction creates its instances in the same one.
- **Lease** – The delivery renews its lease every third of `leaseDuration`. These calls also keep the instance running while a step waits: Cloudflare ends a call in which nothing has happened for 15 minutes. Renewals every 60 s or less were tested, so keep `leaseDuration` at `180_000` or less.
- **Stopping** – When a reply from the dispatcher says that the lease is lost or that the execution was cancelled, the instance stops the delivery and aborts itself. The dispatcher also calls `durableStopDelivery` with the lease of a delivery that it finds lost, cancelled or expired, and does not wait for the call. If that lease belongs to the delivery that the instance runs now, the instance stops the delivery and aborts. Otherwise the call does nothing. The dispatcher can give the slot of a lost or cancelled lease to the next delivery at once, and the slot of an expired lease from the next alarm on. When the next delivery starts in the instance, the earlier delivery's signal aborts, and its workflow code stops at its next step.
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

The class has two methods, `durableStartDelivery(request)` and `durableStopDelivery(lease)`, which the dispatcher calls. A subclass must not define methods with these names. An instance runs one delivery at a time. The dispatcher knows the slot of every lease that has not expired, so a new start in a slot means that the earlier delivery there has reported, or that its lease has expired or been lost. `durableStartDelivery` throws a `TypeError` when `dispatcher` returns no namespace, and a [`DeliveryProtocolError`](#deliveryprotocolerror) when the dispatcher has another `DELIVERY_PROTOCOL`. In both cases the dispatcher delivers the execution again after the redelivery delay.

`WorkflowObject` has no `handOverAfter`: a delivery in an instance runs until it ends.

## toService

```ts [@notation/durable/cloudflare]
export function toService<Router extends WorkflowRouter>(
  binding: (env: any) => DeliveryStarter,
  limits?: Omit<DestinationLimits, "leaseDuration">
): WorkflowDestination<Router>;
```

Runs each delivery in a stateless Worker that exports a [`WorkflowService`](#workflowservice) entrypoint. `binding` returns the service binding from the dispatcher's `env`. `DeliveryStarter` is any object with the method `durableStartDelivery(request)`, which a service binding to a `WorkflowService` entrypoint has. The dispatcher calls the entrypoint once to start the delivery and does not wait for it.

- **Lease** – 35 s, and not renewed. Cloudflare stops a service delivery 30 s after the call that started it, so the lease ends a little after the delivery can still be running. `leaseDuration` is not an option.
- **`maxExpiredDeliveries`** – `3` by default. A step that runs for longer than 30 s is stopped on every delivery, so the execution fails instead of being delivered again forever. The message of its `DeliveryLimitError` names the 30 s limit and says to give the workflow another destination.
- **Step records** – Sent with each delivery, as with `toDurableObject`.
- **Stopping** – The dispatcher cannot stop a service delivery. The reply to each call that the delivery makes says whether its lease is current, and the delivery stops at its next step when it is not.

## WorkflowService

```ts [@notation/durable/cloudflare]
export function WorkflowService<Router extends WorkflowRouter>(options: {
  router: Router;
  dispatcher: (env: any) => DurableObjectNamespaceLike;
  handOverAfter?: number;
  logger?: Logger;
}): new (ctx: any, env: any) => WorkerEntrypoint & DeliveryStarter;
```

Returns the `WorkerEntrypoint` class that runs the deliveries of `toService`. Export it under the `entrypoint` that the dispatcher's service binding names.

| Option | Default | Purpose |
| :--- | :--- | :--- |
| `router` | required | The workflows that this Worker runs |
| `dispatcher` | required | Returns the namespace of the dispatcher's class from this Worker's `env`. The binding names the dispatcher's Worker with `script_name` |
| `handOverAfter` | `15_000` | Milliseconds after which the delivery ends at its next step boundary as suspended until now, so that the dispatcher starts another delivery that carries on. Must be at least `0` and less than `30_000`, or `WorkflowService` throws a `RangeError` |
| `logger` | writes to `console` | A pino-compatible logger |

The class has one method, `durableStartDelivery`, which passes the delivery to `ctx.waitUntil` and returns. It throws a `TypeError` when `dispatcher` returns no namespace, and a [`DeliveryProtocolError`](#deliveryprotocolerror) when the dispatcher has another `DELIVERY_PROTOCOL`. A subclass must not define a method with this name. One Worker serves the deliveries of any number of dispatchers, because each delivery carries the ID of its dispatcher.

## toQueue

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

Sends one message for each delivery to a Queue, and does not wait for the delivery. `queue` returns the Queue's producer binding from the dispatcher's `env`. A Worker that consumes the Queue with [`workflowQueueConsumer`](#workflowqueueconsumer) runs the delivery.

- **Message** – The message holds only the dispatcher's ID and the lease. The consumer calls the dispatcher to begin the delivery, with the consumer's [`DELIVERY_PROTOCOL`](#delivery_protocol), and the reply carries the event and the step records.
- **Begun once** – A Queue delivers a message at least once. The dispatcher begins each lease once, and a second message for the same lease runs nothing.
- **Lease** – The delivery renews its lease every third of `leaseDuration`.
- **Stopping** – As with `toService`, the replies to the delivery's calls and renewals stop it.

## workflowQueueConsumer

```ts [@notation/durable/cloudflare]
export function workflowQueueConsumer<Env = any>(options: {
  router: WorkflowRouter;
  dispatcher: (env: Env) => DurableObjectNamespaceLike;
  handOverAfter?: number;
  logger?: Logger;
}): (batch: { messages: readonly QueueMessageLike[] }, env: Env) => Promise<void>;
```

Returns the `queue` handler of the Worker that consumes the Queue of `toQueue`.

| Option | Default | Purpose |
| :--- | :--- | :--- |
| `router` | required | The workflows that this Worker runs |
| `dispatcher` | required | Returns the namespace of the dispatcher's class from the Worker's `env`. The binding names the dispatcher's Worker with `script_name` |
| `handOverAfter` | `600_000` | Milliseconds after which the delivery ends at its next step boundary as suspended until now. Must be at least `0` and less than `900_000`, or `workflowQueueConsumer` throws a `RangeError` |
| `logger` | writes to `console` | A pino-compatible logger |

The handler runs every message of the batch at once, in one invocation, and acknowledges each message once its delivery has run, whatever the outcome. It calls `retry` on a message only when the call that begins the delivery fails, and not when the dispatcher refuses the call with a [`DeliveryProtocolError`](#deliveryprotocolerror). A delivery that stops part way is delivered again when its lease expires, not when the Queue retries the message. The handler throws a `TypeError` when `dispatcher` returns no namespace.

Set `max_batch_timeout` to `0` on the consumer and leave `max_batch_size` above `1`. Create the Queue in the dispatcher's jurisdiction, such as with `wrangler queues create my-app-deliveries --jurisdiction eu`, because only the jurisdiction moves the consumers near the dispatcher.

## DELIVERY_PROTOCOL

```ts [@notation/durable/cloudflare]
export const DELIVERY_PROTOCOL: number;
```

The version of the calls between the dispatcher and a delivery outside it: the start of `toDurableObject` and `toService`, and every call from a delivery to the dispatcher, including the call with which the consumer of `toQueue` begins a delivery. Each of these carries the version of the package that sent it. A release changes the version only when it changes the shape or the meaning of these calls, and the changelog says so. Other releases keep it, so a deploy of them stops no delivery.

A dispatcher and a delivery work together only when their versions are equal. See [Deploying changes](../core/cloudflare.md#deploying-changes).

## DeliveryProtocolError

```ts [@notation/durable/cloudflare]
export class DeliveryProtocolError extends Error {
  constructor(versions: { dispatcher: unknown; delivery: unknown });
  static is(error: unknown): boolean;
}
```

Thrown when the dispatcher and a delivery have different values of `DELIVERY_PROTOCOL`. The message starts with `Delivery protocol mismatch:` and names both versions, such as `the dispatcher uses version 2, and the delivery uses version 1`. The side that receives the call throws it and logs it at error level:

| Received by | What happens |
| :--- | :--- |
| `WorkflowObject` or `WorkflowService`, on a start | The start rejects and runs nothing. The dispatcher releases the lease |
| The dispatcher, on a call from a delivery | The dispatcher runs and writes nothing for the call, releases the lease, and rejects the call. The delivery stops without a report. A `WorkflowObject` instance also gets a stop |
| The dispatcher, on the call that begins a Queue delivery | The dispatcher rejects the call, and `workflowQueueConsumer` runs nothing and acknowledges the message. The dispatcher releases the lease, unless a delivery under the lease runs already from another copy of the message. That delivery keeps its lease |

A released lease does not count towards `maxExpiredDeliveries`. The execution is delivered again after the redelivery delay, which doubles with each refused delivery, from one second up to five minutes.

An error loses its class when it crosses a call between Workers, so `DeliveryProtocolError.is` checks the start of the message.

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
| `deliveries` | The dispatcher's side of the calls that deliveries outside the dispatcher make. The class's `durable*` methods forward to it |
| `fetch` | As on the class |
| `alarm` | As on the class |

`concurrency`, `leaseDuration` and `maxExpiredDeliveries` are the [limits](#destination-limits) of `inDispatcher`.

`createDispatcherObject` creates the runtime's tables when it is called, so call it in the Durable Object's constructor or a field initializer.

## RuntimeObject

```ts [@notation/durable/cloudflare]
export function RuntimeObject(): RuntimeObjectClass;

export type RuntimeObjectClass = new (ctx: any, env: any) => DurableObject & {
  fetch(request: Request): Promise<Response>;
  webSocketMessage(socket: unknown, message: string | ArrayBuffer): Promise<void>;
  webSocketClose(socket: unknown, code: number, reason: string): Promise<void>;
  webSocketError(socket: unknown, error: unknown): Promise<void>;
};
```

Returns the Durable Object class of a runtime object, the store of a [remote store](../core/remote-store.md). The object keeps the records of a `SqliteRuntime` in its own SQLite storage, and answers the runtime calls of the processes that [`connectRemoteRuntime`](./remote.md) connects. It does not run workflow code, set an alarm or claim executions. Export the class, or a class that extends it, under the `class_name` in `wrangler.jsonc`, in a `new_sqlite_classes` migration:

```ts [src/state-worker.ts]
export class State extends RuntimeObject() {}
```

`RuntimeObject` takes no options. It is a function, as `DispatcherObject` is, so that options can be added later.

| Member | Behavior |
| :--- | :--- |
| `fetch` | Accepts a WebSocket upgrade with the Hibernation API. Answers `426` to a request that is not an upgrade. Refuses a socket whose `protocol` query parameter is not `RUNTIME_PROTOCOL`: it sends one `refused` message and closes the socket with code `4000` |
| `webSocketMessage` | Runs one runtime call at a time, and sends its reply |
| `webSocketClose`, `webSocketError` | Close the socket. A closed socket does not release the leases of its process |

The object answers each `ping` with `pong` through `setWebSocketAutoResponse`, so the heartbeat does not wake it from hibernation. Leases and due times use the object's clock.

The object stores the reply of each call that writes until the process confirms it, or for one hour. A call that is sent again gets the stored reply and does not run again. When the stored reply would be over 2 MB, the object undoes the call, and the call rejects with an ordinary `Error`. [Size limit of replies](../core/remote-store.md#size-limit-of-replies) lists the calls that this can affect.

## runtimeFetch

```ts [@notation/durable/cloudflare]
export function runtimeFetch(
  options: RuntimeFetchOptions
): (request: Request, env: any) => Promise<Response>;

export type RuntimeFetchOptions = {
  namespace: (env: any) => DurableObjectNamespaceLike;
  token: (env: any) => string | undefined;
};
```

Returns the `fetch` handler of a Worker that routes each process to its runtime object. The path of the URL is the deployment ID, and the handler opens the object with `idFromName(deploymentId)`, so each deployment ID has its own object.

| Option | Purpose |
| :--- | :--- |
| `namespace` | Returns the namespace of the `RuntimeObject` class from the Worker's `env` |
| `token` | Returns the token that every process must send, from the Worker's `env`. The same token protects every object of the Worker |

The handler checks the request in this order, and answers without reaching an object when a check fails:

| Check | Status |
| :--- | :--- |
| `token(env)` returns a token | `500` |
| `Authorization: Bearer <token>` matches, compared in constant time | `401` |
| The request is a WebSocket upgrade | `426` |
| The path has no `/` after the leading one. Encode a `/` in the deployment ID as `%2F` | `400` |
| The path is valid URI encoding | `400` |
| The path is not empty | `404` |

## RUNTIME_PROTOCOL

```ts [@notation/durable/cloudflare]
export const RUNTIME_PROTOCOL: number;
```

The version of the messages between a process and a runtime object. `connectRemoteRuntime` sends it when it connects, and the object refuses a process with a different version. A release changes it only when it changes these messages, and the changelog says so. See [The protocol version](../core/remote-store.md#the-protocol-version).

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
  // The dispatcher sends its ID with each delivery outside it.
  id: { toString(): string; jurisdiction?: string };
  // WorkflowObject calls it to stop a delivery.
  abort?(reason?: string): void;
}

export interface DurableObjectNamespaceLike {
  idFromString(id: string): unknown;
  idFromName(name: string): unknown;
  get(id: unknown): unknown;
  jurisdiction?(jurisdiction: string): DurableObjectNamespaceLike;
}
```

`DurableObjectNamespace` from `@cloudflare/workers-types` satisfies `DurableObjectNamespaceLike`. `toDurableObject` uses `jurisdiction` to create its instances in the dispatcher's jurisdiction.
