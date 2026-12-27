# Moving from TypeScript

You can rewrite a TypeScript workflow in Blood and deploy it while executions of the workflow are running. The Blood worker opens the same SQLite file, and continues each [execution]{term} after its last recorded step. There is nothing to migrate.

This works because both languages store the same tables, step records and values. A [replay]{term} finds a step by its [step key]{term}, so the rewritten workflow has to use the same keys.

**Check the keys before moving a running workflow.** Blood requires a key on every step. TypeScript can generate a key from a call site when you omit one. Giving that step a new name in Blood will not match its existing record. Let those executions finish on the original worker. For new executions, give the steps explicit keys in TypeScript and test with `requireStepKeys: true` before rewriting them.

## A workflow in both languages

This workflow reserves stock, waits two days, and books a courier. If no courier takes the order, it releases the stock:

::code-group

```ts [place-order.ts]
export const placeOrder = workflow<Params, { status: "shipped" | "cancelled" }>(
  async function* (step, event) {
    const { orderId, quantity } = event.params;

    // Returns { holdId: string, expiresAt: Date, shelf?: string }
    const hold = yield* step.run("reserve-stock", () =>
      warehouse.reserve(orderId, quantity)
    );

    yield* step.delay("packing", 2 * DAY);

    try {
      yield* step.run("book-courier", () => courier.book(orderId));
    } catch (err) {
      if (!(err instanceof NoCourierError)) throw err;
      yield* step.run("release-stock", () => warehouse.release(hold.holdId));
      return { status: "cancelled" };
    }

    return { status: "shipped" };
  }
);
```

```blood [place_order.blood]
@derive(durable.Workflow)
pub fn place_order(
    @durable.Workflow(id: "place-order", name: "orderId") order: str,
    quantity: u64,
) -> Placed needs { Warehouse, Courier, durable.Step } fails { durable.WorkflowCancelled, durable.Stopped } {
    let hold = durable.Step.run("reserve-stock") { Warehouse.reserve(order, quantity) }?

    durable.Step.delay("packing", 2 * DAY)?

    durable.Step.try_run_unit("book-courier", NoCourier.raise) { try Courier.book(order) } catch {
        NoCourier { .. } => {
            durable.Step.run_unit("release-stock") { Warehouse.release(hold.hold_id) }?
            return Placed { status: .Cancelled }
        },
        _ => ?,
    }

    Placed { status: .Shipped }
}
```

::

Suppose that order 42 has reserved its stock in TypeScript, and waits in `packing` when you deploy the Blood worker. Two days later, the Blood worker replays the order. It reads the record of `reserve-stock`, does not call the warehouse again, and books the courier.

### Try the cutover

Run these commands from `blood/`. The example uses TypeScript v0.12.0 and two temporary SQLite files. It advances the TypeScript runtime clock so you can test the handoff without waiting two days.

```sh [Terminal]
(cd docs/code/moving_from_typescript && npm ci --ignore-scripts)
blood build moving_from_typescript.main -o /tmp/moving
bun docs/code/moving_from_typescript/move.ts /tmp/moving
```

One order ships and the other releases its stock. The test checks that each reservation happens once, its step record stays the same through the switch and both languages omit `shelf` when it has no value.

## What has to stay the same

