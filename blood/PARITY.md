# Parity with TypeScript

## Steps

| TypeScript | Blood | Status |
|---|---|---|
| `step.run` | `@derive(durable.Activity)` on a service | Works |
| `RetryableError` | `@durable.Activity(retry: "Unavailable", attempts: 5, interval: 60000)` on the operation | Works. All of the retried failures of an operation have the same policy |
| `step.poll` | A retry for a failure such as `Building` | Works. See `examples/deploy` |
| `step.delay` | `durable.Step.delay(ms)?` | Works |
| `step.patched(id)` | `durable.Step.patched(id)?` | Works |
| `workflow({ version: 3 }, ..)` | `durable.Step.version(3)?` before the first step | Works. It returns the version that the execution started with |
| `event.executionId`, `workflowId`, `workflowVersion` | `durable.Step.event()` | Works |
| `event.context` | `durable.Step.event().text(name)` | Works for text. Other values are in `context`, as JSON |
| `event.params` | The arguments of the function | Works |
| `logger` | The service `durable.Log` | Works, but has no test |
| `createWorkflowRouter` | A layer for `durable.Router`, with a `match` on the workflow ID | Works |
| Typed params of a trigger | `sync_contact.params(..)` | Works |
| The result or error that a caller receives | `sync_contact.result(outcome)?` | Works |
| Custom errors with `registerErrorClass` | `fails`, and `@derive(std.Json)` | Works, with nothing to register |
| Durable values | Types with `std.Json` | Works. A type without it doesn't compile |
| `{ schema }`, `STEP_SCHEMA_INVALID` | The type of the result | Not needed |
| `STEP_SCHEMA_CHANGED` | A recorded value that no longer fits its type, or a recorded failure that is no longer in `fails` | Works |
| `NONDETERMINISTIC_REPLAY` | The same | Works. `clearDivergence` belongs to the runtime |
| `PATCH_IN_COMBINATOR` | The same code, but it parks the execution | Works |
| Step keys, keyless steps, `requireStepKeys` | Positions | Not needed |
| Hand-over at a delivery's deadline | `Delivery.hand_over_at` | Works |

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
| `Date`, `Map` and `Set` in a state | `u64` for a time, and the types that have `std.Json` | See the findings |
| `deleteExecutionData` | None | Area H |

## Checking

| TypeScript | Blood | Status |
|---|---|---|
| No equivalent | A layer for `durable.Outside` says what changes the stores, and `durable.check` tries it at every point | Works |
| No equivalent | `durable.check` tries every path | Works for calls, retries, delays, patches and versions |
| No equivalent | `durable.upgrade` tries a deploy at every point | Works for the same steps |

## Runtime

| TypeScript | Blood | Status |
|---|---|---|
| `SqliteRuntime` | The layers `durable_sqlite.File(path, .{})` and `durable.Stored` | Works, also with several processes on the same file |
| `MemoryRuntime` | The layers `durable_sqlite.Memory` and `durable.Stored` | Works. The database belongs to one task |
| `ExecutionDispatcher` | `durable.Dispatcher`, and `durable.dispatch_due` for tests | Works. It polls, and has no wakes |
| `concurrency`, `pollInterval`, `leaseDuration`, `renewInterval`, `maxExpiredDeliveries`, `filter` | The same options in `DispatcherOptions` | Works. A filter can also name workflows |
| `abortGracePeriod`, worker processes | No equivalent | Missing. Blood waits for its tasks |
| `trigger`, `idempotent` | `durable.Executions.trigger(..)` | Works, with the same error codes |
| `poll`, `wait` | `durable.Executions.poll(id)`, `durable.wait(id, timeout_ms)` | Works |
| `triggerAndWait` | `durable.trigger_and_wait(..)` | Works |
| `list` with `status`, `workflowId`, `diverged`, `limit`, `cursor` | `durable.Executions.list(..)` | Works |
| `clearDivergence` | `durable.Executions.clear_divergence(id)` | Works |
| Leases, fencing, redelivery delays, `DeliveryLimitError` | The same rules in `execution.blood` | Works |
| No equivalent | A model of the lease protocol | Works |
| Cancellation, children, retention | Not in the runtime yet | Areas F and H |

## HTTP

| TypeScript | Blood | Status |
|---|---|---|
| `createRoutes` | `durable_http.serve`, or the layer `durable_http.Routes` | Works. The layer `durable_server.Runtime` connects them to the runtime |
| `/trigger`, `/poll`, `/wait`, `/list`, `/cancel`, `/clear-divergence` | The same routes, bodies and codes | Works, also between the languages |
| `/events` (deprecated) | The same route | Works for ended executions. Answers `503` for an active one |
| `createMiddleware` | A layer that wraps `durable_http.Trigger` | Works |
| `observationMiddleware` | A layer for `durable_http.Observation` | Works, and the compiler asks for one |
| `invoker` option, to end waits early | None | Missing. A wait ends within `poll_interval` |
| `createHttpSdkFactory` | `durable_http.Client` | Works, with JSON params and a text workflow ID |
| `waitForResult` | `Client.wait_for_result<T>` | Works |
| `HttpRouteError`, `ExecutionAdmissionError`, `ExecutionListRequestError` | `RouteError`, `Rejected`, `BadListRequest` | Works |
| `registerErrorClass` in the client | `ExecutionFailed.decode<E>(name)` | Works |
| `signal` on `wait` | Cancelling the task that waits | Works |
