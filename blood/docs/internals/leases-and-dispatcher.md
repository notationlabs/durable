# Leases and the dispatcher

`packages/durable/dispatcher.blood` schedules work. `execution.blood` defines the state changes. `stored.blood` applies them in SQLite transactions.

## Due work

An admitted execution is due immediately. A claim moves the due time into `claimed_due_at`, records a new token and sets an expiry. A wake arriving during the delivery can then use `due_at` independently. A suspension keeps the earlier of that wake and its timer.

`next_claim_at` is an indexed time. An execution with no due work, a terminal result or an uncleared divergence is excluded. The SQLite query checks for eligible work before opening a write transaction. A claimant rechecks eligibility under the write lock.

## Renewal and redelivery

A renewal compares the ID and token and extends the lease from the current time. Crossing the expiry time makes another claim possible after backoff. It does not invalidate a writer by itself. The old token stops working when a new lease takes its place or the current lease ends.

The dispatcher tracks active leases and renews them periodically. A lost lease removes the matching delivery. A storage error during renewal leaves it available for a later renewal. Acknowledgement, release and all fenced writes can still detect a takeover independently.

Releasing a delivery restores the claimed work. Release and expiry both count towards the redelivery delay, which doubles from one second to five minutes. Only expired deliveries count towards the optional delivery limit. Reaching it fails the execution and wakes joiners.

## Driving the loop

The worker fills available slots, waits for completions and checks for due timers. A remote wake can shorten a poll. Notifications can be missed, so a timer still runs. Manual mode moves admission to `tick` or `drain` while service tasks perform deliveries and renew leases. See [Worker](../reference/worker.md).

Shutdown stops new claims and asks running workflows to hand over between steps. The current call can finish and save its result. For isolation of a blocked or crashing workflow, see [Worker IPC](./worker-ipc.md). Pruning has its own schedule and can cover workflows outside the claim filter.
