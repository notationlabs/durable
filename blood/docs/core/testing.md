# Testing

There are two ways to test a workflow in Blood:

- **The checker** runs a workflow through every way in which its steps can turn out, and tells you when a rule is broken. TypeScript has no equivalent.
- **A runtime in memory** runs a workflow once, with your own layers and a clock that the test moves. This is the equivalent of `createTestSdk`.

The examples test a workflow that waits 11 days, reads the plan of an account from a [store]{term}, and sends a reminder if the account is still on trial:

::code-group

```blood [trial_ending.blood]
@derive(durable.Workflow)
pub fn trial_ending(
    account_id: str,
    email: str,
) -> Reminder needs { Email, durable.Step, durable.StoreSteps } fails { durable.Stopped } {
    durable.Step.delay(11 * DAY)?

    let account = durable.Step.store<Account>(account_id)
    let plan = account.select { state => state.plan.clone() }?
    if plan == .Paid {
        return .Skipped
    }

    Email.send(email, "Your trial ends in 3 days")?
    .Sent
}
```

```blood [trial_ending.blood (services)]
const DAY: u64 = 24 * 60 * 60 * 1000

@derive(Eq, std.Json, durable.Sample)
pub enum Plan {
    Trial
    Paid
}

@derive(durable.Store, std.Json)
@durable.Store(name: "account")
pub struct Account {
    pub plan: Plan = Plan.Trial
}

@derive(durable.Activity)
pub service Email {
    fn send(to: str, subject: str) fails { durable.Stopped }
}
```

::

## Checking every path

`durable.check` calls a rule at each point that the workflow can reach. The rule looks at what has happened, and returns `.Some(message)` if that is wrong:

```blood [trial_ending_tests.blood]
test "a customer who hasn't paid gets one reminder" {
    provide { durable.Checker, durable.CheckedStores, Customer, Email.Checked } {
        durable.check(.{ crashes: 0 }, { => trial_ending.run("acct-1", "ada@example.com") }, { path, end =>
            let sent = Email.send_count(path)
            if sent > 1 {
                .Some("sent the reminder twice")
            } else if end is .Done(.Sent) && (sent != 1 || path.now != 11 * DAY) {
                .Some("didn't send the reminder on day 11")
            } else if end is .Done(.Skipped) && sent > 0 {
                .Some("reminded a customer who has paid")
            } else {
                .None
            }
        })
    }
}
```

- `Email.Checked` is a layer that the derive writes. It answers in every way that the signature of the operation allows.
- `{ => trial_ending.run(..) }` starts the workflow.
- `path` is what has happened so far, and `end` is how the workflow ended, or that it hasn't yet.

The test passes if the rule is never broken.

### What the checker tries

| Event | What it tries |
| :--- | :--- |
| A call of an activity | Each result in `durable.Sample`, and each failure in `fails` |
| A worker that dies | Before and after each call, and after each record |
| A cancellation | Before each step |
| A wait with a deadline | The event before the deadline, after it, and never |
| Calls in branches | Each order in which they can return |
| A child workflow | Each result and failure, a cancelled child, and one that is still running |

### Reading a report

`durable.explore` returns a report instead of failing the test. The reminder isn't safe if a worker dies, because an ordinary activity can run twice:

```blood [trial_ending_tests.blood]
test "a worker that dies can send the reminder twice" {
    let report = provide { durable.Checker, durable.CheckedStores, Customer, Email.Checked } {
        durable.explore(.{}, { => trial_ending.run("acct-1", "ada@example.com") }, { path, _end =>
            if Email.send_count(path) > 1 { .Some("sent the reminder twice") } else { .None }
        })
    }
    assert report.text() == """
        sent the reminder twice
          950400000 ms pass
          Email.send "ada@example.com" "Your trial ends in 3 days" -> ok, then the worker dies
          Email.send "ada@example.com" "Your trial ends in 3 days" -> ok
        """
}
```

The report shows the shortest way to the problem. If an email that is sent twice is acceptable, mark the operation as `idempotent`. If it isn't, use an [external effect](./external-effects.md).

### What a rule can look at

| Expression | Meaning |
| :--- | :--- |
| `Email.send_count(path)` | How often the email was sent. A repeated call of an `idempotent` operation counts once |
| `path.now` | The milliseconds since the start |
| `path.store<Account>("acct-1")` | The state of a store |
| `path.effects`, `path.story` | The calls, and everything that has happened |
| `end is .Done(result)` | The workflow returned |
| `end is .Failed(name)` | The workflow failed |
| `end is .Cancelled` | The workflow was cancelled |
| `end.is_over()` | Any of these ends |

A rule about the end usually has to look at `.Cancelled` too, because the checker also cancels the workflow.

### Changes from outside

The checker doesn't know who changes a store. A layer for `durable.Outside` lists the events, and makes them happen:

```blood [trial_ending_tests.blood]
/// The customer can pay at any time.
layer Customer: durable.Outside needs { durable.Stores } {
    fn events() -> Vec<str> { ["the customer pays"] }

    fn happen(_event: str) fails { durable.Infrastructure } {
        durable.Stores.store<Account>("acct-1").update { mut state => state.plan = .Paid }?
    }
}
```

