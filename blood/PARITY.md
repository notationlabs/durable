# Parity with TypeScript

This page compares the port with each page of the TypeScript docs in `/docs`. A row that says "Works" has the same behaviour, unless it names a difference. Rows with "Different" or "Missing" are the gaps that are left.

The largest gaps are the state of a native program on Cloudflare, worker processes, and errors that a TypeScript workflow can catch and a Blood workflow can't. [PLAN.md](PLAN.md#findings) has the reasons for the differences.

## Steps

| TypeScript | Blood | Status |
|---|---|---|
| `step.run(key, fn)` | `durable.Step.run(key) { .. }?`, `try_run` for a block that can fail, and `run_unit` for one that returns nothing | Works |
| `RetryableError` | A field of the type `durable.Retry` in the failure, or `durable.RetryableError` | Works. Each failure has its own policy. `max_attempts: 0` counts as 1, and TypeScript throws a `RangeError` |
| `step.poll` | `durable.Step.poll(key, .{ max_attempts: 30, interval_ms: 10_000 }) { .. }?`, and `try_poll` if the question can fail | Works. See `examples/deploy` |
| `step.delay` | `durable.Step.delay(key, ms)?` | Works |
| `step.patched(id)` | `durable.Step.patched(id)?` | Works |
| `workflow({ version: 3 }, ..)` | `@durable.Workflow(version: 3)` on the first parameter | Works. `Step.event().workflow_version` is the version that the execution started with |
| `event.executionId`, `workflowId`, `workflowVersion` | `durable.Step.event()` | Works |
| `event.context` | `durable.Step.event().value<T>(name)` | Works for a value whose name is known. A value of another type reads as `.None`, and there is no loop over all values |
| `event.params` | The arguments of the function | Works |
| `logger` | The service `durable.Log` | Different. It has `info`, `warn` and `error` with a text. It has no `debug` and no structured fields |
| `createWorkflowRouter` | The layer `sync_contact.Route` of each workflow, on `durable.Router.Empty` | Works. The ID is the name of the function with hyphens, such as `sync-contact`, or `@durable.Workflow(id: "..")` on the first parameter |
| No equivalent | A workflow that needs a service of the host, such as the clock, doesn't compile | Works |
| No equivalent | `durable.check` reports a call outside the block of a step | Works |
| Stored params after a deploy | A new param of the type `Option` is `.None`. Other params that don't fit park an execution that has begun, with the code `PARAMS_SCHEMA_CHANGED` | Works |
| Typed params and ID of a trigger | `sync_contact.trigger(..)`, with `.once(id)`, `.with_id(id)` and `.with_context(name, value)` | Works |
| The result or error that a caller receives | `sync_contact.result(outcome)?` | Works |
| Custom errors with `registerErrorClass` | `fails`, and `@derive(durable.Failure)` | Works, with nothing to register. `@durable.Failure(name: "..")` sets the recorded name |
| Durable values | Types with `std.Json` | Works. A type without it doesn't compile |
| `INVALID_STEP_VALUE` | The same error for `NaN` and infinite numbers | Different. It fails the execution, and the workflow can't catch it. In params, and inside an `Option`, such a number becomes `null` without an error |
| `bigint` | `durable.BigInt` | Different. It has the range of an `i64`. A `u64` or `i64` beyond 2^53 − 1 is stored as a `bigint` |
| `undefined` and `null` | `Option<T>` | Different. Both read as `.None`, which is written as `null`. A trigger, child or effect that is repeated from the other language with `undefined` counts as another request |
| `stack`, `cause` and `errors` of an error | A failure of Blood has none. A `durable.Thrown` keeps those that TypeScript recorded | Different |
| `{ schema }`, `STEP_SCHEMA_INVALID` | The type of the result. A rule that a type can't express belongs in the block | Different. A value that a TypeScript schema rejected is a failed step in Blood too. The workflow can catch it with a failure whose name is `WorkflowValueError`, and is parked otherwise |
| `STEP_SCHEMA_CHANGED` | A recorded value that no longer fits its type, or a recorded failure that is no longer in `fails` | Works |
| `NONDETERMINISTIC_REPLAY` | The same | Works. `clearDivergence` belongs to the runtime |
| `PATCH_IN_COMBINATOR` | The same code | Different. It fails the branch, and the workflow can't catch it. In TypeScript it can |
| Step keys | The same keys | Works. An empty or repeated key fails the execution |
| `requireStepKeys`, `STEP_KEY_REQUIRED` | Every step has a key | Not needed. An execution with steps without a key can't go on in Blood |
| The workflow function runs once in each delivery | With branches it runs several times, also on threads | Different. A line that it logs outside a step can appear more often |
| An error that isn't caught fails the execution | A failure does. A trap, such as an index that is out of range, ends the program | Different. The lease expires, and the execution is delivered again until it reaches the delivery limit |
| Times with a fraction of a millisecond | Whole milliseconds | Different. An execution row with a fraction isn't read |
| The SQLite file | The same tables and records | Works in both directions for these steps, and for stores, effects and children, also in branches. See `probes/interop` |
| `handOverAfter` of the Cloudflare runtime | The same option of `WorkflowService` and `workflowQueueConsumer` | Works on Cloudflare. In a native program, a delivery runs until the workflow waits or ends |

