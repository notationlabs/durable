<!-- code: ../examples -->

# External Store Access

Code outside workflows – such as HTTP route handlers, webhook receivers, and admin tools – can read and update [stores]{term} through the service `durable.Stores`. A change wakes the workflows that [wait on the affected state](./waiting-on-state.md).

```blood [post_message.blood]
pub fn post_message(
    conversation_id: str,
    message_id: str,
    text: str,
) needs { durable.Stores } fails { durable.Infrastructure } {
    let conversation = durable.Stores.store<stores.Conversation>(conversation_id)

    conversation.update { mut state =>
        let message = stores.Message { id: message_id.clone(), role: .User, text: text.clone() }
        if !state.inbox.contains(message) && !state.messages.contains(message) {
            state.inbox.push(move message)
        }
    }?
}
```

## Accessing a store handle

`durable.Stores.store<T>(id)` returns a handle bound to a store type and ID. The bundle `durable.Client` implements `durable.Stores` over the database of your worker, so store commits and execution wakes share the same atomic write:

```blood [server/main.blood]
provide { durable.sqlite.File(file, .{}), durable.Client } { approval.approve(id)? }
```

Unlike the handles in a workflow, these handles take no step keys and record no steps:

| Method | Behavior |
| :--- | :--- |
| `get()` | Returns the `state`, `version` and `instance` |
| `update { mut state => .. }` | Applies the closure atomically and returns its value |
| `update_from(snapshot) { mut state => .. }` | Applies the closure only if `instance` and `version` match the snapshot |
| `update_and_get { mut state => .. }` | Commits the change and returns the new `state`, `previous_version` and `version` |
| `update_from_and_get(snapshot) { mut state => .. }` | Returns the same fields after checking the snapshot |
| `delete_from(snapshot)` | Deletes the store only if `instance` and `version` match the snapshot |

Reading a missing store creates its initial state at version 0. The first successful update returns version 1. Use `update_and_get` when you need the state from your own write. A separate `get` may already see a later change.

A workflow cannot use `durable.Stores`, because its changes would run again on every replay. The compiler refuses it:

```text [refused/stores_in_workflow.txt]
a workflow can't use `durable.Stores`, because its calls aren't recorded
```

## Making external updates idempotent

Because external writes are not tied to a workflow [step key]{term}, Notation Durable cannot automatically deduplicate repeated external calls. In addition, an `update` that raises `durable.Infrastructure` may still have been saved – a connection drop or process error can occur after the store commit succeeded.

To make external writes safe to retry, check identifiers inside the closure itself, as `post_message` does above with the message. Closures must be deterministic and free of side effects, because concurrent writers may cause the closure to run again on a newer state before committing.

## Refusing a change

The closure can raise a failure of its own. The store then stays as it was:

```blood [reopen.blood]
pub struct AlreadyOpen {}

pub fn reopen(conversation_id: str) needs { durable.Stores } fails { AlreadyOpen, durable.Infrastructure } {
    durable.Stores.store<stores.Conversation>(conversation_id).update { mut state =>
        if state.status == .Open {
            fail AlreadyOpen {}
        }
        state.status = .Open
    }?
}
```

## Conditional updates and deletions

Use `update_from` when external code reads state, makes a decision, and must abort if a concurrent writer modified the store before the write:

```blood [close_if_answered.blood]
/// Returns `false` if there is an unread message, or if somebody else changed the
/// conversation.
pub fn close_if_answered(conversation_id: str) -> bool needs { durable.Stores } fails { durable.Infrastructure } {
    let conversation = durable.Stores.store<stores.Conversation>(conversation_id)
    let snapshot = conversation.get()?

    if !snapshot.state.inbox.is_empty() {
        return false
    }

    conversation.update_from(snapshot) { mut state => state.status = .Closed } catch {
        durable.StoreChanged { .. } => return false,
        _ => ?,
    }
    true
}
```

Both `update_from` and `update_from_and_get` raise `durable.StoreChanged` if the store changed after your read. The error contains the expected and actual instances and versions.

`delete_from(snapshot)` applies the same check for deletions.

## Listing and deleting stores

`durable.Stores` also provides two administrative functions:

| Function | Behavior |
| :--- | :--- |
| `durable.Stores.list<T>()` | Returns all existing store IDs for the type sorted in ascending order |
| `durable.Stores.delete<T>(id)` | Removes the store and its [waiters]{term} unconditionally |

`delete` never creates a store. Calling it on a missing store does nothing. Use `delete_from` instead when deletion depends on the store still matching a prior snapshot.

## Validation outside workflows

The compiler checks that every change produces a valid state. If a stored state does not fit the type, for example after a deploy, the operation raises `durable.Infrastructure` and leaves the store unchanged.
