# Remote Runtime

A remote store splits Notation Durable's `Runtime` across a WebSocket: the Node or Bun process runs `ExecutionDispatcher`, `WorkflowRunner`, and workflow code, while a Cloudflare `RuntimeObject` holds the SQLite state. For user setup, see [Cloudflare Coordination](../environments/cloudflare-coordination.md).

| File | Role |
| :--- | :--- |
| `packages/cloudflare/src/remote.ts` | `connectRemoteRuntime` client published as `@notation/durable/remote` |
| `packages/cloudflare/src/runtime-object.ts` | `RuntimeHost`, `RuntimeObject`, and `runtimeFetch` |
| `packages/cloudflare/src/runtime-protocol.ts` | Wire message types, `RUNTIME_PROTOCOL`, and read-only method set |
| `packages/cloudflare/src/remote-runtime.ts` | `RemoteRuntime` client proxy and `serveRuntime` dispatcher shared with Cloudflare destinations |

## Why the seam is `Runtime`

The remote store plugs in at `Runtime` rather than as a Cloudflare destination because the local process already runs its own `ExecutionDispatcher` and typically claims only its own executions. Cloudflare only needs to store records.

Two optional members on `Runtime` adapt the dispatcher and runner for network latency:

- **`wakes`** – Pushes notifications when executions become due so the dispatcher does not poll every 10 ms.
- **`readStepRecords`** – Loads all step records for an execution in one round trip at delivery start.

Both contracts are defined in [Custom Runtimes](../authoring/runtimes.md#extending-runtime-runtimes-with-slow-calls); [Leases & Dispatcher](./leases-and-dispatcher.md) describes how the dispatcher consumes `wakes`.

The dispatcher schedules local timers from the `wakeAt` returned by a delivery outcome (for `step.delay` and retries), receives pushed wakes for external state changes such as store commits, and falls back to a 5-second poll for expired leases.

## Why a Durable Object over WebSocket

- **Transactional JavaScript** – Each `SqliteRuntime` method reads, decides in JavaScript, and writes inside one synchronous transaction. D1's REST API cannot hold a transaction open across read and write round trips, whereas a Durable Object runs `SqliteRuntime` unchanged.
- **Pushed wakes and billing** – A hibernating WebSocket pushes wakes immediately, invokes the Worker once per connection rather than per call, and bills 20 incoming WebSocket messages as one Durable Object request.

## Wire messages

Every message except heartbeat frames is JSON text, typed in `runtime-protocol.ts`:

| Message | Direction and meaning |
| :--- | :--- |
| `hello` | Reports the object's `now` clock, protocol and capabilities to the process |
| `refused` | Object to process: sent before closing with code `4000` on protocol mismatch |
| `call` | Process to object: runtime call with unique `id`, `client`, `method`, `args`, and optional `confirm` IDs |
| `reply` | Object to process: result or encoded error for the matching call `id` |
| `confirm` | Process to object: standalone acknowledgement of received reply IDs after 1 s idle |
| `wake` | Object to process: list of execution IDs that became claimable |
| `ping` | Process to object: heartbeat answered automatically via `setWebSocketAutoResponse` |
| `pong` | Object to process: automatic heartbeat response without waking from hibernation |

Update the state Worker before switching clients. The `delivery-leases` capability tells a native Blood worker that the object checks a delivery’s lease during replay, child starts, store writes and waiter registration. The Blood client requires it on every connection. Keep the same binding and deployment ID to continue running executions.

The client passes `RUNTIME_PROTOCOL` in the `protocol` query parameter. Increment `RUNTIME_PROTOCOL` only when message shapes or semantics change.

## Stored replies

When a socket drops after a write commits but before its reply reaches the process, the client resends the call with the same `id`. Non-idempotent writes such as `claimDue` must not execute twice, so `RuntimeHost` persists write replies in `runtime_replies` until confirmed:

1. **Read-only calls** (`READS` in `runtime-protocol.ts`) run directly without storing a reply.
2. **Write calls** look up `id` in `runtime_replies` and return any stored reply immediately.
3. Unseen write calls execute inside `storage.transaction` together with inserting their `runtime_replies` row.
4. After commit, `RuntimeHost` queries newly claimable execution IDs and broadcasts a `wake`.

Confirmed reply rows are deleted immediately; unconfirmed rows expire after one hour (`REPLY_RETENTION`) on the next socket open. The encoded reply value is stored in its own column to avoid double-escaping JSON strings.

### A call and its reply commit together

The object must never await I/O between a call's SQLite writes and inserting its reply row. Durable Objects auto-commit consecutive synchronous writes, but a thrown statement does not roll back earlier statements outside `storage.transaction`. Wrapping both in `storage.transaction` guarantees that a failed reply write rolls back the call's mutations.

`test/cloudflare-e2e/remote/rollback.workerd.mts` verifies this invariant for every served write method by injecting failures before and after the reply insert and asserting that no writes survive.

### Large replies

Durable Object rows are capped at 2 MB. To prevent large step results or initial store snapshots from hitting this cap in `runtime_replies`, `REBUILT_REPLIES` in `runtime-object.ts` omits the payload for `heap.writeStep` and `stores.insertStore` when the reply matches the call arguments (`rebuilt = 1`), reconstructing the reply from the retried arguments if needed.

Before inserting, `RuntimeHost` checks the row size against `MAX_REPLY_ROW_BYTES` (`2_000_000`) because local workerd does not enforce the 2 MB limit. Oversized replies throw `ReplyTooLarge` inside the transaction, rolling back the write and returning a non-retryable `Error`.

## Wakes and leases

After each write call, `RuntimeHost` reads up to 100 claimable execution IDs and broadcasts only IDs absent from its in-memory announced set. Hibernation clears that set, so a wake after hibernation may trigger a harmless empty claim. After a reconnect, the client invokes wake listeners without an execution ID to cover wakes missed while disconnected.

Closing a socket never releases leases; leases expire on the object's clock. Estimating the clock offset from `hello.now` keeps local wake timers at or slightly after the object's clock so scheduled claims find executions due.

## Tests

| Test file | Coverage |
| :--- | :--- |
| `test/remote-store.test.ts` | Client reconnects, retries, confirmations, and wakes over a fake socket |
| `test/remote-store-conformance.test.ts` | Full runtime conformance suite against `RuntimeHost` |
| `test/cloudflare-e2e/remote` | End-to-end workerd WebSocket conformance and rollback verification |

See [Test Suites](./testing.md) for how to run them.
