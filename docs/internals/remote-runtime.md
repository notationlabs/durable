# Remote Runtime

A remote store splits the runtime across a WebSocket. The process runs `ExecutionDispatcher`, `WorkflowRunner` and the workflow code, and the runtime object on Cloudflare keeps the records. [Remote Store](../core/remote-store.md) describes the setup for users. This page describes the protocol and the rules that keep it correct.

| File | Role |
| :--- | :--- |
| `packages/cloudflare/src/remote.ts` | The client, `connectRemoteRuntime`, published as `@notation/durable/remote` |
| `packages/cloudflare/src/runtime-object.ts` | `RuntimeHost`, `RuntimeObject` and `runtimeFetch` |
| `packages/cloudflare/src/runtime-protocol.ts` | The messages, `RUNTIME_PROTOCOL` and the list of calls that only read |
| `packages/cloudflare/src/remote-runtime.ts` | `RemoteRuntime`, which turns each client method into a call, and `serveRuntime`, which answers a call. The delivery protocol of the Cloudflare destinations uses the same code |

## Why the seam is `Runtime`

The remote store plugs in at the `Runtime` class, not as another Cloudflare destination. A destination is a place where a dispatcher on Cloudflare sends deliveries. But the process already runs its own dispatcher, and it usually claims only its own executions. Cloudflare does not need to decide when an execution runs. It only needs to store the records.

The process needs two things that a local runtime does not give, and both are optional members of `Runtime`:

- **`wakes`** – The runtime object pushes a wake when an execution becomes due, so the dispatcher does not poll every 10 ms.
- **`readStepRecords`** – One call reads every step record of an execution at the start of a delivery.

