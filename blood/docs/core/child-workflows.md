<!-- code: ../examples -->

# Child Workflows

A workflow can start another workflow registered in the same [router]{term="workflow router"} as a step. Each child workflow runs as its own execution with its own execution ID, step records, and lifecycle, linked to the parent execution.

Here, `place_order` ships an order through the child `ship_order`, and cancels the order if it can't be shipped:

::code-group

```blood [shipping/shipping.blood]
/// Cancels the order if it can't be shipped.
@derive(durable.Workflow)
pub fn place_order(
    order: str,
) -> Option<str> needs { Orders, durable.Step, durable.Children } fails { durable.ChildError, durable.WorkflowCancelled, durable.Stopped } {
    try { .Some(ship_order.call("ship", ship_order.child(order))?) } catch {
        Lost {} | Refused {} => {
            durable.Step.run_unit("cancel") { Orders.cancel(order) }?
            .None
        },
        _ => ?,
    }
}
```

```blood [shipping/shipping.blood (child)]
/// Ships an order, and returns its tracking number.
@derive(durable.Workflow, durable.Child)
pub fn ship_order(
    order: str,
) -> str needs { Courier, durable.Step } fails { Lost, Refused, durable.WorkflowCancelled, durable.Stopped } {
    let label = durable.Step.try_run("buy-label", Refused.raise) { try Courier.buy_label(order) }?
    durable.Step.delay("until-pickup", 60_000)?
    durable.Step.try_run_unit("collect", Lost.raise) { try Courier.collect(label) }?
    label
}
```

::

- `@derive(durable.Child)` on `ship_order` writes `ship_order.call`, `start` and `join` for its parents.
- `ship_order.child(order)` makes the request, with the workflow ID and the params of the child.
- The parent lists `durable.Children` in its `needs`.

## `call`

`ship_order.call(key, child)` starts the child workflow, suspends the parent while the child runs, and returns the child's result under the step key.

The compiler checks the params and the result, because both functions belong to `ship_order`. It doesn't check that the worker has the layer `ship_order.Route`. Without this layer, the child fails in its first delivery.

Durable identifies each child start by the parent's execution ID and the step key. If a [delivery]{term} fails after starting the child but before recording the step result, the next delivery repeats the start request and receives the same child execution ID instead of creating a second child.

Once the child finishes, the parent wakes, records the result under the step key, and returns that recorded value on [replay]{term} without starting or joining again.

## `start` and `join`

`call` combines starting a child and waiting for it under one [step key]{term}. When a parent needs to run other work while the child executes, launch multiple children, or wait on an execution started elsewhere, call `start` and `join` separately:

```blood [shipping/shipping.blood]
/// Sends the receipt while the order is on its way.
@derive(durable.Workflow)
pub fn place_order_with_receipt(
    order: str,
) -> str needs { Orders, durable.Step, durable.Children } fails { Lost, Refused, durable.ChildError, durable.WorkflowCancelled, durable.Stopped } {
    let _ = audit_order.start("audit", audit_order.child(order).as_detached())?
    let shipment = ship_order.start("ship", ship_order.child(order))?
    durable.Step.run_unit("send-receipt") { Orders.send_receipt(order) }?
    ship_order.join("shipped", shipment)?
}
```

`ship_order.start(key, child)` records the execution ID of the child and returns it immediately, without waiting for the child to finish.

`ship_order.join(key, execution_id)` suspends until the execution reaches a [terminal status]{term} and returns its result. If the result doesn't fit the type of `ship_order`, the parent [diverges](./replay-stability.md#type-changes).

Any workflow can join any execution ID – including executions started by a trigger or over HTTP – and multiple workflows can join the same target simultaneously.

## Deadlines

`call_by` and `join_by` take a deadline. They return `.None` if the deadline passes before the child ends:

