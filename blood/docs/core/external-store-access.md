<!-- code: ../examples -->

# External Store Access

Code outside workflows, such as an HTTP handler, a webhook or an admin tool, can read and change [stores]{term} through the service `durable.Stores`. Every change wakes the workflows that [wait on the store](./waiting-on-state.md).

This function puts a message in the inbox of a conversation:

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

## Getting a handle

`durable.Stores.store<T>(id)` returns a handle for a type and an ID. The layer `durable.Stores.Stored` implements the service, over the same database as the workflows. The example server approves an expense in this way:

```blood [server/main.blood]
provide { durable_sqlite.File(file, .{}), durable.Clock.System, durable.Stores.Stored } { approval.approve(id)? }
```

| Method | Behavior |
| :--- | :--- |
| `get()?` | Returns the state, the version and the instance |
| `update { mut state => .. }?` | Changes the state, and returns the value of the closure |
| `update_from(snapshot) { mut state => .. }?` | Changes the state only if nobody has changed it since the snapshot |
| `delete_from(snapshot)?` | Deletes the store under the same condition |

Reading or changing a missing store creates it at version `0`, as in a workflow.

These calls aren't steps, and Durable doesn't record them. A workflow therefore can't use `durable.Stores`, and the compiler refuses it. Workflows use `durable.StoreSteps`.

## Making external changes safe to repeat

Durable can't recognise a repeated call from outside. An `update` that raises `durable.Infrastructure` may still have been saved, for example if the connection was lost afterwards.

To make a change safe to repeat, look for it in the closure, as `post_message` does with the message. The closure can run more than once if other writers change the store at the same time, so it must not have other effects.

## Conditional changes

Use `update_from` if your code reads the state, decides something, and must stop if somebody else has changed the store:

```blood [close_if_answered.blood]
/// Returns `false` if there is an unread message, or if somebody else changed the
/// conversation.
pub fn close_if_answered(conversation_id: str) -> bool needs { durable.Stores } fails { durable.Infrastructure } {
    let conversation = durable.Stores.store<stores.Conversation>(conversation_id)
    let snapshot = conversation.get()?

    if !snapshot.state.inbox.is_empty() {
        return false
    }

    conversation.update_from(snapshot) { mut state => state.is_open = false } catch {
        durable.StoreChanged { .. } => return false,
        _ => ?,
    }
    true
}
```

If another change came first, `update_from` raises `durable.StoreChanged`, and the store stays as it is.

## Raising a failure

Outside a workflow, the closure can raise a failure of its own. The store then stays as it was:

```blood [reopen.blood]
pub struct AlreadyOpen {}

pub fn reopen(conversation_id: str) needs { durable.Stores } fails { AlreadyOpen, durable.Infrastructure } {
    durable.Stores.store<stores.Conversation>(conversation_id).update { mut state =>
        if state.is_open {
            fail AlreadyOpen {}
        }
        state.is_open = true
    }?
}
```

## Listing and deleting

| Function | Behavior |
| :--- | :--- |
| `durable.Stores.list<T>()?` | Returns the IDs of all stores of this type, in ascending order |
| `durable.Stores.delete<T>(id)?` | Deletes the store, whatever its state is |

`delete` doesn't create a missing store.
