# Cancellation

Code outside a workflow can cancel an active [execution]{term} with `durable.Executions.cancel`. Graceful cancellation raises `durable.WorkflowCancelled` at the execution's next unfinished step so workflow code can run cleanup before ending as `.Cancelled`. Forced cancellation ends the execution immediately without running workflow code.

::code-group

```blood [hold_seats.blood]
@derive(durable.Workflow)
pub fn hold_seats(
    @durable.Workflow(name: "bookingId") booking_id: str,
    seats: Vec<str>,
) needs { Venue, durable.Step, durable.StoreSteps, durable.Children } fails { durable.ChildError, durable.WorkflowCancelled, durable.Stopped } {
    wait_for_payment(booking_id, seats) catch {
        durable.WorkflowCancelled { reason, source } => {
            durable.Step.run_unit("release-seats") { Venue.release(booking_id) }?
            fail durable.WorkflowCancelled { reason, source }
        },
        _ => ?,
    }
}

priv fn wait_for_payment(
    booking_id: str,
    seats: Vec<str>,
) needs { Venue, durable.Step, durable.StoreSteps, durable.Children } fails { durable.ChildError, durable.WorkflowCancelled, durable.Stopped } {
    durable.Step.run_unit("hold-seats") { Venue.hold(booking_id, seats) }?
    let _ = send_payment_reminders.start("start-reminders", send_payment_reminders.child(booking_id))?

    let booking = durable.Step.store<Booking>(booking_id)
    let _ = booking.when_some("paid") { state => state.paid_at }?
}
```

```blood [hold_seats.blood (types)]
@derive(durable.Store, std.Json)
@durable.Store(name: "booking")
pub struct Booking {
    @std.Json(rename: "paidAt")
    pub paid_at: Option<durable.Date> = .None
}

@derive(durable.Activity)
pub service Venue {
    @durable.Activity(idempotent)
    fn hold(booking_id: str, seats: Vec<str>)

    /// Gives back the seats of a booking. It does nothing if there are none.
    @durable.Activity(idempotent)
    fn release(booking_id: str)
}
```

::

## Requesting cancellation

`durable.Executions.cancel` works with the [Local SDK](./local-sdk.md) and the [HTTP SDK](./http-sdk.md). It records the request, makes the execution due when graceful, and returns without waiting for the workflow to stop:

```blood [cancel_booking.blood]
pub fn cancel_booking(booking_id: str) -> str needs { durable.Executions } fails { durable.ExecutionPruned, durable.Infrastructure } {
    let execution = durable.Executions.cancel(booking_id, .{ reason: .Some("abandoned") })? ?? return "no such booking"
    if execution.status.is_terminal() {
        return "ended before"
    }
    "requested"
}
```

| Execution state | Return value |
| :--- | :--- |
| Active execution | The execution, with a status that is not terminal |
| [Terminal]{term="terminal status"} execution | The execution, unchanged |
| Unknown execution ID | `.None` |
| [Pruned](./retention.md) execution | Raises `durable.ExecutionPruned` |

After a forced cancel with `force: true`, `cancel` returns the execution with the status `.Cancelled`.

An execution carries the recorded `cancellation` once cancellation has been requested:

| Field | Description |
| :--- | :--- |
| `reason` | Optional text passed to `cancel` |
| `source` | Execution ID where a propagated cancellation began |
| `forced` | Whether the cancellation was forced |
| `requested_at` | Time when the cancellation request was recorded |
| `delivered_at` | Time when `durable.WorkflowCancelled` was delivered to workflow code |

`source` appears only on child executions cancelled via propagation. `delivered_at` stays `.None` until workflow code receives the cancellation, and after a forced cancel.

## How graceful cancellation is delivered

On the next [delivery]{term} after a graceful request, Notation Durable replays completed steps from their records and raises `durable.WorkflowCancelled` at the first unfinished step instead of running or suspending it. An unfinished step is any of:

- **New step** – A step with no recorded attempt yet
- **Waiting store step** – A `when` or `take` waiting on a store
- **Waiting child step** – A `join` or `call` waiting for a target execution
- **Pending effect** – An effect waiting to look up its outcome
- **Retrying step** – A `run` or `poll` waiting between retry attempts
- **Active delay** – A delay whose wake time has not passed

A delivery already in progress when `cancel` is called is not interrupted, and running steps finish normally. If that in-flight delivery completes the workflow before suspending, the execution ends `.Completed` and the request has no effect. Otherwise, the next delivery raises `durable.WorkflowCancelled` at the next unfinished step.

When the cancellation is raised at a waiting step, that step stops waiting – for example, `booking.when_some("paid")` removes its store waiter so later store updates do not wake the execution. For an effect, cancelling stops the workflow from waiting but does not cancel the external operation itself.

## Catching and cleanup steps

Workflow code can catch `durable.WorkflowCancelled` to release reservations or compensate earlier work. Steps in the `catch` – such as `release-seats` above – behave like ordinary durable steps: they record results, retry, suspend, and wake across deliveries.

If a cleanup step suspends, such as on a delay or a retry, the next delivery replays the recorded cancellation at the cancelled step, re-enters the `catch`, and resumes from the unfinished cleanup step.

