# Parity with TypeScript

This page maps the [TypeScript API](../docs) to the [Blood API](docs/reference/durable.md). **Works** describes the shared behavior under the stated conditions. **Different** names a limit or a difference in the programming model. The execution record format is the same in both languages.

Start with [Moving from TypeScript](docs/core/moving-from-typescript.md). A running workflow keeps its authored step keys, workflow ID, recorded version and durable values. The [verification results](FINDINGS.md) cover the matching runtime in this checkout. A published TypeScript version may predate the lease checks.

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
| `event.context` | `durable.Step.event().context_keys()` and `.value<T>(name)` | Works. A missing name or a value that cannot decode as `T` gives `.None` |
| `event.params` | The arguments of the function | Works |
| `logger` | `durable.Log.debug`, `info`, `warn` and `error` | Works with text and optional `std.log.Field` values for strings, signed and unsigned integers, floats and booleans. The host controls filtering |
| `createWorkflowRouter` | The layer `sync_contact.Route` of each workflow, on `durable.Router.Empty` | Works. The ID is the name of the function with hyphens, such as `sync-contact`, or `@durable.Workflow(id: "..")` on the first parameter |
| No equivalent | A workflow that needs a service of the host, such as the clock, doesn't compile | Works |
| No equivalent | `durable.check` reports a call outside the block of a step | Works |
| Stored params after a deploy | A new param of the type `Option` is `.None`. Other params that don't fit park an execution that has begun, with the code `PARAMS_SCHEMA_CHANGED` | Works |
| Typed params and ID of a trigger | `sync_contact.trigger(..)`, with `.once(id)`, `.with_id(id)` and `.with_context(name, value)` | Works |
| The result or error that a caller receives | `sync_contact.result(outcome)?` | Works |
| Custom errors with `registerErrorClass` | `fails`, and `@derive(durable.Failure)` | Works, with nothing to register. `@durable.Failure(name: "..")` sets the recorded name |
| Durable values | Types with `std.Json` | Works. A type without it doesn't compile |
| `INVALID_STEP_VALUE` | The failure `durable.InvalidValue` | Use `durable.Optional<f64>` or `durable.Optional<f32>` to reject non-finite numbers in a nullable field. Blood’s built-in `Option` writes them as `null` without an error |
| `bigint` | `durable.BigInt` | Works with arbitrary precision. Use `.from_i64` or `.parse`. An ordinary integer beyond the JavaScript safe range also writes a bigint |
| `undefined` and `null` | `durable.Optional<T>` | Works. Use `.Missing` as the default for an omitted struct field, `.Undefined`, `.Null` or `.Value(v)`. For a value that can be null but never undefined, `Option<T>` writes `.None` as null |
| `stack`, `cause` and `errors` of an error | A failure of Blood has none. A `durable.Thrown` keeps those that TypeScript recorded | Different |
| `{ schema }`, `STEP_SCHEMA_INVALID` | The type of the result. A rule that a type can't express belongs in the block | Different. A value that a TypeScript schema rejected is a failed step in Blood too. The workflow can catch it with a failure whose name is `WorkflowValueError`, and is parked otherwise |
| `STEP_SCHEMA_CHANGED` | A recorded value that no longer fits its type, or a recorded failure that is no longer in `fails` | Works |
| `NONDETERMINISTIC_REPLAY` | The same | Works. `clearDivergence` belongs to the runtime |
| `PATCH_IN_COMBINATOR` | The same code | Different. It fails the branch, and the workflow can't catch it. In TypeScript it can |
| Step keys | The same keys | Works. An empty or repeated key fails the execution |
| `requireStepKeys`, `STEP_KEY_REQUIRED` | Every step has a key | Not needed. An execution with steps without a key can't go on in Blood |
| The workflow function runs once in each delivery | With branches it runs several times, also on threads | Different. A line that it logs outside a step can appear more often |
| An error that is not caught fails the execution | A typed failure ends the execution | Different. A native trap ends the process. `durable_host.Processes` isolates the delivery and leaves its lease to expire. Set a delivery limit to bound repeated crashes |
| Times with a fraction of a millisecond | Whole milliseconds | Different. A stored timestamp is rounded up. A wait or retry may finish less than a millisecond later |
| The SQLite file | The same tables and records | Works in both directions for these steps, and for stores, effects and children, also in branches. See `probes/interop` |
| `handOverAfter` of the Cloudflare runtime | The same option of `WorkflowService` and `workflowQueueConsumer` | Works on Cloudflare. In a native program, a delivery runs until the workflow waits or ends |

