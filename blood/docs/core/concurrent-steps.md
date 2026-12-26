<!-- code: ../examples -->

# Concurrent Steps

A workflow runs its steps sequentially by default. `durable.Step.all3` and `durable.Step.race2` run several closures – called branches – concurrently within a single [delivery]{term}. A [step graph](./step-graphs.md) runs branches in which each branch starts once the branches it depends on have returned.

::code-group

```blood [checkout.blood]
@derive(durable.Workflow)
pub fn checkout(
    @durable.Workflow(name: "orderId") order_id: str,
) -> Checkout needs {
    Orders,
    Warehouse,
    Fraud,
    Courier,
    durable.Step,
    durable.Branches,
    durable.StoreSteps,
} fails { durable.AllBranchesFailed, durable.WorkflowCancelled, durable.Stopped } {
    let order = durable.Step.run("load-order") { Orders.get(order_id) }?

    let (in_stock, fraud_score, shipping) = durable.Step.all3(
        "checks",
        { => durable.Step.run("check-stock") { Warehouse.check_stock(order.items) }? },
        { => durable.Step.run("score-fraud") { Fraud.score(order.card) }? },
        { => durable.Step.run("quote-shipping") { Courier.quote(order.address) }? },
    )?

    let payment = durable.Step.store<Payment>(order.id)

    let first = durable.Step.race2(
        "payment-or-timeout",
        { => payment.when_some("paid") { state => state.paid_at }? },
        { => durable.Step.delay("payment-timeout", 30 * MINUTE)? },
    )?

    match first {
        .First(at) => .Paid(at),
        .Second(_) => {
            durable.Step.run_unit("release-stock") { Warehouse.release(order.id) }?
            .Expired { in_stock, fraud_score, shipping }
        },
    }
}
```

```blood [checkout.blood (types)]
@derive(durable.Store, std.Json)
@durable.Store(name: "payments")
pub struct Payment {
    @std.Json(rename: "paidAt")
    pub paid_at: Option<u64> = .None
}

@derive(Eq, std.Json)
pub enum Checkout {
    Paid { at: u64 }
    Expired { in_stock: bool, fraud_score: u64, shipping: u64 }
}
```

```blood [services.blood]
@derive(durable.Activity)
pub shareable service Orders {
    @durable.Activity(idempotent)
    fn get(order_id: str) -> Order
}

@derive(durable.Activity)
pub shareable service Warehouse {
    @durable.Activity(idempotent)
    fn check_stock(items: str) -> bool

    @durable.Activity(idempotent)
    fn release(order_id: str)
}
```

::

A workflow with branches lists `durable.Branches` in its `needs`. Its steps run on several threads, so each service that it uses is a `shareable service`.

## Branches

A branch is a closure that runs steps:

- **Single steps** – Calls such as `durable.Step.run`, `durable.Step.delay`, `store.when`, or `call` on a child workflow.
- **Several steps** – A block that sequences several steps and local control flow.
- **Nested combinators** – Another `all2`, `race2` or `graph`.

Code inside a branch outside steps re-executes on every delivery, just like code outside steps in the workflow body. It also runs again within a delivery, because Durable runs the workflow from the top when a step in another branch finishes.

A branch can update local variables between steps so downstream `catch` blocks make identical decisions on [replay]{term}:

```blood [checkout/checkout.blood]
/// Releases the stock again if the courier refuses the order.
@derive(durable.Workflow)
pub fn reserve_and_ship(
    order: str,
) needs { Warehouse, Courier, durable.Step, durable.Branches } fails { durable.WorkflowCancelled, durable.Stopped } {
    let reserved = false
    try {
        let _ = durable.Step.all2(
            "reserve-and-ship",
            { =>
                durable.Step.run_unit("reserve") { Warehouse.reserve(order) }?
                reserved = true
            },
            { => durable.Step.try_run_unit("ship", Refused.raise) { try Courier.ship(order) }? },
        )?
    } catch {
        Refused {} => {
            if reserved {
                durable.Step.run_unit("release") { Warehouse.release(order) }?
            }
        },
        _ => ?,
    }
}
```

A step can run more than once, so each service uses the order ID to ignore a repeated request.

### Variables shared between branches

The `reserved` example is safe for these reasons:

- Only one branch writes `reserved`.
- The write comes after a recorded step, so replay sets `reserved` again when it replays that step.
- The `catch` block reads `reserved` only after `all2` has finished, so every branch has stopped by then.

