<!-- code: ../examples -->

# Waiting on State

A workflow can wait until a [store]{term} changes. This workflow waits until a manager approves an expense, and then emails the employee:

```blood [expense.blood]
@derive(durable.Workflow)
pub fn expense(
    @durable.Workflow(name: "expenseId") expense_id: str,
    email: str,
) needs { Email, durable.Step, durable.StoreSteps } fails { durable.WorkflowCancelled, durable.Stopped } {
    let approval = durable.Step.store<Approval>(expense_id)

    approval.when("approved") { state => state.approved }? // [!code highlight]

    durable.Step.run_unit("send-email") { Email.send(email, "Expense approved") }?
}
```

No worker runs during the wait. When [your application code](./external-store-access.md) or another workflow sets `approved` to `true`, Durable wakes the workflow. The [Introduction](./introduction.md#stores) shows the `Approval` store and the code that approves the expense.

## Waiting with `when` and `when_some`

`when` runs a closure on the state of the store. This closure is the selector. In the example, the selector is `state => state.approved`.

| Operation | Selector returns | What happens |
| :--- | :--- | :--- |
| `when(key)` | `false` | The [execution]{term} is suspended until the store changes |
| | `true` | The workflow goes on |
| `when_some(key)` | `.None` | The execution is suspended until the store changes |
| | `.Some(value)` | Durable saves the value, and `when_some` returns it |

Neither operation changes the store. If the selector can fail, use `try_when_some`. Durable saves the failure, and a replay raises it again.

In a loop, use a different key each time, such as `"wait:$turn"`.

## Wake triggers

If the selector does not match, the [delivery]{term} ends, and the next change of the store wakes the execution. Durable saves the change and wakes the execution in the same atomic write.

Every change of the store wakes its [waiters]{term}, even if it changes a part of the state that the selector does not read. A TypeScript workflow waits only for changes to the parts that it reads. If many workflows wait on a store that changes often, split it into smaller stores.

If several changes arrive before the workflow runs, they wake it once.

After a wake, the workflow replays and the selector runs on the current state. If it still does not match, the workflow waits again.

## Timed waits

Give `when_by` or `when_some_by` a deadline to stop waiting at a certain time. This workflow waits up to two days for the approval:

```blood [expense.blood]
let approved = approval.when_by("approved", .After(2 * DAY)) { state => state.approved }? // [!code highlight]
if !approved {
    return .Expired
}
```

| Deadline | Meaning |
| :--- | :--- |
| `.After(ms)` | Milliseconds from the first delivery that waits |
| `.At(time)` | A time in milliseconds since the epoch |

If the deadline passes before the selector matches, `when_by` returns `false`, and `when_some_by` returns `.None`.

These rules decide the result:

- **The deadline does not move** – Durable saves the deadline the first time the workflow waits. A replay uses the saved deadline.
- **The selector runs first** – Durable runs the selector before it checks the deadline. If the expense is approved when the workflow wakes, the result is `true`, even after the deadline.
- **The result does not change** – After Durable saves that the deadline has passed, a later approval does not change it.

In tests with their own clock, step delays, retries, and deadlines all use that clock.

## Atomic queues and mailboxes with `take`

When two workflows use `when_some` to wait for the same item, both of them wake and receive it. Use `take` when only one workflow must get each item. Its closure selects the item and changes the store in one atomic write:

::code-group

```blood [claim_job.blood]
let job = queue.take("claim-next") { mut state =>
    for job in mut state.jobs {
        if job.claimed_by.is_none() {
            job.claimed_by = .Some(me.clone())
            return .Some(job.clone())
        }
    }
    .None
}?
```

```blood [claim_job.blood (types)]
@derive(Eq, std.Json)
pub struct Job {
    pub id: str
    @std.Json(rename: "claimedBy")
    pub claimed_by: Option<str> = .None
}

@derive(durable.Store, std.Json)
@durable.Store(name: "queue")
pub struct Queue {
    pub jobs: Vec<Job> = []
}
```

::

1. If the closure returns `.None`, `take` does not change the store, and waits in the same way as `when`.
2. If the closure returns `.Some(item)`, Durable saves the changed state.
3. If two executions select the same item, only one of them gets it. The closure of the other runs again on the new state, and takes another item or waits.

`take` returns the item. After Durable saves the result, a replay returns the same item and does not run the closure again.

If the closure can fail, use `try_take`. The store does not change when it fails.

### Messages in a loop

`take` has no deadline. To stop after a time without messages, wait with `when_by` first, and then take the message. This workflow answers the messages of a conversation, and closes it after 30 minutes without a new one:

::code-group

```blood [answer_messages.blood]
let turn: u64 = 0
loop {
    let has_message = conversation.when_by("wait:$turn", .After(30 * MINUTE)) { state => !state.inbox.is_empty() }?
    if has_message {
        let message = conversation.take("take:$turn") { mut state => next_message(mut state) }?
        durable.Step.run_unit("reply:$turn") { Replies.send(message) }?
    } else {
        // A message can arrive after the wait has ended, so the update looks again.
        let after = conversation.update_and_get("close:$turn") { mut state =>
            if state.inbox.is_empty() { state.status = .Closed }
        }?
        if after.state.status == .Closed { return }
    }
    turn += 1
}
```

```blood [answer_messages.blood (types)]
priv fn next_message(mut state: stores.Conversation) -> Option<stores.Message> {
    let message = state.inbox.remove(0) ?? return .None
    state.messages.push(message.clone())
    .Some(message)
}
```

::

Each key contains `turn`, because every step in a loop needs its own key. If another workflow takes the message first, `take` waits for the next message, without a deadline.

A message can arrive after the deadline, but before the workflow closes the conversation. The update therefore checks the inbox again. Without this check, the message is never answered. The [checker](./testing.md) finds this mistake:

```text [conversation/conversation_tests.blood]
closed with an unread message
  1800000 ms pass
  the customer writes "hello"
```