The checker tries each event before each operation on a store, during each wait, and never. Provide `durable.CheckedStores` for a workflow with stores.

### Limits

`durable.CheckOptions` limits the search:

| Option | Default | Description |
| :--- | :--- | :--- |
| `crashes` | `1` | How many times a worker can die on a path |
| `cancels` | `true` | Whether to cancel the workflow |
| `max_calls` | `100` | The longest path |
| `max_points` | `100_000` | The most points to visit |

If a path is longer than the limits, `durable.check` fails, because it hasn't proved the rule. A workflow with many branches has many points. Test it with a list of two or three items.

The checker finds mistakes in the workflow, and not in your layers. It believes that an operation marked as `idempotent` really is.

## Running a workflow in memory

A test can also run the workflow with the real runtime, on a SQLite database in memory. This is a bundle with the layers for it:

```blood [runtime_tests.blood]
/// A runtime in memory, whose clock stands still until a test moves it.
bundle TestRuntime = {
    durable_sqlite.Memory,
    durable.Clock.Manual,
    durable.Random.Sequence,
    durable.Stored,
    durable.Stores.Stored,
    durable.StoreSteps.Stored,
    durable.Step.Live,
    std.sys.Clock.Fixed,
    std.Log.Null,
}
```

The router is the same as in the program. `Email.Outbox` keeps the emails for the test:

```blood [runtime_tests.blood]
/// Keeps the emails for the test.
layer Email.Outbox(move sent: std.sync.Shared<std.sync.Mutex<Vec<str>>>): Email {
    fn send(to: str, subject: str) {
        std.sync.Shared.with_mutex(sent) { mut s => s.push("$to: $subject") }
    }
}
```

### Moving the clock

`durable.dispatch_due` runs everything that is ready, and returns when there is no more. `durable.Clock.Control.advance` moves the clock, so the test doesn't wait for 11 days:

```blood [runtime_tests.blood]
test "the reminder is sent on day 11" {
    let sent = std.sync.Shared.new_mutex<Vec<str>>([])
    defer std.sync.Shared.release_mutex(move sent)
    provide { TestRuntime, Email.Outbox(sent.share()), Email.Recorded, Workflows } {
        let ack = durable.Executions.trigger(durable.Trigger {
            workflow_id: "trial-ending",
            params: trial_ending.params("acct-1", "ada@example.com"),
        })?

        let _ = durable.dispatch_due(.{})?
        assert durable.Executions.poll(ack.execution_id)? is .Some(e) && e.status == .Suspended

        durable.Clock.Control.advance(11 * DAY)
        let _ = durable.dispatch_due(.{})?
        assert durable.Executions.poll(ack.execution_id)? is .Some(e)
            && e.outcome is .Some(outcome)
            && trial_ending.result(outcome)? == .Sent
    }
    let emails = std.sync.Shared.with_mutex(sent) { mut s => s.clone() }
    assert emails == ["ada@example.com: Your trial ends in 3 days"]
}
```

There is no dispatcher in the background, so the test doesn't have to wait for a status before it moves the clock, as it does in TypeScript.

### Preparing and reading stores

`durable.Stores` changes a store before the workflow starts, and reads it afterwards:

```blood [runtime_tests.blood]
test "a customer who has paid gets no reminder" {
    let sent = std.sync.Shared.new_mutex<Vec<str>>([])
    defer std.sync.Shared.release_mutex(move sent)
    provide { TestRuntime, Email.Outbox(sent.share()), Email.Recorded, Workflows } {
        durable.Stores.store<Account>("acct-2").update { mut state => state.plan = .Paid }?

        let ack = durable.Executions.trigger(durable.Trigger {
            workflow_id: "trial-ending",
            params: trial_ending.params("acct-2", "ada@example.com"),
        })?
        let _ = durable.dispatch_due(.{})?
        durable.Clock.Control.advance(11 * DAY)
        let _ = durable.dispatch_due(.{})?

        assert durable.Executions.poll(ack.execution_id)? is .Some(e)
            && e.outcome is .Some(outcome)
            && trial_ending.result(outcome)? == .Skipped
        assert durable.Stores.store<Account>("acct-2").get()?.state.plan == .Paid
    }
    assert std.sync.Shared.with_mutex(sent) { mut s => s.is_empty() }
}
```

## Which test to use

| Question | Use |
| :--- | :--- |
| Is this rule true after a crash, a late event or a cancellation? | The checker |
| Does a deploy break executions that are in progress? | [`durable.upgrade`](./replay-stability.md#checking-a-deploy) |
| Does my layer work with the real service? | The runtime in memory, or a test of the layer alone |
| Do the router and the params fit together? | The runtime in memory |

## Compared with TypeScript

| TypeScript | Blood |
| :--- | :--- |
| `createTestSdk(router)` | A bundle with layers |
| `{ clock: () => now }` | `durable.Clock.Manual` and `durable.Clock.Control.advance(ms)` |
| `spyOn(email, "send")` | A layer for the service, such as `Email.Outbox` |
| Waiting until the status is `suspended` | `durable.dispatch_due(.{})?` |
