# Glossary

These definitions differ from the ones in `docs/glossary.md`, which the Blood pages use for every other term.

## Combinator

A function for [running branches of steps concurrently](./core/concurrent-steps.md). Use `durable.Step.all`, `all3`, `all4` or `all_of` for all results, `race` for the first result, or [`durable.Step.graph`](./core/step-graphs.md) for branches with dependencies.

## Detached child

A child workflow that keeps running if [its parent is cancelled](./core/cancellation.md#child-workflow-propagation). Start it with `as_detached()`.

## Dispatcher

Finds executions that are ready to run and starts a delivery for each. It is [the part of your program](./environments/running-a-program.md#the-worker) that `durable.work` runs on several threads.

## Durable value

A value Durable can save and restore. In Blood, it is a value of [a type with `std.Json`](./core/step-values.md#durable-types).

## External effect

An operation in another system, such as charging a card. With `durable.Step.effect`, Durable [checks whether the operation succeeded](./core/external-effects.md) before retrying it.

## Invoker

Runs a delivery for the dispatcher. A Blood worker can run it in the same process or start [a separate process for the delivery](./reference/worker.md#separate-worker-processes).

## Runtime

Durable's [storage layer](./authoring/runtimes.md) for executions, step results and stores. In Blood, it is a set of layers, such as `durable.sqlite.File` and `durable.Stored`.

## Terminal status

An execution's [final status](./core/steps.md#execution-statuses). Once an execution is `.Completed`, `.Failed` or `.Cancelled`, Durable never runs it again.

## Waiter

A record of what a step is waiting for. Durable uses it to [wake the execution](./core/waiting-on-state.md#wake-triggers).

## Workflow router

Finds [the function for a workflow ID](./core/workflows.md#workflow-router). Each workflow has a layer `Route`, which adds it to the router of the worker.
