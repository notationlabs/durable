<!-- code: ../examples -->

# Child Workflows

A workflow can start another workflow as a step. The child runs as its own execution, with its own ID, step records and lifecycle. It is linked to the execution of the parent.

Here, `place_order` ships an order through the child `ship_order`, and cancels the order if it can't be shipped:

::code-group

```blood [shipping/shipping.blood]
/// Cancels the order if it can't be shipped.
@derive(durable.Workflow)
pub fn place_order(
    order: str,
) -> Option<str> needs { Orders, durable.Step, durable.Children } fails { durable.JoinError, durable.Stopped } {
    try { .Some(ship_order.call(order)?) } catch {
        Lost {} | Refused {} => {
            Orders.cancel(order)?
            .None
        },
        _ => ?,
    }
}
```

```blood [shipping/shipping.blood (types)]
/// Ships an order, and returns its tracking number.
@derive(durable.Workflow, durable.Child)
pub fn ship_order(order: str) -> str needs { Courier, durable.Step } fails { Lost, Refused, durable.Stopped } {
    let label = Courier.buy_label(order)?
    durable.Step.delay(60_000)?
    Courier.collect(label)?
    label
}
```

::

The derive `durable.Child` on `ship_order` writes the functions with which a parent starts it. The parent lists `durable.Children` in `needs`.

## `call`

`ship_order.call(order)` starts the child, waits until it ends, and returns its result. The compiler checks the arguments and the result, because `call` is a function of `ship_order`.

The ID of the child in the [router]{term="workflow router"} is the name of the function with hyphens, here `ship-order`. The worker needs the layer `ship_order.Route`, and the compiler doesn't check this. Without it, the child fails with `UnknownWorkflow`.

Durable identifies the child by the parent and the position of the step. If a [delivery]{term} ends after the child was started but before the step was recorded, the next delivery gets the same child and doesn't start a second one.

`call` is a start and a join, so it has two step records. In TypeScript it has one.

## `start` and `join`

Call `start` and `join` separately if the parent has other work while the child runs:

```blood [shipping/shipping.blood]
/// Sends the receipt while the order is on its way.
@derive(durable.Workflow)
pub fn place_order_with_receipt(
    order: str,
) -> str needs { Orders, durable.Step, durable.Children } fails { Lost, Refused, durable.JoinError, durable.Stopped } {
    audit_order.start_detached(order)?
    let shipment = ship_order.start(order)?
    Orders.send_receipt(order)?
    ship_order.join(shipment)?
}
```

- `start` returns the execution ID of the child, and doesn't wait.
- `join` waits until the execution ends, and returns its result.

A workflow can join any execution of `ship_order`, also one that it didn't start. Several workflows can join the same execution.

## Deadlines

`call_within` and `join_within` wait for a limited time. They return `.None` when it has passed:

```blood [shipping/shipping.blood]
/// Tells the customer about a delay after three days.
@derive(durable.Workflow)
pub fn place_order_with_deadline(
    order: str,
) -> Option<str> needs { Orders, durable.Step, durable.Children } fails { Lost, Refused, durable.JoinError, durable.Stopped } {
    let tracking = ship_order.call_within(3 * DAY, order)?
    if tracking.is_none() {
        Orders.send_delay_notice(order)?
    }
    tracking
}
```

The deadline is a number of milliseconds, counted from the first delivery that waits. TypeScript takes a timestamp instead, which a Blood workflow can't compute because it can't read the clock.

Durable looks at the child before it looks at the clock. A child that has ended therefore returns its result, even if the deadline has also passed.

A deadline doesn't stop the child. If you want to look at the child or cancel it after the deadline, use `start` and then `join_within`, because `call_within` doesn't return the ID.

## Detached children

A child gets the context of its parent, and a link to it. If the parent is cancelled, Durable cancels its children too. `start_detached` starts a child that goes on:

```blood [shipping/shipping.blood]
audit_order.start_detached(order)?
```

There is no `call` for a detached child. Use `start_detached` and `join`. See [Cancellation](./cancellation.md#child-workflow-propagation).

## When a child fails

The failures of the child keep their types. `place_order` handles `Lost` and `Refused`, which are in the `fails` of `ship_order`. In TypeScript, they are the `cause` of a `WorkflowJoinError`.

Every other problem is a `durable.JoinError`:

| Variant | Cause |
| :--- | :--- |
| `.Failed { execution_id, failure }` | The child failed in a way that isn't in its `fails`, such as `DeliveryLimitError` |
| `.Cancelled { execution_id, reason, source }` | The child was cancelled |
| `.NotFound { execution_id }` | There is no execution with this ID |
| `.Itself { execution_id }` | The execution tried to join itself |

Durable doesn't find two executions that wait for each other. They wait until one of them is cancelled, or reaches a deadline.

## Deploy changes

A deploy can change a parent while its step isn't finished:

- **Another child, other arguments or another detached mode** – The delivery [diverges](./replay-stability.md#divergence). The code is `NONDETERMINISTIC_REPLAY` if the start was recorded, and `START_REQUEST_MISMATCH` if the child was started but the step wasn't recorded.
- **A new or removed deadline** – This is safe while the join waits. If the join has already ended at its deadline, removing the deadline diverges.
