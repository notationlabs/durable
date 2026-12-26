# Concurrent Steps

A workflow runs its steps sequentially by default. `step.all` and `step.race` run multiple step generators – called branches – concurrently within a single [delivery]{term}. [`step.dag`](./step-graphs.md) runs a graph of branches in which each branch starts once the branches it depends on have returned.

```ts [src/workflows/checkout.ts]
import { defineStore, workflow } from "@notation/durable";
import * as v from "valibot";

const MINUTE = 60_000;

export const PaymentStore = defineStore("payments", v.object({
  paidAt: v.optional(v.number()),
}), {
  initial: () => ({}),
});

export const checkout = workflow<{ orderId: string }>(async function* (step, event) {
  const order = yield* step.run("load-order", async () => {
    return await orders.get(event.params.orderId);
  });

  const [stock, fraudScore, shipping] = yield* step.all("checks", [
    step.run("check-stock", () => warehouse.checkStock(order.items)),
    step.run("score-fraud", () => fraud.score(order.card)),
    step.run("quote-shipping", () => courier.quote(order.address)),
  ]);

  const payment = step.store(PaymentStore, { id: order.id });

  const first = yield* step.race("payment-or-timeout", [
    payment.when("paid", (state) => state.paidAt),
    step.delay("payment-timeout", 30 * MINUTE),
  ]);

  if (first.index === 1) {
    yield* step.run("release-stock", () => warehouse.release(order.items));
    return { status: "expired" as const, stock, fraudScore, shipping };
  }

  return { status: "paid" as const, paidAt: first.value };
});
```

## Branches

A branch passed to `step.all` or `step.race` must be a step generator:

- **Single steps** – Direct calls such as `step.run`, `step.delay`, `store.when`, or `step.call`.
- **Multi-step generators** – Invoked `async function*` blocks that sequence several steps and local control flow.
- **Nested combinators** – Another `step.all`, `step.race` or `step.dag`.

`Promise.all` cannot run steps concurrently because steps yield generator commands for Notation Durable to record and replay rather than returning standalone promises.

Code inside an `async function*` branch outside `yield*` steps re-executes on every delivery, just like code outside steps in the workflow body. A branch can update local variables between steps so downstream `catch` blocks make identical decisions on [replay]{term}:

```ts [src/workflows/reserve-and-ship.ts]
import { workflow } from "@notation/durable";

export const reserveAndShip = workflow<{ orderId: string }>(async function* (step, event) {
  let reserved = false;

  try {
    yield* step.all("reserve-and-ship", [
      (async function* () {
        yield* step.run("reserve", () => warehouse.reserve(event.params.orderId));
        reserved = true;
      })(),
      step.run("ship", () => courier.ship(event.params.orderId)),
    ]);
  } catch {
    if (reserved) {
      yield* step.run("release", () => warehouse.release(event.params.orderId));
    }
  }
});
```

A step can run more than once, so each service uses the order ID to ignore a repeated request.

### Variables shared between branches

The `reserved` example is safe for these reasons:

- Only one branch writes `reserved`.
- The write comes after a recorded step, so replay sets `reserved` again when it replays that step.
- The `catch` block reads `reserved` only after `step.all` has finished, so every branch has stopped by then.

