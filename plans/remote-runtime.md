---
samepage:
  format: pageless
---
# A runtime whose records are kept in a remote store

A temporary plan. It records what we want and why. It does not say how to build it.

## What we want

A Node or Bun process runs the dispatcher and the workflow code, as it does today with a SQLite file. The records are kept in a store that many machines share. The first store is a Durable Object on Cloudflare.

The first user is Notation. Its `deploy` runs as a workflow in the CLI, on a laptop or in a GitHub Action, and its resource state and deployment holds are durable stores. With a remote store, a team and its CI share one state.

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

The dispatcher does not poll every 10 ms against a remote runtime. The store tells each connected process when an execution became due, and the dispatcher claims then. It also claims at the wake time of a `step.delay`. A slow poll remains, for a wake that was lost with a dropped connection.

### On Cloudflare

One Worker and one Durable Object class, the runtime object:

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

The runtime object holds a `SqliteRuntime` on its own SQLite storage and answers runtime calls. It runs no workflow code, has no alarm and claims nothing. `DispatcherObject` and the destinations are not part of this.

There is one runtime object for each deployment. Its name is the deployment ID, which is the path of the URL. The Worker checks the token before a request reaches an object. One token protects every object of the Worker.

### The connection

The local process holds one WebSocket to the runtime object. Each runtime call, such as `executions.claimDue`, is one message and one reply. The object accepts the socket with the Hibernation API, so Cloudflare does not bill it while the socket is idle.

A connection can drop after a call has committed and before its reply arrives. The local process then sends the call again, and the call must not run twice. So the object stores each reply, in the same commit as the call's writes, until the process confirms that it received the reply. A repeated call gets the stored reply.

The first message of a connection carries a protocol version. The object refuses a process whose version differs from its own.

### What holds when two users deploy at the same time

| Guarantee | Provided by |
| :--- | :--- |
| A process runs only its own execution | The claim filter on the execution ID |
| An execution has one live lease, across all machines | Each claim is one transaction in one single-threaded object |
| A process that lost its lease cannot write | The fencing token, checked in the transaction of each write |
| A wrong local clock does not give a lease to two processes | Lease times are read from the object's clock only |
| Two deploys of one deployment run one after another | Notation's deployment hold store. The release wakes the waiting execution in the same transaction |
| A resource record is not overwritten by a deploy that read an older version | The store's compare-and-swap |
| A repeated call runs once | The stored replies |

Notation must decide two cases itself:

- **The process that holds the deployment hold stops and never returns.** Another user's deploy then waits for it. The holder's execution record shows that it has no live lease, so Notation can offer a takeover. The fencing token stops the old process at its next write if it was only slow.
- **Another machine resumes an execution with different workflow code.** Replay needs the code that the execution started with.

### Bootstrap

Notation creates the Worker with a bootstrap command, which runs a Notation deployment against a local SQLite file. The Worker's URL goes in the config in source control. The token comes from the environment. This package provides the two exports above and an example Worker.

## Why we landed here

**The seam is `Runtime`, not a destination.** The first idea was a fifth destination next to `toQueue`: a dispatcher on Cloudflare that claims executions and hands deliveries to a local process. But Notation already runs its own dispatcher in the CLI and claims only its own execution. Nothing on Cloudflare needs to decide when anything runs. It only needs to store. `Runtime` is also where other stores plug in.

**A Durable Object, not D1.** D1 has a REST API and needs no Worker. But each `SqliteRuntime` method reads, decides in JavaScript and writes in one transaction, and D1's API has no transaction that spans a read and a later write. A Durable Object runs `SqliteRuntime` unchanged, with the driver that this branch already has, and it already passes the conformance suites.

**A WebSocket, not HTTP requests.** A pushed wake starts a waiting deploy when the hold is released, not at the next poll. A call costs less: the Worker is invoked once for the connection, and Cloudflare bills 20 incoming messages as one request. The stored replies would be needed with HTTP too, because a reply can be lost on either.

**Stored replies, not a rule for each method.** Most runtime methods are safe to repeat, but `claimDue` is not: the repeat returns nothing, because the first call holds the lease, and the execution waits for that lease to expire. Storing replies covers every method, including methods added later.

**One object for each deployment.** Deploys of different deployments never wait for each other, and each deployment has its own 10 GB.

**The lease is not released when the socket closes.** A dropped connection is not a stopped process. The lease expires as it does today.

**Other stores do not use this protocol.** The protocol exists because a Durable Object cannot be reached as a database. A store with its own transactions, such as Postgres, implements `Runtime` directly.
