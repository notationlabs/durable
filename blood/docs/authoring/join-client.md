<!-- code: ../packages/durable -->

# Join Client

`durable.Children` starts children and lets one execution wait for another. A join can target an execution the caller didn't start. The SQLite layer is `durable.Children.Stored`.

```blood [children.blood]
pub shareable service Children {
    // ...
    fn start(lease: Lease, step_key: str, child: ChildRequest) -> Started fails { LeaseLost, Infrastructure }
    // ...
    fn look(join: JoinRequest) -> JoinTarget fails { Infrastructure }
}
```

## Starting once

Use the parent execution ID and the author's step key as the unique identity of a start. A process may die after admitting the child and before recording its ID in the parent's heap.

1. Verify the parent's lease in the transaction.
2. Look for the start request. If the workflow ID, canonical parameters and detached flag match, return `.Child` with the existing ID. Otherwise return `.Mismatch` with the earlier workflow ID.
3. For a new request, admit a child due now. Copy the parent's context and record the parent ID, step key and detached flag.
4. If the parent has an undelivered cancellation, apply it to the new attached child. Commit the child and the start request together.

Detaching changes cancellation propagation. It does not change how repeated starts find their child.

## Looking at the target

Read the target and register any waiter in one transaction. The target may finish before the caller has acknowledged its suspension.

| State | Result of `look` |
| --- | --- |
| No such ID | `.Missing` |
| Tombstone | `.Pruned` |
| Terminal execution | `.Ended` with its outcome, including failure or cancellation |
| Active execution | Register the target ID, caller ID and step key, then return `.Active` |

Registering the same wait twice must be harmless. When the target ends, wake all its joiners in the transaction that saves its terminal state. This includes force cancellation and failure at the delivery limit. Preserve any wake that arrives during a delivery.

## Cleaning up

A target can finish before the caller has read its outcome. [Retention](../core/retention.md) must respect active joiners. Remove the registration when the [heap](./heap-client.md) records the completed step, a decision abandons the branch, or the caller ends.

Exercise the `children`, `cancellation` and `retention` [suites](./conformance.md) against storage that can be reopened.