## Concurrency

| TypeScript | Blood | Status |
|---|---|---|
| `step.all(key, [..])` | `durable.Step.all2(key, ..)?`, `all3` and `all4` return a tuple | Works for up to four types. More branches need a list with one type. The calls of branches are made at the same time, on threads |
| Steps that run at once without `concurrency` | At most 64 in a delivery | Different. `durable.Branches.Limited(n)` changes it, and TypeScript has no limit |
| `step.all` over a list | `durable.Step.all_of(key, items) { item => .. }?` | Works |
| `{ concurrency: 5 }` | `.{ at_once: 5 }` before the closure, also for graphs, and as the last argument of `all2` to `all4` | Works. A limit of 0 counts as 1, and TypeScript throws a `TypeError` |
| `{ mode: "settle" }` | `.{ settles: true }`, with branches that return a `Result` or another value for a failure | Works. See `quote_all` in `examples/checkout` |
| `step.race(key, [..])` | `durable.Step.race2(key, ..)?` and `race3` return an enum with a variant for each branch | Works for up to three types |
| `step.race` over a list | `durable.Step.race_of(key, items) { item => .. }?` returns the index and the value | Works |
| `WorkflowRaceError`, `ALL_BRANCHES_FAILED` | `durable.AllBranchesFailed`, with `errors` | Works. An error that no step recorded has no details |
| `step.dag` with `node(id, deps, run)` | `durable.Step.graph(key) { g => .. }?` with `g.node(id)`, `g.after(id, dep)`, `g.after2`, `g.after3` and `g.after_all`, or `graph_of` for nodes that are data | Works. A node can depend on up to three types |
| A wait wins against an elapsed delay | The same | Works for each kind of step |
| Abandoned branches | Their waits are removed when the step is decided | Different on replay. Blood doesn't enter a branch that lost, so a variable that this branch set is lost |
| Unique step keys in branches | The same | Works |

A workflow with branches lists `durable.Branches` in `needs`, and its services are `shareable`. `examples/fulfilment` uses a store, a child, an effect and a cancellation in branches.

## Effects

The Blood version of `chargeOrder` is in `examples/charge`.

