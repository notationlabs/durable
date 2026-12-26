# Architecture

A delivery is one attempt to run an execution. A worker claims a lease, loads the step records and calls the workflow from the beginning. The caller can disappear at any point. Only committed records survive into the next delivery.

## Follow a trigger

1. The `durable.Workflow` derive in `packages/durable/workflow.blood` and `build.blood` generates a trigger, parameter decoder, route and delivery function. The trigger contains the workflow ID and encoded arguments.
2. `Executions.trigger` saves an execution due immediately. In SQLite, `stored.blood` performs admission and `execution.blood` computes the state changes.
3. The [dispatcher](./leases-and-dispatcher.md) claims due work up to its concurrency limit. `Router.deliver` passes the delivery down the generated routes until one matches.
4. `Step.Live` loads the [heap](./replay-and-heap.md). Each step either returns a recorded result or does work and writes a record. A call in a [branch](./combinators.md) can run in another task.
5. The dispatcher acknowledges the outcome under the lease. A suspension can leave a timer, a waiter, or both. A terminal result wakes any execution waiting to join.

## Where state lives

| State | Owner | Lifetime |
| --- | --- | --- |
| Parameters, context, lease, terminal outcome | Execution storage | Until pruning. The ID remains reserved |
| Attempts, decisions, child start receipts | Storage for the execution | Across deliveries |
| Store instances and effect outcomes | Shared storage | Independent of the worker or parent |
| Parsed responses, branch queues, in-flight calls | Replay state | One delivery |
| Local variables | A run of the workflow function | Rebuilt even within a delivery with branches |

The [SQLite layer](./sqlite-storage.md) stores compatible rows for both languages. A [native remote worker](./remote-runtime.md) uses a Durable Object through a WebSocket. A Worker running the WebAssembly module instead uses the TypeScript dispatcher and host functions. All three use the same step engine.

## Changing the engine

Start with a failing [test](./testing.md). A new step kind needs a key, a response with a stable encoding, a replay path and a rule for conflicting attempts. If it waits, exercise registration against a concurrent change and cleanup after a race, cancellation and pruning. Check both directions with TypeScript before changing anything that survives a delivery.
