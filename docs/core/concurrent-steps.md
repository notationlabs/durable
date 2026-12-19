# Concurrent Steps

A workflow runs its steps sequentially by default. `step.all` and `step.race` run multiple step generators – called branches – concurrently within a single [delivery]{term}. `step.dag` runs a graph of branches in which each branch starts once the branches it depends on have returned.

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

```ts [src/workflows/pay-and-ship.ts]
import { workflow } from "@notation/durable";

export const payAndShip = workflow<{ orderId: string }>(async function* (step, event) {
  let charged = false;

  try {
    yield* step.all("pay-and-ship", [
      (async function* () {
        yield* step.run("charge", () => payments.charge(event.params.orderId));
        charged = true;
      })(),
      step.run("ship", () => courier.ship(event.params.orderId)),
    ]);
  } catch {
    if (charged) {
      yield* step.run("refund", () => payments.refund(event.params.orderId));
    }
  }
});
```

### Variables shared between branches

The `charged` example is safe for these reasons:

- Only one branch writes `charged`.
- The write comes after a recorded step, so replay sets `charged` again when it replays that step.
- The `catch` block reads `charged` only after `step.all` has finished, so every branch has stopped by then.

Durable does not record a variable that branches share, and does not control the order in which branches reach it. If a branch reads the variable while another branch that writes it is still running, replay can take a different path from the first delivery. In this example, the second branch reads `charged` after its `pack` step, while the first branch may still be running `charge`:

