<!-- code: code/moving_from_typescript -->

# Moving to Blood

You can replace a TypeScript worker with a Blood worker while executions are waiting. Keep the same SQLite file or Cloudflare runtime object. Your TypeScript application can continue to start executions, update stores and read results. You do not need to copy the records or trigger the workflows again.

Choose **Blood** at the top of this page to see the rewritten workflow and the native worker. The Blood implementation uses the pre-alpha Blood 0.0.23 toolchain.

## Start with a waiting order

Suppose `place-order` has reserved stock for order 42 and is waiting two days before booking a courier. Here are the first two steps of its TypeScript workflow.

```ts [place-order.ts]
export const placeOrder = workflow<Params, { status: "shipped" | "cancelled" }>(
  async function* (step, event) {
    const { orderId, quantity } = event.params;

    // Returns { holdId: string, expiresAt: Date, shelf?: string }
    const hold = yield* step.run("reserve-stock", () =>
      warehouse.reserve(orderId, quantity)
    );

    yield* step.delay("packing", 2 * DAY);
    // ...
  }
);
```

On its next delivery the Blood worker reads the original reservation under `reserve-stock`. It uses the wake time already recorded under `packing`. When the wait ends it calls the courier. If the courier refuses the order, the worker uses the original `holdId` to release the stock.

## Check the existing records

| Check | What must match |
| :--- | :--- |
| Workflow identity | The router key `place-order` and the behavior for each [recorded version](./replay-stability.md#workflow-versions) |
| Step keys | The key and kind of every recorded step, including steps inside branches and loops |
| Branches | Keep the order of branches and of any list used to build them. A race records the index of its winner |
| Values | The field names and types of params, results and store state. Preserve the difference between an absent `shelf`, `shelf: undefined` and `shelf: null` |
| Failures | The registered name of each error and any fields the workflow reads |
| External state | Store names and IDs, [effect IDs and inputs](./external-effects.md), and requests to [start children](./child-workflows.md) |

**Every Blood step has an explicit key.** Older TypeScript workflows can have keys derived from source locations. A new name cannot match a record written under a generated key. Let those executions finish on their original code. For new workflows, enable [`requireStepKeys`](./replay-stability.md#step-keys-requirestepkeys) on the runtime in the worker to catch missing keys before the first call.

If branch 0 of a race handles payment in TypeScript, put payment first in Blood too. The worker reuses the saved winner on replay. Before the decision is saved, a change in scheduling can affect which calls start and which branch wins. See [how a wait competes with an elapsed delay](./concurrent-steps.md#delay-and-wait-race-priority).

## Rehearse the switch

The Durable repository includes a test against the published TypeScript package `0.12.0`. Run it from `blood/` with Blood, npm and Bun installed.

```sh [Terminal]
blood pkg fetch
(cd docs/code/moving_from_typescript && npm ci --ignore-scripts)
out=$(mktemp -d)
blood build moving_from_typescript.main -o "$out/moving"
bun docs/code/moving_from_typescript/move.ts "$out/moving"
```

The test uses temporary SQLite files. It starts two orders in TypeScript and finishes them in Blood, then runs the same orders in the other direction. The test advances the clock through the two-day wait. It compares the recorded reservations, the calls to the warehouse and courier, and both final results.

Rehearse your own workflow on a consistent backup with test services. A new step can make a real external call. A worker that crashed between a successful call and its commit may also repeat that call. Keep using the same provider idempotency keys in both implementations.

## Switch workers

1. Stop the TypeScript dispatcher and let active deliveries finish. To move one workflow at a time, configure [dispatcher filters](../reference/worker.md) so each worker claims only workflows it knows.
2. Start the Blood worker against the same [SQLite file](../environments/local-sqlite.md). With [Cloudflare coordination](../environments/cloudflare-coordination.md), update the state Worker in place first. The native client requires the `delivery-leases` capability.
3. Check order 42 by its original execution ID. Use [`sdk.list({ diverged: true })`](./replay-stability.md#divergence-finding-diverged-executions) to find any parked executions. Correct the code before clearing a divergence.

To switch back, stop the Blood worker and restart the TypeScript dispatcher. First check that the TypeScript code can replay every step recorded since the switch.
