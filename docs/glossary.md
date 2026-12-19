# Glossary

## Admission

Saving a new execution, so that it can run. Admission does not run workflow code. A dispatcher [starts the execution](./core/executions.md#starting-executions) afterwards.

## Combinator

`step.all`, `step.race` or `step.dag`. A combinator [runs several branches of steps concurrently](./core/concurrent-steps.md) and returns their combined result.

## Delivery

One pass through the code of a workflow, from the first line until the workflow finishes or has to wait. An execution that waited [continues in a new delivery](./core/steps.md#deliveries-and-replay).

## Detached child

A child workflow that was started with `{ detached: true }`. It continues to run when [its parent is cancelled](./core/cancellation.md#child-workflow-propagation).

## Dispatcher

The part of Durable that finds executions that are ready to run, and starts a delivery for each of them. It runs [in your server process](./environments/bun-and-node.md#server-and-worker-processes) or [in a Durable Object](./environments/cloudflare-execution.md#quick-setup-how-a-delivery-runs).

## Durable value

A value that Durable can save and read back, such as a string, a plain object, a `Date` or an `Error`. Functions and most class instances [are not durable values](./core/step-values.md#durable-and-non-durable-types).

## Execution

One run of a workflow, with its own ID, status and saved step results. An execution can wait for days and [continue in another process](./core/executions.md).

## External effect

An operation in another system, such as a card payment, that a workflow performs with `step.effect`. If the outcome is uncertain, Durable [checks the other system](./core/external-effects.md) before it performs the operation again.

## Fencing token

A number in each lease that is higher than in all earlier leases of the same execution. Durable uses it to [reject step results and outcomes](./authoring/delivery-guarantees.md#fencing-tokens-and-leaselost) from a server that has lost its lease.

## Invoker

The object that runs a delivery when the dispatcher asks for it. It can use [a separate worker process](./environments/bun-and-node.md#server-and-worker-processes) or the current process.

## Lease

The right to run a delivery of an execution until a set time. If the server crashes, the lease expires and [another server can continue the execution](./authoring/delivery-guarantees.md).

## Replay

Running the code of a workflow again from the first line in a later delivery. Steps that have finished [return their saved results](./core/steps.md#deliveries-and-replay) and do not run again.

## Runtime

The object that saves executions, step results and stores for Durable, such as `SqliteRuntime`. It is [a part of Durable](./authoring/runtimes.md), and not a JavaScript runtime such as Node or Bun.

## Step key

The name of a step, which is unique in its execution. Durable uses the key to [find the saved result of the step](./core/steps.md#step-keys) during replay.

## Store

State that Durable saves under a name and an ID, outside any execution. Workflows and other code can [read it and update it](./core/stores.md), and workflows can wait for it to change.

## Terminal status

`completed`, `failed` or `cancelled`. An execution with one of [these statuses](./core/steps.md#execution-statuses) has ended, and Durable does not run it again.

## Waiter

A record that a step is waiting for a store, an external effect or another execution. Durable uses it to [wake the waiting execution](./core/waiting-on-state.md#path-tracking-and-wake-triggers).

## Workflow router

An object that gives each workflow an ID. Workers use it to [find the code of a workflow](./core/workflows.md#workflow-router), and TypeScript uses it to check calls to the SDK.
