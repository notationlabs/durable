# Remote Store

A remote store keeps the execution records, step records and stores in a Durable Object on Cloudflare, while a Node or Bun process runs the dispatcher and the workflow code. So several machines, such as the laptops of a team and a CI job, share the same executions and the same stores.

The process works as it does with a SQLite file. Only the line that builds the runtime changes:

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

`ExecutionDispatcher`, `WorkflowRunner`, `createLocalSdk` and `runtime.stores` take this runtime as they take a `SqliteRuntime`.

## Terms

The rest of this page uses these words:

- **Runtime object** – The Durable Object that keeps the records. It holds a `SqliteRuntime` on its own SQLite storage and answers runtime calls. It does not run workflow code, set an alarm or claim executions. `RuntimeObject` from `@notation/durable/cloudflare` returns its class.
- **Deployment ID** – The name of one runtime object. It is the path of the URL that the process connects to. Each deployment ID has its own object, with its own records.
- **Process** – A Node or Bun process that calls `connectRemoteRuntime`. It runs `ExecutionDispatcher` and the workflow code.

## How the pieces map

```text
┌──────────────────────────┐   WebSocket    ┌──────────────────┐        ┌────────────────────┐
│ Process (Node or Bun)    │ ─────────────▶ │ Worker           │ ─────▶ │ Runtime object     │
│                          │                │ runtimeFetch     │        │ "my-app:production"│
│ connectRemoteRuntime     │ ◀───────────── │ checks the token │        │ SqliteRuntime on   │
│ ExecutionDispatcher      │  replies and   │ picks the object │        │ Durable Object     │
│ workflow code            │  wakes         │ by the path      │        │ storage            │
└──────────────────────────┘                └──────────────────┘        └────────────────────┘
```

Compared with the other ways to run Notation Durable:

| | SQLite file | Remote store | Cloudflare Workers |
| :--- | :--- | :--- | :--- |
| Where the records are | A file on one machine | A runtime object on Cloudflare | A dispatcher object on Cloudflare |
| Where the workflow code runs | The server's worker processes | The process that connects | A [destination](./cloudflare.md) on Cloudflare |
| Who claims executions | `ExecutionDispatcher` in the server | `ExecutionDispatcher` in each process | The dispatcher object, on its alarm |
| A runtime call | A local SQLite write | A WebSocket message, about 60 ms | A SQLite write in the object |

Use a remote store when the workflow code must run on the machine of the person or the job that starts it, such as a deploy tool that runs in a terminal or a CI job, and when several such machines must see the same records.

## Set up the Worker

The Worker has one Durable Object class, the runtime object, and a `fetch` handler that routes each process to its object:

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

The class must be SQLite-backed, so it goes in a `new_sqlite_classes` migration. The package imports `node:events` and `node:crypto`, so the Worker needs `nodejs_compat`:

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

Set the token as a secret, and deploy:

```sh [Terminal]
openssl rand -hex 32 | pnpm exec wrangler secret put STATE_TOKEN
pnpm exec wrangler deploy
```

To try it on local workerd, pass the token as a variable instead: `wrangler dev --var STATE_TOKEN:local`. The process then connects to `http://localhost:8787/<deployment ID>`.

`examples/cloudflare-worker/remote-store.ts` and `examples/remote-store/app.ts` in the repository are a complete Worker and process.

## Connect a process

The process builds the runtime with `connectRemoteRuntime`, and then builds the dispatcher and the SDK as it does for a SQLite file:

```ts [src/deploy.ts]
import pino from "pino";
import { ExecutionDispatcher, WorkflowRunner, createLocalSdk } from "@notation/durable";
import { connectRemoteRuntime } from "@notation/durable/remote";
import { createInProcessInvoker } from "@notation/durable/testing";
import { router } from "./workflows/router";

const logger = pino({ level: "warn" });

const runtime = await connectRemoteRuntime({
  url: process.env.STATE_URL!, // https://durable-state.example.workers.dev/my-app:production
  token: process.env.STATE_TOKEN!,
});

const invoker = createInProcessInvoker({
  logger,
  runner: new WorkflowRunner(runtime, { router, logger }),
});
const dispatcher = new ExecutionDispatcher(runtime, { invoker, logger });
const sdk = createLocalSdk<typeof router>(runtime, { invoker, pollInterval: 5_000 }); // ← slow poll

dispatcher.start();
try {
  const result = await sdk.triggerAndWait({ workflowId: "deploy", params: { stage: "production" } });
  console.log(result);
} finally {
  await dispatcher.stop();
  runtime.close();
}
```

