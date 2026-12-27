<!-- code: ../packages/durable -->

# Heap Client

The step heap is the durable history of an execution. A replacement worker loads it before it calls the workflow. A completed payment step, for example, must give the replacement the saved response even when the worker that made the payment never acknowledged its delivery.

Implement `durable.Heap`. The SQLite layer is `durable.Stored`.

## Reading for replay

`read_steps(execution_id, lease)` returns a `Recorded` with the stored workflow version and the latest attempt of every key. Read both from one snapshot. Include unfinished attempts, which carry information such as the next retry time or a wait deadline.

A delivery supplies `.Some(lease)`. Check that the lease belongs to this execution, the token matches and the worker still holds the lease. Expiry alone leaves the token current until another worker claims the execution. Raise `durable.LeaseLost` after release, acknowledgement, forced cancellation or a new claim.

Check the lease in the snapshot or after fetching the records. A check before reading them leaves a window for a prune to erase the history. For an administrative read outside a delivery, `durable.Heap.inspect(execution_id)?` supplies `.None`.

```blood [contract.blood]
pub struct StepRecord {
    pub key: str
    // ...
    pub kind: Option<str>
    // ...
    pub attempt: u64
    // ...
    pub done: bool
    pub response: str
}
```

The author chooses the key. Preserve it exactly. Attempts start at zero. Older TypeScript records can have no `kind`. Store the response text without decoding the user's result into a database-specific type.

Reject a late read of pruned history. Returning an empty heap would tell the worker to run every step again.

## Writing one attempt

1. Verify the [lease](./execution-client.md) inside the write transaction.
2. Look up the execution ID, step key and attempt number. If that tuple already exists, return the record you found. The runner compares it with the proposed record.
3. Insert the attempt. On the first write, save the workflow version in the same transaction.
4. If the step finished, remove its store, effect and join waiters. Commit before returning the record.

A retry writes another attempt. It never edits an earlier response. A lost reply followed by the same write must return the saved record.

## Writing a decision

`write_decision` also takes `held`, the keys of the waits that the decision abandons. If a race chooses a winner, commit its decision and remove the losing waits together. An unsuccessful write must leave those waits intact.

## Delivering a cancellation

`write_cancellation` writes the affected attempts and the time when the workflow received the cancellation together. Check for an existing, conflicting attempt before inserting any new ones. On a conflict return the standing records for comparison. A failure partway through must leave the cancellation available for redelivery.

Run the `replay`, `cancellation` and `retention` [suites](./conformance.md). Also test reopening the database between an attempt and the acknowledgement of its delivery.