| In TypeScript | In Blood |
| :--- | :--- |
| The workflow ID, which is the key in `createWorkflowRouter` | `@durable.Workflow(id: "place-order")`. The default is the name of the function with hyphens |
| The [workflow version](./replay-stability.md#workflow-versions) | `@durable.Workflow(version: 3)` |
| The names of the params | `@durable.Workflow(name: "orderId")` |
| The step keys, and the kind of each step | `durable.Step.run("reserve-stock")` |
| Branches of `step.race` and `step.all` | Keep the same order, including the order of any list you use to build the branches |
| The IDs of [patches](./replay-stability.md#patches) | `durable.Step.patched("send-receipt")` |
| The `name` of each error | `@durable.Failure(name: "NoCourierError")` |
| Store names and IDs | `@durable.Store(name: "conversation")` and the same argument to `Step.store` |
| Payment or other effect | Preserve `effect_id`, `operation` and the encoded `input` in [EffectRequest](./external-effects.md) |
| A request to start a child | Preserve its workflow ID, params and whether the child is [detached](./child-workflows.md) |
| The field names of results and states | `@std.Json(rename: "holdId")` |

A rewrite follows the same rules as [any other deploy](./replay-stability.md). If a recorded step is missing in the new code, or its record does not fit the type, the execution is parked with a [divergence](./replay-stability.md#divergence). It continues when you have corrected the code and [cleared the divergence](./replay-stability.md#divergence-clearing-a-divergence).

**Keep the winner at the same index.** Suppose the TypeScript workflow races a payment against a delay and records a win for branch 0. Put the payment first in `durable.Step.race`, even if both steps have explicit keys. On replay, handle the saved win as `.First`.

Before a worker saves the decision, either branch can still win. A different concurrency limit can change which calls start before a crash. Check [how a wait competes with an elapsed delay](./concurrent-steps.md#delay-and-wait-race-priority) and make external calls safe to retry.

## Types

These types read and write the values of `placeOrder`:

```blood [place_order.blood (types)]
@derive(Eq, std.Json, durable.Sample)
pub struct Hold {
    @std.Json(rename: "holdId")
    pub hold_id: str
    @std.Json(rename: "expiresAt")
    pub expires_at: durable.Date
    pub shelf: durable.Optional<str> = .Missing
}

@derive(Eq, std.Json)
@std.Json(rename_all: "lowercase")
pub enum Status {
    Shipped
    Cancelled
}

@derive(Eq, std.Json)
pub struct Placed {
    pub status: Status
}

@derive(Eq, durable.Failure, durable.Sample)
@durable.Failure(name: "NoCourierError")
pub struct NoCourier {
    pub message: str
    pub postcode: str
}
```

- **`Date`, `Map`, `Set` and `bigint`** have [types of their own](./step-values.md#durable-types-values-that-typescript-records), such as `durable.Date`.
- **Optional fields** can use `durable.Optional<T>` to preserve an omitted field, `undefined` and `null` separately. Give a struct field a default of `.Missing` when it can be omitted. Use `Option<T>` for a nullable value that cannot be `undefined`.
- **A union of strings** is an enum with `@std.Json(rename_all: "lowercase")`.
- **A union of objects**, such as `{ type: "paid", chargeId: string }`, has no matching enum, because Blood writes an enum with fields in another shape. Use a struct with the field `type` and an `Option` for each of the other fields.
- **An error** is a type with `durable.Failure`. Blood compares the recorded name and reads the other fields. `durable.Thrown` accepts any error, such as a `TypeError`.

## Steps in both languages

| TypeScript | Blood |
| :--- | :--- |
| `step.run(key, fn)` | [`durable.Step.run`](./steps.md#durablesteprun), or `try_run` if the block can fail |
| `throw new RetryableError(..)` | A [failure with a `durable.Retry`](./errors-and-retries.md) |
| `step.delay`, `step.poll` | `durable.Step.delay`, `durable.Step.poll` |
| `step.all(key, [a, b])` | [`durable.Step.all`](./concurrent-steps.md#all), `all3` or `all4` |
| `step.all(key, items.map(..))` | `durable.Step.all_of` |
| `{ mode: "settle", concurrency: 5 }` | `.{ settles: true, at_once: 5 }` |
| `step.race(key, [a, b])` | [`durable.Step.race`](./concurrent-steps.md#race), `race3` or `race_of` |
| `step.dag(key, ..)` | [`durable.Step.graph`](./step-graphs.md) or `graph_of` |
| `step.call`, `step.start`, `step.join` | [`ship_order.call`, `ship_order.start`, `ship_order.join`](./child-workflows.md) |
| `step.effect(key, { failsOn, .. })` | [`durable.Step.try_effect`](./external-effects.md). `Performed.Failed` replaces `failsOn` |
| `step.store(Conversation, { id })` | [`durable.Step.store<Conversation>(id)`](./stores.md) |
| `store.when(key, selector, { deadline })` | [`when`, `when_some`, `when_by` or `when_some_by`](./waiting-on-state.md) |

A child can run in the other language than its parent. See [Children in another language](./child-workflows.md#children-in-another-language).

## Deploying the rewrite

If you have rewritten every workflow of the app:

1. Test the rewrite with [`durable.check`](./testing.md). Rehearse with a consistent backup of the database and test implementations of your activities. A replay can reach a new step and make a real call.
2. Stop the TypeScript dispatcher and let its active deliveries finish. Keep the database in place.
3. Start the [Blood worker](../environments/running-a-program.md) with the same file on the same computer. For [Cloudflare coordination](../environments/cloudflare-coordination.md), update the state Worker in place first. The native client requires a runtime that advertises `delivery-leases`.
4. Check a suspended execution by its original ID. Confirm it resumes at the expected wait or step. Use `Executions.list` with `diverged: .Some(true)` to find executions that need attention.

The app can still start executions and change stores from TypeScript. It writes to the same tables.

### One workflow at a time

A worker fails an execution if it does not have its workflow. When both workers use the same file, each of them therefore needs a filter with its own workflows:

::code-group

```blood [scoped.blood]
/// The options of a worker that leaves the other workflows to TypeScript.
pub fn only_moved() -> durable.DispatcherOptions {
    durable.DispatcherOptions {
        filter: durable.ClaimFilter { workflow_ids: .Some([place_order.id()]) },
    }
}
```

```ts [dispatcher.ts]
export const dispatcher = new ExecutionDispatcher(runtime, {
  invoker,
  logger,
  filter: { workflowIds: ["send-invoice", "sync-contact"] },
});
```

::

When both workers know the same workflow and can read each other’s records, they can take turns on an execution. Each [delivery]{term} has a [lease]{term}. A worker that died after making a call can leave no record of it. Use the same idempotency key with the provider in both versions.

### Moving back

A TypeScript worker can resume an execution that Blood started or continued. To undo the deploy, stop the Blood worker and start the TypeScript dispatcher again. If you have changed the workflow in Blood since, the TypeScript code needs the same change.

## Current limits

- **Cloudflare** – The dispatcher on Cloudflare stays in TypeScript. [Cloudflare Execution](../environments/cloudflare-execution.md) explains how it runs workflows in Blood. A native worker can share the same [`RuntimeObject`](../environments/cloudflare-coordination.md) as a TypeScript process.
- **Numbers** – Use `durable.BigInt` to preserve a JavaScript bigint of any size. Times are whole milliseconds. Blood rounds up a fraction that TypeScript has recorded, so a delay or a retry can end up to a millisecond later.
- **Deep values** – Blood cannot read a recorded value with more than 128 levels of lists and objects inside each other, and does not record more than 120.
- **Text** – Blood cannot read text with half of a surrogate pair, because a `str` is valid Unicode.
- **Waiting on stores** – In Blood, every change of a store wakes the workflows that [wait for it](./waiting-on-state.md#wake-triggers). They look again, and continue to wait if their condition is not met.