- **`createInProcessInvoker`** runs each delivery in this process. The worker invoker of `@notation/durable/worker` also works, but each of its worker processes must call `connectRemoteRuntime` itself, so each worker opens its own WebSocket to the runtime object.
- **`pollInterval: 5_000`** is explained in [Waiting for a result](#waiting-for-a-result).
- **`runtime.close()`** closes the WebSocket. It does not release the leases that the process holds. A lease ends when it expires.

`connectRemoteRuntime` needs a global `WebSocket` that can send headers, which Node 22 and later and Bun have. On another platform, pass a `connect` function that opens the socket. See [`@notation/durable/remote`](../reference/remote.md).

## The URL and the token

The URL is the Worker's URL with the deployment ID as its path. `connectRemoteRuntime` changes `https://` to `wss://` and `http://` to `ws://`.

```text
https://durable-state.example.workers.dev/my-app:production
                                          └─ deployment ID ─┘
```

**Each deployment ID has its own runtime object.** `runtimeFetch` calls `idFromName` with the deployment ID, so two processes with the same path share every record, and two processes with different paths share nothing. This has two effects:

- The calls of one deployment never wait behind the calls of another deployment. Each object runs its own calls one at a time.
- Each deployment has its own storage limit, which is 10 GB for a SQLite-backed Durable Object.

The deployment ID is the whole path, so it cannot hold another `/`. Encode a `/` in the ID as `%2F`. `runtimeFetch` answers a path with a second `/` with `400`, so that `/app` and `/app/` cannot open different objects.

**One token protects every runtime object of the Worker.** The process sends it as `Authorization: Bearer <token>` on the upgrade request. `runtimeFetch` checks it before the request reaches an object, so a request with a wrong token does not create or wake an object. Anyone with the token can read and write every deployment of the Worker. To give two groups of people separate access, deploy two Workers with separate tokens.

`runtimeFetch` answers these requests without opening a socket:

| Request | Status |
| :--- | :--- |
| The Worker has no token set | `500` |
| No `Authorization` header, or a wrong token | `401` |
| Not a WebSocket upgrade | `426` |
| A path with a `/` after the leading one, or a path that is not valid URI encoding | `400` |
| An empty path | `404` |

`connectRemoteRuntime` rejects when its first connection fails for any of these reasons, with the message `Could not connect to the runtime object at <url>. Check the URL and the token.` The error's `cause` holds the reason that the socket reported.

## The protocol version

The process and the runtime object exchange messages whose format can change between releases of `@notation/durable`. The package has a version number for these messages, `RUNTIME_PROTOCOL`, and a release changes it only when it changes the messages. The changelog says so. The process sends its version when it connects, and **the runtime object refuses a process whose version differs from its own**.

The refusal says which versions differ, for example:

```text
The runtime object uses protocol 2, and the process uses protocol 1. Use the same version of @notation/durable in both.
```

- **At the first connection**, `connectRemoteRuntime` rejects with this message.
- **At a later connection**, for example after the Worker was deployed with a new release, the client stops. Every call that waits and every later call rejects with an `InfrastructureError`, and `runtime.closed` resolves with the error.

So when a release changes `RUNTIME_PROTOCOL`, upgrade the Worker and the processes together. A deploy of the Worker restarts the runtime objects, which closes their sockets. A process that runs the older release is then refused when it reconnects. Its leases are not released, and they expire.

## Reconnects

The process holds one WebSocket to the runtime object. When the socket drops, the client opens it again:

1. **A call that is in progress waits.** Its promise does not reject while the client reconnects.
2. **The client waits before each attempt.** The first wait is about 100 ms, and the wait doubles after each failed attempt, up to 10 seconds. Each wait is a random time between half and all of that value, so that many processes do not reconnect at the same moment.
3. **After a reconnect, the client sends again every call that has no reply.** A call that writes and that ran before the drop does not run again: the object answers it with the reply it stored. See [A call that is sent again](#a-call-that-is-sent-again).
4. **The client wakes the dispatcher once**, because wakes may have been lost while the socket was closed.

**The client gives up when it has no connection for `reconnectTimeout`, 90 seconds by default.** It then rejects every call that waits, and every later call, with an `InfrastructureError`. It also resolves `runtime.closed` with that error.

`runtime.closed` is a promise that resolves when the client stops, and never rejects:

| How the client stopped | `runtime.closed` resolves with |
| :--- | :--- |
| The code called `runtime.close()` | `undefined` |
| No connection for `reconnectTimeout` | An `InfrastructureError` |
| The runtime object refused the protocol version on a reconnect | An `InfrastructureError` |

Without a connection, the dispatcher cannot make progress, so a CLI can wait on `closed`, stop the dispatcher and exit:

```ts [src/deploy.ts]
void runtime.closed.then(async (error) => {
  if (!error) return;
  await dispatcher.stop();
  console.error(error.message);
  process.exit(1);
});
```

The leases that the process held are not released. They expire on the runtime object, and another process can then claim the executions.

**Keep `reconnectTimeout` under one hour.** The runtime object keeps the reply of a call that writes for one hour. A call that the client sends again after that time runs again. See [A call that is sent again](#a-call-that-is-sent-again).

The client also finds a connection that is open but dead. Every `heartbeat` (10 seconds by default) it sends a ping, and it reconnects when a ping has no answer by the next heartbeat. So it finds a dead connection within two heartbeats. **Keep two heartbeats well under the dispatcher's `leaseDuration`** (30 seconds by default), so that the client finds a dead connection before the leases it holds expire. The runtime object answers the ping without waking from hibernation.

## Waiting for a result

**Give the SDK a slow `pollInterval`**, such as 5 seconds. By default, `wait` and `triggerAndWait` read the execution record every 25 ms. Against a remote store, each read is a WebSocket message of about 60 ms, so the default sends a message all the time.

A slow poll does not delay the result when the execution runs in the same process. The dispatcher tells the invoker when an execution ends, and `createLocalSdk(runtime, { invoker })` passes that signal to `wait`, which then reads the record at once. The poll only matters for an execution that another process runs.

The same reasoning applies to `createExecutionObserver` from `@notation/durable/runtime`: set a slow `pollInterval`, and pass the invoker's `workflowEndEmitter` as its `notifier`.

## When the dispatcher claims

Against a SQLite file, the dispatcher polls for due executions every 10 ms. Against a remote store, it does not:

- **The runtime object sends a wake** to every connected process when an execution becomes due, for example after a trigger, a store commit that a workflow waits on, or a released lease. The dispatcher claims when the wake arrives.
- **The dispatcher sets a timer** for the wake time of each delivery that ends at a `step.delay` or a retry, and claims at that time.
- **The dispatcher still polls every 5 seconds** (`DEFAULT_WAKE_POLL_INTERVAL`), as a fallback for a lost wake and for an expired lease. The dispatcher's `pollInterval` option changes this.

Leases and due times are always timed with the runtime object's clock, so a wrong clock on one machine does not change who holds a lease. The process estimates the object's clock when the socket opens, and uses the estimate for the dispatcher's timers.

## Speed and cost

**A runtime call takes about 60 ms.** In a measurement from London against a deployed runtime object, a call that writes took 62 ms at the median and 73 ms at the 90th percentile. Opening the connection took 239 ms to an existing object and 448 ms to a new object. A workflow step makes at least one call to write its result, so a workflow with many short steps runs much slower than against a SQLite file.

The client avoids some calls:

- **At the start of each delivery, the process reads all the step records of the execution in one call.** It answers later step reads from that copy and from its own writes. A record that is too large to send in that call (over 1,000,000 characters of records in total) is left out, and a read of that step makes its own call.
- **The client sends the confirmations of received replies together with the next call**, or alone after one second.

**An idle connection costs nothing.** The runtime object accepts the WebSocket with Cloudflare's Hibernation API, so Cloudflare does not bill the object's duration while its sockets are idle, and the object answers the heartbeat's ping without waking. Cloudflare bills the Worker once for each connection, not for each call, and bills 20 incoming WebSocket messages as one Durable Object request.

## A call that is sent again

A connection can drop after the runtime object committed a call and before the reply reached the process. The process then sends the call again after the reconnect, and the call must not run a second time. For example, a second `claimDue` would find the execution already leased, and the execution would wait until that lease expired.

So the runtime object stores the reply of each call that writes, in the same transaction as the call's writes, until the process confirms that it received the reply. A call that is sent again gets the stored reply. A call that only reads runs again, and its reply is not stored. The object deletes a reply that the process never confirms after one hour.

## Size limit of replies

The runtime object stores the reply of each call that writes in a row, and a row of Durable Object storage holds at most 2 MB. Most replies are small. These replies can hold a large value:

| Call | The reply holds | What the object stores |
| :--- | :--- | :--- |
| `heap.writeStep` that writes the step record | The step's result | The reply without the result. When the call is sent again, the object builds the result again from the call's arguments |
| `stores.insertStore` that creates the store | The store's state | The reply without the state, rebuilt in the same way |
| `heap.writeStep` that finds a different record | That record | The full reply |
| `stores.insertStore` that finds a store that another process created | That store's state | The full reply |
| `stores.commitStoreMutation` that conflicts or was already applied | The store's state | The full reply |

So **a step result or a new store's state has no extra size limit** in a remote store. It has only the limits that it has in any `SqliteRuntime` on Durable Object storage.

When a full reply would be over 2 MB, the object undoes the call, and the call rejects with an ordinary `Error` whose message says that the reply is too large to store. The error is not an `InfrastructureError`, because the same call would fail again. So the dispatcher does not deliver the execution again for it. When the error reaches the workflow and the workflow does not catch it, the execution fails. For example, this happens to a store update that conflicts with a write of another process, on a store whose state is over 2 MB.

A call that only reads, such as `stores.readStore`, does not store its reply, so this limit does not apply to it.

## Several processes on one deployment

Several processes can connect to the same deployment at once, for example two people who deploy the same application, or a person and a CI job. This table lists what holds in that case, and what provides it:

| Guarantee | Provided by |
| :--- | :--- |
| A process runs only the executions that it should run | The dispatcher's `filter`, such as `filter: { executionIds: [executionId] }`. Without a filter, each process claims any due execution of the deployment and runs it with its own workflow code |
| The lease of an execution has a single holder, across all machines | The runtime object runs each claim in a transaction, and runs its calls one at a time |
| A process that lost its lease cannot write to the execution | The lease token, which the runtime object checks in the transaction of each write |
| A wrong local clock does not change who holds a lease | Lease times come from the runtime object's clock only |
| A record in a store is not overwritten by a process that read an older version | The store's compare-and-swap. See [Stores](./stores.md) |
| A call that the client sends again does not run again | The stored replies |
| An execution that waits on a store starts as soon as the store changes | The store commit wakes the waiting execution in the same transaction, and the runtime object sends a wake to every process |

A filter on execution IDs applies to child executions too: a child has its own execution ID, so the filter must name it, or the process does not run it.

Durable does not decide these cases. The application must decide them:

- **Two runs that must not overlap.** Durable does not stop two processes from running two executions of the same workflow at once. To run them one after another, the application can keep a hold in a store: an execution takes the hold with a [conditional update](./stores.md#conditional-updates-and-deletions), and the next execution waits on the store with [`when`](./waiting-on-state.md) until the hold is released. The release wakes the waiting execution in the same transaction.
- **A process that holds such a hold stops and does not return.** The executions that wait for the hold then wait for ever. When the holder's lease ends, the status of its execution changes from `running` back to `admitted` or `suspended`. The application can read that status and offer to take the hold over. If the old process was only slow and still runs, the lease token stops it at its next write.
- **Another machine resumes an execution with different workflow code.** When a process stops, another process with a filter that names the execution can claim it after the lease expires. Replay needs the workflow code that the execution started with. If the code on the second machine differs, see [Changing workflows across deploys](./steps.md#changing-workflows-across-deploys).
