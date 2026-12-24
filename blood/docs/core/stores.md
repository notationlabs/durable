<!-- code: code -->

# Stores

A store is state that lives outside any single [execution]{term}. It has a type and an ID. Several workflows, and [code outside workflows](./external-store-access.md), can read, change and wait on the same store.

This store has the messages of a conversation:

::code-group

```blood [conversation.blood]
@derive(durable.Store, std.Json)
@durable.Store(name: "conversation")
pub struct Conversation {
    pub is_open: bool = true
    pub inbox: Vec<Message> = []
    pub messages: Vec<Message> = []
}
```

```blood [conversation.blood (types)]
@derive(Eq, std.Json)
pub enum Role {
    User
    Assistant
}

@derive(Eq, std.Json)
pub struct Message {
    pub id: str
    pub role: Role
    pub text: str
}
```

::

## Defining a store

`@derive(durable.Store, std.Json)` on a struct makes it a store:

- **The name** – `@durable.Store(name: "conversation")` names the kind of store. Without it, the name is the path of the type, so renaming the type would start new stores.
- **The type** – The fields say what a valid state is. TypeScript needs a schema for this.
- **The first state** – The defaults of the fields are the state of a store that is used for the first time. Every field needs a default.

If the first state depends on the ID, write the implementation yourself:

```blood [first_state.blood]
impl durable.Store for Profile {
    fn store_name() -> str { "profile" }
    fn initial(id: str) -> Self { Profile { name: "user $id" } }
}
```

## Using a store in a workflow

`durable.Step.store<Conversation>(id)` returns a handle. This workflow adds a message and returns how many there are:

```blood [append_message.blood]
/// Returns how many messages the conversation has after it.
@derive(durable.Workflow)
pub fn append_message(
    conversation_id: str,
    text: str,
) -> u64 needs { durable.Step, durable.StoreSteps } fails { durable.Stopped } {
    let conversation = durable.Step.store<Conversation>(conversation_id)
    let id = durable.Step.event().execution_id

    conversation.update { mut state =>
        state.messages.push(Message { id: id.clone(), role: .User, text: text.clone() })
    }?

    let snapshot = conversation.get()?
    snapshot.state.messages.len()
}
```

The handle isn't a step, so you can create it as often as you like. Its operations are steps, and the workflow lists `durable.StoreSteps` in `needs` for them. `durable.Step.own_store<Conversation>()` returns the store that has the ID of the execution.

The first operation on a missing store creates it at version `0`, in its first state. If two callers do this at the same time, Durable creates it once.

## Reading with `get` and `select`

```blood [append_message.blood]
let snapshot = conversation.get()?
```

A snapshot has these fields:

| Field | Description |
| :--- | :--- |
| `state` | The state |
| `version` | `0` for a new store, and one more after each change |
| `instance` | An ID that is different if the store was deleted and created again |

`select` records only the value that you need, and not the whole state:

```blood [testing/trial_ending.blood]
let plan = account.select { state => state.plan.clone() }?
```

Both are recorded, so a [replay]{term} returns the same answer again. Call them again later in the workflow to see a newer state.

## Changing with `update`

The closure of `update` receives the state, and changes it in place:

```blood [append_message.blood]
conversation.update { mut state =>
    state.messages.push(Message { id: id.clone(), role: .User, text: text.clone() })
}?
```

`update` returns nothing. `update_returning` returns the value of the closure. This ledger counts each entry once, and returns the new total:

::code-group

```blood [ledger.blood]
/// Returns the new total of the item.
@derive(durable.Workflow)
pub fn record_entry(
    entry_id: str,
    item: str,
    pence: i64,
) -> i64 needs { durable.Step, durable.StoreSteps } fails { durable.Stopped } {
    let ledger = durable.Step.store<Ledger>("main")

    ledger.update_returning { mut state =>
        let total = state.totals.lookup(item) ?? 0
        if !state.seen.contains(entry_id) {
            state.seen.push(entry_id.clone())
            total += pence
            state.totals.insert(item.clone(), total)
        }
        total
    }?
}
```

```blood [ledger.blood (types)]
@derive(durable.Store, std.Json)
@durable.Store(name: "ledger")
pub struct Ledger {
    pub totals: Map<str, i64> = Map.new()
    pub seen: Vec<str> = []
}
```

::

If another writer changes the store at the same moment, Durable runs the closure again on the new state. The closure can therefore run more than once, but its change is saved once. The change and the step record are saved in the same transaction, so a crash can't separate them.

The closure of a workflow can't raise a failure. If it finds a problem, it leaves the state alone and returns a value that says so.

## Conditional changes

A workflow can read a snapshot, do some work, and then change the store only if nobody else has changed it. `update_from` does this. Here, the workflow writes a summary, and closes the conversation only if there is no new message:

```blood [close_conversation.blood]
/// Closes the conversation with a summary. Returns `false` if somebody wrote in the
/// meantime.
@derive(durable.Workflow)
pub fn close_conversation(
    conversation_id: str,
) -> bool needs { Assistant, durable.Step, durable.StoreSteps } fails { durable.Stopped } {
    let conversation = durable.Step.store<Conversation>(conversation_id)

    let snapshot = conversation.get()?
    let summary = Assistant.summarize(snapshot.state.messages)?

    conversation.update_from(snapshot) { mut state =>
        state.is_open = false
        state.messages.push(Message { id: "summary", role: .Assistant, text: summary.clone() })
    } catch {
        durable.StoreChanged { .. } => return false,
        _ => ?,
    }
    true
}
```

If the version or the instance is another one, `update_from` raises `durable.StoreChanged`, and the store stays as it is. TypeScript returns `{ updated: false }` instead.

`delete_from(snapshot)` deletes the store under the same condition. The next operation creates a new instance at version `0`.

## Changing the type

A new field with a default can be added at any time. States that are already stored get the default.

If a stored state no longer fits the type, a workflow that uses the store [diverges](./replay-stability.md#divergence) with the code `STORE_SCHEMA_CHANGED`. Code outside a workflow gets `durable.Infrastructure`.

## Compared with TypeScript

| TypeScript | Blood |
| :--- | :--- |
| `defineStore(name, schema, { initial })` | A struct with `@derive(durable.Store, std.Json)` |
| `StoreValidationError`, when the schema refuses a state | The compiler checks the state |
| `update` returns the state and the versions | `update` returns nothing, and `update_returning` returns a value |
| An updater can return a new state | The closure changes the state in place |
| `Date` and `bigint` in a state | `u64` or `i64` |
