<!-- code: ../examples -->

# Concurrent Steps

A workflow runs its steps one after the other by default. `durable.Step.all3` and `durable.Step.race2` run several closures, called branches, at the same time. A [step graph](./step-graphs.md) runs branches that depend on each other.

This checkout makes three checks at the same time. It then waits for a payment, but for at most 30 minutes:

::code-group

```blood [checkout.blood]
@derive(durable.Workflow)
pub fn checkout(
    order_id: str,
) -> Checkout needs {
    Orders,
    Warehouse,
    Fraud,
    Courier,
    durable.Step,
    durable.Branches,
    durable.StoreSteps,
} fails { durable.AllBranchesFailed, durable.Stopped } {
    let order = Orders.get(order_id)?

    let (in_stock, fraud_score, shipping) = durable.Step.all3(
        { => Warehouse.check_stock(order.items)? },
        { => Fraud.score(order.card)? },
        { => Courier.quote(order.address)? },
    )?

    let payment = durable.Step.store<Payment>(order.id)

    let first = durable.Step.race2(
        { => payment.when_some { state => state.paid_at }? },
        { => durable.Step.delay(30 * MINUTE)? },
    )?

    match first {
        .First(at) => .Paid(at),
        .Second(_) => {
            Warehouse.release(order.id)?
            .Expired { in_stock, fraud_score, shipping }
        },
    }
}
```

```blood [checkout.blood (types)]
const MINUTE: u64 = 60_000

@derive(durable.Store, std.Json)
@durable.Store(name: "payments")
pub struct Payment {
    pub paid_at: Option<u64> = .None
}

@derive(Eq, std.Json)
pub enum Checkout {
    Paid { at: u64 }
    Expired { in_stock: bool, fraud_score: u64, shipping: u64 }
}
```

```blood [services.blood]
@derive(Eq, std.Json, durable.Sample)
pub struct Order {
    pub id: str
    pub items: str
    pub card: str
    pub address: str
}

@derive(durable.Activity)
pub shareable service Orders {
    @durable.Activity(idempotent)
    fn get(order_id: str) -> Order fails { durable.Stopped }
    fn is_recorded() -> bool { false }
}

@derive(durable.Activity)
pub shareable service Warehouse {
    @durable.Activity(idempotent)
    fn check_stock(items: str) -> bool fails { durable.Stopped }

    @durable.Activity(idempotent)
    fn release(order_id: str) fails { durable.Stopped }
    fn is_recorded() -> bool { false }
}

@derive(durable.Activity)
pub shareable service Fraud {
    @durable.Activity(idempotent)
    fn score(card: str) -> u64 fails { durable.Stopped }
    fn is_recorded() -> bool { false }
}

@derive(durable.Activity)
pub shareable service Courier {
    @durable.Activity(idempotent)
    fn quote(address: str) -> u64 fails { durable.Stopped }

    @durable.Activity(idempotent)
    fn cancel(order_id: str) fails { durable.Stopped }
    fn is_recorded() -> bool { false }
}
```

::

## What a workflow with branches needs

A workflow with branches has these requirements, which other workflows don't have:

- It lists `durable.Branches` in `needs`.
- Its services are `shareable`, because the calls of the branches run on several threads.
- The program provides the layers `durable.Branches.Live` and `std.tasks.PoolTasks`.

The compiler refuses a service that isn't `shareable`.

## Branches

A branch is a closure without arguments. It can contain several steps, conditions, and further combinators. Code outside steps in a branch runs again in every delivery. It also runs again after each result, because Durable runs the workflow from the top when a call in another branch returns.

A branch can set a variable that the code after the combinator reads:

```blood [checkout/checkout.blood]
/// Releases the stock again if the courier refuses the order.
@derive(durable.Workflow)
pub fn reserve_and_ship(
    order: str,
) needs { Warehouse, Courier, durable.Step, durable.Branches } fails { durable.Stopped } {
    let reserved = false
    let _ = durable.Step.all2(
        { =>
            Warehouse.reserve(order)?
            reserved = true
        },
        { => Courier.ship(order)? },
    ) catch {
        Refused {} => {
            if reserved {
                Warehouse.release(order)?
            }
            return
        },
        _ => ?,
    }
}
```

### Variables shared between branches

The variable `reserved` is safe here for these reasons:

- Only one branch sets it.
- That branch sets it after a recorded step, so a replay sets it again.
- The other code reads it only after `all2` has ended.

Another branch must not read the variable. Which value it finds would depend on the call that returns first, and Durable doesn't record that. In TypeScript, such a branch compiles, and you notice the mistake when an execution runs. In Blood, `all2` and `race2` with such branches don't compile:

::dont[The second branch reads a variable that the first one can still change]

```blood [refused/shared_variable.blood]
@derive(durable.Workflow)
fn reads_too_early(
    order_id: str,
) needs { Warehouse, Courier, durable.Step, durable.Branches } fails { durable.Stopped } {
    let reserved = false
    let _ = durable.Step.all2(
        { =>
            Warehouse.reserve(order_id)?
            reserved = true
        },
        { =>
            Courier.label(order_id)?
            if reserved {
                Courier.ship(order_id)?
            }
        },
    )?
}
```

```text [refused/shared_variable.txt]
call mutably borrows `reserved` while another argument also uses it
```

::

The compiler doesn't find the same mistake in a step graph, but the [checker](./testing.md) can. See [Step Graphs](./step-graphs.md#rules-for-replay).

To share data between branches, use one of these patterns:

- **Read after the combinator** – Read the variable when `all2` has returned or failed.
- **Return values from branches** – Return the value from the branch, and read it from the result.
- **Order the branches** – Use a [step graph](./step-graphs.md) with an edge between the branches.

