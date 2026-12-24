<!-- code: code -->
<!-- code: ../examples -->

# Waiting on State

A workflow can wait until a [store]{term} changes. This workflow waits until a manager approves an expense, and then emails the employee:

```blood [expense.blood]
@derive(durable.Workflow)
pub fn expense(
    expense_id: str,
    email: str,
) needs { Email, durable.Step, durable.StoreSteps } fails { durable.Stopped } {
    let approval = durable.Step.store<Approval>(expense_id)

    approval.when { state => state.approved }?

    Email.send(email, "Expense approved")?
}
```

The workflow uses no task during the wait. When [your application code](./external-store-access.md) or another workflow sets `approved` to `true`, Durable wakes it. The [Introduction](./introduction.md#stores) shows the `Approval` store and the code that approves the expense.

## Waiting for a condition or a value

There are two operations, because a condition and a value have different types in Blood:

| Operation | The closure returns | Result |
| :--- | :--- | :--- |
| `when { state => .. }?` | `bool` | Nothing. The workflow goes on when the closure returns `true` |
| `when_some { state => .. }?` | `Option<T>` | The value, when the closure returns `.Some(value)` |

For example, this wait returns the time of a payment:

```blood [cancellation/hold_seats.blood]
let _ = booking.when_some { state => state.paid_at }?
```

Neither of them changes the store. Durable records the value, so a replay returns the same one.

## When a waiting workflow wakes

Every change of the store wakes the workflow. Durable saves the change and wakes the execution in the same transaction. The workflow then runs the closure on the current state, and waits again if it doesn't match.

TypeScript records which parts of the state the selector reads, and only wakes the workflow for a change to those parts. Blood can't do this. A store that changes often therefore makes a waiting workflow run often. Use a small store for each thing that a workflow waits for.

If several changes arrive before the workflow runs, they wake it once.

## Waiting with a deadline

`when_by` and `when_some_by` stop waiting at a certain time. This workflow waits for two days at most:

```blood [expense.blood]
@derive(durable.Workflow)
pub fn expense_within_two_days(
    expense_id: str,
    email: str,
) -> Decision needs { Email, durable.Step, durable.StoreSteps } fails { durable.Stopped } {
    let approval = durable.Step.store<Approval>(expense_id)

    let approved = approval.when_by(.After(2 * DAY)) { state => state.approved }?
    if !approved {
        return .Expired
    }

    Email.send(email, "Expense approved")?
    .Approved
}
```

| Deadline | Meaning |
| :--- | :--- |
| `.After(ms)` | A number of milliseconds after the first delivery that waits |
| `.At(time)` | A time in milliseconds since the epoch, for example from the arguments of the workflow |

`when_by` returns `false` when the deadline has passed, and `when_some_by` returns `.None`.

- **The deadline doesn't move.** Durable saves it the first time that the workflow waits.
- **Durable looks at the state first.** If the expense is approved when the workflow wakes, the result is `true`, even after the deadline.
- **The result doesn't change.** After Durable has saved the timeout, a later approval doesn't change it.

## Queues and mailboxes with `take`

If two workflows use `when_some` to wait for the same item, both of them get it. Use `take` if only one workflow must get each item. It selects the item and changes the store in the same transaction:

```blood [claim_job.blood]
@derive(Eq, std.Json)
pub struct Job {
    pub id: str
    pub claimed_by: Option<str> = .None
}

@derive(durable.Store, std.Json)
@durable.Store(name: "queue")
pub struct Queue {
    pub jobs: Vec<Job> = []
}

/// Returns the ID of a job that no other execution has.
@derive(durable.Workflow)
pub fn claim_job(queue_id: str) -> str needs { durable.Step, durable.StoreSteps } fails { durable.Stopped } {
    let queue = durable.Step.store<Queue>(queue_id)
    let me = durable.Step.event().execution_id

    let job = queue.take { mut state =>
        for job in mut state.jobs {
            if job.claimed_by.is_none() {
                job.claimed_by = .Some(me.clone())
                return .Some(job.clone())
            }
        }
        .None
    }?
    job.id
}
```

- If the closure returns `.None`, `take` waits, and the store doesn't change.
- If the closure returns an item, Durable saves the changed state and records the item.
- If two executions select the same item, one of them gets it. Durable runs the closure of the other one again on the new state.

In TypeScript, `take` has a function that selects and another one that claims. The Blood closure does both, because it can change the state and return the item.

### Messages in a loop

`take` has no deadline. To stop after a time without messages, wait with `when_by` first, and then take the message. This workflow answers the messages of a conversation, and closes it after 30 minutes without a new one:

```blood [conversation/conversation.blood]
/// Answers the messages of a conversation, and closes it after 30 minutes without a
/// new one. Returns how many it answered.
@derive(durable.Workflow)
pub fn answer_messages(
    id: str,
) -> u64 needs { Replies, durable.Step, durable.StoreSteps } fails { durable.Stopped } {
    let conversation = durable.Step.store<Conversation>(id)
    let answered: u64 = 0
    loop {
        let has_message = conversation.when_by(.After(30 * MINUTE)) { c => !c.inbox.is_empty() }?
        if has_message {
            let message = conversation.take { mut c => c.next_message() }?
            Replies.send(id, message.text)?
            answered += 1
            continue
        }
        // A message can arrive between the end of the wait and this change.
        let closed = conversation.update_returning { mut c => c.close_if_read() }?
        if closed {
            return answered
        }
    }
}
```

::code-group

```blood [conversation/conversation.blood]
/// Moves the oldest message out of the inbox.
pub fn Conversation.next_message(mut c: Conversation) -> Option<Message> {
    let message = c.inbox.remove(0) ?? return .None
    c.answered.push(message.clone())
    .Some(message)
}

/// Closes the conversation, unless a message is waiting.
pub fn Conversation.close_if_read(mut c: Conversation) -> bool {
    c.is_open = !c.inbox.is_empty()
    !c.is_open
}
```

::

If another workflow takes the message first, `take` waits for the next one, without a deadline.

> [!IMPORTANT]
> A message can arrive after the wait has ended, but before the workflow closes the conversation. `close_if_read` therefore looks at the inbox again, and closes the conversation only if it is empty.

The [checker](./testing.md) finds this mistake if you leave the check out. Its report shows a message that arrives as the conversation closes:

```text [conversation/conversation_tests.blood]
                .Some("closed with an unread message")
            } else if end is .Done(n) && n != Replies.send_count(path) {
                .Some("counted wrong")
            } else if durable.count(path, "Replies.send \"7\" \"hello\"") > 1 {
                .Some("answered twice")
            } else {
                .None
            }
        })
    }
}

test "every message is answered once" {
    let report = answers(["hello", "help"], 0)
    assert report is .Proved { .. }
}

test "a worker that dies doesn't answer again" {
    let report = answers(["hello"], 1)
    assert report is .Proved { .. }
}

test "a message that is sent twice is answered once" {
    let report = answers(["hello", "hello"], 0)
    assert report is .Proved { .. }
}

/// Closes without looking at the inbox again.
@derive(durable.Workflow)
priv fn closes_at_once(
    id: str,
) needs { Replies, durable.Step, durable.StoreSteps } fails { durable.Stopped } {
    let conversation = durable.Step.store<Conversation>(id)
    while conversation.when_by(.After(30 * MINUTE), { c => !c.inbox.is_empty() })? {
        let message = conversation.take { mut c => c.next_message() }?
        Replies.send(id, message.text)?
    }
    conversation.update { mut c => c.is_open = false }?
}

test "the checker finds a message that arrives as the conversation closes" {
    let messages: Vec<str> = ["hello"]
    let report = provide { durable.Checker, durable.CheckedStores, Customer(messages), Replies.Checked } {
        durable.explore(.{}, { => closes_at_once.run("7") }, { path, end =>
            if end is .Done(_) && unread(path) > 0 { .Some("closed with an unread message") } else { .None }
        })
    }
```

The last example on the TypeScript page has this mistake.
