# Glossary

## Admission

Saving a new execution without running workflow code. A dispatcher [starts the execution](./core/executions.md#starting-executions) later.

## Combinator

A method for [running branches of steps concurrently](./core/concurrent-steps.md). Use `step.all` for all results, `step.race` for the first result or [`step.dag`](./core/step-graphs.md) for branches with dependencies.

## Delivery

A pass through workflow code from the first line until the workflow finishes or waits. After a wait, the execution [resumes in a new delivery](./core/steps.md#deliveries-and-replay).

## Detached child

A child workflow that keeps running if [its parent is cancelled](./core/cancellation.md#child-workflow-propagation). Start it with `{ detached: true }`.

## Dispatcher

Finds executions that are ready to run and starts a delivery for each. It runs [in your server process](./environments/bun-and-node.md#server-and-worker-processes) or [in a Cloudflare Durable Object](./environments/cloudflare-execution.md#quick-setup-how-a-delivery-runs).

## Durable value

A value Durable can save and restore, such as a string, a plain object, a `Date` or an `Error`. Functions and most class instances [cannot be saved](./core/step-values.md#durable-and-non-durable-types).

## Execution

A [workflow run](./core/executions.md) identified by a unique ID. Durable stores its status and step results so it can resume in another process.

## External effect

An operation in another system, such as charging a card. With `step.effect`, Durable [checks whether the operation succeeded](./core/external-effects.md) before retrying it.

## Fencing token

A token that increases with each new lease of the same execution. Durable [accepts writes only with the current token](./authoring/delivery-guarantees.md#fencing-tokens-and-leaselost), so a server that has lost its lease cannot change the execution.

## Invoker

Runs deliveries for the dispatcher, in the current process or [a worker process](./environments/bun-and-node.md#server-and-worker-processes).

## Lease

The exclusive right to run a delivery for a limited time. When the lease expires, [another server can take over](./authoring/delivery-guarantees.md).

## Replay

Running workflow code again from the first line. Durable [reuses saved results](./core/steps.md#deliveries-and-replay) instead of rerunning completed steps. When the code no longer matches the recorded history, the delivery [diverges](./core/replay-stability.md).

## Runtime

Durable's [storage layer](./authoring/runtimes.md) for executions, step results and stores, such as `SqliteRuntime`. Not a JavaScript runtime such as Node or Bun.

## Step key

A step's unique name within an execution. During replay, Durable uses the key to [look up the step's saved result](./core/steps.md#step-keys).

## Store

Shared state identified by a name and an ID. Workflows and application code can [read and update it](./core/stores.md). Workflows can also wait for changes.

## Terminal status

An execution's [final status](./core/steps.md#execution-statuses). Once an execution is `completed`, `failed` or `cancelled`, Durable never runs it again.

## Waiter

A record of what a step is waiting for. Durable uses it to [wake the execution](./core/waiting-on-state.md#path-tracking-and-wake-triggers).

## Workflow router

A [map of workflow IDs to functions](./core/workflows.md#workflow-router). Workers use it to find the function to run. TypeScript uses it to check SDK calls.
