<!-- code: ../examples -->

# Step Graphs

`durable.Step.graph` runs [branches](./concurrent-steps.md#branches) as a graph, in which each branch starts as soon as the branches it depends on have returned. Like the combinators on [Concurrent Steps](./concurrent-steps.md), it runs its branches within a single [delivery]{term}.

`all2` starts every branch at once, so a branch that needs another branch's result has to wait for a second `all2`. That second `all2` waits for every branch of the first one, including branches it does not need.

For example, a deploy creates a queue, a CDN and a function that needs the queue's ID. The CDN takes several minutes to become ready. With one `all2` per level, the function waits for the CDN:

```text [Timeline of the deploy]
all2 per level                 graph
cdn   ████████████████████     cdn   ████████████████████
queue ██                       queue ██
fn                        ██   fn      ██    <- starts when queue returns
```

`durable.Step.graph(key)` declares the same three steps as nodes of a graph. Each node starts as soon as the nodes it depends on have returned:

::code-group

```blood [cloud/cloud.blood]
/// The function needs the queue, and doesn't wait for the CDN.
@derive(durable.Workflow)
pub fn deploy(
    app: str,
) -> Deployed needs { Cloud, durable.Step, durable.Branches } fails { durable.RetryableError, durable.WorkflowCancelled, durable.Stopped } {
    durable.Step.graph("deploy") { g =>
        let queue = g.node("queue") { => durable.Step.run("queue:create") { Cloud.create_queue(app) }? }?
        let cdn = g.node("cdn") { =>
            let id = durable.Step.run("cdn:create") { Cloud.create_cdn(app) }?
            durable.Step.poll("cdn:ready", .{ max_attempts: 30, interval_ms: MINUTE }) { Cloud.is_cdn_ready(id) }?
            id
        }?
        let function = g.after("fn", queue) { queue =>
            durable.Step.run("fn:create") { Cloud.create_function(app, queue) }?
        }?
        Deployed { cdn: g.get(cdn)?, function: g.get(function)? }
    }?
}
```

```blood [cloud/cloud.blood (types)]
@derive(Eq, std.Json)
pub struct Deployed {
    pub cdn: str
    pub function: str
}
```

```blood [cloud/cloud.blood (services)]
@derive(durable.Activity)
pub shareable service Cloud {
    @durable.Activity(idempotent)
    fn create_queue(app: str) -> str

    @durable.Activity(idempotent)
    fn create_cdn(app: str) -> str

    @durable.Activity(idempotent)
    fn is_cdn_ready(cdn: str) -> bool

    @durable.Activity(idempotent)
    fn create_function(app: str, queue: str) -> str
    // ...
}
```

::

The `cdn` node polls over several deliveries, while `queue` and `fn` both finish in the first delivery.

Like every workflow with [branches](./concurrent-steps.md), a workflow with a graph lists `durable.Branches` in its `needs` and uses `shareable` services.

## Nodes

The closure receives `g`, and declares the graph by calling it:

| Call | Declares |
| :--- | :--- |
| `g.node(id) { => .. }?` | A node with no dependencies, which starts at once |
| `g.after(id, a) { a => .. }?` | A node that starts once `a` has returned, and receives its value |
| `g.after2(id, a, b) { a, b => .. }?` | The same for two dependencies. `after3` takes three |
| `g.after_all(id, nodes) { values => .. }?` | The same for a list of nodes whose values have the same type |

Each call returns a handle, a `durable.Node<T>`, where `T` is the node's value. You use handles in these ways:

- **Dependencies** – A handle exists only after its node is declared, so a node can only depend on nodes declared before it. A cycle cannot be written.
- **Results** – `g.get(node)?` reads the value of a node at the end of the closure. Declare every node before the first `g.get`.

Every declared node runs, including nodes whose value you do not read. In the example, `queue` runs although the result only contains `cdn` and `fn`.

When the graph depends on the result of a step, run that step before the graph, or run a graph inside a node.

Node IDs must be non-empty and unique within the graph. The ID does not prefix [step keys]{term}, so the steps inside nodes need keys that are unique across the execution, as in any other branch.

### Graphs from data

`durable.Step.graph_of` runs a graph whose nodes come from a list. Each `durable.Job` has an ID and the IDs that it comes after. The closure runs once for each job:

::code-group

```blood [cloud/cloud.blood]
/// Creates resources in the order of their dependencies. Each one comes after
/// those that it depends on in the list.
@derive(durable.Workflow)
pub fn deploy_all(
    resources: Vec<Resource>,
) needs { Cloud, durable.Step, durable.Branches } fails { durable.WorkflowCancelled, durable.Stopped } {
    let jobs: Vec<durable.Job> = [durable.Job { id: r.id.clone(), after: r.depends_on.clone() } for r in resources]
    let _: Vec<str> = durable.Step.graph_of("deploy", jobs) { job, _inputs =>
        durable.Step.run("create:${job.id}") { Cloud.create(job.id) }?
    }?
}
```

```blood [cloud/cloud.blood (types)]
/// Something to create after the resources that it depends on.
@derive(Eq, std.Json)
pub struct Resource {
    pub id: str
    pub depends_on: Vec<str>
}
```

::

The `resources` list must be in dependency order. `graph_of` returns the values of all nodes in the order of the list, and passes the values of the dependencies to the closure as its second argument.

`graph` runs its closure again when nodes return. It goes past the nodes that have nothing new to do, so a graph can have thousands of nodes. A long chain costs more, because a node runs again through the nodes that it depends on, with their recorded results.

## Failure and concurrency

A graph fails fast in the same way as `all2`:

- **First failure** – The graph raises the first failure a node raises, unchanged, and records the rejection under `key`.
- **Nodes not started** – A node that has not started when another node fails runs no steps, in this delivery or on replay. This includes every dependent of the failed node.
- **Running nodes** – A running node starts no new step, but a block already in flight finishes and its result is recorded. A node can therefore stop between two of its steps.

The option `at_once` has the same meaning as in [`all_of`](./concurrent-steps.md#all-modes-and-concurrency), so it caps the number of nodes with a live, unrecorded step in flight. A node that waits for its dependencies does not take a slot. A graph has no `settles` option.

## Suspended dependencies

A node whose dependency suspends, for example on a delay or a store wait, does not start in that delivery. It starts in the later delivery in which the dependency returns. Other branches keep running, as in [Suspending branches](./concurrent-steps.md#suspending-branches).

## Cancellation

When an execution is [cancelled](./cancellation.md), every running node receives `durable.WorkflowCancelled` at its next unfinished step, as in any other [combinator]{term}. The cancellation also decides which nodes start:

- **Node not started** – A node that is still waiting for a dependency when the cancellation is delivered does not start. This is also true when the dependency catches the cancellation and returns, so a dependent never runs new steps in a cancelled execution.
- **Dependencies already returned** – A node whose dependencies returned before the cancellation was delivered starts, and receives `durable.WorkflowCancelled` at its first unfinished step, like any other running node.

## Rules for replay

A graph records only its outcome under `key`, like `all2`. On every delivery, Durable runs the closure again and replays each started node through its recorded steps to rebuild the node's value. The rules below follow from that.

**Rule 1: Nodes created in a loop need their own step keys.** Step keys are not scoped by node. Give each step a key that includes the node, such as `"create:${job.id}"` in `deploy_all`.

**Rule 2: A node's value must come from its steps.** Durable does not record a node's return value. A dependent that starts in a later delivery receives the value that replay rebuilds from the node's recorded steps. The compiler refuses a workflow that reads the clock or random numbers outside steps, so a value can hardly differ between deliveries.

**Rule 3: Declare the same nodes in the same order on every delivery.** Durable records a failed node by its position in the graph. Build the graph from the workflow's params or from recorded step values, and iterate them in a fixed order.

**Rule 4: Nodes whose closures use the same variable must be chained.** The graph cannot tell that two closures use the same variable, and it does not record the variable.

In this example, `reserve` and `ship` both use `reserved`. There is no edge between them, so they run in parallel:

::dont[Don't share a variable between nodes that run in parallel]

```blood [step_graphs_tests.blood]
durable.Step.graph("reserve-and-ship") { g =>
    let reserved = false

    let _ = g.node("reserve") { =>
        durable.Step.run_unit("reserve") { Warehouse.reserve(order_id) }?
        reserved = true
    }?
    let _ = g.node("ship") { =>
        durable.Step.run_unit("label") { Courier.create_label(order_id) }?
        if reserved { // [!code highlight]
            durable.Step.run_unit("ship") { Courier.ship(order_id) }?
        }
    }?
}?
```

::

If `reserve` takes longer than `label`, a replay takes a different path from the first run:

| | First run | Replay |
| :--- | :--- | :--- |
| When `label` finishes, `reserve` is | still running | already saved |
| `reserved` is | `false` | `true` |
| The `ship` step | is skipped | [runs]{wrong} |

Give each node that uses the variable an edge to the node declared before it. Each node then starts only after the previous one has returned, so the nodes use the variable one at a time and in the same order on every delivery:

::do[Add an edge, so that `ship` waits for `reserve`]

```blood [reserve_and_ship.blood]
durable.Step.graph("reserve-and-ship") { g =>
    let reserved = false

    let reserve = g.node("reserve") { =>
        durable.Step.run_unit("reserve") { Warehouse.reserve(order_id) }?
        reserved = true
    }?
    let _ = g.after("ship", reserve) { _ => // [!code highlight]
        durable.Step.run_unit("label") { Courier.create_label(order_id) }?
        if reserved {
            durable.Step.run_unit("ship") { Courier.ship(order_id) }?
        }
    }?
}?
```

::

The compiler accepts both graphs. The [checker](./testing.md) finds the missing edge, because it tries the orders in which the steps can finish:

```text [step_graphs_tests.blood]
the workflow took another path when it was replayed: Step "ship" would run, but another run of the workflow did not reach it
  Warehouse.reserve "42" -> ok
  Courier.create_label "42" -> ok
```

Values that a node receives through its dependencies are safe, because the graph rebuilds them from step records.

**Rule 5: Move the work of large graphs into child workflows.** Each delivery replays every recorded step of every started node, so the cost of a delivery grows with the number of nodes and their steps. Running each node's steps in a child workflow leaves one step per node in the parent, and each child replays only its own steps:

```blood [deploy_all.blood]
/// Deploys two resources at the same time, and then a third one.
@derive(durable.Workflow)
pub fn deploy_all() needs { durable.Step, durable.Branches, durable.Children } fails { durable.ChildError, durable.WorkflowCancelled, durable.Stopped } {
    durable.Step.graph("deploy") { g =>
        let network = g.node("network") { => deploy_resource.call("deploy:network", deploy_resource.child("network"))? }?
        let bucket = g.node("bucket") { => deploy_resource.call("deploy:bucket", deploy_resource.child("bucket"))? }?
        let _ = g.after2("server", network, bucket) { _, _ =>
            deploy_resource.call("deploy:server", deploy_resource.child("server"))?
        }?
    }?
}
```

See [Child Workflows](./child-workflows.md) for `call`.