| TypeScript | Blood | Status |
|---|---|---|
| `step.effect(key, { .. })` | `durable.Step.effect(key, request, lookup, perform)?`, `try_effect` if the operation can fail, and `effect_unit` or `try_effect_unit` if it returns nothing | Works |
| `effectId`, `operation`, `input`, `retryIn`, `maxAttempts` | The fields of `durable.EffectRequest`. `input` is a struct | Works |
| `lookup` | A closure that returns `durable.Found` | Works. `Unknown` stands for an error that is thrown |
| `perform` | A closure that returns `durable.Performed` | Works. `Unknown` stands for an error that isn't in `failsOn` |
| `failsOn` | `Performed.Failed(failure)` | Works |
| `WorkflowEffectError` | `durable.EffectError` | Works, with the same codes |
| `EffectClient` | The service `durable.EffectSteps` | Works |
| `INVALID_EFFECT_REQUEST` for an input that can't be stored | The code `InvalidRequest` | Works |
| `EffectDeliveryError`, `EffectClientInvariantError` | `durable.Infrastructure`, with a message | Different. There are no codes |
| `getEffect`, conflict reports | `durable.Effects.read(id)` | Works |
| No lookup or payment after a lost lease | The same | Works |
| No equivalent | `durable.check` tries crashes, unknown outcomes, a lookup that is behind, and a worker that is overtaken | Works |

## Stores

| TypeScript | Blood | Status |
|---|---|---|
| `defineStore(name, schema, { initial })` | `@derive(durable.Store, std.Json)` on a struct, whose defaults are the first state | Works. `@durable.Store(name: "..")` sets the name |
| `initial: (id) => ..` | An `impl durable.Store` by hand | Works |
| `step.store(definition, { id })` | `durable.Step.store<Conversation>(id)` | Works |
| `step.store(definition)` | `durable.Step.own_store<Conversation>()` | Works |
| `get`, `select` | The same | Works |
| `update` | `update`, or `update_and_get` for the new state and the versions | Works |
| `updateFrom`, `deleteFrom` | `update_from`, `delete_from` | Works. A conflict is the failure `StoreChanged` |
| `when` | `when` for a condition, `when_some` for a value | Works |
| `when` with a `deadline` | `when_by`, `when_some_by`, with `.After(ms)` or `.At(time)` | Works |
| `take(key, selector, claim)` | `take`, with one closure that selects and claims | Works |
| Path tracking | A workflow in Blood waits for each change of the store | Different. It looks again and waits on. Waiters from TypeScript are woken as in TypeScript |
| An updater or selector that throws | `try_update`, `try_select`, `try_take` and others | Works |
| `runtime.stores.store(definition, id)` | `durable.Stores.store<Conversation>(id)` | Works |
| `RuntimeStore.get`, `update`, `updateFrom`, `deleteFrom` | `get`, `update`, `update_from`, `delete_from` | Different. A change returns what its closure returned, and not the new state and versions. A closure can raise a failure |
| `WorkflowStore.id` | `store.id()` | Works |
| `listStores`, `deleteStore` | `durable.Stores.list<T>()`, `durable.Stores.delete<T>(id)` | Works |
| `StoreValidationError`, and a schema with rules | The type of the state | Different. There is no check beyond the type. A stored state that doesn't fit parks the execution with the code `STORE_SCHEMA_CHANGED`, which only Blood has |
| `INVALID_STEP_VALUE` for a state | The same error in a workflow, and `durable.Infrastructure` outside one | Works. The store doesn't change. A workflow can't catch it |
| `Date`, `Map`, `Set` and `bigint` in a state | `durable.Date` and the other types in `values.blood` | Works |
| `deleteExecutionData` | None | Not needed. `Pruning.prune` deletes the data in the write that makes the tombstone |

## Checking

| TypeScript | Blood | Status |
|---|---|---|
| No equivalent | A layer for `durable.Outside` says what changes the stores, and `durable.check` tries it at every point | Works |
| No equivalent | `durable.check` with branches tries each order in which calls can return | Works. See `merge_orders` in `CheckOptions` for its limits |
| No equivalent | `durable.check` tries every path | Works for each kind of step, also in branches, and for cancellations |
| No equivalent | `durable.upgrade` tries a deploy at every point | Works for the same steps, and for changed params |

## Runtime

