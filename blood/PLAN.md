# Durable for Blood

The two implementations share an execution format. A workflow can move from TypeScript to Blood on the next delivery, or move back while a deployment is in progress. The public mapping is in [PARITY.md](PARITY.md). [FINDINGS.md](FINDINGS.md) lists what the release checks actually cover.

## Compatibility with TypeScript

A deploy of the same workflow must preserve the meaning of every stored step. There is no conversion job for executions in flight. Each worker opens the same SQLite database or uses the same runtime object. One worker claims an execution, runs its workflow against the recorded history, then acknowledges an outcome with its lease.

| Keep stable | Why |
| --- | --- |
| Workflow ID, declared version and step keys | Replay finds a record by the exact key written by the author. Use `@durable.Workflow(id: "placeOrder", version: 3)` when the Blood function name would yield a different ID. |
| Parameter and result shapes, context names, failure names and fields | The receiving language decodes the existing records. Use the same casing on the wire, including fields of nested values. |
| Step kinds, combinator structure and retry policy | Completed calls replay, outstanding waits keep their deadlines and an existing decision fixes the outcome of a branch group. |
| Store and effect identities, child requests and idempotency keys | A retry or a redelivery must find the same request and the same saved outcome. |
| Database schema and wire encoding | Both versions can read the same history and compare canonical values when requests repeat. |

Blood requires a key at every step. A position, a hash of a call site or the current source text cannot identify a step across languages. For a TypeScript workflow that relied on generated keys, inspect the keys already stored before planning a move. Simply adding new keys would leave its history unreachable. Test any change in behavior separately from the language change. See [Moving from TypeScript](docs/core/moving-from-typescript.md) and [Replay stability](docs/core/replay-stability.md).

The [native probes](probes/interop) create real executions, switch runtimes at delivery boundaries and compare records and calls with a TypeScript run. They also test deploys, worker death, cancellation and invalid changes. A test passes only if it actually runs comparisons. The [Worker probes](probes/cloudflare) use the same cases against the SQLite storage of local Durable Objects.

## Decisions

- **Workflow code.** An ordinary Blood function declares its services in `needs` and its failures in `fails`. The host supplies activity services. Only the block of a step may make a call that changes the outside world. A call in the body of the workflow can happen on every replay. Use `durable.check` to find it.
- **Failure handling.** A block that can fail uses `try_run`, a `Result` and the failure's `raise` function. That function gives the compiler the failure type. The retry policy belongs to the failure. The record contains the result of the whole block.
- **Cancellation.** A workflow may catch `WorkflowCancelled`, perform cleanup and propagate the cancellation. Propagate `Stopped` immediately. It unwinds a suspended workflow and also ends a replay that cannot safely continue.
- **Storage.** `durable.db` supplies a connection, `durable.sqlite` implements it and `durable.Stored` implements the local storage services. `durable_remote` uses the runtime protocol. The contracts common to both live in [contract.blood](packages/durable/contract.blood) and the other service definitions in `packages/durable`.
- **Time.** Calls to the runtime clock use whole milliseconds. The test clock moves under program control. Round fractional timestamps up on input so a timer cannot fire early.
- **Verification.** A new operation needs a replay case, a crash boundary and a model for the checker. A workflow using that operation must also be able to switch language after a delivery.

These choices keep the request, record and recovery behavior explicit. [SCOPE.md](SCOPE.md) explains the programming model with examples. The [API reference](docs/reference/durable.md) lists the forms available to an author.

## The steps

A non-throwing activity returns a value directly. A throwing activity declares the failure type.

```blood
let price = durable.Step.run("load-price") { Prices.current(item) }?
let id = durable.Step.try_run("create-contact", CrmFailure.raise) { try Crm.create(email) }?
```

The derive generates a route, trigger, parameter encoder, delivery function and result decoder. The delivery function loads history before it enters the workflow. The first step to commit also fixes the workflow version. If earlier code stored steps without a version, replay uses version 1.

The [value codec](docs/internals/value-codec.md) orders object keys by UTF-16 code units and preserves the tags of JavaScript dates, maps, sets, arbitrary-precision bigints and failures. A field declared as `durable.Optional<T> = .Missing` can retain the difference between an absent property, `undefined`, `null` and a value. An `Option<T>` represents a nullable value. The nominal shape of a Blood type cannot express every schema rule. Apply any additional rule explicitly and preserve the failure name expected by older workers.