### Writing a cleanup that always runs

**Catch the cancellation around the whole work.** The cancellation can arrive at any step. `hold_seats` therefore has a separate function for the work, and catches the cancellation around it. A `catch` that handles only other failures passes the cancellation on through `_ => ?`, without cleanup.

**Do not rely on the result of the cancelled step.** The worker can die after it held the seats, but before Durable recorded the step. If the cancellation arrives then, the workflow does not know that the seats are held. `Venue.release` therefore takes the booking ID, and does nothing if there are no seats to give back.

The compiler cannot check these rules, but the [checker](./testing.md) can. It cancels the execution before every step and after every crash. The rule of this test is that a cancelled booking never keeps its seats:

```blood [cancellation_tests.blood]
test "a cancelled booking gives its seats back" {
    provide { durable.Checker, durable.CheckedStores, Customer, Venue.Checked, durable.Children.Checked } {
        durable.check(.{}, { => hold_seats.run("42", ["A1", "A2"]) }, { path, end =>
            if end is .Cancelled && Venue.hold_count(path) > 0 && Venue.release_count(path) == 0 {
                .Some("kept the seats")
            } else {
                .None
            }
        })
    }
}
```

## Terminal outcomes

The execution's terminal status depends on what workflow code does with `durable.WorkflowCancelled`:

| Workflow behavior | Terminal status |
| :--- | :--- |
| Raises it again or does not catch it | `.Cancelled` |
| Catches it and returns | `.Completed` |
| Raises another failure | `.Failed` |

Raising `durable.WorkflowCancelled` without a recorded cancellation request fails the execution with status `.Failed`.

External callers observe a cancelled execution differently depending on the method:

- **`durable.wait`** – Returns the execution with the outcome `.Cancelled`, which has the reason and the source
- **`f.result`** – Raises `durable.NoResult.Cancelled` with the reason and the source
- **Child joins and calls** – Raise `durable.ChildError` with the code `.Cancelled`, carrying the reason and source

## Child workflow propagation

Requesting cancellation on a parent execution propagates the request recursively to every non-terminal descendant started by `start` or `call` in one atomic write. Each descendant inherits the parent's first reason, the forced flag, and `source` pointing to the root execution ID.

To allow a child workflow to outlive its parent – such as sending a confirmation receipt after an order is cancelled – start it `as_detached()`:

```blood [reminders.blood]
let _ = send_receipt.start("start-receipt", send_receipt.child(booking_id).as_detached())?
```

These children do not receive propagated cancellation requests:

- **Detached children** – Started with `as_detached()`
- **Terminal children** – Already in a completed, failed, or cancelled state
- **Cleanup children** – Started by the cleanup after cancellation was delivered

If an in-flight delivery starts a non-detached child after `cancel` was requested on the parent (before delivery of the request), that child inherits the parent's pending cancellation request when created.

## Inside combinators

When cancellation arrives while execution is suspended inside a [combinator](./concurrent-steps.md), every unfinished branch receives `durable.WorkflowCancelled` at its own next unfinished step.

Unlike losing branches in a race or siblings after a failure, cancelled branches run their cleanup steps across deliveries, including any that suspend. Once every branch finishes, the enclosing [combinator]{term} raises `durable.WorkflowCancelled` even if a branch caught it and returned a value.

In a step graph, each node is a branch. A node that is still waiting for a dependency when the cancellation is delivered does not start (see [Step Graphs](./step-graphs.md#cancellation)).

A pending cancellation request takes precedence over an unrecorded combinator decision. If one branch of a race returned while another was waiting and cancellation arrives before the race records a winner, all unfinished branches receive the cancellation.

A combinator whose decision was already recorded before cancellation replays normally, and cancellation lands at the next unfinished step after it.

## Forced cancellation

When cleanup steps are stuck or immediate termination is required, pass `force: true`:

```blood [cancel_booking.blood]
pub fn abort_booking(booking_id: str) -> Option<durable.Execution> needs { durable.Executions } fails { durable.ExecutionPruned, durable.Infrastructure } {
    durable.Executions.cancel(booking_id, .{ reason: .Some("operator-abort"), force: true })?
}
```

A forced cancellation performs these actions in one atomic operation:

1. Sets the execution's status and outcome to cancelled
2. Deletes all pending store, effect, and join [waiters]{term} of the execution
3. Fences out any in-flight delivery so it cannot record further steps or outcomes
4. Wakes any parent or peer executions waiting on it via `join` or `call`

No workflow cleanup code runs, and `delivered_at` remains `.None`. Forced cancellation propagates to all non-terminal, non-detached descendants.

An activity that has already started can still finish. For example, the payment provider can accept a charge after the execution becomes `cancelled`. Check the provider’s records before issuing a refund or retrying the charge. Use the same idempotency key for every attempt at the charge.

## Repeated cancel calls

| Request | Behavior |
| :--- | :--- |
| Graceful cancel after graceful cancel | Changes nothing and keeps the first `reason` |
| Forced cancel after graceful cancel | Ends the execution immediately while keeping the first `reason` |
| Any cancel on a terminal execution | Changes nothing and returns the execution |