::dont[Don't read a variable that another branch can still change]

```ts [src/workflows/pay-and-ship.ts]
// Wrong: whether ship runs depends on which branch reaches charged first
let charged = false;

yield* step.all("pay-and-ship", [
  (async function* () {
    yield* step.run("charge", () => payments.charge(event.params.orderId));
    charged = true;
  })(),
  (async function* () {
    yield* step.run("pack", () => warehouse.pack(event.params.orderId));
    if (charged) {                                              // <- read while charge may still run
      yield* step.run("ship", () => courier.ship(event.params.orderId));
    }
  })(),
]);
```

::

On the first delivery, `pack` can finish before `charge`, so `charged` is still false and `ship` does not run. On a later delivery, both recorded steps return at once during replay, so `charge` can finish first, and `ship` then runs as a new step. The replay makes a different choice from the first delivery, and Durable does not raise a replay error. The same applies to `step.race` and `step.dag`.

To share data between branches safely, use one of these patterns:

- **Read after the combinator** – Read the variable only after `step.all`, `step.race` or `step.dag` has returned or thrown, as the `catch` block does in the `charged` example.
- **Return values from branches** – Return the value from the branch and read it from the combinator's result, which Durable rebuilds from recorded steps.
- **Order the branches** – If one branch must wait for another branch's result, use [`step.dag`](#stepdag) with an edge between them, or run the two steps one after the other.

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

## `step.dag`

`step.all` starts every branch at once, so a branch that needs another branch's result has to wait for a second `step.all`. That second `step.all` waits for every branch of the first one, including branches it does not need.

For example, a deploy creates a queue, a CDN and a function that needs the queue's ID. The CDN takes several minutes to become ready. With one `step.all` per level, the function waits for the CDN:

```text [Timeline of the deploy]
step.all per level             step.dag
cdn   ████████████████████     cdn   ████████████████████
queue ██                       queue ██
fn                        ██   fn      ██    <- starts when queue returns
```

`step.dag(key, build, options?)` declares the same three steps as nodes of a graph. Each node starts as soon as the nodes it depends on have returned:

```ts [src/workflows/deploy.ts]
import { workflow } from "@notation/durable";

const MINUTE = 60_000;

export const deploy = workflow<{ app: string }>(async function* (step, event) {
  const { app } = event.params;

  return yield* step.dag("deploy", (node) => {
    const queue = node("queue", () =>
      step.run("queue:create", () => cloud.createQueue(app))
    );
    const cdn = node("cdn", async function* () {
      const id = yield* step.run("cdn:create", () => cloud.createCdn(app));
      yield* step.poll("cdn:ready", { maxAttempts: 30, retryInterval: MINUTE }, () =>
        cloud.isCdnReady(id)
      );
      return id;
    });
    const fn = node("fn", [queue], ([queueId]) =>   // <- runs once queue returns
      step.run("fn:create", () => cloud.createFunction(app, { queueId }))
    );
    return { cdn, fn };                              // <- the shape step.dag returns
  });
});
```

The `cdn` node polls over several deliveries, while `queue` and `fn` both finish in the first delivery. `step.dag` returns `{ cdn, fn }` with each node replaced by the value it returned, typed `{ cdn: string; fn: string }` when the `cloud` calls return strings.

### Nodes

`build` receives a function, `node`, and declares the graph by calling it:

| Call | Declares |
| :--- | :--- |
| `node(id, run)` | A node with no dependencies, which starts at once |
| `node(id, deps, run)` | A node that starts once every node in `deps` has returned |

`node` returns a handle (`DagNode<T>`, where `T` is the node's value). You use handles in these ways:

- **Dependencies** – `deps` is an array of handles. `run` receives the values those nodes returned, in the same order and with their types.
- **Results** – `build` returns a handle, an array of handles, or a plain object whose values are handles. `step.dag` returns the same shape with each handle replaced by its node's value. An empty `[]` or `{}` is allowed and returns at once.
- **Ordering** – A handle exists only after its node is declared, so a node can only depend on nodes declared before it. A cycle cannot be written.

Every declared node runs, including nodes that `build` does not return. In the example, `queue` runs although the result only contains `cdn` and `fn`.

`run` is a function rather than a step generator, because a node's generator needs its dependencies' values. Durable calls `run` when the node starts, and `run` must return a step generator, such as `step.run(...)` or a nested combinator. An `async function*` can be passed as `run` directly, as the `cdn` node does.

`build` runs synchronously when `step.dag` is called. A `build` that returns anything other than a handle, an array of handles or a plain object of handles, such as a promise from an `async` function, throws a `TypeError`. A call to `node` after `build` has returned throws an `Error`. When the graph depends on the result of a step, run that step first and call `step.dag` after it, or call `step.dag` inside a node.

Node IDs must be non-empty and unique within one `build`. The ID does not prefix [step keys]{term}, so the steps inside nodes need keys that are unique across the execution, as in any other branch.

### Failure and concurrency

`step.dag` fails fast in the same way as `step.all`:

- **First failure** – `step.dag` throws the first error a node throws, unchanged, and records the rejection under `key`.
- **Nodes not started** – A node that has not started when another node fails runs no steps, in this delivery or on replay. This includes every dependent of the failed node. A node whose dependencies return after the failure still starts, so Durable calls its `run`, but the node stops before its first step. See [Losing branch abandonment](#losing-branch-abandonment) for the exceptions.
- **Running nodes** – A running node starts no new step, but a `step.run` callback already in flight finishes and its result is recorded. A node can therefore stop between two of its steps.

The `concurrency` option has the same meaning as in `step.all`, so it caps the number of nodes with a live, uncached step in flight. A node that waits for its dependencies does not take a slot. `step.dag` has no `mode` option.

### Rules for replay

`step.dag` records only its outcome under `key`, like `step.all`. On every delivery, Durable calls `build` again and replays each started node through its recorded steps to rebuild the node's value. The rules below follow from that.

**Rule 1: Nodes created in a loop need explicit step keys.** Nodes use the enclosing `step`, so their step keys are not scoped by node. A step without a key gets a key from its call site, and every node that runs the same function shares that call site. Give each step a key that includes the node:

```ts [src/workflows/deploy-all.ts]
import { workflow, type DagNode } from "@notation/durable";

type Resource = { id: string; dependsOn: string[] };

export const deployAll = workflow<{ resources: Resource[] }>(async function* (step, event) {
  yield* step.dag("deploy", (node) => {
    const nodes = new Map<string, DagNode<string>>();
    for (const resource of event.params.resources) {             // <- in dependency order
      const deps = resource.dependsOn.map((id) => nodes.get(id)!);
      nodes.set(
        resource.id,
        node(resource.id, deps, () =>
          step.run(`create:${resource.id}`, () => cloud.create(resource))   // <- key per node
        )
      );
    }
    return [];                                                   // <- every node runs anyway
  });
});
```

The `resources` list must be in dependency order, because `nodes.get` only finds nodes that the loop has already declared.

Every declared node runs whether or not `build` returns it, so this `build` returns none. Return only the nodes whose values the workflow uses. If `build` returns every node, for example with `Object.fromEntries(nodes)`, `step.dag` copies every node's value into its result, and into the workflow's recorded result if the workflow returns it.

**Rule 2: A node's value must come from its steps.** Durable does not record a node's return value. A dependent that starts in a later delivery receives the value that replay rebuilds from the node's recorded steps. A value computed outside a step can differ between deliveries, so two dependents could see two different values without a replay error:

::dont[Don't compute a value outside a step]

```ts [src/workflows/deploy.ts]
// Wrong: deployedAt differs on each delivery that replays the node
const queue = node("queue", async function* () {
  const id = yield* step.run("queue:create", () => cloud.createQueue(app));
  return { id, deployedAt: Date.now() };
});
```

::

::do[Compute the value inside the step]

```ts [src/workflows/deploy.ts]
// Right: the step records the whole value
const queue = node("queue", () =>
  step.run("queue:create", async () => ({
    id: await cloud.createQueue(app),
    deployedAt: Date.now(),
  }))
);
```

::

Code in `run` outside steps also runs again on every delivery that replays the node, as in any other branch.

Dependents of a node receive the same value, so a dependent must not mutate it. Replay can start a set of dependents in the same task where the first run started them in different deliveries, so a mutation that one dependent makes can reach another on one delivery and not on the next.

**Rule 3: `build` must declare the same nodes in the same order on every delivery.** Durable records a failed node by its position in `build`, in the same way that `step.all` records a failed branch by its position in the array. If a later delivery declares the nodes in another order, Durable reads the recorded failure as the failure of a different node. Build the graph from the workflow's params or from recorded step values, and iterate them in a fixed order.

**Rule 4: Nodes whose `run` functions capture the same variable must be chained.** A `run` function can capture variables from the code around it, such as a variable declared in the workflow body or in `build`, a module-level variable, or an object passed in from outside the workflow. `step.dag` only sees what you pass to `node`, which is the ID, the dependency handles and `run`. It cannot tell that two `run` functions capture the same variable, and it does not record the variable. A variable declared in the workflow body or in `build` starts empty again on every delivery, and a module-level variable keeps whatever earlier deliveries in the same process left in it.

In this example, `a` and `b` both capture `reconciled`, and they are not connected by an edge, so they run in parallel. The order in which they reach `reconciled` depends on how long their steps take. Here, `a:create` takes longer than the steps of `b`:

::dont[Don't share a variable between nodes that run in parallel]

::stepper[How a replay can take a different path]

```ts [src/workflows/deploy.ts]
export const deploy = workflow(async function* (step) {
  yield* step.dag("deploy", (node) => {
    const reconciled = new Set<string>();

    const a = node("a", async function* () {
      yield* step.run("a:create", () => cloud.create("a"));
      reconciled.add("a");
    });
    const b = node("b", async function* () {
      yield* step.run("b:plan", () => cloud.plan("b"));
      if (reconciled.has("a")) {
        yield* step.run("b:refresh", () => cloud.refresh("b"));
      }
      yield* step.run("b:create", () => cloud.create("b"));
    });
    return { a, b };
  });

  yield* step.delay("settle", 60_000);
});
```

#### Both start

`a:create`, `b:plan`: `a` and `b` start at the same time. `b:plan` finishes first.

- Delivery: 1
- Saved: `b:plan`
- `reconciled`: empty

#### `b` checks

`if (reconciled.has("a"))`: `b` looks for the change from `a`, but `a:create` is still running. `b` skips the refresh.

- Delivery: 1
- Saved: `b:plan`
- `reconciled`: empty

#### `a` finishes

`reconciled.add`, `b:create`: `b:create` runs. Then `a:create` finishes, too late for `b`.

- Delivery: 1
- Saved: `b:plan` `b:create` `a:create`
- `reconciled`: `a`

#### Wait

`settle`: The workflow waits, so the delivery ends and the variable is lost.

- Delivery: 1
- Saved: `b:plan` `b:create` `a:create` `deploy` `settle`
- `reconciled`: lost

#### Replay

`const reconciled`, `a:create` to `reconciled.add`: The workflow runs again. Saved steps return at once, so `a` adds its change before `b` checks.

- Delivery: 2
- Saved: `b:plan` `b:create` `a:create` `deploy` `settle`
- `reconciled`: `a`

#### `b` refreshes

`if (reconciled.has("a"))` to `b:refresh`: This time `b` finds the change, and `b:refresh` runs. Durable does not raise a replay error.

- Delivery: 2
- Saved: `b:plan` `b:create` `a:create` `deploy` `settle` `b:refresh`
- `reconciled`: `a`

::

::

Give each node that captures the variable an edge to the node declared before it. Each node then starts only after the previous one has returned, so the nodes use the variable one at a time and in the same order on every delivery:

::do[Add an edge, so that `b` waits for `a`]

```ts [src/workflows/deploy.ts]
yield* step.dag("deploy", (node) => {
  const reconciled = new Set<string>();          // <- captured by both nodes

  const a = node("a", async function* () {
    yield* step.run("a:create", () => cloud.create("a"));
    reconciled.add("a");
  });
  const b = node("b", [a], async function* () {  // <- starts after a returns
    yield* step.run("b:plan", () => cloud.plan("b"));
    if (reconciled.has("a")) {                   // <- true on every delivery
      yield* step.run("b:refresh", () => cloud.refresh("b"));
    }
    yield* step.run("b:create", () => cloud.create("b"));
  });
  return { a, b };
});
```

::

`step.dag` cannot detect a missing edge. [Variables shared between branches](#branches-variables-shared-between-branches) describes the same problem for every combinator.

Values that a node receives through its dependencies are safe, because `step.dag` rebuilds them from step records.

**Rule 5: Move the work of large graphs into child workflows.** Each delivery replays every recorded step of every started node, so the cost of a delivery grows with the number of nodes and their steps. A graph of 100 nodes that wakes 20 times replays all of its finished steps on each of those 20 deliveries. Running each node's steps in a child workflow with `step.call` leaves one step per node in the parent, and each child replays only its own steps:

```ts [src/workflows/deploy-all.ts]
node(resource.id, deps, () =>
  step.call<typeof deployResource>(`deploy:${resource.id}`, {
    workflowId: "deploy-resource",
    params: { resource },
  })
)
```

See [Child Workflows](./child-workflows.md) for `step.call`.

## Suspending branches

A branch suspends whenever it reaches a delay, retry backoff, store wait, pending [external effect]{term}, or unresolved child join.

While one branch suspends, sibling branches continue executing within the same delivery. Once every branch has returned, failed, or suspended without deciding the combinator, the workflow suspends with the earliest wake time among the suspended branches.

In `step.dag`, a node whose dependency suspends does not start in that delivery. It starts in the later delivery in which the dependency returns.

If another branch's store update wakes the execution before a branch's `RetryableError` backoff or `step.effect` `retryIn` timer elapses, that retrying branch stays suspended without running early or consuming an attempt.

## Losing branch abandonment

When `step.race` chooses a winner or a fail-fast `step.all` or `step.dag` hits its first failure, every other unfinished branch is abandoned:

- **No new steps** – Abandoned branches do not start any subsequent step, and `step.dag` nodes that have not started run no steps.
- **No `catch` or `finally` execution** – Generator `catch` and `finally` blocks in abandoned branches do not run.
- **Waiter cleanup** – Pending store, join, and effect [waiters]{term} belonging to abandoned branches are deleted when the decision is recorded so late events do not wake the workflow.
- **Replay boundary** – Later deliveries replay abandoned branches only up to the steps they reached before the decision.

A fail-fast `step.all` or `step.dag` can still start a step in these cases:

- **A queued step** – A failed step releases its `concurrency` slot before its branch throws, because the branch can still catch the error. A step that was waiting for that slot can start.
- **After a crash** – If the delivery ends after the failure but before the failure is recorded under `key`, the next delivery replays every branch. Another branch can start a step before the failed branch throws again.

In both cases the combinator throws the failure, and the result of the extra step is recorded but not used.

An in-flight `step.run` callback in a losing branch is not aborted mid-execution. Durable waits for that running step callback to finish and records its outcome before acknowledging the delivery, though the branch generator never resumes past it.

Because running `step.run` callbacks cannot be cancelled mid-flight, `step.race` with `step.delay` does not act as a timeout for a slow `step.run` call:

```ts [src/workflows/race-limitations.ts]
import { workflow } from "@notation/durable";

const SECOND = 1_000;

export const waitWithTimeout = workflow<{ orderId: string }>(async function* (step, event) {
  // Effective timeout: step.call suspends immediately so delay(5 * SECOND) can win.
  const settled = yield* step.race("confirm-or-timeout", [
    step.call("confirm", { workflowId: "confirm-order", params: event.params }),
    step.delay("timeout", 5 * SECOND),
  ]);

  return settled;
});
```

A `step.delay` branch can only outrace suspending operations such as store waits, child joins, or external effects.

## Delay and wait race priority

When a `step.race` pits a store or join wait against a `step.delay`, both conditions can become ready before the next delivery runs – for example, when payment arrives before the deadline, but the delivery runs after the deadline has passed.

Within a single delivery, an unresolved `store.when` or `step.join` evaluates its condition before an elapsed `step.delay` decides the race, provided the wait is the final step in its branch. If payment arrived before the delivery ran, the `store.when` branch wins even if the deadline clock has also passed.

If additional steps follow the wait in that branch, or if the waiting branch uses `step.effect`, the elapsed delay branch can still finish first and win.

Once `step.race` records its decision under `key`, every later delivery returns that recorded winner regardless of timing or clock changes. Keep side effects after `step.race` behind an `index` check rather than inside the competing branches so an in-flight branch step never runs unwanted work when another branch wins.

## Step key uniqueness

Every step key across all branches and the combinator's own key must be unique within an execution. In `step.dag`, this covers the steps of every node; node IDs do not scope keys. Reusing a key across two branches – or between a branch and another step in the workflow – fails the execution.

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

In `step.dag`, the cancellation also decides which nodes start:

- **Node not started** – A node that is still waiting for a dependency when the cancellation is delivered does not start. This is also true when the dependency catches the error and returns, so a dependent never runs new steps in a cancelled execution.
- **Dependencies already returned** – A node whose dependencies returned before the cancellation was delivered starts, even when they returned in the same delivery, for example by replaying their recorded steps. It receives `WorkflowCancelledError` at its first unfinished step, like any other running node.