A delivery checks its lease while reading history. A lost lease prevents entry into user code. During replay, the runner checks author keys and recorded step kinds. It removes each requested key from the set of records still to be consumed. If new work would bypass a saved step, the runner parks the execution with a divergence. Fix the code before clearing it. A pruned execution must never look like a first delivery.

## Branches and graphs

The main run decides what is ready. A worker replays the path to a requested call and executes the activity. Recording a step and publishing its result are separate actions. No dependent step may use a result that failed to commit.

- A recorded race replays the losing branches to their held steps, including assignments derived from earlier results. A losing failure cannot replace the winner. A race or an all-operation that decides early stores the keys already reached in the other branches. Reusing such a key is an error.
- When a delay passes for the first time, another branch may start a call while the worker saves that record. A store or join wait from an earlier delivery gets to check its condition first. [The store race cases](probes/interop/state_branches.ts) interrupt the worker between registrations and compare the calls, winner, waiters and remaining items. On a subsequent delivery, replaying an elapsed delay can reach new work before replaying a callback. The interruption case for `rejects` in [interop.ts](probes/interop/interop.ts) checks the calls made in this interval.
- When the handover deadline has passed on entry, the worker can still make progress. Looking at an existing store wait, join or early effect retry must leave room for the next branch to register its wait.
- A declared graph tracks ready dependents. With available concurrency, a worker can continue into a single ready dependent in the same run. It claims the node under the replay lock and checks for shutdown, cancellation, a closed combinator and other claims. Each step still has its own key and record. Graph builders that depend on earlier results follow their declared dependencies.

Independent branches may finish in either order. Do not use an unrecorded write in one branch to control another. The [combinator design](docs/internals/combinators.md) and [concurrency guide](docs/core/concurrent-steps.md) describe these constraints.

## SQLite and group commit

The local runtime uses SQLite both for private in-memory tests and for files shared with other processes. The file layer enables WAL and `synchronous = FULL`. A single connection belongs to one task at a time. Statements inside a logical transaction must supply its transaction ID. The connection checks the ID under the lock that protects access to SQLite.

When several tasks need `BEGIN IMMEDIATE`, [sqlite.blood](packages/durable/sqlite/sqlite.blood) can save up to 64 logical transactions in one outer SQLite transaction. A single writer never waits for an artificial batching window.

1. The first task runs its transaction. If another eligible writer is already waiting when it asks to commit, the first task passes the connection to that writer. The first task waits for the result of the outer commit.
2. The next task runs inside a savepoint. It sees earlier staged writes, in the same order as separate transactions. Success releases the savepoint. It still has no acknowledgement.
3. The last writer calls `COMMIT`. Every writer waiting for that commit receives the same outcome. Readers and other kinds of transactions use the connection outside the group.

A writer requesting rollback must undo its own changes before earlier changes can commit. Failure to roll back or release a savepoint fails the group. If SQLite automatically rolls back the transaction, retire the logical handle immediately. Otherwise a caller that caught the error could continue writing in autocommit mode. A stale rollback cannot undo a later owner's work. A connection that cannot return to a known state is closed.

[SQLite storage](docs/internals/sqlite-storage.md) describes ownership and statement reuse. Test failure paths in `packages/durable/sqlite` as well as killing writers in [stress.sh](probes/sqlite/stress.sh). Checking a count alone can miss a lost row. The crash probe checks every received acknowledgement by writer and sequence, then checks database integrity. A commit that reached disk before its caller died can exist without an acknowledgement.

Schema setup checks columns by name and restores missing indexes. Prepared statements take their column metadata after the first step in case SQLite recompiled the query. When Durable expects a write to find or create a row, verify that a stored row exists before reporting success. For example, a trigger that ignores an insert can leave no record at all.

## Delivery and recovery

The [dispatcher](docs/reference/worker.md) claims at most the free slots, renews leases and acknowledges outcomes. Each lease includes an execution ID and token. Expiry allows a new claim. The old token loses authority when the lease is released, acknowledged, replaced or revoked. The checker, in-memory test layers and persistent clients have different responsibilities. Only a storage client can enforce ownership across processes.

