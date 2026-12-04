# Remote Store

A remote store keeps Notation Durable's execution records, step records, and stores in a Durable Object on Cloudflare while a Node or Bun process runs the dispatcher and workflow code. Multiple machines, such as developer laptops and CI runners, share the same executions and stores by connecting to the same deployment URL.

The process code works the same way as with a local SQLite file. Only the line that creates the runtime changes:

::code-group

```ts [SQLite file]
import { SqliteRuntime, createSqliteDb } from "@notation/durable/sqlite/node";

const runtime = new SqliteRuntime(createSqliteDb({ path: "./.db/durable.sqlite" }));
```

```ts [Remote store]
import { connectRemoteRuntime } from "@notation/durable/remote";

const runtime = await connectRemoteRuntime({
  url: "https://durable-state.example.workers.dev/my-app:production",
  token: process.env.STATE_TOKEN!,
});
```

::

`ExecutionDispatcher`, `WorkflowRunner`, `createLocalSdk`, and `runtime.stores` accept this runtime identically to `SqliteRuntime`.

## How it works

A remote store splits storage from execution across a WebSocket:

```mermaid [Remote store architecture]
sequenceDiagram
  participant P as Process (Node or Bun)
  participant W as Worker (runtimeFetch)
  participant R as RuntimeObject (DO)
  P->>W: WebSocket upgrade with Bearer token & deployment ID
  W->>R: Route to idFromName(deploymentId)
  P->>R: Runtime calls over WebSocket
  R->>P: Replies and pushed execution wakes
```

Compared with Durable's other hosting modes:

| Hosting mode | Where records and workflow code run |
| :--- | :--- |
| SQLite file | Records live in a local file; the local server runs the dispatcher and workflows |
| Remote store | Records live in a Cloudflare `RuntimeObject`; each connected process runs its own dispatcher and workflows |
| Cloudflare Workers | Records live in a Cloudflare `DispatcherObject`; workflows run in a [Cloudflare destination](./cloudflare.md) |

Use a remote store when workflow code must execute on the caller's machine, such as a CLI deploy tool or CI job, while sharing durable state across machines.

## Set up the Worker

The Cloudflare Worker exports a `RuntimeObject` subclass and uses `runtimeFetch` to authenticate and route each deployment ID to its Durable Object. It requires the `nodejs_compat` compatibility flag and a `new_sqlite_classes` migration:

::code-group

```ts [src/state-worker.ts]
import { RuntimeObject, runtimeFetch } from "@notation/durable/cloudflare";

export class State extends RuntimeObject() {}

type Env = { STATE_DO: DurableObjectNamespace; STATE_TOKEN: string };

export default {
  fetch: runtimeFetch({
    namespace: (env: Env) => env.STATE_DO,
    token: (env: Env) => env.STATE_TOKEN,
  }),
};
```

```jsonc [wrangler.jsonc]
{
  "name": "durable-state",
  "main": "src/state-worker.ts",
  "compatibility_date": "2026-10-15",
  "compatibility_flags": ["nodejs_compat"],
  "durable_objects": {
    "bindings": [{ "name": "STATE_DO", "class_name": "State" }]
  },
  "migrations": [{ "tag": "v1", "new_sqlite_classes": ["State"] }]
}
```

::

Configure the shared bearer token as a Worker secret and deploy:

```sh [Terminal]
openssl rand -hex 32 | pnpm exec wrangler secret put STATE_TOKEN
pnpm exec wrangler deploy
```

For local development with workerd, pass a local token with `wrangler dev --var STATE_TOKEN:local` and connect to `http://localhost:8787/<deployment-id>`.

## Connect a process

Connect with `connectRemoteRuntime`, then wire `ExecutionDispatcher`, `WorkflowRunner`, and `createLocalSdk` as usual:

