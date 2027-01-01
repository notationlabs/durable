---
"@notation/durable": minor
---

**Breaking:** On Cloudflare, the dispatcher sends a connection to itself with each delivery of `toDurableObject` and `toService`. `WorkflowObject` and `WorkflowService` no longer take the `dispatcher` option, and their Worker needs no binding to the dispatcher. The connection reaches only the dispatcher that sent it, and only for the delivery that it came with.

To upgrade:

1. Export `DispatcherConnection` from the main module of the dispatcher's Worker, and use a compatibility date of 2025-11-17 or later:

   ```ts
   export { DispatcherConnection } from "@notation/durable/cloudflare";
   ```

2. Remove `dispatcher` from `WorkflowObject` and `WorkflowService`:

   ```diff
    export class Workflows extends WorkflowService({
      router,
   -  dispatcher: (env) => env.DISPATCHER_DO,
    }) {}
   ```

3. Remove the Durable Object binding to the dispatcher from the config of a `WorkflowService` Worker.

`workflowQueueConsumer` still takes `dispatcher`, because a Queue message cannot carry a connection.

`toService` calls its first argument for each delivery, with the dispatcher's `ctx` and the IDs of the workflow and the execution. So it can start each delivery in another Worker, such as a new isolate of a Worker Loader. A missing service binding is now an error of each delivery, and no longer an error of the first request to the dispatcher.

`DELIVERY_PROTOCOL` is now 2. Deploy the dispatcher's Worker and the Workers that run its deliveries one directly after the other. Executions wait between the two deploys.

On the Workers Free plan, a delivery of `toDurableObject` or `toService` can make 50 calls to its dispatcher. Before, it could make 1,000.