| Boundary | Invariant |
| --- | --- |
| First call | History belongs to the current delivery. A stale or pruned read cannot look like a new workflow. |
| Step commit | Only the current lease may insert the first outcome of an attempt. Repeating the write returns the original record. |
| Store mutation | Check the store instance and version. Persist the result and wake the right waiters with the change. A repeated request must find its receipt. |
| Child start | Check the parent lease in the start transaction, also for a detached child. Repeat a start by parent ID and step key. |
| Join | On registration, check whether the child has already finished. A late registration must not lose the wake. |
| Effect | Check the lease before invoking the external service. Reuse the effect ID, look up uncertain outcomes and preserve the first settlement. |
| Cancellation | Record which steps received it. Deliver it to all unfinished branches. Cleanup may suspend. A force cancellation revokes the lease and skips cleanup. |
| Retention | Keep records that an active join or other dependency still needs. Keep a tombstone so the execution ID cannot start fresh work. |

An external call and its record cannot commit together. After a crash the call can happen again. The [effect protocol](docs/authoring/effect-client.md) relies on an external service that can identify a repeat by a stable ID. A transaction group never moves an acknowledgement ahead of the commit or an external call ahead of its prerequisite record.

### Workers

A polling dispatcher responds to wakeups and a manual dispatcher responds to `tick`. `settled` waits for a completion, `drain` waits for all outstanding work and `stop` ends new claims. A shared `Executions.Notified` layer lets local and HTTP observers re-read an execution when a delivery ends. Polling still covers changes made by other programs.

The application installs the system signal service. `durable.host.with_signals` watches it on the opening thread and shares a stop request with workers and HTTP handlers through `durable.host.Signals`. A stop request interrupts idle polling. After an activity returns, the worker saves its result and checks for shutdown before beginning more work. This check also applies between graph nodes that share a thread. An uncooperative activity can keep a thread busy.

Use `durable.host.Processes` for fault isolation. The parent retains the lease and runs a new child for each delivery. A lost lease stops that child. A crash leaves the lease to expire so the delivery limit can count it. A parent that disappears closes the child's input. Keep protocol traffic on stdin and stdout and logs on stderr. See [worker IPC](docs/internals/worker-ipc.md).

### Stores

A local workflow and an external client use the same store instance ID and version. Deleting and recreating a store changes its instance. Optimistic updates may call a closure again after a conflict. That closure must have no external effects. A failed initializer or update must not leave a newly created store behind.

Blood's selectors read typed values and register a whole-store wait. The receiving worker evaluates the predicate again after a change. When a TypeScript selector has recorded read paths, a writer must also account for changes to their ancestors or descendants. See [store wakes](docs/internals/store-wakes.md).

### Cloudflare execution and coordination

| Where code runs | Where state lives | Entry point |
| --- | --- | --- |
| WebAssembly inside a Worker | A TypeScript Durable Object | [Cloudflare Execution](docs/environments/cloudflare-execution.md) |
| Native Blood program | The same `RuntimeObject` used by a TypeScript client | [Cloudflare Coordination](docs/environments/cloudflare-coordination.md) |

The Worker adapter supplies a workflow router to the TypeScript dispatcher. It supports execution in the dispatcher, a separate Durable Object, a service or a queue consumer. Build the Wasm module and its TypeScript host from matching sources. The [signup example](examples/signup) uses the local runtime build. The adapter delegates asynchronous calls to JavaScript functions supplied by the host.

A native worker uses an authenticated WebSocket. It retries a lost reply with the original call ID. The runtime can replay the saved reply for a mutation. A read may run again. The client loads the step copy, retrieves entries above the copy budget separately and verifies the lease and key set before replay. It sends store receipts and heap writes in separate requests. An interruption between them must recover from the receipt. See [remote runtime](docs/internals/remote-runtime.md).

The tests run against local workerd. A deployed Worker has separate resource and runtime constraints. A local run does not measure those constraints.

### HTTP

The [routes](docs/reference/http.md) distinguish admission from observation and control. A policy must authorize writes, including cancellation and clearing a divergence. Serve only the data a caller is allowed to observe. A cancellation returned through the client must not include the server's stack.

The [HTTP probe](probes/http/interop.ts) uses the real SDK in each language against the other server. It covers invalid input, nested durable values, idempotency, authorization, wait deadlines, cancellation and pruning. The HTTP SDK observes or controls workflows. A dispatcher that needs storage across a network uses the runtime connection.

## Speed

