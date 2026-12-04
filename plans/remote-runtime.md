---
samepage:
  format: pageless
---
# A runtime whose records are kept in a remote store

## What we want

A Node or Bun process runs the dispatcher and the workflow code, as it does today with a SQLite file. The records are kept in a store that many machines share. The store that we build now is a Durable Object on Cloudflare.

We build this for Notation. Its `deploy` runs as a workflow in the CLI, on a laptop or in a GitHub Action, and its resource state and deployment holds are durable stores. With a remote store, a team and its CI share the same state.

### The local process

Only the line that builds the runtime changes:

```ts
import { connectRemoteRuntime } from "@notation/durable/remote";

const runtime = await connectRemoteRuntime({
  url: "wss://notation-state.example.workers.dev/my-app:production",
  token: process.env.NOTATION_STATE_TOKEN,
});
```

`ExecutionDispatcher`, `WorkflowRunner`, the claim filter on the execution ID and the store handles take this runtime as they take a `SqliteRuntime`.

The dispatcher does not poll every 10 ms against a remote runtime. The store tells each connected process when an execution became due, and the dispatcher claims then. A wake that arrives while a claim is in flight makes the dispatcher claim again when that claim ends. The dispatcher also claims at the wake time of a `step.delay`. A slow poll remains, for a wake that was lost with a dropped connection.

When a delivery starts, the local process reads the step records of its execution in a single call. It answers later step reads from that copy and from its own writes, as `cachedHeap` does for a delivery on Cloudflare.

A caller that waits for the execution with `createExecutionObserver` also sets a slow `pollInterval`, because the default reads the record every 25 ms. The dispatcher in the same process signals the end of the execution to the observer, so the wait still ends immediately.

### On Cloudflare

A Worker with a Durable Object class, the runtime object:

```ts
import { RuntimeObject, runtimeFetch } from "@notation/durable/cloudflare";

export class State extends RuntimeObject() {}

export default {
  fetch: runtimeFetch({
    namespace: (env) => env.STATE_DO,
    token: (env) => env.STATE_TOKEN,
  }),
};
```

The runtime object holds a `SqliteRuntime` on its own SQLite storage and answers runtime calls. It does not run workflow code, set an alarm or claim executions. `DispatcherObject` and the destinations are not part of this. A delivery of `DispatcherObject` can still call only the methods that it can call today.

Each deployment has its own runtime object. The object's name is the deployment ID, which is the path of the URL. The Worker checks the token before a request reaches an object. The same token protects every object of the Worker.

### The connection

The local process holds a WebSocket to the runtime object. Each runtime call, such as `executions.claimDue`, is a message, and the object answers it with a reply. The object accepts the socket with the Hibernation API, so Cloudflare does not bill it while the socket is idle.

A connection can drop after a call has committed and before its reply arrives. The local process then sends the call again, and the call must not run again. So the object stores the reply of each call that writes, in the same commit as the call's writes, until the process confirms that it received the reply. A repeated call gets the stored reply. A call that only reads is safe to repeat, and its reply is not stored. This also keeps a large store state out of the reply table, where a row can hold 2 MB.

The reply of a call that writes can still hold a large value. The reply of `heap.writeStep` holds the step's result, and the replies of `stores.insertStore` and of a `commitStoreMutation` that conflicts hold the store's state. The object stores the reply's encoded value in its own column, so each quote and backslash of the value's JSON is escaped once and takes 2 characters. A step result of 1 MB with many quotes then needs about 1.4 MB. A reply that is over 2 MB cannot be stored: the object undoes the call, and the call rejects with an `InfrastructureError`.

A Durable Object commits together the writes that it makes without waiting for I/O in between. So the object must not wait for I/O between a call's writes and the write of its reply. A statement that fails does not undo the earlier writes of the same commit. So when the write of the reply throws, the object must undo the call's writes itself, for example with a transaction around the call and the reply. A test in workerd makes the write of the reply row throw, and makes its commit fail, and checks each time that the call's writes are gone too. It does this for each runtime method that writes, so a method that later starts to wait for I/O fails the test.

