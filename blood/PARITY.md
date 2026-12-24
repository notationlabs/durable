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

## Checking

| TypeScript | Blood | Status |
|---|---|---|
| No equivalent | `durable.check` tries every path | Works for calls, retries, delays, patches and versions |
| No equivalent | `durable.check` with branches tries each order in which calls can return | Works. See `lost_calls` and `merge_orders` in `CheckOptions` for its limits |
| No equivalent | `durable.upgrade` tries a deploy at every point | Works for the same steps |
