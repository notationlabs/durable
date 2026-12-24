# Cancellation

Code outside a workflow can cancel an active [execution]{term} with `durable.Executions.cancel`. A graceful cancellation raises `durable.Stopped.Cancelled` at the next unfinished step, so the workflow can clean up before it ends as `.Cancelled`. A forced cancellation ends the execution at once, and runs no workflow code.

This workflow holds seats until the customer pays. If somebody cancels the booking, it gives the seats back:

::code-group

```blood [hold_seats.blood]
@derive(durable.Workflow)
pub fn hold_seats(
    booking_id: str,
    seats: u64,
) needs { Venue, durable.Step, durable.StoreSteps, durable.Children } fails { durable.Stopped } {
    wait_for_payment(booking_id, seats) catch {
        durable.Stopped.Cancelled => {
            Venue.release(booking_id)?
            fail durable.Stopped.Cancelled
        },
        _ => ?,
    }
}

priv fn wait_for_payment(
    booking_id: str,
    seats: u64,
) needs { Venue, durable.Step, durable.StoreSteps, durable.Children } fails { durable.Stopped } {
    Venue.hold(booking_id, seats)?
    let _ = send_payment_reminders.start(booking_id)?

    let booking = durable.Step.store<Booking>(booking_id)
    let _ = booking.when_some { state => state.paid_at }?
}
```

```blood [hold_seats.blood (services)]
@derive(durable.Store, std.Json)
@durable.Store(name: "booking")
pub struct Booking {
    pub paid_at: Option<u64> = .None
}

@derive(durable.Activity)
pub service Venue {
    @durable.Activity(idempotent)
    fn hold(booking_id: str, seats: u64) fails { durable.Stopped }

    /// Gives back the seats of a booking. It does nothing if there are none.
    @durable.Activity(idempotent)
    fn release(booking_id: str) fails { durable.Stopped }
    fn is_recorded() -> bool { false }
}
```

::