A process sends its protocol version when it connects. The object refuses a process whose version differs from its own.

### What holds when several users deploy at the same time

| Guarantee | Provided by |
| :--- | :--- |
| A process runs only its own execution | The claim filter on the execution ID |
| The lease of an execution has a single holder, across all machines | The object runs each claim as a transaction, and runs its requests in sequence |
| A process that lost its lease cannot write | The fencing token, checked in the transaction of each write |
| A wrong local clock does not change who holds a lease | Lease times are read from the object's clock only |
| Deploys of the same deployment run in sequence | Notation's deployment hold store. The release wakes the waiting execution in the same transaction |
| A resource record is not overwritten by a deploy that read an older version | The store's compare-and-swap |
| A repeated call does not run again | The stored replies |

Notation must decide these cases itself:

- **The process that holds the deployment hold stops and does not return.** Another user's deploy then waits for it. The holder's execution record shows that its lease has ended, so Notation can offer a takeover. If the old process was only slow, the fencing token stops it at its next write.
- **Another machine resumes an execution with different workflow code.** Replay needs the code that the execution started with.

### Bootstrap

Notation creates the Worker with a bootstrap command, which runs a Notation deployment against a local SQLite file. The Worker's URL goes in the config in source control. The token comes from the environment. This package provides `RuntimeObject`, `runtimeFetch` and an example Worker.

## Why we landed here

**The seam is `Runtime`, not a destination.** An earlier idea was another destination next to `toQueue`: a dispatcher on Cloudflare that claims executions and hands deliveries to a local process. But Notation already runs its own dispatcher in the CLI and claims only its own execution. Cloudflare does not need to decide when an execution runs. It only needs to store the records. `Runtime` is also where other stores plug in.

**A Durable Object, not D1.** A local process can call D1 through its REST API, so D1 does not need a Worker. But each `SqliteRuntime` method reads, decides in JavaScript and writes in the same transaction, and D1's API cannot keep a transaction open between a read and a later write. A Durable Object runs `SqliteRuntime` unchanged, with the driver that `packages/cloudflare` already has, and it already passes the conformance suites.

**A WebSocket, not HTTP requests.** A pushed wake starts a waiting deploy when the hold is released, not at the next poll. A call costs less: the Worker is invoked for the connection and not for each call, and Cloudflare bills 20 incoming messages as a single request. A call is also a little faster: a median of 62 ms against 70 ms, measured from London against a deployed object. The stored replies would be needed with HTTP too, because a reply can be lost on a WebSocket and on an HTTP request.

**Stored replies, not a rule for each method.** Most runtime methods are safe to repeat, but `claimDue` is not. A repeated `claimDue` returns an empty list, because the earlier call holds the lease, and the execution waits for that lease to expire. Storing replies covers every method, including methods added later.

**A call takes about 60 ms, so the local process avoids calls.** With a SQLite file, a call is a local write. Against a deployed object, a call that writes took a median of 62 ms. A Notation deploy makes about 30 calls for each resource that it creates and about 18 for each resource that does not change, and about a third of them are step reads. With the copy of the step records, the calls add about 1.5 s for each created resource and about 0.8 s for each unchanged resource. The measurements are in `probes/cloudflare/ws-probe/RESULTS.md`.

**The dispatcher takes the wake time from the delivery's outcome.** A delivery that ends at a `step.delay` reports its wake time to the dispatcher, so the dispatcher can set a timer for it. The alternative is that the runtime returns the next claim time with each claim, which changes `ExecutionClient` for every runtime. An execution that becomes due for another reason, such as a store commit, is covered by the pushed wake. An expired lease is covered by the slow poll.

**An object for each deployment.** A deploy does not wait for a deploy of a different deployment, and each deployment has its own 10 GB of storage.

**The lease is not released when the socket closes.** A dropped connection is not a stopped process. The lease expires as it does today.

**Other stores do not use this protocol.** The protocol exists because a Durable Object cannot be reached as a database. A store with its own transactions, such as Postgres, implements `Runtime` directly.
