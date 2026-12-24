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

## Concurrency

| TypeScript | Blood | Status |
|---|---|---|
| `step.all(key, [..])` | `durable.Step.all2(..)?`, `all3` and `all4` return a tuple | Works. The calls of branches are made at the same time, on threads |
| `step.all` over a list | `durable.Step.all_of(items) { item => .. }?` | Works |
| `{ concurrency: 5 }` | The last argument of `all2` to `all4`, `all_of(items, 5) { .. }` and `graph(5) { .. }` | Works |
| `{ mode: "settle" }` | A branch that catches its failure and returns an `Option` or an enum | Works. See `quote_all` in `examples/checkout` |
| `step.race(key, [..])` | `durable.Step.race2(..)?` and `race3` return an enum with a variant for each branch | Works |
| `step.race` over a list | `durable.Step.race_of(items) { item => .. }?` returns the index and the value | Works |
| `WorkflowRaceError`, `ALL_BRANCHES_FAILED` | `durable.AllBranchesFailed` | Works, but without the errors of the branches |
| `step.dag` with `node(id, deps, run)` | `durable.Step.graph() { g => .. }?` with `g.node`, `g.after`, `g.after2` and `g.after_all` | Works. Nodes have positions and no IDs |
| A wait wins against an elapsed delay | The same | Works for each kind of step |
| Abandoned branches | The same | Works. Their waiters are cleaned up by the areas that add waits |
| Unique step keys in branches | Positions such as `3.0.1` | Not needed |
| Cancellation in branches | | Missing. It needs area F |

A workflow with branches lists `durable.Branches` in `needs`, and its services are `shareable`.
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

## Checking

| TypeScript | Blood | Status |
|---|---|---|
| No equivalent | `durable.check` tries every path | Works for calls, retries, delays, patches and versions |
| No equivalent | `durable.check` with branches tries each order in which calls can return | Works. See `lost_calls` and `merge_orders` in `CheckOptions` for its limits |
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