## All

The functions differ in how many branches they take:

| Function | Result |
| :--- | :--- |
| `all2`, `all3`, `all4` | A tuple with the value of each branch |
| `all_of(items) { item => .. }` | A `Vec` with a value for each item of a list |

If a branch fails, the combinator raises the first failure, and the other branches start no new steps.

Durable for Blood has no `mode: "settle"`. To get every result, let the branch catch its own failure:

```blood [checkout/checkout.blood]
/// Makes every check, whether or not another one fails.
@derive(durable.Workflow)
pub fn quote_all(
    order: str,
) -> Vec<Option<u64>> needs { Courier, durable.Step, durable.Branches } fails { durable.Stopped } {
    let carriers: Vec<str> = ["dhl", "ups"]
    durable.Step.all_of(carriers) { carrier =>
        try { .Some(Courier.quote(carrier, order)?) } catch {
            Refused {} => .None,
            _ => ?,
        }
    }?
}
```

The last argument limits how many calls are made at the same time. Without it, a delivery makes up to 64 calls:

```blood [checkout/checkout.blood]
/// Notifies every supplier, five at a time.
@derive(durable.Workflow)
pub fn notify_suppliers(
    items: Vec<str>,
) needs { Suppliers, durable.Step, durable.Branches } fails { durable.Stopped } {
    let _ = durable.Step.all_of(items, 5) { item => Suppliers.notify(item)? }?
}
```

## Race

`race2` and `race3` return an enum that says which branch finished first. `race_of` takes a list, and returns the index and the value:

```blood [checkout/checkout.blood]
/// Takes the quote that arrives first.
@derive(durable.Workflow)
pub fn quote_with_fallback(
    order: str,
) -> Option<Quote> needs { Courier, durable.Step, durable.Branches } fails { durable.Stopped } {
    let first = durable.Step.race2(
        { => Courier.quote("dhl", order)? },
        { => Courier.quote("ups", order)? },
    ) catch {
        durable.AllBranchesFailed {} | Refused {} => return .None,
        _ => ?,
    }
    match first {
        .First(price) => .Some(Quote { carrier: "dhl", price }),
        .Second(price) => .Some(Quote { carrier: "ups", price }),
    }
}
```

A branch that fails doesn't end the race. If every branch fails, the race raises `durable.AllBranchesFailed`.

`AllBranchesFailed` doesn't contain the failures of the branches, as `WorkflowRaceError` does in TypeScript. The compiler also asks you to handle `Refused`, although a race never raises the failure of a branch.

### Timeouts

To limit how long a workflow waits, race the wait against `durable.Step.delay`. The checkout does this with a payment.

A delay can win against a wait, such as a store, a child or a retry that isn't due. It can't stop a call that is running. If a layer needs a minute to answer, the race also takes a minute. Set the timeout in the layer that makes the call.

If the layer can't stop the call, make it in a child workflow, and call the child with a [deadline](./child-workflows.md#deadlines).

## When branches wait

While a branch waits, the other branches go on in the same delivery. When every branch has returned, failed or begun to wait, the delivery ends. The execution wakes at the earliest time that a branch waits for.

## Abandoned branches

When a race has a winner, or a branch of `all2` fails, Durable abandons the other branches:

- **No new steps** – An abandoned branch starts no other step.
- **No cleanup** – Its `catch` and `defer` blocks run no steps.
- **No waits** – Durable removes its waits for stores, children and effects, so a late event doesn't wake the workflow.
- **Running calls end normally** – Durable waits for a call that has begun, and records its result.

A variable that an abandoned branch of a race has set isn't set after the race.

## A wait and a delay that are ready together

A payment can arrive before the deadline, while the next delivery runs only after it. Durable looks at the wait before it lets the elapsed delay win, so the payment wins. This is true if the wait is the last step of its branch. An effect is different, because an elapsed delay wins against it.

When the race has recorded its decision, every later delivery gets the same winner. Put actions after the race, and not in the branches, so that a branch that loses doesn't start them.

## Cancellation

When an execution is cancelled, every branch that isn't finished receives `durable.Stopped.Cancelled` at its next step. Each branch can clean up:

```blood [cancel_branches.blood]
@derive(durable.Workflow)
pub fn parallel_fulfilment(
    order_id: str,
) needs { Warehouse, Courier, durable.Step, durable.Branches } fails { durable.Stopped } {
    let _ = durable.Step.all2(
        { =>
            durable.Step.delay(10 * MINUTE) catch {
                durable.Stopped.Cancelled => {
                    Warehouse.release(order_id)?
                    fail durable.Stopped.Cancelled
                },
                _ => ?,
            }
        },
        { =>
            durable.Step.delay(10 * MINUTE) catch {
                durable.Stopped.Cancelled => {
                    Courier.cancel(order_id)?
                    fail durable.Stopped.Cancelled
                },
                _ => ?,
            }
        },
    )?
}
```

When all branches have ended, the combinator raises `durable.Stopped.Cancelled`, even if a branch caught the cancellation and returned. See [Cancellation](./cancellation.md).

## Compared with TypeScript

| TypeScript | Blood |
| :--- | :--- |
| `step.all(key, [..])` for any number of branches | `all2`, `all3`, `all4`, or `all_of` for a list |
| `{ mode: "settle" }` | A branch that catches its failure |
| `winner.index`, `winner.value` | `match` on `.First(value)` and `.Second(value)` |
| `WorkflowRaceError` with `errors` | `durable.AllBranchesFailed` without them |
| Step keys must be unique across branches | Each branch has its own positions, so there is nothing to choose |
| When calls wait for a place under the limit, the oldest goes first | Earlier branches go first |