The example does not cover every failure. If `ship` fails while `reserve` is still running, `all2` stops that branch after its step, so `reserved` stays false and the stock is not released. With [`settles: true`](#all-modes-and-concurrency), the combinator waits for every branch, so you can check what happened in each of them.

Durable does not record a variable that branches share, and does not control the order in which branches reach it. If a branch reads the variable while another branch that writes it is still running, replay can take a different path from the first delivery. The compiler refuses such a pair of branches in `all2` and `race2`:

::dont[Don't read a variable that another branch can still change]

```blood [refused/shared_variable.blood]
let reserved = false
let _ = durable.Step.all2(
    "reserve-and-ship",
    { =>
        durable.Step.run_unit("reserve") { Warehouse.reserve(order_id) }?
        reserved = true
    },
    { =>
        durable.Step.run_unit("label") { Courier.create_label(order_id) }?
        if reserved { // [!code highlight]
            durable.Step.run_unit("ship") { Courier.ship(order_id) }?
        }
    },
)?
```

```text [refused/shared_variable.txt]
call mutably borrows `reserved` while another argument also uses it
```

::

The compiler does not refuse it in `all_of`, `race_of` or a step graph. The [checker](./testing.md) finds it there, because it tries the orders in which the steps can finish.

To share data between branches safely, use one of these patterns:

- **Read after the combinator** – Read the variable only after the combinator has returned or raised, as the `catch` block does in the `reserved` example.
- **Return values from branches** – Return the value from the branch and read it from the combinator's result, which Durable rebuilds from recorded steps.
- **Order the branches** – If one branch must wait for another branch's result, use a [step graph](./step-graphs.md) with an edge between them, or run the two steps one after the other.

A replay enters the losing branches up to the steps where they stopped. It restores assignments made from earlier results. Use the winner’s return value to decide what to do next. The order in which branches change a shared variable can vary.

## All

Each of these combinators runs every branch concurrently and returns the results in branch order:

| Function | Branches | Result |
| :--- | :--- | :--- |
| `all2`, `all3`, `all4` | Closures, which can return different types | A tuple |
| `all_of(key, items) { item => .. }` | One for each item of a list | A `Vec` |

The combinator records its own outcome under `key` alongside each branch step's individual record. On replay, recorded branch steps return their values without running their blocks again.

### Modes and concurrency

`all2`, `all3`, `all4` and `all_of` take options:

| Option | Behavior |
| :--- | :--- |
| `settles` | With `true`, every branch runs to its end, even if another one fails |
| `at_once` | Limits how many branches can have a live step in flight at once |

By default, a combinator raises the first failure as soon as a branch fails and records the rejection. Other branches start no new steps. A branch that catches its own failure counts as fulfilled.

With `settles: true`, each branch returns its failure as a value:

```blood [checkout/checkout.blood]
/// Asks every courier for a quote, also if another one refuses.
@derive(durable.Workflow)
pub fn quote_all(
    order: str,
) -> Vec<Option<u64>> needs { Courier, durable.Step, durable.Branches } fails { durable.WorkflowCancelled, durable.Stopped } {
    let carriers: Vec<str> = ["dhl", "ups"]
    durable.Step.all_of("quotes", carriers, .{ settles: true }) { carrier =>
        try {
            .Some(durable.Step.try_run("quote-$carrier", Refused.raise) { try Courier.quote(carrier, order) }?)
        } catch {
            Refused {} => .None,
            _ => ?,
        }
    }?
}
```

The limit `at_once` applies to live, unrecorded steps rather than whole branches. A branch releases its slot between steps and while suspended, and steps replayed from prior deliveries do not consume slots:

```blood [checkout/checkout.blood]
/// Notifies every supplier, five at a time.
@derive(durable.Workflow)
pub fn notify_suppliers(
    items: Vec<str>,
) needs { Suppliers, durable.Step, durable.Branches } fails { durable.WorkflowCancelled, durable.Stopped } {
    let _ = durable.Step.all_of("notify", items, .{ at_once: 5 }) { item =>
        durable.Step.run_unit("notify:$item") { Suppliers.notify(item) }?
    }?
}
```

Without `at_once`, a delivery runs at most 64 steps at the same time. The layer `durable.Branches.Limited(limit)` changes this number.

## Race

`race2` and `race3` run every branch concurrently and return the value of the first branch that returns. An enum says which branch it was:

```blood [checkout/checkout.blood]
/// Takes the quote that arrives first.
@derive(durable.Workflow)
pub fn quote_with_fallback(
    order: str,
) -> Option<Quote> needs { Courier, durable.Step, durable.Branches } fails { Refused, durable.WorkflowCancelled, durable.Stopped } {
    try {
        match durable.Step.race2(
            "courier-quote",
            { => durable.Step.try_run("quote-dhl", Refused.raise) { try Courier.quote("dhl", order) }? },
            { => durable.Step.try_run("quote-ups", Refused.raise) { try Courier.quote("ups", order) }? },
        )? {
            .First(price) => .Some(Quote { carrier: "dhl", price }),
            .Second(price) => .Some(Quote { carrier: "ups", price }),
        }
    } catch {
        durable.AllBranchesFailed { .. } => .None,
        _ => ?,
    }
}
```

`race_of(key, items) { item => .. }` runs a branch for each item of a list, and returns a `durable.Winner` with the `index` and the `value`.

A single branch failure does not end the race. The remaining branches keep running until one succeeds. If every branch fails, or if the list is empty, the race raises `durable.AllBranchesFailed` with every branch error in `errors`, in order. The compiler still asks for `Refused` in the `fails` of the workflow, although the race never raises it.

### Timeouts

To limit how long a workflow waits, race the wait against `durable.Step.delay`. The first example on this page does this, and waits up to 30 minutes for a payment.

A delay can win against a step that suspends the workflow, such as a store wait, or a `join` or `call` of a child. It can also win while an effect waits between two attempts. It cannot stop a block that is already running in `durable.Step.run`. If the courier needs a minute to answer, the race also takes a minute, and the quote wins.

Set the timeout in the layer that makes the call, for example on its HTTP request. If you cannot stop the call, run it in a child workflow, and call the child with a [deadline](./child-workflows.md#deadlines). The parent continues after the deadline, and the child keeps running.

## Suspending branches

A branch suspends whenever it reaches a delay, retry backoff, store wait, pending [external effect]{term}, or unresolved child join.

While one branch suspends, sibling branches continue executing within the same delivery. Once every branch has returned, failed, or suspended without deciding the combinator, the workflow suspends with the earliest wake time among the suspended branches.

If another branch's store update wakes the execution before a retry or an effect is due, that branch stays suspended without running early or consuming an attempt.

## Losing branch abandonment

When a race chooses a winner, or an `all` or a graph hits its first failure, every other unfinished branch is abandoned:

- **No new steps** – Abandoned branches do not start any subsequent step.
- **No cleanup steps** – `catch` and `defer` blocks in abandoned branches run no steps.
- **Waiter cleanup** – Pending store, join, and effect [waiters]{term} belonging to abandoned branches are deleted when the decision is recorded so late events do not wake the workflow.
- **Running steps finish** – A block that is already running in an abandoned branch is not stopped. Durable waits for it to finish and records its outcome, though the branch never continues past it.

A child workflow that an abandoned branch has started keeps running.

## Delay and wait race priority

When a race pits a store or join wait against a delay, both conditions can become ready before the next delivery runs – for example, when payment arrives before the deadline, but the delivery runs after the deadline has passed.

Within a single delivery, an unresolved store or join wait evaluates its condition before an elapsed delay decides the race, provided the wait is the final step in its branch. If payment arrived before the delivery ran, the payment wins even if the deadline has also passed.

If additional steps follow the wait in that branch, or if the waiting branch uses an effect, the elapsed delay can still win.

Once the race records its decision under `key`, every later delivery returns that recorded winner regardless of timing or clock changes. Keep side effects after the race, in the `match` on the winner, rather than inside the competing branches, so that a branch never runs unwanted work when another branch wins.

## Step key uniqueness

Every [step key]{term} across all branches and the combinator's own key must be unique within an execution. In a graph, this covers the steps of every node. Reusing a key across two branches – or between a branch and another step in the workflow – fails the execution.

Any step key an abandoned branch actually reached before the combinator decided stays occupied on replay, so steps after the combinator must not reuse those keys.

## Cancellation

When an execution is cancelled while branches are waiting inside a combinator, Durable delivers `durable.WorkflowCancelled` to every unfinished branch at once. Unlike losing branch abandonment, each cancelled branch can run cleanup steps:

```blood [cancel_branches.blood]
@derive(durable.Workflow)
pub fn parallel_fulfilment(
    order_id: str,
) needs { Warehouse, Courier, durable.Step, durable.Branches } fails { durable.WorkflowCancelled, durable.Stopped } {
    let _ = durable.Step.all2(
        "fulfill",
        { =>
            durable.Step.delay("wait-warehouse", 10 * MINUTE) catch {
                durable.WorkflowCancelled { reason, source } => {
                    durable.Step.run_unit("release-warehouse") { Warehouse.release(order_id) }?
                    fail durable.WorkflowCancelled { reason, source }
                },
                _ => ?,
            }
        },
        { =>
            durable.Step.delay("wait-courier", 10 * MINUTE) catch {
                durable.WorkflowCancelled { reason, source } => {
                    durable.Step.run_unit("cancel-courier") { Courier.cancel(order_id) }?
                    fail durable.WorkflowCancelled { reason, source }
                },
                _ => ?,
            }
        },
    )?
}
```

Cleanup steps inside branches – including suspending delays – run to completion across deliveries. Once every branch finishes, the enclosing combinator raises `durable.WorkflowCancelled`, even if a branch caught the cancellation and returned a value instead of raising it again (see [Cancellation](./cancellation.md)).

In a graph, the cancellation also decides which nodes start. See [Step Graphs](./step-graphs.md#cancellation).
