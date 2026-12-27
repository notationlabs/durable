<!-- code: ../packages/durable -->

# Execution Client

A trigger puts a workflow on the schedule. A dispatcher claims it and lends it to one delivery at a time. Implement `durable.Executions` for the caller, `durable.Leases` for the dispatcher and `durable.Pruning` for retention. The SQLite implementation is `durable.Stored`.

## Admitting an execution

Use an execution ID as a unique key. Validate the request and encode the parameters and context before attempting the insert. In one transaction, either insert an admitted execution due now or read the existing row. Do this even if all of your callers share a process. Two tasks can trigger the same ID at once.

| Existing ID | Answer |
| --- | --- |
| Trigger without `idempotent` | `ExecutionIdConflict` |
| Idempotent trigger for a tombstone | `ExecutionPruned` |
| Idempotent trigger with a different workflow ID or different canonical parameters | `ExecutionRequestMismatch` |
| Idempotent trigger with the same workflow ID and parameters | The original ID with `existing: true` |

Keep the original context. A repeated trigger never replaces it. An idempotent request without an ID fails with `IdempotentTriggerRequiresId`.

## Claiming work

```blood [executions.blood]
pub struct ClaimRequest {
    pub limit: u64 = 1
    pub lease_ms: u64 = 30_000
    pub filter: ClaimFilter = ClaimFilter {}
    // ...
    pub max_expired_deliveries: Option<u64> = .None
}
```

Scan due executions in order of when they are eligible. Intersect the execution and workflow filters. A missing filter accepts everything and an empty list accepts nothing. Skip unreadable rows and return their IDs in `Claimed.unreadable`. They don't use a delivery slot.

Read and change the lease in the same transaction. Increment its token on each claim. A worker can renew an expired lease until another claimant takes it. Check the execution ID, token and presence of a lease in every transaction that requires one. Report `LeaseLost` if any check fails.

```blood [execution.blood]
pub fn ExecutionState.is_held_by(e: ExecutionState, lease: Lease) -> bool {
    e.lease_expires_at.is_some() && e.execution_id == lease.execution_id && e.lease_token == lease.token
}
```

## Finishing a delivery

Keep the time that caused a claim separate from wakes received while the worker runs. For example, a child may finish between a parent's call to `Children.look` and the parent's suspension. The parent must run again even if it suspended without a timer.

| Operation | What to save |
| --- | --- |
| `renew` | An expiry measured from the current time, with the same token |
| `release` | The earlier of the claimed time and any wake, subject to the redelivery delay |
| Acknowledge suspension | The earlier of the requested timer and any new wake |
| Acknowledge divergence | The diagnostic and pending work. Exclude the execution from claims until `clear_divergence` |
| Acknowledge a terminal result | The outcome, removal of the lease and waits, and wakes for joiners |

A release and an expiry both delay redelivery. Only an expiry counts towards `max_expired_deliveries`. The delay starts at one second and doubles up to five minutes. Use `ExecutionState.next_claim_at` to compute the time to index. See [Leases & Delivery](./delivery-guarantees.md).

## Reading, cancelling and pruning

`poll` distinguishes an unknown ID (`.None`) from a pruned execution (`ExecutionPruned`). `poll_ended` can return early. Keep list cursors stable as new executions arrive and list tombstones separately.

Store the first cancellation reason, propagate it to attached descendants, and wake affected executions. A force cancellation also ends the execution and invalidates the lease. A repeated request must leave a terminal result alone. For cooperative cancellation, [the heap](./heap-client.md) records when the workflow received it.

Keep the execution ID and terminal status after [pruning](../core/retention.md). A restarted caller must never reuse a pruned ID for a new execution. Test two connections, including simultaneous claims, with the [conformance suites](./conformance.md).
