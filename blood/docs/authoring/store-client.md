<!-- code: ../packages/durable -->

# Store Client

`durable.Stores` serves a program outside a workflow. `durable.StoreSteps` serves a workflow and ties each operation to a step. The SQLite layers are `durable.Stores.Stored` and `durable.StoreSteps.Stored`.

## Identifying a snapshot

A store has a name and an ID. A snapshot also has an instance ID and a version. Create a fresh instance ID when creating a store, including after a delete. Start at version zero. If two callers create the store together, return the winner's state to both.

Check both the instance and version on a write. A stale snapshot at version zero must never update a replacement store at version zero. If `seen.is_missing` is true, the transaction must still find the store absent before creating it.

```blood [store.blood]
pub enum StoreChange {
    // ...
    Keep
    Replace { state: str }
    Delete
    // ...
    Watch
}
```

| Change | Work in the transaction |
| --- | --- |
| `Keep` | Check the snapshot. A wait can time out only if that snapshot is still current |
| `Replace` | Store the encoded value, increment the version and wake readers of changed paths |
| `Delete` | Remove the instance, wake **all** its waiters and remove their registrations |
| `Watch` | Register the waiting execution and step at the observed version |

Return `false` after a failed comparison and commit none of the proposed work. Durable reads again and may run the user's closure again. Keep external calls out of that closure.

## Recovering a mutation

A worker can disappear after a store update and before the next delivery reads the step history. For a mutation, save the supplied receipt under the store name, store ID, execution ID and step key. The receipt holds the result of the original operation. An update that increments a counter and returns the old value must give that same value on recovery.

- Check the lease and any existing attempt before changing state. Even a read can create a store. Check the lease in `StoreSteps.create(lease, key, first)` before inserting the initial state. A stale lease raises `LeaseLost`.
- Check the lease when registering a waiter so a late request cannot recreate a waiter after forced cancellation.
- Commit the mutation, receipt and wakes together. Local SQLite also commits the [step attempt](./heap-client.md) in that transaction.
- Look for a receipt even if the store no longer exists. A delete has a receipt too. If a TypeScript worker saved one without the step record, finish the step from that receipt.
- On a receipt collision, reload the existing result. Never apply the mutation again.

A `take` receipt includes the selected value and snapshot metadata. Store the supplied text intact.

## Registering a wait

A reader can observe an empty queue just before another process enqueues a job. When the reader registers its wait, compare the snapshot in that same transaction. If the writer got there first, the comparison fails and the reader looks again. If the reader got there first, the writer wakes it.

Blood watches the whole value. TypeScript may leave narrower paths. Call `durable.changed_store_paths(before, after)?` with the two encoded states to obtain the JSON array of changed paths for a remote mutation. A change to a watched value, its ancestor or its descendants can require a wake. Keep the waiter until its step finishes or its branch is abandoned. Deletion wakes and removes waiters together so they can observe a new instance.

An empty path means the whole state. A decimal property such as `"2"` uses the number `2`. A name with a leading zero, like `"02"`, or a decimal above `9007199254740991` stays a string. An older TypeScript worker may have rounded such a large key. If the recorded number is ambiguous, wake the reader when that object changes.

Run `stores` and `StateContest` from [Conformance](./conformance.md) with two connections.