| TypeScript | Blood | Status |
|---|---|---|
| `SqliteRuntime` | The layers `durable_sqlite.File(path, .{})` and `durable.Stored` | Works, also with several processes on the same file |
| `createSqliteDb({ path, wal })` | `durable_sqlite.File(path, .{ busy_ms })` | Different. The path has no default, and the file always uses WAL. Blood checks the whole file when it opens it |
| `BunSqliteDriver`, `NodeSqliteDriver`, `SqliteDriver` | The service `durable_db.Connection` | Works |
| `clock` | The service `durable.Clock` | Works |
| `Runtime` and its clients, for a runtime of your own | The services `Executions`, `Leases`, `Heap`, `Pruning`, `Stores`, `StoreSteps`, `Effects`, `EffectSteps` and `Children` | Different. See `docs/authoring/runtimes.md`. The clients don't have the same functions |
| `InfrastructureError`, `LeaseLostError` | `durable.Infrastructure`, `durable.LeaseLost` | Works. `Infrastructure` has only a message, and `LeaseLost` has no fields |
| `MemoryRuntime` | The layers `durable_sqlite.Memory` and `durable.Stored` | Works. Threads can share it |
| The runtime, `createLocalSdk`, the dispatcher and the worker file of a program | `durable.work`, with the bundles `durable.Worker`, `durable.Client` and `durable_host.Serving` | Works |
| `createTestSdk` | The bundle `durable.TestWorker` | Different. No dispatcher starts, so the test calls `durable.dispatch_due`. The clock starts at 0 and moves only when the test moves it |
| `ExecutionDispatcher` | `durable.work`, and `durable.dispatch_due` for tests | Works. It polls, and has no wakes |
| `concurrency`, `pollInterval`, `leaseDuration`, `renewInterval`, `maxExpiredDeliveries`, `filter` | The same options in `DispatcherOptions` | Works. A filter with an empty list of workflows is refused. In TypeScript it claims nothing |
| `dispatcher.stop()` | `durable.Shutdown`, which `durable_host.Signals` connects to SIGTERM and SIGINT | Works. It ends a delivery before its next call, and TypeScript waits for the whole delivery |
| `abortGracePeriod` | None | Missing. After a lost lease, the slot stays busy until the running call returns. The delivery can then start another block before it notices. An effect checks the lease first. `stop_ms` is for a program that has to stop |
| `keepAlive`, `tick`, `drain`, `settled` | `durable.dispatch_due` for a single pass | Missing. The program runs as long as `durable.work` |
| Worker processes, `createWorkflowInvoker`, `listen` | None | Missing. Workflows run on threads, so a trap or an endless loop in a workflow affects the whole program |
| `trigger`, `idempotent` | `durable.Executions.trigger(..)` | Works, with the same error codes |
| `poll`, `wait` | `durable.Executions.poll(id)`, `durable.wait(id, timeout_ms)` | Works |
| `pollInterval` and `invoker` of `createLocalSdk` | `durable.wait` looks every 10 ms | Missing. TypeScript looks every 25 ms by default |
| `triggerAndWait` | `sync_contact.trigger_and_wait(..)`, or `durable.trigger_and_wait(trigger)` for the outcome | Works |
| `list` with `status`, `workflowId`, `diverged`, `limit`, `cursor` | `durable.Executions.list(..)` | Works |
| `clearDivergence` | `durable.Executions.clear_divergence(id)` | Works |
| Leases, fencing, redelivery delays, `DeliveryLimitError` | The same rules in `execution.blood` | Works |
| No equivalent | A model of the lease protocol | Works |
| `retain` with `default` and `workflows` | `DispatcherOptions.retain`, a `durable.Retention` | Works |
| `pruneExecutionStores` | `prune_own_stores` | Works |
| `pruneInterval` | `DispatcherOptions.prune_ms` | Works |
| `runtime.prune({ limit })` | `durable.Pruning.prune(retain, limit)` | Works. `limit` has no default, and is 100 in TypeScript. `cleaned` counts the tombstones that a TypeScript process left unfinished |
| The pruned view from `poll`, `wait`, `cancel` | The failure `durable.ExecutionPruned`, with the tombstone | Works |
| `ExecutionPrunedError` | `durable.ExecutionPruned` | Works |
| `list({ status: "pruned" })` | `durable.Executions.list_pruned(..)` | Works |
| `EXECUTION_PRUNED` from an idempotent trigger | The same code | Works |
| Upgrading a SQLite file | The same | Works |

