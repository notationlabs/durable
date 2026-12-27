# Store wakes

A wait can suspend without a timer. If an update slips between reading the store and registering a waiter, that execution can sleep forever. `packages/durable/stored_stores.blood` prevents the gap by checking the observed store instance and version inside the registration transaction.

## Two possible orders

Suppose a worker reads an empty queue at version 8. Another process pushes a message.

1. **The push commits first.** The store is at version 9. The watch based on version 8 fails its comparison. The step reads again and finds the message.
2. **The watch commits first.** The push sees the registration. It saves the new state and requests a wake together. A wake received while the worker still holds the lease survives its suspension.

A deadline adds a timer to the wait. A timeout checks the snapshot again before recording its answer. A change of instance invalidates the comparison even when the new instance has the same version.

## Paths

A Blood selector receives an ordinary value and watches the full state. Its stored path list is `[[]]`. TypeScript selectors can record specific field and array paths. SQLite compares the old and new values along those paths. The native remote client sends the paths changed by its replacement, including array indices and changes to the length. A date, map or set is one value for this comparison. A change outside them can leave a TypeScript reader asleep. If a path cannot be interpreted, the reader must check again.

A wake requests another delivery. The workflow evaluates the predicate again. The waiter remains until the step completes or its branch is abandoned. Deleting an instance wakes every reader and removes the old registrations in the same transaction.

## Mutations

An update or a take can win a comparison once. The saved receipt lets a replacement worker recover that result after the state has changed again. A receipt for a delete also outlives the store it removed. See [Store Client](../authoring/store-client.md) for the transaction boundaries and [Remote Runtime](./remote-runtime.md) for the network protocol.
