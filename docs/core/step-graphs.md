# Step Graphs

`step.dag` runs [branches](./concurrent-steps.md#branches) as a graph, in which each branch starts as soon as the branches it depends on have returned. Like `step.all` and `step.race` on [Concurrent Steps](./concurrent-steps.md), it runs its branches within a single [delivery]{term}.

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

## Nodes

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

## Failure and concurrency

`step.dag` fails fast in the same way as `step.all`:

- **First failure** – `step.dag` throws the first error a node throws, unchanged, and records the rejection under `key`.
- **Nodes not started** – A node that has not started when another node fails runs no steps, in this delivery or on replay. This includes every dependent of the failed node. A node whose dependencies return after the failure still starts, so Durable calls its `run`, but the node stops before its first step. See [Losing branch abandonment](./concurrent-steps.md#losing-branch-abandonment) for the exceptions.
- **Running nodes** – A running node starts no new step, but a `step.run` callback already in flight finishes and its result is recorded. A node can therefore stop between two of its steps.

The `concurrency` option has the same meaning as in [`step.all`](./concurrent-steps.md#stepall-modes-and-concurrency), so it caps the number of nodes with a live, uncached step in flight. A node that waits for its dependencies does not take a slot. `step.dag` has no `mode` option.

## Suspended dependencies

A node whose dependency suspends, for example on a `step.delay` or a store wait, does not start in that delivery. It starts in the later delivery in which the dependency returns. Other branches keep running, as in [Suspending branches](./concurrent-steps.md#suspending-branches).

## Cancellation

When an execution is [cancelled](./cancellation.md), every running node receives `WorkflowCancelledError` at its next unfinished step, as in any other [combinator]{term}. The cancellation also decides which nodes start:

- **Node not started** – A node that is still waiting for a dependency when the cancellation is delivered does not start. This is also true when the dependency catches the error and returns, so a dependent never runs new steps in a cancelled execution.
- **Dependencies already returned** – A node whose dependencies returned before the cancellation was delivered starts, even when they returned in the same delivery, for example by replaying their recorded steps. It receives `WorkflowCancelledError` at its first unfinished step, like any other running node.

## Rules for replay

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

In this example, `reserve` and `ship` both capture `reserved`. There is no edge between them, so they run in parallel:

::dont[Don't share a variable between nodes that run in parallel]

```ts [src/workflows/reserve-and-ship.ts]
yield* step.dag("reserve-and-ship", (node) => {
  let reserved = false;

  const reserve = node("reserve", async function* () {
    yield* step.run("reserve", () => warehouse.reserve(orderId));
    reserved = true;
  });
  const ship = node("ship", async function* () {
    yield* step.run("label", () => courier.createLabel(orderId));
    if (reserved) {                               // <- reserve may still run
      yield* step.run("ship", () => courier.ship(orderId));
    }
  });
  return { reserve, ship };
});
```

::

If `reserve` takes longer than `label`, a replay takes a different path from the first run, and Durable does not raise a replay error:

| | First run | Replay |
| :--- | :--- | :--- |
| When `label` finishes, `reserve` is | still running | already saved |
| `reserved` is | `false` | `true` |
| The `ship` step | is skipped | [runs]{wrong} |

Give each node that captures the variable an edge to the node declared before it. Each node then starts only after the previous one has returned, so the nodes use the variable one at a time and in the same order on every delivery:

::do[Add an edge, so that `ship` waits for `reserve`]

```ts [src/workflows/reserve-and-ship.ts]
yield* step.dag("reserve-and-ship", (node) => {
  let reserved = false;

  const reserve = node("reserve", async function* () {
    yield* step.run("reserve", () => warehouse.reserve(orderId));
    reserved = true;
  });
  const ship = node("ship", [reserve], async function* () {  // <- the edge
    yield* step.run("label", () => courier.createLabel(orderId));
    if (reserved) {                               // <- true on every delivery
      yield* step.run("ship", () => courier.ship(orderId));
    }
  });
  return { reserve, ship };
});
```

::

`step.dag` cannot detect a missing edge. [Variables shared between branches](./concurrent-steps.md#branches-variables-shared-between-branches) explains why the order can change, and shows other ways to share data.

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