`hold_seats` catches the cancellation around everything else, because the cancellation can arrive at any step. The section [Cleanup](#cleanup) explains this.

## Requesting a cancellation

`cancel` records the request, makes the execution ready to run, and returns without waiting for the workflow to stop:

```blood [cancel_booking.blood]
pub fn cancel_booking(booking_id: str) -> str needs { durable.Executions } fails { durable.ExecutionPruned, durable.Infrastructure } {
    let execution = durable.Executions.cancel(booking_id, .{ reason: .Some("abandoned") })? ?? return "no such booking"
    if execution.status.is_terminal() {
        return "ended before"
    }
    "requested"
}
```

| Execution | `cancel` returns |
| :--- | :--- |
| Active | The execution, with a status that isn't terminal |
| [Terminal]{term="terminal status"} | The execution, unchanged |
| Unknown ID | `.None` |

TypeScript also returns `status: "requested"`. In Blood, `status.is_terminal()` says the same.

`execution.cancellation` describes the request:

| Field | Description |
| :--- | :--- |
| `reason` | The text that was passed to `cancel` |
| `source` | The execution where the cancellation began, if it came from a parent |
| `forced` | Whether the cancellation was forced |
| `requested_at` | The time of the request |
| `delivered_at` | The time at which the workflow received it. It is `.None` before that, and after a forced cancellation |

The [HTTP SDK](./http-sdk.md) has the same operation.

## How a workflow receives it

In the next [delivery]{term}, Durable replays the finished steps, and raises `durable.Stopped.Cancelled` at the first step that isn't finished. This can be:

- a new step;
- a wait for a store, a child or the outcome of an effect;
- a retry that isn't due;
- a delay that hasn't ended.

A delivery that is already running isn't interrupted. If it finishes the workflow, the execution ends as `.Completed`, and the request has no effect.

The step that receives the cancellation stops waiting. If it was an effect, the external operation can still happen.

`durable.Step.cancellation()` returns the reason and the source, after the workflow has received the cancellation.

## Cleanup

Steps in the `catch` of `durable.Stopped.Cancelled` are ordinary steps. They can wait and retry, over several deliveries. If a cleanup step waits, the next delivery raises the recorded cancellation again at the same step, and continues with the cleanup.

Follow these rules:

- **Catch the cancellation around the whole work.** A `catch` that handles other failures passes a cancellation on through `_ => ?`. If the cancellation arrives during the cleanup after another failure, that cleanup doesn't finish.
- **Don't rely on the result of the cancelled step.** A worker can die after it held the seats, but before Durable recorded the step. If the cancellation arrives then, the workflow doesn't know whether the seats are held. `Venue.release` therefore takes the ID of the booking, and does nothing if there are no seats to give back.

The compiler can't check these rules, but the [checker](./testing.md) can. It cancels the execution before every step and after every crash. The rule of this test is that a cancelled booking never keeps its seats:

```blood [cancellation_tests.blood]
test "a cancelled booking gives its seats back" {
    provide { durable.Checker, durable.CheckedStores, Customer, Venue.Checked } {
        durable.check(.{}, { => hold_seats.run("42", 2) }, { path, end =>
            if end is .Cancelled && Venue.hold_count(path) > 0 && Venue.release_count(path) == 0 {
                .Some("kept the seats")
            } else {
                .None
            }
        })
    }
}
```

The example on the TypeScript page catches the cancellation only around the wait. If a worker dies between the hold and the wait, and the booking is then cancelled, that workflow keeps the seats.

## Terminal outcomes

What the workflow does with the cancellation decides how the execution ends:

| Workflow | Status |
| :--- | :--- |
| Raises `durable.Stopped.Cancelled` again, or doesn't catch it | `.Cancelled` |
| Catches it and returns | `.Completed` |
| Raises another failure | `.Failed` |

A caller that waits for the result gets `durable.NoResult.Cancelled`, with the reason and the source. A parent that joins the execution gets `durable.JoinError.Cancelled`.

## Child workflow propagation

A cancellation of a parent also cancels all of its children that haven't ended, and their children. They get the same reason, and `source` is the execution where the cancellation began.

A detached child goes on. Here, the customer gets a receipt also if the booking is cancelled:

```blood [reminders.blood]
/// Starts a child that goes on if the booking is cancelled.
@derive(durable.Workflow)
pub fn hold_seats_with_receipt(
    booking_id: str,
) needs { durable.Step, durable.Children } fails { durable.Stopped } {
    let _ = send_receipt.start_detached(booking_id)?
    durable.Step.delay(DAY)?
}
```

These children aren't cancelled with their parent:

- **Detached children**
- **Children that have ended**
- **Children that the cleanup starts**, after the parent has received the cancellation

## In branches

If a workflow is cancelled in a [combinator]{term}, every branch that isn't finished receives `durable.Stopped.Cancelled` at its next step, and can clean up. When all branches have ended, the combinator raises `durable.Stopped.Cancelled`. See [Concurrent Steps](./concurrent-steps.md#cancellation) and [Step Graphs](./step-graphs.md#cancellation).

If the combinator had recorded its decision before the cancellation, it replays as usual. The step after it receives the cancellation.

## Forced cancellation

Use `force: true` if the cleanup doesn't finish, or if the execution has to end at once:

```blood [cancel_booking.blood]
pub fn abort_booking(booking_id: str) -> Option<durable.Execution> needs { durable.Executions } fails { durable.ExecutionPruned, durable.Infrastructure } {
    durable.Executions.cancel(booking_id, .{ reason: .Some("operator-abort"), force: true })?
}
```

A forced cancellation does the following in one transaction:

1. It sets the status to `.Cancelled`.
2. It removes everything that the execution waits for.
3. It takes the lease away, so a delivery that is running can't record anything else.
4. It wakes the executions that wait for this one.

No cleanup runs, and the children that aren't detached are forced to end too.

The checker doesn't try a forced cancellation, because no workflow code runs after it.

## Repeated requests

| Request | Behavior |
| :--- | :--- |
| Graceful after graceful | Changes nothing, and keeps the first reason |
| Forced after graceful | Ends the execution, and keeps the first reason |
| Any request after the end | Changes nothing |