The target workloads are concurrent executions, replay of long histories and large dependency graphs. The design reduces work at different boundaries.

- Group commit shares a disk flush between queued writers. A sequential caller has no neighbor with which to share it.
- The heap reads a history together. Replay reuses parsed records and re-enters only the paths a call needs.
- Graphs track dependency edges and allow a run to continue into an eligible downstream node. The dispatcher avoids sleeping between claims while more work is due.

[Findings](FINDINGS.md#speed) gives measurements. [Benchmarks](docs/internals/benchmarks.md) explains the workload, file system and flush controls. Keep synchronous writes enabled for a release comparison. Report single-step latency and sequential throughput separately from concurrent throughput.

## Adding a kind of step

Use `Step.delay` in [steps.blood](packages/durable/steps.blood) as a small example. Each kind is a function on `Step`. The runner controls replay, cancellation and which branch can run.

1. Call `Step.begin(kind, key)?`. Use the exact kind stored by TypeScript. On `.Recorded(response)`, return or raise what the record says. A change that makes an existing response unreadable must report a divergence.
2. On `.Open(step)`, perform the work. `step.attempt` identifies the next attempt. `step.unfinished` contains the earlier wait or retry, including its original deadline.
3. Call `Step.settle(step, response)?` to record a result or `Step.hold(step, response, wake_at)?` to record a wait. Use `Step.suspend(wake_at)?` when no new record is needed.
4. Add any new response to [response.blood](packages/durable/response.blood). Test the stored representation in both languages, including a failure.
5. If a step owns storage, add a service and implement it for each backend and the checker. `Step.prepare` constructs a `StepWrite` with the lease, workflow version and record. The storage service can write the step and its change together, then report through `Step.wrote`. See `write_with_step` in [store_steps.blood](packages/durable/store_steps.blood).
6. If an operation may wait, make sure its waiter is removed when the step ends, when another branch wins, when the execution ends and when the execution is pruned.

### Steps in branches

A workflow can run several times in a delivery, also on different threads. Services shared by branches must be `shareable`. Code after a call that records a result may never run in the task that made the call. Store the entire result the workflow needs in its record.

Waits for a store, join or effect use `Response.Wait`. The runner looks again at outstanding waits when the execution resumes. A race gives a previously recorded store wait or join a chance to finish its branch before an elapsed delay wins. A pending effect has no such priority. See `Replay.want` and `Replay.close`.

When a call could still register a waiter, the engine waits for that call before committing a decision. This prevents registration after waiter cleanup. `Heap.write_decision` saves the decision and removes the waiters of held steps. Add a shared workflow to [probes/interop](probes/interop) covering `all`, a losing race branch, cancellation and a crash.

### How branches affect the checker

The checker represents a point in the middle of a delivery with its records, pending calls and the ordering of results that can still affect a decision. It tries each possible next result and lets the main run continue. A crash can separate an activity from its step record, including an activity that loses a race. An update in one branch can wake a wait in another. Keep both transitions in the model.

A losing store wait can return without writing a record. Discard its trial answers when the call ends. Reusing them in a sibling can make the checker report a change of code in a workflow that never changed.

A step that depends entirely on a saved record needs no simulated service. For outside work, the checker layer calls `ask_call(call, idempotent, outcomes)`. Store any simulated state in `World` so the checker can revisit a point. Register the wake with `World.wait`. Use `Question.leaves` to distinguish the state left by different outcomes. See [checked_children.blood](packages/durable/checked_children.blood).

Use small lists and meaningful samples for branching tests. Every extra result, crash and cancellation increases the state space. `merge_orders` can merge points that differ only in the order of earlier calls. Disable it for a rule about order. A bound on crashes or a search that stopped at a limit constrains what a passing check establishes.

### Storage conformance

[The conformance package](packages/conformance) runs the same contracts on a memory database and a file. The harness controls the clock and supplies a peer connection. It reopens storage for restart cases, exercises competing writers and injects faults inside transactions. [broken_tests.blood](packages/conformance/broken_tests.blood) checks that the suites reject implementations that violate the contract.

To extend a suite, use [replay_cases.blood](packages/conformance/replay_cases.blood) as a model. Add shared operations to `calls.blood` and any operation made over the other connection to `Peer`. For a new invariant, include a failing case for the old behavior. Run the [local release checks](README.md#check-a-release-locally) before changing the public compatibility table.