The example does not cover every failure. If `ship` fails while `reserve` is still running, `step.all` stops that branch after its step, so `reserved` stays false and the stock is not released. With [`mode: "settle"`](#stepall-modes-and-concurrency), `step.all` waits for every branch, so you can check what happened in each of them.

Durable does not record a variable that branches share, and does not control the order in which branches reach it. If a branch reads the variable while another branch that writes it is still running, replay can take a different path from the first delivery. In this example, the second branch reads `reserved` after its `label` step, while the first branch may still be running `reserve`:

::dont[Don't read a variable that another branch can still change]

```ts [src/workflows/reserve-and-ship.ts]
// Wrong: whether ship runs depends on which branch reaches reserved first
let reserved = false;

yield* step.all("reserve-and-ship", [
  (async function* () {
    yield* step.run("reserve", () => warehouse.reserve(event.params.orderId));
    reserved = true;
  })(),
  (async function* () {
    yield* step.run("label", () => courier.createLabel(event.params.orderId));
    if (reserved) {                                              // <- read while reserve may still run
      yield* step.run("ship", () => courier.ship(event.params.orderId));
    }
  })(),
]);
```

::

On the first delivery, `label` can finish before `reserve`, so `reserved` is still false and `ship` does not run. On a later delivery, both recorded steps return at once during replay, so `reserve` can finish first, and `ship` then runs as a new step. The replay makes a different choice from the first delivery. Durable does not raise a replay error for this shared-variable case. A renamed or missing recorded step still [diverges](./replay-stability.md#divergence-inside-stepall-steprace-and-stepdag). The same applies to `step.race` and `step.dag`.

To share data between branches safely, use one of these patterns:

- **Read after the combinator** – Read the variable only after `step.all`, `step.race` or `step.dag` has returned or thrown, as the `catch` block does in the `reserved` example.
- **Return values from branches** – Return the value from the branch and read it from the combinator's result, which Durable rebuilds from recorded steps.
- **Order the branches** – If one branch must wait for another branch's result, use [`step.dag`](./step-graphs.md) with an edge between them, or run the two steps one after the other.

## `step.all`

`step.all(key, branches, options?)` drives every branch concurrently and returns results in branch order as a tuple matching `branches`. An empty array `step.all("empty", [])` returns `[]`.

`step.all` records its own combinator outcome under `key` alongside each branch step's individual record. On replay, recorded branch steps return cached values without re-running step functions.

### Modes and concurrency

| Option | Behavior |
| :--- | :--- |
| `mode` | Chooses between `"fail-fast"` failure throwing and `"settle"` per-branch outcomes |
| `concurrency` | Positive integer capping how many branches may have a live step in flight at once |

By default, `mode` is `"fail-fast"` and `concurrency` is `Infinity`.

- **Fail-fast mode** – `step.all` throws the first uncaught branch error as soon as a branch fails and records the rejection. Other branches start no new steps. A branch that catches its own error with `try` / `catch` counts as fulfilled.
- **Settle mode** – Passing `{ mode: "settle" }` runs every branch to completion or failure and returns `{ status: "fulfilled", value }` or `{ status: "rejected", error }` for each branch in branch order:

```ts [src/workflows/settle-checks.ts]
import { workflow } from "@notation/durable";

export const settleChecks = workflow<{ orderId: string }>(async function* (step, event) {
  const results = yield* step.all(
    "checks",
    [
      step.run("check-stock", () => warehouse.checkStock(event.params.orderId)),
      step.run("score-fraud", () => fraud.score(event.params.orderId)),
    ],
    { mode: "settle" }
  );

  return results.map((entry) =>
    entry.status === "fulfilled" ? entry.value : null
  );
});
```

The `concurrency` limit applies to live, uncached steps rather than whole branches. A branch releases its concurrency slot between steps and while suspended, and cached steps replayed from prior deliveries do not consume slots:

```ts [src/workflows/notify-suppliers.ts]
import { workflow } from "@notation/durable";

export const notifySuppliers = workflow<{ items: { id: string }[] }>(
  async function* (step, event) {
    yield* step.all(
      "notify",
      event.params.items.map((item) =>
        step.run(`notify:${item.id}`, () => suppliers.notify(item.id))
      ),
      { concurrency: 5 }
    );
  }
);
```

## `step.race`

`step.race(key, branches)` drives every branch concurrently and returns the winning zero-based index and value for the first branch that resolves. TypeScript narrows `winner.value` automatically when you branch on `winner.index`:

```ts [src/workflows/race-quotes.ts]
import { WorkflowRaceError, workflow } from "@notation/durable";

export const quoteWithFallback = workflow<{ address: string }>(async function* (step, event) {
  try {
    const winner = yield* step.race("courier-quote", [
      step.run("quote-dhl", () => dhl.quote(event.params.address)),
      step.run("quote-ups", () => ups.quote(event.params.address)),
    ]);

    return winner.index === 0
      ? { carrier: "dhl", price: winner.value }
      : { carrier: "ups", price: winner.value };
  } catch (err) {
    if (err instanceof WorkflowRaceError && err.code === "ALL_BRANCHES_FAILED") {
      return { carrier: "none", errors: err.errors.length };
    }
    throw err;
  }
});
```

A single branch failure does not end `step.race`; the remaining branches keep running until one succeeds. If every branch fails, or if `branches` is empty, the race throws `WorkflowRaceError` with code `ALL_BRANCHES_FAILED` and every branch error in order.

### Timeouts

To limit how long a workflow waits, race the wait against `step.delay`. The first example on this page does this, and waits up to 30 minutes for a payment.

A delay can win against a step that suspends the workflow, such as a store wait, `step.join` or `step.call`. It can also win while `step.effect` waits between two attempts. It cannot stop a function that is already running in `step.run`:

::dont[A delay does not stop a slow `step.run`]

```ts [src/workflows/quote-shipping.ts]
const first = yield* step.race("quote-or-timeout", [
  step.run("quote", () => courier.quote(address)),
  step.delay("timeout", 5_000), // [!code highlight]
]);
```

Durable waits for the function to finish. If it returns a quote after a minute, the race also takes a minute, and the quote wins.

::

::do[Set the timeout inside the step]

```ts [src/workflows/quote-shipping.ts]
const quote = yield* step.run("quote", () =>
  courier.quote(address, {
    signal: AbortSignal.timeout(5_000), // [!code highlight]
  })
);
```

`courier.quote` must use the signal, for example by passing it to `fetch`. After five seconds, the request stops and the step throws a `TimeoutError`.

::

If you cannot stop the function, run it in a child workflow, and call the child with a [deadline](./child-workflows.md#deadlines). The parent continues after the deadline, and the child keeps running.

## `step.dag`

`step.dag` runs branches as a graph, so that a branch that needs another branch's result starts as soon as that branch returns, without waiting for the others. [Step Graphs](./step-graphs.md) explains it:

- [Nodes](./step-graphs.md#nodes){#stepdag-nodes}
- [Failure and concurrency](./step-graphs.md#failure-and-concurrency){#stepdag-failure-and-concurrency}
- [Rules for replay](./step-graphs.md#rules-for-replay){#stepdag-rules-for-replay}

## Suspending branches

A branch suspends whenever it reaches a delay, retry backoff, store wait, pending [external effect]{term}, or unresolved child join.

While one branch suspends, sibling branches continue executing within the same delivery. Once every branch has returned, failed, or suspended without deciding the combinator, the workflow suspends with the earliest wake time among the suspended branches.

If another branch's store update wakes the execution before a branch's `RetryableError` backoff or `step.effect` `retryIn` timer elapses, that retrying branch stays suspended without running early or consuming an attempt.

## Losing branch abandonment

When `step.race` chooses a winner or a fail-fast `step.all` or `step.dag` hits its first failure, every other unfinished branch is abandoned:

- **No new steps** – Abandoned branches do not start any subsequent step.
- **No `catch` or `finally` execution** – Generator `catch` and `finally` blocks in abandoned branches do not run.
- **Waiter cleanup** – Pending store, join, and effect [waiters]{term} belonging to abandoned branches are deleted when the decision is recorded so late events do not wake the workflow.
- **Replay boundary** – Later deliveries replay abandoned branches only up to the steps they reached before the decision.

A fail-fast `step.all` or `step.dag` can still start a step in these cases:

- **A queued step** – A failed step releases its `concurrency` slot before its branch throws, because the branch can still catch the error. A step that was waiting for that slot can start.
- **After a crash** – If the delivery ends after the failure but before the failure is recorded under `key`, the next delivery replays every branch. Another branch can start a step before the failed branch throws again.

In both cases the combinator throws the failure, and the result of the extra step is recorded but not used.

An in-flight `step.run` callback in a losing branch is not aborted mid-execution. Durable waits for that running step callback to finish and records its outcome before acknowledging the delivery, though the branch generator never resumes past it.

This is why a `step.delay` is not a timeout for a slow `step.run`. See [Timeouts](#steprace-timeouts).

## Delay and wait race priority

When a `step.race` pits a store or join wait against a `step.delay`, both conditions can become ready before the next delivery runs – for example, when payment arrives before the deadline, but the delivery runs after the deadline has passed.

Within a single delivery, an unresolved `store.when` or `step.join` evaluates its condition before an elapsed `step.delay` decides the race, provided the wait is the final step in its branch. If payment arrived before the delivery ran, the `store.when` branch wins even if the deadline clock has also passed.

If additional steps follow the wait in that branch, or if the waiting branch uses `step.effect`, the elapsed delay branch can still finish first and win.

Once `step.race` records its decision under `key`, every later delivery returns that recorded winner regardless of timing or clock changes. Keep side effects after `step.race` behind an `index` check rather than inside the competing branches so an in-flight branch step never runs unwanted work when another branch wins.

## Step key uniqueness

Every step key across all branches and the combinator's own key must be unique within an execution. In `step.dag`, this covers the steps of every node. Reusing a key across two branches – or between a branch and another step in the workflow – fails the execution.

Any step key an abandoned branch actually reached before the combinator decided stays occupied on replay, so steps after the combinator must not reuse those keys. Keys in an abandoned branch that were never reached before the decision remain unused and available.

## Cancellation

When an execution is cancelled while branches are waiting inside `step.all`, `step.race` or `step.dag`, Durable delivers `WorkflowCancelledError` to every unfinished branch at once. Unlike losing branch abandonment, each cancelled branch executes its `catch` and `finally` blocks:

```ts [src/workflows/cancel-branches.ts]
import { WorkflowCancelledError, workflow } from "@notation/durable";

const MINUTE = 60_000;

export const parallelFulfillment = workflow<{ orderId: string }>(async function* (step, event) {
  yield* step.all("fulfill", [
    (async function* () {
      try {
        yield* step.delay("wait-warehouse", 10 * MINUTE);
      } catch (err) {
        if (err instanceof WorkflowCancelledError) {
          yield* step.run("release-warehouse", () => warehouse.release(event.params.orderId));
        }
        throw err;
      }
    })(),
    (async function* () {
      try {
        yield* step.delay("wait-courier", 10 * MINUTE);
      } catch (err) {
        if (err instanceof WorkflowCancelledError) {
          yield* step.run("cancel-courier", () => courier.cancel(event.params.orderId));
        }
        throw err;
      }
    })(),
  ]);
});
```

Cleanup steps inside branch error handlers or `finally` blocks – including suspending delays – run to completion across deliveries. Once every branch finishes, the enclosing combinator throws `WorkflowCancelledError`, even if a branch caught the error and returned a value instead of rethrowing (see [Cancellation](./cancellation.md)).

In `step.dag`, the cancellation also decides which nodes start. See [Step Graphs](./step-graphs.md#cancellation).