```blood [shipping/shipping.blood]
/// Tells the customer about a delay after three days.
@derive(durable.Workflow)
pub fn place_order_with_deadline(
    order: str,
) -> Option<str> needs { Orders, durable.Step, durable.Children } fails { Lost, Refused, durable.ChildError, durable.WorkflowCancelled, durable.Stopped } {
    let tracking = ship_order.call_by("ship", .After(3 * DAY), ship_order.child(order))?
    if tracking.is_none() {
        durable.Step.run_unit("send-delay-notice") { Orders.send_delay_notice(order) }?
    }
    tracking
}
```

| Deadline | Meaning |
| :--- | :--- |
| `.After(ms)` | Milliseconds from the first delivery that waits |
| `.At(time)` | A time in milliseconds since the epoch, compared against the runtime clock |

The first delivery that waits records the deadline, so later replays reuse the recorded time. Durable checks the child's status before checking the clock, so a child that has ended returns its result even if the deadline has also passed.

A failed or cancelled child still raises its failure when there is a deadline.

A deadline does not stop or cancel the child execution – it continues running in the background. Because `call_by` does not return the child's execution ID, use `start` followed by `join_by` if you need to inspect or cancel the child after the deadline.

## Child lifecycle and detached children

Every child started by a workflow inherits the parent's request context and records a link to the parent execution and step key.

By default, cancelling a parent execution propagates cancellation to every non-detached child execution. Use `as_detached()` so that the child runs independently of parent cancellation:

```blood [shipping/shipping.blood]
let _ = audit_order.start("audit", audit_order.child(order).as_detached())?
```

See [Cancellation](./cancellation.md#child-workflow-propagation) for how parent-to-child cancellation propagates across execution trees.

## Child error propagation

The failures of the child are raised in the parent with their own types. `place_order` catches `Lost` and `Refused`, which are in the `fails` of `ship_order`.

Every other problem is a `durable.ChildError`. It has a `message`, the `execution_id` of the child, and one of these codes:

| Code | In the record | Cause |
| :--- | :--- | :--- |
| `.Failed` | `JOINED_EXECUTION_FAILED` | The child failed with an error that isn't in its `fails`, such as `DeliveryLimitError`. The error is in `cause` |
| `.Cancelled` | `JOINED_EXECUTION_CANCELLED` | The child was cancelled, with optional `reason` and `source` |
| `.NotFound` | `JOIN_TARGET_NOT_FOUND` | No execution exists with the given ID |
| `.Pruned` | `JOIN_TARGET_PRUNED` | The child was [pruned](./retention.md), so its outcome is no longer kept |
| `.JoinedItself` | `JOIN_SELF` | The execution passed its own ID to `join` |
| `.StartMismatch` | `START_REQUEST_MISMATCH` | See [Deploy changes](#deploy-changes) |
| `.InvalidStart` | `INVALID_START_PARAMETERS` | The workflow ID of the request is empty |

Durable does not detect mutual join cycles between two executions. Two executions joining each other remain suspended until cancelled or until a deadline passes.

## Children in another language

`ship_order.call` needs the function `ship_order` in the code of the parent. For a child that only a TypeScript worker runs, use the functions of `durable.Step`:

| Function | Description |
| :--- | :--- |
| `durable.Step.call_child<T>(key, request)?` | Starts a child and returns its result as a `T` |
| `durable.Step.start_child(key, request)?` | Starts a child and returns its execution ID |
| `durable.Step.join<T>(key, execution_id)?` | Waits for an execution and returns its result as a `T` |

The request is a `durable.ChildRequest` with the `workflow_id` and the `params` as text, which `durable.encode_value` makes. Every failure of such a child is a `durable.ChildError` with a `cause`.

## Deploy changes

Once a step has sent a start request for a step key, its request is fixed until the step finishes:

- **Changed start request** – If a new deploy alters the target workflow, params, or detached mode on an unfinished start step, the step raises `durable.ChildError` with the code `.StartMismatch`.
- **Removed deadline** – If a step ended at its deadline, code without the deadline diverges. Choose a new step key when you add or remove a deadline on a join that has finished.
