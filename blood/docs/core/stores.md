# Stores

A store holds state outside any single [execution]{term}, identified by a store name and ID. Multiple workflows and [external application code](./external-store-access.md) can read, update, and wait on the same store concurrently.

::code-group

```blood [conversation.blood]
@derive(durable.Store, std.Json)
@durable.Store(name: "conversation")
pub struct Conversation {
    pub status: Status = Status.Open
    pub inbox: Vec<Message> = []
    pub messages: Vec<Message> = []
}
```

```blood [conversation.blood (types)]
@derive(Eq, std.Json)
@std.Json(rename_all: "lowercase")
pub enum Role {
    User
    Assistant
}

@derive(Eq, std.Json)
@std.Json(rename_all: "lowercase")
pub enum Status {
    Open
    Closed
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

`@derive(durable.Store, std.Json)` makes a struct the type of a store:

- **`name`** – Identifies the store family across workflows and external code. Without a name, Durable uses the path of the type, so a type that is renamed or moved starts again without state
- **The fields** – Define which states are valid
- **The defaults** – Are the starting state when a store ID is accessed for the first time. Every field needs a default

If the starting state depends on the ID, implement the trait yourself:

```blood [first_state.blood]
impl durable.Store for Profile {
    fn store_name() -> str { "profile" }
    fn initial(id: str) -> Self { Profile { name: "user $id" } }
}
```

Store states must consist of [durable values](./step-values.md).

## Obtaining handles and lazy creation

Inside a workflow, call `durable.Step.store<T>(id)` to obtain a handle:

```blood [append_message.blood]
/// Returns how many messages the conversation has after it.
@derive(durable.Workflow)
pub fn append_message(
    @durable.Workflow(name: "conversationId") conversation_id: str,
    text: str,
) -> u64 needs { durable.Step, durable.StoreSteps } fails { durable.WorkflowCancelled, durable.Stopped } {
    let conversation = durable.Step.store<Conversation>(conversation_id)
    let id = durable.Step.event().execution_id

    conversation.update("append") { mut state =>
        state.messages.push(Message { id: id.clone(), role: .User, text: text.clone() })
    }?

    let snapshot = conversation.get("read-after")?
    snapshot.state.messages.len()
}
```

`durable.Step.store` is not a step, so it has no key and records nothing. Call it as often as needed across loops or helper functions. Handles with the same type and ID target the same store. `durable.Step.own_store<T>()` uses the execution ID as the store ID, giving each execution an isolated store.

A workflow that uses a store lists `durable.StoreSteps` in its `needs`.

Neither the type nor the handle creates a store record. Instead, the first read, update, or wait operation on a missing store inserts the starting state at `version` 0 with a fresh `instance` ID.

If two callers operate on a missing store at the same time, Notation Durable records one starting state and applies both operations cleanly.

## Reading with `get` and `select`

Every operation on a handle is a step with its own [step key]{term}:

```blood [read_conversation.blood]
let snapshot = conversation.get("load")?
let message = conversation.select("last-message") { state => (try state.messages.get(state.messages.len() - 1)).ok() }?
```

`get` returns a snapshot with these fields:

| Field | Value |
| :--- | :--- |
| `state` | The current `Conversation` |
| `version` | 0 on creation, and one more after each change |
| `instance` | A unique ID for this store instance |

`select` records only what the closure returns, so prefer it to `get` for a large store.

Because `get` and `select` are recorded steps, [replays]{term} return the originally recorded snapshot or selection without reading the store again. Use a fresh step key to observe newer state later in the workflow.

## Mutating with `update`

`update(key)` runs a closure that changes the state in place, and increments the store version. `update_and_get` also returns the new `state`, with the `previous_version` and the `version`. This ledger counts each entry once:

::code-group

```blood [ledger.blood]
/// Returns the new total of the item.
@derive(durable.Workflow)
pub fn record_entry(
    @durable.Workflow(name: "entryId") entry_id: str,
    item: str,
    cents: i64,
) -> i64 needs { durable.Step, durable.StoreSteps } fails { durable.WorkflowCancelled, durable.Stopped } {
    let ledger = durable.Step.store<Ledger>("main")

    let after = ledger.update_and_get("apply-entry") { mut state =>
        if !state.seen_ids.contains(entry_id) {
            state.seen_ids.push(entry_id.clone())
            state.totals.insert(item.clone(), (state.totals.lookup(item) ?? 0) + cents)
        }
    }?
    after.state.totals.lookup(item) ?? 0
}
```

```blood [ledger.blood (types)]
@derive(durable.Store, std.Json)
@durable.Store(name: "ledger")
pub struct Ledger {
    pub totals: Map<str, i64> = Map.new()
    @std.Json(rename: "seenIds")
    pub seen_ids: Vec<str> = []
}
```

::

Closures must be deterministic and free of side effects. Another writer can change the store at the same time, and Durable then runs the closure again on the new state. The closure may therefore run more than once for a single `update` call.

Once committed, replays return the recorded result without running the closure again – even if a crash occurred between the store commit and recording the step.

### Refusing a change

The closure of `try_update` can fail. The store then stays as it was, and Durable records the failure, as in [`try_run`](./errors-and-retries.md):

```blood [withdraw.blood]
let after = account.try_update("withdraw", Overdrawn.raise) { mut state =>
    if state.cents < cents {
        return .Err(Overdrawn { message: "Only ${state.cents} cents are left" })
    }
    state.cents -= cents
    .Ok(())
}?
```

The other operations that take a closure have such a form too, for example `try_select`, `try_update_from` and `try_take`.

## Conditional updates and deletions

When a workflow reads a snapshot, does other work, and only wants to commit if the store has not changed in the meantime, use `update_from(key, snapshot)` or `delete_from(key, snapshot)`:

```blood [close_conversation.blood]
let snapshot = conversation.get("before-summary")?
let summary = durable.Step.run("summarize") { Assistant.summarize(snapshot.state.messages) }?

let _ = conversation.update_from("close", snapshot) { mut state =>
    state.status = .Closed
    state.messages.push(Message { id: "summary", role: .Assistant, text: summary.clone() })
} catch {
    durable.StoreChanged { .. } => return false,
    _ => ?,
}
```

`update_from` checks both `instance` and `version` against `snapshot`. If they match, it returns a snapshot of the new state. Otherwise it leaves the store as it is and raises `durable.StoreChanged`, which has the fields `expected_instance`, `actual_instance`, `expected_version` and `actual_version`. To try again, read the store with a new key.

`delete_from` deletes the store and its [waiters]{term} under the same condition, and raises the same failure.

Checking `instance` ensures that deleting and recreating a store at version 0 cannot be confused with an earlier instance that happened to have the same version number. After a deletion, the next store operation creates a fresh instance from the starting state.

## Validation and type changes

The compiler checks that every change produces a valid state, so there is no validation error at runtime.

A deploy can change the type of a store. A new field with a default can be added at any time, and stored states get the default. If a stored state no longer fits the type, a workflow that uses the store [diverges](./replay-stability.md#divergence) with the code `STORE_SCHEMA_CHANGED`. Code outside a workflow gets `durable.Infrastructure`.