[Custom Runtimes](../authoring/runtimes.md#runtimes-with-slow-calls) gives the contract of both members, and [Leases & Dispatcher](./leases-and-dispatcher.md) says how the dispatcher uses `wakes`.

The dispatcher takes the wake time of a `step.delay` from the outcome of the delivery, and sets a timer for it. The alternative was that the runtime returns the next claim time with each claim, which would change `ExecutionClient` for every runtime. An execution that becomes due for another reason, such as a store commit, is covered by the pushed wake. An expired lease is covered by the slow poll.

## Why a Durable Object, and not D1

A process could call D1 through its REST API without a Worker. But each `SqliteRuntime` method reads, decides in JavaScript and writes, all in one transaction, and the D1 API cannot keep a transaction open between a read and a later write. A Durable Object runs `SqliteRuntime` unchanged, with the driver that `packages/cloudflare` already has for the dispatcher object.

Another store with its own transactions, such as Postgres, does not need this protocol. It implements `Runtime` directly.

## Why a WebSocket, and not HTTP requests

- **Pushed wakes.** A waiting execution starts when the store changes, not at the next poll.
- **Cost.** Cloudflare invokes the Worker once for the connection, not for each call, and bills 20 incoming WebSocket messages as one request.
- **Speed.** A call that writes took a median of 62 ms against 70 ms for an HTTP POST on a kept-alive connection, measured from London (`probes/cloudflare/ws-probe/RESULTS.md`).

The stored replies below would be needed with HTTP too, because a reply can be lost on an HTTP request as on a WebSocket.

## Messages

Every message is JSON text, except the heartbeat. `runtime-protocol.ts` declares the types.

| Message | From | Meaning |
| :--- | :--- | :--- |
| `hello` | Object | The first message on an accepted socket. `now` is the object's clock |
| `refused` | Object | The only message on a refused socket. The object then closes the socket with code `4000` |
| `call` | Process | One runtime call: `client`, `method` and the encoded `args`. `id` is unique across processes, and a call that is sent again has the same `id`. `confirm` can carry IDs of received replies |
| `reply` | Object | The reply to the call with the same `id` |
| `confirm` | Process | IDs of received replies, when no call carries them within one second |
| `wake` | Object | These executions became due |
| `ping`, `pong` | Process, object | The heartbeat. Cloudflare answers `ping` with `pong` through `setWebSocketAutoResponse`, without waking the object |

The process sends `RUNTIME_PROTOCOL` in the `protocol` query parameter of the URL. The object refuses a process whose version differs from its own. Change `RUNTIME_PROTOCOL` only when the shape or the meaning of the messages changes.

## Stored replies

A connection can drop after a call committed and before its reply arrived. The process then sends the call again, and the call must not run again. Most runtime methods are safe to repeat, but `claimDue` is not: a repeated `claimDue` returns an empty list, because the first call holds the lease, and the execution waits until that lease expires. A rule for each method would also have to be written again for each method added later. So the object stores the reply of every call that writes, in the `runtime_replies` table, until the process confirms it.

`RuntimeHost` handles each call in this order:

1. **A call that only reads** (`READS` in `runtime-protocol.ts`) runs, and its reply is not stored. A repeated read runs again. Large read replies, such as a store's state, stay out of the reply table.
2. **A call that writes** first looks up its `id` in `runtime_replies`. A stored reply is returned as it is.
3. Otherwise the call runs inside `storage.transaction`, together with the insert of its reply row.
4. After the commit, the host reads which executions can be claimed, and broadcasts a `wake` for each execution that was not claimable after the previous call that wrote.

A confirmation deletes the reply row. A row that no process confirms is deleted after one hour (`REPLY_RETENTION`), when the next socket opens. A process sends a call again only after a reconnect, and by default it gives up reconnecting after 90 seconds (`reconnectTimeout`).

The reply's encoded value is stored in its own column and not inside a JSON text of the whole reply. Inside a JSON text, each quote and backslash of the value would be escaped a second time.

### A call and its reply commit together

**The object must not wait for I/O between a call's writes and the write of its reply.** A Durable Object commits together the writes that it makes without waiting for I/O in between. But a statement that fails does not undo the earlier writes of the same commit. So if the insert of the reply row throws, the call's writes would commit without a reply, and a repeated call would run again. `storage.transaction` around the call and the reply row rolls back the call's writes in that case.

`test/cloudflare-e2e/remote/rollback.workerd.mts` checks this for each runtime method that writes. It makes the write of the reply row throw, and in a second run makes the commit fail, and checks each time that the method's writes are gone. A method that later starts to wait for I/O inside the transaction fails this test.

### Large replies

A row of Durable Object storage holds at most 2 MB, and some replies of calls that write hold a large value. `heap.writeStep` returns the step's result, and `stores.insertStore` and a conflicting `stores.commitStoreMutation` return the store's state.

`REBUILT_REPLIES` in `runtime-object.ts` keeps the step result and the new store's state out of the reply table. For `heap.writeStep` and `stores.insertStore`, it builds the reply that the call's own arguments describe: the record that `writeStep` writes, or the snapshot that `insertStore` inserts. When the actual reply is equal to it, the host stores the row with an empty `value` and `rebuilt = 1`. A call that is sent again carries the same arguments, so the host builds the same reply again from them. A reply that differs, such as a `writeStep` that finds a different record, is stored in full.

Before the insert, the host checks the size of the row against `MAX_REPLY_ROW_BYTES` (2,000,000 bytes). Local workerd does not enforce the 2 MB limit, so the host checks the size itself, and tests on workerd see the same behaviour as Cloudflare. A row over the limit throws `ReplyTooLarge` inside the transaction, so the call's writes roll back. The reply is then an ordinary error, not an `InfrastructureError`: the same call would be too large again, so a retry cannot succeed.

[Size limit of replies](../core/remote-store.md#size-limit-of-replies) gives the behaviour for each call from the user's side.

## Wakes

After each call that writes, `RuntimeHost` reads up to 100 claimable execution IDs and sends a `wake` with the IDs that were not in the previous set. The set of announced executions is kept in memory only. So an object that wakes from hibernation can send a wake again for an execution that is still due, and the dispatcher then makes a claim that finds nothing. A failed wake does not change the reply of the call, because the call has committed. A process that misses a wake claims at its next poll.

After a reconnect, the client calls each wake listener once without an execution ID, because wakes may have been lost while the socket was closed.

## Leases and closed sockets

The object does not release a lease when a socket closes. A dropped connection is not a stopped process, and the client reconnects and sends its calls again. The lease expires as it does with any runtime.

Leases and due times use the object's clock. The client estimates the offset of the object's clock from `hello.now`, which the object reads before it sends `hello`. So the estimate stays a little behind the object's clock, a wake time from the estimate is never later than the object's time for it, and a claim at that time finds the execution due.

## Tests

| Test | What it covers |
| :--- | :--- |
| `test/remote-store.test.ts`, `test/remote-store-conformance.test.ts` | The client against `RuntimeHost` over a fake socket: reconnects, calls sent again, confirmations, wakes, and the conformance suites. Part of `pok test` |
| `test/cloudflare-e2e/remote` | The conformance suites over real WebSockets through `runtimeFetch` and `RuntimeObject` in workerd, and the rollback test above |

See [Test Suites](./testing.md) for how to run them.
