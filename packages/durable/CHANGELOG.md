# @notation/durable

## 0.12.1

### Patch Changes

- e784177: Deliveries now supply their lease when starting a child and reading replay history. The SQLite and memory runtimes reject a stale lease, so a worker that lost its claim cannot start a detached child or repeat completed calls after pruning. Custom runtimes should check the supplied lease in `start` and `readHistory`. The execution and replay conformance suites cover both cases.

  Workflow store writes and waiter registrations also check the lease inside their transaction. A delivery that loses its lease can no longer modify a store after a forced cancellation. External store clients continue to work without a lease.

  Update the state Worker before moving clients to the new release. Its WebSocket greeting now advertises `delivery-leases` so native Blood workers can detect an older runtime.

  Store waiters now observe changes to a root array’s length, the presence of a property and selectors on primitive state. Property names containing a zero byte or a large decimal integer stay distinct. Existing waiters with rounded numeric paths can still wake.

  Concurrent waits can now register even when every delivery starts past its handover deadline. Rechecking the first wait no longer prevents a sibling branch from making progress.

  The HTTP client exports `ExecutionPrunedError`. The deprecated `/events` route omits the server stack when it returns a cancellation.

## 0.12.0

### Minor Changes

- 6a16e99: A workflow fails when it returns but a step never ran because it was called without `yield*`, as in `await step.run(...)` or `step.run(...)` alone. Before, the workflow completed without doing the work. The error names the step: `The workflow finished, but step.run "charge" never ran. Use yield* to run a step.` It covers every `step` method and store operation.

  Passing a step on, running it later and leaving it unused in a branch that loses a race still work. When an error or a stopped branch may have skipped the code that runs a step, and the step was not awaited, Durable logs a warning instead.

  A workflow that makes a step and then decides not to run it now fails too. Make the step where it is used, or close it with `await unusedStep.return()`. An execution that started before the upgrade fails in the same way if it has not finished.

### Patch Changes

- 25366db: Errors about values that are not durable say in plain words where the problem is and what is wrong. For example, `$["hold"]: StockHold instances are not plain objects` is now `the value at "hold" is an instance of the class StockHold, not a plain object`. Error classes and codes are unchanged, and errors that are already recorded keep their text.
- dc17b62: Fix a typo in the error of the workflow runner for mismatched versions.
- 29865ed: The errors for a repeated step key and for a step called with plain `yield` name the step and say how to fix it. They replace `Each step in a loop must have a unique cache key.` and `Step runners must yield a StepKey object`.