## Children

| TypeScript | Blood | Status |
|---|---|---|
| A workflow that others can start | `@derive(durable.Workflow, durable.Child)` | Works |
| `step.call(key, { workflowId, params })` | `ship_order.call(key, ship_order.child(order))?`, or `durable.Step.call_child<T>(key, request)?` for a workflow in TypeScript | Works |
| `step.start` | `ship_order.start(key, ship_order.child(order))?`, which returns the execution ID, or `Step.start_child` | Works |
| `{ detached: true }` | `ship_order.child(order).as_detached()` | Works |
| `step.join(key, executionId)` | `ship_order.join(key, id)?`, or `Step.join<T>(key, id)?` | Works |
| `{ deadline }`, `TimedJoinResult` | `call_by(key, deadline, child)?`, `join_by(key, deadline, id)?` | Works. The result is an `Option` |
| `err.cause` of `JOINED_EXECUTION_FAILED` | The failures in the child's `fails` | Works |
| `WorkflowStartError`, `WorkflowJoinError` | `durable.ChildError` | Works, with the same codes |
| The parent in an execution view | `Execution.parent` | Works |
| No equivalent | The checker tries each result and failure of a child, a cancelled child, a pruned one, and one that takes too long | Works |

## Cancellation

| TypeScript | Blood | Status |
|---|---|---|
| `sdk.cancel(id, { reason, force })` | `durable.Executions.cancel(id, .{ reason, force })` | Works. It returns the execution, without `requested`. An empty ID is an unknown execution, and no `ExecutionCancelRequestError` |
| `WorkflowCancelledError` in a workflow | `durable.WorkflowCancelled` | Works |
| `err.reason`, `err.source` | The fields `reason` and `source` | Works |
| Cleanup steps that wait or retry | The same | Works |
| Propagation to children, `source` | The same | Works. A worker whose execution was cancelled by force can't start a child, and in TypeScript it can |
| `execution.cancellation` | The same | Works |
| `WorkflowCancelledError` from a wait helper | `RunOutcome.Cancelled` and `NoResult.Cancelled`, with the reason and the source | Works |
| Cancellation inside `step.all`, `step.race`, `step.dag` | The same | Works. Each branch cleans up, and then the combinator raises the cancellation |
| No equivalent | The checker cancels at every step, also after a call that wasn't recorded | Works |
| No equivalent | The model of the lease protocol also cancels, with and without force | Works |

## HTTP

| TypeScript | Blood | Status |
|---|---|---|
| `createRoutes` | `durable_http.serve`, or the layer `durable_http.Routes` | Works, over any layer for `durable.Executions` |
| `/trigger`, `/poll`, `/wait`, `/list`, `/cancel`, `/clear-divergence` | The same routes, bodies and codes | Works, also between the languages. The probe compares about 140 requests with both servers |
| `/events` (deprecated) | The same route | Different. It answers `503` with the code `EXECUTION_ACTIVE` while the execution is active |
| A storage failure during `/wait` | `200` with `timed-out` and the last view | Different. TypeScript answers `500` |
| Requests that are handled at the same time | One thread handles the requests | Different. A slow policy delays the other requests |
| `createMiddleware` | A layer that wraps `durable_http.Trigger` | Works |
| `observationMiddleware` | A layer for `durable_http.Observation` | Works, and the compiler asks for one. A policy calls `durable.Executions.poll` instead of `load()` |
| `invoker` option, to end waits early | None | Missing. A wait ends within `poll_interval` |
| `createHttpSdkFactory` | `durable_http.Client` | Different. Params are a record, and the workflow ID is text. `trigger` returns only the acknowledgement. There is no client for a browser |
| `fetchOptions`, and a `fetch` of your own | `with_bearer` and `with_header`, or a layer for `http.Client` | Works |
| `waitForResult` | `Client.wait_for_result<T>` | Different. A failure of the workflow is in `NoResult.Failed`, as a `durable.Thrown`. `Failure.from_thrown` gives it its type |
| Helpers that take `ExecutionObserver` or `ExecutionControl` | Functions that need `durable.Executions`, with the layer `durable_http.Remote` | Works. The failures of a request become `Infrastructure` |
| `HttpRouteError`, `ExecutionAdmissionError`, `ExecutionListRequestError` | `RequestError`, `durable.TriggerError`, `durable.ListRequestError` | Works |
| `registerErrorClass` in the client | `durable.Failure.from_thrown(error)` | Works, with nothing to register |
| `signal` on `wait` | Cancelling the task that waits | Works |

