<!-- code: ../examples -->

# Step Graphs

`durable.Step.graph` runs [branches](./concurrent-steps.md#branches) as a graph. Each branch, called a node, starts as soon as the nodes that it depends on have returned.

With `all2`, all branches start at the same time, so a branch that needs the result of another one has to wait for a second `all2`. The second `all2` waits for every branch of the first one, including those that it doesn't need.

For example, a deploy creates a queue, a CDN, and a function that needs the ID of the queue. The CDN takes several minutes to become ready:

```text [Timeline of the deploy]
all2 per level                 graph
cdn   ████████████████████     cdn   ████████████████████
queue ██                       queue ██
fn                        ██   fn      ██    <- starts when queue returns
```

The graph has these three nodes:

::code-group

```blood [cloud/cloud.blood]
@derive(Eq, std.Json)
pub struct Deployed {
    pub cdn: str
    pub function: str
}

/// The function needs the queue, and doesn't wait for the CDN.
@derive(durable.Workflow)
pub fn deploy(
    app: str,
) -> Deployed needs { Cloud, durable.Step, durable.Branches } fails { Building, durable.Stopped } {
    durable.Step.graph() { g =>
        let queue = g.node { => Cloud.create_queue(app)? }?
        let cdn = g.node { =>
            let id = Cloud.create_cdn(app)?
            Cloud.cdn_ready(id)?
            id
        }?
        let function = g.after(queue) { id => Cloud.create_function(app, id)? }?
        Deployed { cdn: cdn.get()?, function: function.get()? }
    }?
}
```

```blood [cloud/cloud.blood (services)]
/// The CDN isn't ready yet.
@derive(std.Json, durable.Sample)
pub struct Building {}

@derive(durable.Activity)
pub shareable service Cloud {
    @durable.Activity(idempotent)
    fn create_queue(app: str) -> str fails { durable.Stopped }

    @durable.Activity(idempotent)
    fn create_cdn(app: str) -> str fails { durable.Stopped }

    @durable.Activity(idempotent, retry: "Building", attempts: 30, interval: 60000)
    fn cdn_ready(cdn: str) fails { Building, durable.Stopped }

    @durable.Activity(idempotent)
    fn create_function(app: str, queue: str) -> str fails { durable.Stopped }

    @durable.Activity(idempotent)
    fn create(resource: str) -> str fails { durable.Stopped }
    fn is_recorded() -> bool { false }
}
```

::

The node `cdn` polls over several deliveries, while `queue` and `function` finish in the first one.

A workflow with a graph needs `durable.Branches` and `shareable` services, like every [workflow with branches](./concurrent-steps.md#what-a-workflow-with-branches-needs).

## Nodes

The closure receives `g`, and adds nodes to it:

| Call | Adds |
| :--- | :--- |
| `g.node { => .. }?` | A node without dependencies, which starts at once |
| `g.after(a) { x => .. }?` | A node that starts after `a`, and receives its value |
| `g.after2(a, b) { x, y => .. }?` | A node that starts after both, and receives both values |
| `g.after_all(nodes) { values => .. }?` | A node that starts after every node of a list |

Each call returns a `durable.Node<T>`. Use it as a dependency of a later node, or read its value at the end with `node.get()?`:

```blood [cloud/cloud.blood]
Deployed { cdn: cdn.get()?, function: function.get()? }
```

Read values only after you have added every node, because a node that you add later has to wait for `get`. If you call `get` in the closure of another node, only that node waits. Every node runs, also if you don't read its value. A node can only depend on a node that was added before it, so a graph can't have a cycle.

To build a graph from a list, keep the nodes in a map:

```blood [cloud/cloud.blood]
/// Creates resources in the order of their dependencies. Each one comes after
/// those that it depends on in the list.
@derive(durable.Workflow)
pub fn deploy_all(
    resources: Vec<Resource>,
) needs { Cloud, durable.Step, durable.Branches } fails { durable.Stopped } {
    durable.Step.graph() { g =>
        let nodes: Map<str, durable.Node<str>> = Map.new()
        for r in resources {
            let deps: Vec<durable.Node<str>> = []
            for id in r.depends_on {
                if nodes.lookup(id) is .Some(node) {
                    deps.push(node.clone())
                }
            }
            let node = g.after_all(deps) { _ids => Cloud.create(r.id)? }?
            nodes.insert(r.id.clone(), move node)
        }
    }?
}
```

If the graph depends on the result of a step, call that step before the graph.

## Failure and concurrency

A graph fails in the same way as `all2`:

- **First failure** – The graph raises the first failure that a node raises.
- **Nodes that haven't started** – They run no steps, in this delivery or in a replay.
- **Running nodes** – They start no new step. Durable waits for a call that has begun, and records its result.

`durable.Step.graph(5) { g => .. }` makes at most five calls at the same time. A node that waits for its dependencies doesn't count.

## Dependencies that wait

If a dependency waits, for example for a delay or a store, its dependents start in the later delivery in which it returns. The other nodes go on.

## Cancellation

When an execution is [cancelled](./cancellation.md), every running node receives `durable.Stopped.Cancelled` at its next step.

A node that still waits for a dependency doesn't start. This is also true if the dependency catches the cancellation and returns.

## Rules for replay

Durable records the steps in a node, and not the value of the node. In every delivery, it runs the closure of the graph again and replays the steps of each node.

**Rule 1: Take the value of a node from its steps.** The workflow can't read the clock or a random number, so the usual mistake in TypeScript doesn't compile in Blood.

**Rule 2: Add the same nodes in the same order in every delivery.** Build the graph from the arguments of the workflow or from step results.

**Rule 3: Connect nodes that use the same variable.** If two nodes without an edge use a variable, the call that returns first decides what the second node reads. Here, the second node postpones the order if `reserve` hasn't returned yet:

::dont[Don't share a variable between nodes that run at the same time]

```blood [step_graphs_tests.blood]
@derive(durable.Workflow)
priv fn without_an_edge(
    order_id: str,
) needs { Warehouse, Courier, durable.Step, durable.Branches } fails { durable.Stopped } {
    durable.Step.graph() { g =>
        let reserved = false

        let _ = g.node { =>
            Warehouse.reserve(order_id)?
            reserved = true
        }?
        let _ = g.node { =>
            Courier.label(order_id)?
            if reserved {
                Courier.ship(order_id)?
            } else {
                Courier.postpone(order_id)?
            }
        }?
    }?
}
```

::

With an edge, the second node starts after the first one has returned:

::do[Add an edge, so that the second node waits for the first one]

```blood [reserve_and_ship.blood]
@derive(durable.Workflow)
pub fn reserve_and_ship(
    order_id: str,
) needs { Warehouse, Courier, durable.Step, durable.Branches } fails { durable.Stopped } {
    durable.Step.graph() { g =>
        let reserved = false

        let reserve = g.node { =>
            Warehouse.reserve(order_id)?
            reserved = true
        }?
        let _ = g.after(reserve) { _ =>
            Courier.label(order_id)?
            if reserved {
                Courier.ship(order_id)?
            } else {
                Courier.postpone(order_id)?
            }
        }?
    }?
}
```

::

When `reserve` returns later, Durable runs the workflow again from the top. `reserved` is then `true`, so the second node calls `ship` at the position where `postpone` is recorded. The delivery [diverges](./replay-stability.md#divergence), and Durable parks the execution. TypeScript parks it too, because replay doesn't reach the recorded `postpone`.

The compiler accepts both graphs. The [checker](./testing.md) finds the missing edge, because it tries each order in which the calls can return. It doesn't need a rule for this:

```blood [step_graphs_tests.blood]
test "the checker finds a missing edge" {
    let report = provide { durable.Checker, Warehouse.Checked, Courier.Checked } {
        durable.explore(.{ cancels: false }, { => without_an_edge.run("42") }, { _path, _end => .None })
    }
    assert report.text() == """
        the workflow took another path when it was replayed
          Courier.label "42" -> ok
          Courier.postpone "42" -> ok
          Warehouse.reserve "42" -> ok
        """
}
```

**Rule 4: Move the work of a large graph into child workflows.** Each delivery replays every recorded step of every node, so its cost grows with the graph. With a [child workflow](./child-workflows.md) for each node, the parent has only the steps that start the child and wait for it:

```blood [deploy_all.blood]
@derive(durable.Workflow, durable.Child)
pub fn deploy_resource(resource: str) needs { Cloud } fails { durable.Stopped } {
    Cloud.create(resource)?
}

/// Deploys two resources at the same time, and then a third one.
@derive(durable.Workflow)
pub fn deploy_all() needs { durable.Step, durable.Branches, durable.Children } fails { durable.JoinError, durable.Stopped } {
    durable.Step.graph() { g =>
        let network = g.node { => deploy_resource.call("network")? }?
        let bucket = g.node { => deploy_resource.call("bucket")? }?
        let _ = g.after2(network, bucket) { _, _ => deploy_resource.call("server")? }?
    }?
}
```

## Compared with TypeScript

| TypeScript | Blood |
| :--- | :--- |
| `node(id, deps, run)` | `g.after(dep) { value => .. }?`. Nodes have positions and no IDs |
| `build` returns the nodes whose values it needs | `node.get()?` reads a value |
| Steps in a loop need a key with the node in it | Each node has its own positions |
| A dependent can change the value of another dependent | Each dependent gets its own value |