```ts [src/deploy.ts]
import pino from "pino";
import {
  ExecutionDispatcher,
  WorkflowRunner,
  createInProcessInvoker,
  createLocalSdk,
} from "@notation/durable";
import { connectRemoteRuntime } from "@notation/durable/remote";
import { router } from "./workflows/router";

const logger = pino({ level: "warn" });

const runtime = await connectRemoteRuntime({
  url: process.env.STATE_URL!,
  token: process.env.STATE_TOKEN!,
});

const invoker = createInProcessInvoker({
  logger,
  runner: new WorkflowRunner(runtime, { router, logger }),
});
const dispatcher = new ExecutionDispatcher(runtime, { invoker, logger });
const sdk = createLocalSdk<typeof router>(runtime, { invoker, pollInterval: 5_000 }); // [!code highlight]

dispatcher.start();
try {
  const result = await sdk.triggerAndWait({ workflowId: "deploy", params: { stage: "production" } });
  console.log(result);
} finally {
  await dispatcher.stop();
  runtime.close();
}
```

- **`createInProcessInvoker`** – Runs deliveries inside the current process. You can also use `@notation/durable/worker`, though each forked worker must call `connectRemoteRuntime` and open its own WebSocket.
- **`pollInterval: 5_000`** – Avoids excessive network polling while waiting on executions; see [Waiting for a result](#waiting-for-a-result).
- **`runtime.close()`** – Closes the WebSocket without releasing active leases, which expire naturally.

`connectRemoteRuntime` uses the global `WebSocket` with header support (available in Node 22+ and Bun). On other runtimes, pass a custom `connect` function as described in [`@notation/durable/remote`](../reference/remote.md).

## The URL and the token

The URL combines the Worker's origin with the deployment ID as its path. `connectRemoteRuntime` converts `https://` to `wss://` and `http://` to `ws://`:

```text [URL format]
https://durable-state.example.workers.dev/my-app:production
                                          └─ deployment ID ─┘
```

Each deployment ID maps to an isolated `RuntimeObject` via `idFromName(deploymentId)`, giving every deployment independent request serialization and its own 10 GB Durable Object storage limit. Encode any `/` inside a deployment ID as `%2F`.

One bearer token protects every deployment on the Worker, checked in constant time before any Durable Object is woken. To isolate access between teams, deploy separate Workers with separate tokens.

`runtimeFetch` rejects invalid requests before opening a WebSocket:

| Request condition | Status |
| :--- | :--- |
| Worker token is unset | `500` |
| Missing or invalid bearer token | `401` |
| Not a WebSocket upgrade | `426` |
| Path contains an extra `/` or invalid URI encoding | `400` |
| Empty path | `404` |

If the initial connection fails for any of these reasons, `connectRemoteRuntime` rejects with an `Error` containing the underlying socket failure in `cause`.

## The protocol version

The client and `RuntimeObject` exchange messages versioned by `RUNTIME_PROTOCOL`, which changes only when the wire format changes (noted in the changelog). When versions differ, the runtime object refuses the connection with a message naming both versions:

```text [Protocol mismatch]
The runtime object uses protocol 2, and the process uses protocol 1. Use the same version of @notation/durable in both.
```

On initial connection, `connectRemoteRuntime` rejects with this message. On a reconnect after a Worker upgrade, the client stops, rejects pending and subsequent calls with `InfrastructureError`, and resolves `runtime.closed` with that error. Upgrade the Worker and connected processes together when a release increments `RUNTIME_PROTOCOL`.

## Reconnects

When the WebSocket drops, the client holds in-flight calls open and reconnects with randomized exponential backoff from 100 ms up to 10 seconds. After reconnecting, it resends every call that has not received a reply and triggers a dispatcher wake.

If no connection succeeds within `reconnectTimeout` (90 seconds by default), the client stops, rejects pending and future calls with `InfrastructureError`, and resolves `runtime.closed`:

| Stop reason | Resolution value |
| :--- | :--- |
| `runtime.close()` was called | `undefined` |
| Disconnected longer than `reconnectTimeout` | `InfrastructureError` |
| Protocol version refused on reconnect | `InfrastructureError` |

A CLI or background process can watch `runtime.closed` to shut down cleanly if connectivity is lost:

```ts [src/deploy.ts]
void runtime.closed.then(async (error) => {
  if (!error) return;
  await dispatcher.stop();
  console.error(error.message);
  process.exit(1);
});
```

Keep `reconnectTimeout` under one hour because `RuntimeObject` retains stored write replies for one hour.

The client sends a heartbeat ping every `heartbeat` interval (10 seconds by default) and reconnects if no pong arrives by the next interval. Keep twice `heartbeat` well below the dispatcher's `leaseDuration` (30 seconds by default) so dead connections are detected before leases expire. Heartbeat pings do not wake the Durable Object from hibernation.

## Waiting for a result

Set a slow `pollInterval` such as `5_000` ms on `createLocalSdk` or `createExecutionObserver`. The default 25 ms interval is tuned for local SQLite and sends continuous WebSocket reads against a remote store.

Passing `invoker` to `createLocalSdk` (or `invoker.workflowEndEmitter` as `notifier` to `createExecutionObserver`) resolves `wait` and `triggerAndWait` immediately for executions running in the same process; `pollInterval` only affects waiting on executions run by another process.

## Claiming and latency

Instead of polling every 10 ms as with local SQLite, the remote runtime pushes wakes from `RuntimeObject` whenever an execution becomes due, schedules local timers for `step.delay` and retries, and falls back to a 5-second poll for expired leases or missed wakes. Leases and due times always use the runtime object's clock.

To reduce round trips, each delivery fetches all recorded step results in one call at startup (up to 1,000,000 characters total; larger remaining steps fetch on demand) and batches reply confirmations with subsequent calls. Idle WebSockets hibernate on Cloudflare without incurring Durable Object duration charges.

## Retried calls and stored replies

If a connection drops after `RuntimeObject` commits a write but before the reply reaches the process, the client resends the call after reconnecting. To prevent duplicate writes or double-claims, `RuntimeObject` persists each write call's reply in the same transaction until the client confirms receipt (or for one hour). Read-only calls are not stored and simply re-execute on retry.

## Size limit of replies

Durable Object storage limits each row to 2 MB. Most write replies are small, and `RuntimeObject` avoids storing large values when they can be reconstructed from the call arguments:

| Write call | Reply storage behavior |
| :--- | :--- |
| `heap.writeStep` writing a new step record | Stores reply without the step result and rebuilds it on retry |
| `stores.insertStore` creating a new store | Stores reply without the store state and rebuilds it on retry |
| `heap.writeStep` returning an existing differing record | Stores full reply |
| `stores.insertStore` returning an existing store | Stores full reply |
| `stores.commitStoreMutation` on conflict or duplicate | Stores full reply |

Step results and newly created store states therefore carry no extra size limit beyond Durable Object SQLite itself. When a stored full reply would exceed 2 MB, `RuntimeObject` rolls back the write and rejects with a standard `Error` (not `InfrastructureError`) so the dispatcher does not retry a call that cannot succeed. Read-only calls such as `stores.readStore` do not store replies and are unaffected.

## Multiple processes on one deployment

Multiple processes can connect to the same deployment simultaneously:

| Guarantee | Mechanism |
| :--- | :--- |
| Process scoping | Pass a dispatcher `filter`, such as `filter: { executionIds: [id] }`, to claim only target executions |
| Single lease holder | `RuntimeObject` serializes calls and runs claims transactionally |
| Fenced writes | Every write verifies the caller's lease token inside the transaction |
| Clock consistency | Lease expirations and due times use the runtime object's clock |
| Store concurrency | Compare-and-swap prevents stale overwrites; see [Stores](./stores.md) |
| At-most-once writes | Stored replies deduplicate calls resent after reconnects |
| Immediate store wakes | Store commits wake waiters transactionally and broadcast wakes to connected processes |

When filtering by `executionIds`, include child execution IDs if the process must also run child workflows.

Two coordination cases remain application responsibilities:

- **Mutual exclusion across workflows** – Durable allows multiple executions of the same workflow to run concurrently. To serialize them, hold a lock record in a store using [conditional updates](./stores.md#conditional-updates-and-deletions) and have later executions wait with [`when`](./waiting-on-state.md). If the holding process dies, its execution leaves `running` status after lease expiry so another process can take over.
- **Divergent workflow code** – If another machine resumes an execution after a lease expires, replay runs against that machine's workflow code. See [Changing workflows across deploys](./steps.md#changing-workflows-across-deploys).
