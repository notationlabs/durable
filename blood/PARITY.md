# Parity with TypeScript

Only the parts under "What is rebuilt" in [PLAN.md](PLAN.md#what-is-rebuilt) work now, which includes the section on steps. The other sections describe the design before the steps had keys.

## Steps

| TypeScript | Blood | Status |
|---|---|---|
| `step.run(key, fn)` | `durable.Step.run(key) { .. }?`, `try_run` for a block that can fail, and `run_unit` for one that returns nothing | Works |
| `RetryableError` | A field of the type `durable.Retry` in the failure, or `durable.RetryableError` | Works. Each failure has its own policy |
| `step.poll` | `durable.Step.poll(key, .{ max_attempts: 30, interval_ms: 10_000 }) { .. }?` | Works. See `examples/deploy` |
| `step.delay` | `durable.Step.delay(key, ms)?` | Works |
| `step.patched(id)` | `durable.Step.patched(id)?` | Works |
| `workflow({ version: 3 }, ..)` | `@durable.Workflow(version: 3)` on the first parameter | Works. `Step.event().workflow_version` is the version that the execution started with |
| `event.executionId`, `workflowId`, `workflowVersion` | `durable.Step.event()` | Works |
| `event.context` | `durable.Step.event().value<T>(name)` | Works |
| `event.params` | The arguments of the function | Works |
| `logger` | The service `durable.Log` | Works |
| `createWorkflowRouter` | The layer `sync_contact.Route` of each workflow, on `durable.Router.Empty` | Works. The ID is the name of the function, or `@durable.Workflow(id: "..")` on the first parameter |
| No equivalent | A workflow that needs a service of the host, such as the clock, doesn't compile | Works |
| No equivalent | `durable.check` reports a call outside the block of a step | Works |
| Stored params after a deploy | A new param of the type `Option` is `.None`. Other params that don't fit park an execution that has begun, with the code `PARAMS_SCHEMA_CHANGED` | Works |
| Typed params and ID of a trigger | `sync_contact.trigger(..)`, with `.once(id)`, `.with_id(id)` and `.with_context(name, value)` | Works |
| The result or error that a caller receives | `sync_contact.result(outcome)?` | Works |
| Custom errors with `registerErrorClass` | `fails`, and `@derive(durable.Failure)` | Works, with nothing to register. `@durable.Failure(name: "..")` sets the recorded name |
| Durable values | Types with `std.Json` | Works. A type without it doesn't compile |
| `{ schema }`, `STEP_SCHEMA_INVALID` | The type of the result | Not needed |
| `STEP_SCHEMA_CHANGED` | A recorded value that no longer fits its type, or a recorded failure that is no longer in `fails` | Works |
| `NONDETERMINISTIC_REPLAY` | The same | Works. `clearDivergence` belongs to the runtime |
| `PATCH_IN_COMBINATOR` | The same code, but it parks the execution | Works |
| Step keys | The same keys | Works. An empty or repeated key fails the execution. There are no steps without a key |
| The SQLite file | The same tables and records | Works in both directions for the steps in this table. See `probes/interop` |
| `handOverAfter` of the Cloudflare runtime | None | Missing. A delivery runs until the workflow waits or ends |

## Concurrency

| TypeScript | Blood | Status |
|---|---|---|
| `step.all(key, [..])` | `durable.Step.all2(key, ..)?`, `all3` and `all4` return a tuple | Works. The calls of branches are made at the same time, on threads |
| `step.all` over a list | `durable.Step.all_of(key, items) { item => .. }?` | Works |
| `{ concurrency: 5 }` | `.{ at_once: 5 }` before the closure, also for graphs, and as the last argument of `all2` to `all4` | Works |
| `{ mode: "settle" }` | `.{ settles: true }`, with branches that return a `Result` or another value for a failure | Works. See `quote_all` in `examples/checkout` |
| `step.race(key, [..])` | `durable.Step.race2(key, ..)?` and `race3` return an enum with a variant for each branch | Works |
| `step.race` over a list | `durable.Step.race_of(key, items) { item => .. }?` returns the index and the value | Works |
| `WorkflowRaceError`, `ALL_BRANCHES_FAILED` | `durable.AllBranchesFailed`, with `errors` | Works. An error that no step recorded has no details |
| `step.dag` with `node(id, deps, run)` | `durable.Step.graph(key) { g => .. }?` with `g.node(id)`, `g.after(id, dep)`, `g.after2` and `g.after_all`, or `graph_of` for nodes that are data | Works |
| A wait wins against an elapsed delay | The same | Works for each kind of step |
| Abandoned branches | The same | Works. Their waits are removed when the step is decided |
| Unique step keys in branches | The same | Works |

A workflow with branches lists `durable.Branches` in `needs`, and its services are `shareable`. `examples/fulfilment` uses a store, a child, an effect and a cancellation in branches.

## Effects

The Blood version of `chargeOrder` is in `examples/charge`.

| TypeScript | Blood | Status |
|---|---|---|
| `step.effect(key, { .. })` | `@durable.Activity(effect: "acme:charge:{order}", ..)` on the operation. The workflow only calls it | Works |
| `effectId` | The text in `effect`, with arguments in braces. The real layer gets it from `Payments.charge_id(..)` | Works |
| `operation` | The name of the operation, or `operation: ".."` | Works |
| `input` | All of the arguments | Works |
| `lookup` | Another operation of the service, named by `lookup:`. It returns the result, or raises a failure from `fails_on`, `durable.NotMade` or `durable.OutcomeUnknown`. Any other failure means that the outcome isn't known | Works |
| `perform` | The operation itself | Works |
| `retryIn`, `maxAttempts` | `interval`, `attempts` | Works |
| `failsOn` | `fails_on: "Declined, Expired"`, by the name of the failure | Works. It can't look at a value in the failure |
| `EFFECT_OUTCOME_UNKNOWN`, `EFFECT_REQUEST_MISMATCH` | The failures `durable.OutcomeUnknown` and `durable.RequestMismatch` | Works |
| `INVALID_EFFECT_REQUEST` | The code doesn't compile | Not needed |
| `EffectClient` | The service `durable.Effects`, with the layer `durable.Effects.Stored` | Works |
| `getEffect`, conflict reports | `durable.Effects.read_effect(id)` | Works |
| No lookup or payment after a lost lease | None | Missing. See the findings in PLAN.md |
| No equivalent | `durable.check` tries crashes, unknown outcomes, a lookup that is behind, and a worker that is overtaken | Works |

## Stores

| TypeScript | Blood | Status |
|---|---|---|
| `defineStore(name, schema, { initial })` | `@derive(durable.Store, std.Json)` on a struct, whose defaults are the first state | Works. `@durable.Store(name: "..")` sets the name |
| `initial: (id) => ..` | An `impl durable.Store` by hand | Works |
| `step.store(definition, { id })` | `durable.Step.store<Conversation>(id)` | Works |
| `step.store(definition)` | `durable.Step.own_store<Conversation>()` | Works |
| `get`, `select` | The same | Works |
| `update` | `update`, or `update_returning` for a value | Works. It doesn't return the state or the versions |
| `updateFrom`, `deleteFrom` | `update_from`, `delete_from` | Works. A conflict is the failure `StoreChanged` |
| `when` | `when` for a condition, `when_some` for a value | Works |
| `when` with a `deadline` | `when_by`, `when_some_by`, with `.After(ms)` or `.At(time)` | Works |
| `take(key, selector, claim)` | `take`, with one closure that selects and claims | Works |
| Path tracking | Each change of a store wakes its waiters | Different. The workflow looks again and waits on |
| `runtime.stores.store(definition, id)` | `durable.Stores.store<Conversation>(id)` | Works |
| `RuntimeStore.get`, `update`, `updateFrom`, `deleteFrom` | `get`, `update`, `update_from`, `delete_from` | Works. A closure can raise a failure |
| `listStores`, `deleteStore` | `durable.Stores.list<T>()`, `durable.Stores.delete<T>(id)` | Works |
| `StoreValidationError`, `WorkflowValueError` | The type of the state | Not needed |
| `Date`, `Map` and `Set` in a state | `u64` for a time, `Map`, and a `Vec` instead of a `Set` | Different. `Set` has no `std.Json` |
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
| `MemoryRuntime` | The layers `durable_sqlite.Memory` and `durable.Stored` | Works. Threads can share it |
| The runtime, `createLocalSdk`, the dispatcher and the worker file of a program | `durable.work`, with the bundles `durable.Worker`, `durable.Client` and `durable_host.Serving` | Works |
| `createTestSdk` | The bundle `durable.TestWorker` | Works |
| `ExecutionDispatcher` | `durable.work`, and `durable.dispatch_due` for tests | Works. It polls, and has no wakes |
| `concurrency`, `pollInterval`, `leaseDuration`, `renewInterval`, `maxExpiredDeliveries`, `filter` | The same options in `DispatcherOptions` | Works. A filter can also name workflows, and can't have an empty list |
| `dispatcher.stop()` | `durable.Shutdown`, which `durable_host.Signals` connects to SIGTERM and SIGINT | Works. It ends a delivery before its next call, and TypeScript waits for the whole delivery |
| `abortGracePeriod` | `stop_ms`, for a program that has to stop | Works for the program. A single delivery can't be stopped |
| Worker processes | No equivalent | Missing. Workflows run on threads |
| `trigger`, `idempotent` | `durable.Executions.trigger(..)` | Works, with the same error codes |
| `poll`, `wait` | `durable.Executions.poll(id)`, `durable.wait(id, timeout_ms)` | Works |
| `triggerAndWait` | `sync_contact.trigger_and_wait(..)`, or `durable.trigger_and_wait(trigger)` for the outcome | Works |
| `list` with `status`, `workflowId`, `diverged`, `limit`, `cursor` | `durable.Executions.list(..)` | Works |
| `clearDivergence` | `durable.Executions.clear_divergence(id)` | Works |
| Leases, fencing, redelivery delays, `DeliveryLimitError` | The same rules in `execution.blood` | Works |
| No equivalent | A model of the lease protocol | Works |
| `retain` with `default` and `workflows` | `DispatcherOptions.retain`, a `durable.Retention` | Works |
| `pruneExecutionStores` | `prune_own_stores` | Works |
| `pruneInterval` | `DispatcherOptions.prune_ms` | Works |
| `runtime.prune({ limit })` | `durable.Pruning.prune(retain, limit)` | Works. It prunes each execution in one write, so there is no `cleaned` |
| The pruned view from `poll`, `wait`, `cancel` | The failure `durable.ExecutionPruned`, with the tombstone | Works |
| `ExecutionPrunedError` | `durable.ExecutionPruned` | Works |
| `list({ status: "pruned" })` | `durable.Executions.list_pruned(..)` | Works |
| `EXECUTION_PRUNED` from an idempotent trigger | The same code | Works |
| Upgrading a SQLite file | The same | Works |

## Children

| TypeScript | Blood | Status |
|---|---|---|
| A workflow that others can start | `@derive(durable.Workflow, durable.Child)` | Works |
| `step.call(key, { workflowId, params })` | `ship_order.call(order)?` | Works, as two steps |
| `step.start` | `ship_order.start(order)?`, which returns the execution ID | Works |
| `{ detached: true }` | `ship_order.start_detached(order)?` | Works. Join it to wait for its result |
| `step.join(key, executionId)` | `ship_order.join(id)?` | Works for any execution of the workflow |
| `{ deadline }`, `TimedJoinResult` | `ship_order.call_within(ms, order)?`, `ship_order.join_within(id, ms)?` | Works. The deadline is a duration, and the result is an `Option` |
| `err.cause` of `JOINED_EXECUTION_FAILED` | The failures in the child's `fails` | Works |
| `JOINED_EXECUTION_FAILED`, for a failure that isn't declared | `JoinError.Failed` | Works |
| `JOINED_EXECUTION_CANCELLED`, `JOIN_TARGET_NOT_FOUND`, `JOIN_SELF` | `JoinError.Cancelled`, `.NotFound`, `.Itself` | Works |
| `JOIN_TARGET_PRUNED` | `JoinError.Pruned` | Works, and the checker tries it |
| `INVALID_START_PARAMETERS` | The arguments of the function | Not needed |
| `START_REQUEST_MISMATCH` | The same code, but it parks the execution | Works |
| The parent in an execution view | `Execution.parent` | Works |
| No equivalent | The checker tries each result and failure of a child, a cancelled child, and one that takes too long | Works |

## Cancellation

| TypeScript | Blood | Status |
|---|---|---|
| `sdk.cancel(id, { reason, force })` | `durable.Executions.cancel(id, .{ reason, force })` | Works |
| `WorkflowCancelledError` in a workflow | `durable.Stopped.Cancelled` | Works |
| `err.reason`, `err.source` | `durable.Step.cancellation()` | Works |
| Cleanup steps that wait or retry | The same | Works |
| Propagation to children, `source` | The same | Works |
| `execution.cancellation` | The same | Works |
| `WorkflowCancelledError` from a wait helper | `RunOutcome.Cancelled` and `NoResult.Cancelled`, with the reason and the source | Works |
| Cancellation inside `step.all`, `step.race`, `step.dag` | The same | Works. Each branch cleans up, and then the combinator raises the cancellation |
| No equivalent | The checker cancels at every step, also after a call that wasn't recorded | Works |
| No equivalent | The model of the lease protocol also cancels, with and without force | Works |

## HTTP

| TypeScript | Blood | Status |
|---|---|---|
| `createRoutes` | `durable_http.serve`, or the layer `durable_http.Routes` | Works, over any layer for `durable.Executions` |
| `/trigger`, `/poll`, `/wait`, `/list`, `/cancel`, `/clear-divergence` | The same routes, bodies and codes | Works, also between the languages |
| `/events` (deprecated) | The same route | Works for ended executions. Answers `503` for an active one |
| `createMiddleware` | A layer that wraps `durable_http.Trigger` | Works |
| `observationMiddleware` | A layer for `durable_http.Observation` | Works, and the compiler asks for one |
| `invoker` option, to end waits early | None | Missing. A wait ends within `poll_interval` |
| `createHttpSdkFactory` | `durable_http.Client` | Works, with JSON params and a text workflow ID |
| `waitForResult` | `Client.wait_for_result<T>` | Works |
| Helpers that take `ExecutionObserver` or `ExecutionControl` | Functions that need `durable.Executions`, with the layer `durable_http.Remote` | Works. The failures of a request become `Infrastructure` |
| `HttpRouteError`, `ExecutionAdmissionError`, `ExecutionListRequestError` | `RequestError`, `durable.TriggerError`, `durable.ListRequestError` | Works |
| `registerErrorClass` in the client | `durable.Failure.decode<E>(name)` | Works |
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
| `createPeer` | The layer `Peer.Outer` | Works |
| `restart` | `Suite.next` asks for the same storage again | Works. `Options.restarts` turns it off |
| `failStartCommits`, `failEffectWatches`, `failExecutionWrites` | A layer for the service `durable_conformance.Faults` | Works |
| No equivalent | `durable_conformance.Contest` and `StateContest`, for connections that work at the same moment | Works |