## Concurrency

| TypeScript | Blood | Status |
|---|---|---|
| `step.all(key, [..])` | `durable.Step.all(key, ..)?`, `all3` and `all4` return a tuple | Works for up to four types. More branches need a list with one type. The calls of branches are made at the same time, on threads |
| Steps that run at once without `concurrency` | At most 64 in a delivery | Different. `durable.Branches.Limited(n)` changes it, and TypeScript has no limit |
| `step.all` over a list | `durable.Step.all_of(key, items) { item => .. }?` | Works |
| `{ concurrency: 5 }` | `.{ at_once: 5 }` before the closure, also for graphs, and as the last argument of `all`, `all3` and `all4` | Works. A limit of 0 counts as 1, and TypeScript throws a `TypeError` |
| `{ mode: "settle" }` | `.{ settles: true }`, with branches that return a `Result` or another value for a failure | Works. See `quote_all` in `examples/checkout` |
| `step.race(key, [..])` | `durable.Step.race(key, ..)?` and `race3` return an enum with a variant for each branch | Works for up to three types |
| `step.race` over a list | `durable.Step.race_of(key, items) { item => .. }?` returns the index and the value | Works |
| `WorkflowRaceError`, `ALL_BRANCHES_FAILED` | `durable.AllBranchesFailed`, with `errors` | Works. An error that no step recorded has no details |
| `step.dag` with `node(id, deps, run)` | `durable.Step.graph(key) { g => .. }?` with `g.node(id)`, `g.after(id, dep)`, `g.after2`, `g.after3` and `g.after_all`, or `graph_of` for nodes that are data | Works. A node can depend on up to three types |
| A store or join wait already recorded before a delay elapsed | The same priority on replay | Works when the wait completes its branch. A new wait or a pending effect can still lose. See [race priority](docs/core/concurrent-steps.md#delay-and-wait-race-priority) |
| Order of competing calls | A worker can start a different branch first | Different. Scheduling can affect an undecided race. Preserve branch order when moving a workflow. Both workers reuse a recorded winner by index |
| Abandoned branches | Decisions record reached keys and held steps | Works. A losing race branch replays to its held step. Waiters are removed with the decision. An external call already in flight may still finish |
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
| `RuntimeStore.get`, `update`, `updateFrom`, `deleteFrom` | `get`, `update_and_get`, `update_from_and_get`, `delete_from` | Works. A conflict raises `StoreChanged`. Use `update` and `update_from` for the closure’s result instead |
| `WorkflowStore.id` | `store.id()` | Works |
| `listStores`, `deleteStore` | `durable.Stores.list<T>()`, `durable.Stores.delete<T>(id)` | Works |
| `StoreValidationError`, and a schema with rules | The type of the state | Different. There is no check beyond the type. A stored state that doesn't fit parks the execution with the code `STORE_SCHEMA_CHANGED`, which only Blood has |
| `INVALID_STEP_VALUE` for a state | `durable.InvalidValue` in a workflow, and `durable.Infrastructure` outside one | Works. The store doesn't change |
| `Date`, `Map`, `Set` and `bigint` in a state | `durable.Date`, `Entries`, `Values` and `BigInt` | Works. Entries with separate object keys stay distinct even when their contents match |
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
| `createSqliteDb({ path, wal })` | `durable_sqlite.File(path, .{ busy_ms })` | Different. The path is required. The file uses WAL and is checked on open. Concurrent transactions on a connection can share one commit. [SQLite](docs/reference/sqlite.md) describes the guarantee |
| `BunSqliteDriver`, `NodeSqliteDriver`, `SqliteDriver` | The service `durable_db.Connection` | Works |
| `clock` | The service `durable.Clock` | Works |
| `Runtime` and its clients, for a runtime of your own | The services `Executions`, `Leases`, `Heap`, `Pruning`, `Stores`, `StoreSteps`, `Effects`, `EffectSteps` and `Children` | Different. See `docs/authoring/runtimes.md`. The clients don't have the same functions |
| `InfrastructureError`, `LeaseLostError` | `durable.Infrastructure`, `durable.LeaseLost` | Works. `Infrastructure` has only a message, and `LeaseLost` has no fields |
| `MemoryRuntime` | The layers `durable_sqlite.Memory` and `durable.Stored` | Works. Threads can share it |
| The runtime, `createLocalSdk`, the dispatcher and the worker file of a program | `durable.work`, with the bundles `durable.Worker`, `durable.Client` and `durable_host.Serving` | Works |
| `createTestSdk` | The bundle `durable.TestWorker` | Different. No dispatcher starts, so the test calls `durable.dispatch_due`. The clock starts at 0 and moves only when the test moves it |
| `ExecutionDispatcher` | `durable.work` or `Dispatcher.new(options)` and `serve` | Works. Polls for due work, renews held leases and responds to storage wakeups. `dispatch_due` runs due work serially and renews leases when at least two task carriers are available |
| `concurrency`, `pollInterval`, `leaseDuration`, `renewInterval`, `maxExpiredDeliveries`, `filter` | The same options in `DispatcherOptions` | Works. A filter with an empty list of workflows is refused. In TypeScript it claims nothing |
| `dispatcher.stop()` | `durable.Shutdown`, which `durable_host.with_signals` connects to SIGTERM and SIGINT through `durable_host.Signals` | Works. It ends a delivery before its next call, and TypeScript waits for the whole delivery |
| `abortGracePeriod` | `durable_host.ProcessOptions.abort_grace_ms` | Works for isolated deliveries. After lease loss the parent sends SIGTERM and ends the child when its grace period runs out. A zero grace period ends it immediately. A thread cannot interrupt an arbitrary blocking call |
| `keepAlive`, `tick`, `drain`, `settled` | `Dispatcher.manual`, `serve`, `tick`, `drain`, `settled`, `active_deliveries` and `stop` | Works. The task scope controls the lifetime. See [Workers and dispatchers](docs/reference/worker.md) |
| Worker processes, `createWorkflowInvoker`, `listen` | `durable_host.Processes` and `durable_host.listen` | Works. A new child runs each delivery. The parent claims, renews and acknowledges it. See [examples/isolated](examples/isolated) |
| `trigger`, `idempotent` | `durable.Executions.trigger(..)` | Works, with the same error codes |
| `poll`, `wait` | `durable.Executions.poll(id)`, `durable.wait(id, timeout_ms)` | Works |
| `pollInterval` and `invoker` of `createLocalSdk` | `durable.wait(id, timeout_ms, poll_ms)` and `durable.Executions.Notified(dispatcher.notifications())` | Works. The default interval is 25 ms. A notification prompts an earlier read |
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
| Propagation to children, `source` | The same | Works. Both clients fence child starts with the parent lease, including starts of detached children |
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
| `/events` (deprecated) | The same route | Works. An active execution keeps the request open until its outcome is known |
| A storage failure during `/wait` | `500` with `INTERNAL_ERROR` | Works, including failures after the first read |
| Requests that are handled at the same time | One thread handles the requests | Different. A slow policy delays the other requests |
| `createMiddleware` | A layer that wraps `durable_http.Trigger` | Works |
| `observationMiddleware` | A layer for `durable_http.Observation` | Works, and the compiler asks for one. A policy calls `durable.Executions.poll` instead of `load()` |
| `invoker` option, to end waits early | `durable.Executions.Notified(dispatcher.notifications())` | Works. A generation change prompts a read on the next server tick |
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

Workflows in Blood run as WebAssembly in a Worker with the TypeScript package. See [the release checks](FINDINGS.md) for what is tested, and [Cloudflare Execution](docs/environments/cloudflare-execution.md).

| TypeScript | Blood | Status |
|---|---|---|
| A router of workflows | `bloodWorkflows(module, { functions })` returns one | Works in the four destinations, also mixed with workflows in TypeScript. The router has no types for the workflows |
| `DispatcherObject`, `inDispatcher`, `toDurableObject`, `toService`, `toQueue` | The TypeScript package itself | Works |
| `fetch` and bindings in a step | `durable_cloudflare.fetch`, and `durable_cloudflare.Js.call` for a function in JavaScript | Works. `fetch` reads whole bodies as text |
| Branches on the event loop | Each step of a branch runs in an instance of its own. `branchConcurrency` is 6 | Different. Each instance needs at least 1.1 MB. Calculations in branches don't run at the same time in either language |
| An error in the code fails the execution | A Wasm trap ends the delivery and the dispatcher releases the lease | Different. The delivery can run again. `maxExpiredDeliveries` counts consecutive expiries, so it cannot stop repeated releases after Wasm traps |
| `RuntimeObject`, `connectRemoteRuntime` | `durable_remote.Connect`, `Client` and `Steps` | Works on local workerd. A native program can run the dispatcher and keep state on the same object as TypeScript. See [Cloudflare Coordination](docs/environments/cloudflare-coordination.md) |
