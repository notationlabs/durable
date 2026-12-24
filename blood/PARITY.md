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

## Checking

| TypeScript | Blood | Status |
|---|---|---|
| No equivalent | `durable.check` tries every path | Works for calls, retries, delays, patches, versions, children and cancellation |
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
| Retention | Not in the runtime yet | Area H |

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
| `JOIN_TARGET_PRUNED` | None | Area H |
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
| Cancellation inside `step.all`, `step.race`, `step.dag` | None | Area G. See the plan |
| No equivalent | The checker cancels at every step, also after a call that wasn't recorded | Works |
| No equivalent | The model of the lease protocol also cancels, with and without force | Works |

## HTTP

| TypeScript | Blood | Status |
|---|---|---|
| `createRoutes` | `durable_http.serve`, or the layer `durable_http.Routes` | Works with executions in memory. The adapter to the runtime is missing |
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