## Conformance

| TypeScript | Blood | Status |
|---|---|---|
| `registerExecutionClientConformance` | `durable_conformance.executions(.{})` | Works. The cases for the waiters of stores are in `stores`, and those for `start` are in `children` |
| `registerReplayStabilityClientConformance` | `durable_conformance.replay(.{})` | Works. The cases for cancellation are in `cancellation` |
| `registerStoreClientConformance` | `durable_conformance.stores(.{})` | Works |
| `registerEffectClientConformance` | `durable_conformance.effects(.{})` | Works |
| `registerJoinClientConformance` | `durable_conformance.children(.{})` | Works |
| `registerCancellationClientConformance` | `durable_conformance.cancellation(.{})` | Works |
| `registerRetentionClientConformance` | `durable_conformance.retention(.{})` | Works |
| `create` | A loop in the test that opens the storage that `Suite.next` asks for | Works |
| `createPeer` | The layer `Peer.Outer` | Works. It is required, also for a storage with a single connection |
| `clock` | `durable.Clock.Manual`, which both connections use | Works |
| `restart` | `Suite.next` asks for the same storage again | Works. `Options.restarts` turns it off |
| `failStartCommits`, `failEffectWatches`, `failExecutionWrites` | A layer for the service `durable_conformance.Faults` | Works. It is required, except for `executions`, `replay` and `retention` |
| No equivalent | A layer for the service `durable_conformance.Wakes`, which makes an execution due | Required |
| No equivalent | `durable_conformance.Contest` and `StateContest`, for connections that work at the same moment | Works |

## Cloudflare

Workflows in Blood run as WebAssembly in a Worker with the TypeScript package. See [PLAN.md](PLAN.md#cloudflare-what-works-and-what-is-left) for what is tested, and [Cloudflare Execution](docs/environments/cloudflare-execution.md).

| TypeScript | Blood | Status |
|---|---|---|
| A router of workflows | `bloodWorkflows(module, { functions })` returns one | Works in the four destinations, also mixed with workflows in TypeScript. The router has no types for the workflows |
| `DispatcherObject`, `inDispatcher`, `toDurableObject`, `toService`, `toQueue` | The TypeScript package itself | Works |
| `fetch` and bindings in a step | `durable_cloudflare.fetch`, and `durable_cloudflare.Js.call` for a function in JavaScript | Works. `fetch` reads whole bodies as text |
| Branches on the event loop | Each step of a branch runs in an instance of its own. `branchConcurrency` is 6 | Different. Each instance needs at least 1.1 MB. Calculations in branches don't run at the same time in either language |
| An error in the code fails the execution | A trap ends the delivery, and the execution is delivered again with a growing delay | Different, and `maxExpiredDeliveries` doesn't limit it. In a native program, the delivery limit does |
| `RuntimeObject`, `connectRemoteRuntime` | None | Missing. `probes/remote` shows that a native program can use the protocol. `durable_http.Remote` starts and observes executions over HTTP, and can't run them |
