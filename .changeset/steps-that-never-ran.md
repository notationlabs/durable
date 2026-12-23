---
"@notation/durable": minor
---

A workflow fails when it returns but a step never ran because it was called without `yield*`, as in `await step.run(...)` or `step.run(...)` alone. Before, the workflow completed without doing the work. The error names the step: `The workflow finished, but step.run "charge" never ran. Use yield* to run a step.` It covers every `step` method and store operation.

Passing a step on, running it later and leaving it unused in a branch that loses a race still work. When an error or a stopped branch may have skipped the code that runs a step, and the step was not awaited, Durable logs a warning instead.

A workflow that makes a step and then decides not to run it now fails too. Make the step where it is used, or close it with `await unusedStep.return()`. An execution that started before the upgrade fails in the same way if it has not finished.
