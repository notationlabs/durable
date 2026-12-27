<!-- code: ../examples/deploy -->

# Steps

Steps perform actions, pauses, and polling inside a workflow. Notation Durable records each step's outcome under its key, so that a [replay]{term} returns the saved result instead of running finished work again.

This workflow builds a site, publishes it, and clears a cache five minutes later:

::code-group

```blood [deploy.blood]
const MINUTE: u64 = 60_000

@derive(durable.Workflow)
pub fn deploy_site(
    @durable.Workflow(name: "siteId") site: str,
) needs { Builds, Hosting, Cdn, durable.Step } fails { durable.RetryableError, durable.WorkflowCancelled, durable.Stopped } {
    let build = durable.Step.run("start-build") { Builds.start(site) }?
    durable.Step.poll("wait-for-build", .{ max_attempts: 30, interval_ms: 10_000 }) { Builds.is_finished(build) }?
    durable.Step.run_unit("publish") { Hosting.publish(site, build) }?
    durable.Step.delay("settle", 5 * MINUTE)?
    durable.Step.run_unit("purge-cache") { Cdn.purge(site) }?
}
```

```blood [deploy.blood (services)]
@derive(durable.Activity)
pub service Builds {
    @durable.Activity(idempotent)
    fn start(site: str) -> str
    fn is_finished(build: str) -> bool
}

@derive(durable.Activity)
pub service Hosting {
    @durable.Activity(idempotent)
    fn publish(site: str, build: str)
}

@derive(durable.Activity)
pub service Cdn {
    @durable.Activity(idempotent)
    fn purge(site: str)
}
```

::

## `durable.Step.run`

`durable.Step.run` runs a block and saves the value that the block returns:

```blood [deploy.blood]
let build = durable.Step.run("start-build") { Builds.start(site) }?
```

- The [key]{mark='"start-build"'} is the name of the step.
- The block [starts the build]{mark="Builds.start(site)"}.
- Durable saves the [result]{mark="let build"} under the key.

After the result is saved, a replay returns it and does not run the block again.

If the process stops before the result is saved, the block runs again. For a payment, or anything else that must not happen twice, use an [external effect](./external-effects.md).

On both the first run and every replay, `durable.Step.run` returns a value that was read from the record. The workflow therefore sees the same value every time.

The function to call depends on what the block returns:

| Block | Function |
| :--- | :--- |
| Returns a value | `durable.Step.run(key) { .. }?` |
| Returns nothing | `durable.Step.run_unit(key) { .. }?` |
| Returns a value or fails | `durable.Step.try_run(key, CrmFailure.raise) { try .. }?` |
| Returns nothing or fails | `durable.Step.try_run_unit(key, CrmFailure.raise) { try .. }?` |

If the block fails, `try_run` records the failure and raises it in the workflow. A failure with a `durable.Retry` runs the step again first. [Errors & Retries](./errors-and-retries.md) explains both.

## `durable.Step.delay`

`durable.Step.delay` pauses the execution for a duration in milliseconds:

```blood [deploy.blood]
durable.Step.delay("settle", 5 * MINUTE)?
```

When the workflow reaches the delay for the first time, Durable records the time at which the delay ends, and ends the delivery. No thread stays active during the wait.

Once that time has passed, the [dispatcher]{term} starts a new delivery, marks the delay as passed, and the workflow continues after it. Later replays pass a completed delay at once. If you deploy another duration, a delay that has begun doesn't change.

## `durable.Step.poll`

`durable.Step.poll` runs a block on an interval until the block returns `true`:

```blood [deploy.blood]
durable.Step.poll("wait-for-build", .{ max_attempts: 30, interval_ms: 10_000 }) { Builds.is_finished(build) }?
```

| Option | Description |
| :--- | :--- |
| `interval_ms` | Milliseconds to wait between checks |
| `max_attempts` | Maximum number of checks, including the first |

Each check follows what the block returned:

| Block | Step behavior |
| :--- | :--- |
| Returns `true` | Completes, and the workflow goes on |
| Returns `false` | Checks again after `interval_ms`. If the last check returns `false` too, the step raises `durable.RetryableError` |

A workflow that polls has `durable.RetryableError` in its `fails`, or catches it.

If the check itself can fail, use `durable.Step.try_poll(key, retry, CrmFailure.raise) { .. }?`. Its block returns a `Result` with a `bool`:

| Failure of the block | Step behavior |
| :--- | :--- |
| Has a `durable.Retry` | Checks again with the attempts and the interval of that failure |
| Has no `durable.Retry` | Records the failure and raises it without further checks |

## Deliveries and replay

A workflow runs in **deliveries**. Each delivery runs the workflow from its first line. When the workflow has to wait, the delivery ends. When the wait is over, the [dispatcher]{term} starts a new delivery.

For example, the workflow in the [Quickstart](./quickstart.md) sends an email, waits three seconds and sends another email. It needs two deliveries:

| Step | Delivery 1 | Delivery 2 |
| :--- | :--- | :--- |
| `send-welcome` | Runs | Returns the saved result |
| `wait` | Starts to wait | Has finished |
| `send-tips` | Not reached | Runs |

A step that has finished returns its saved result, or raises its saved failure. Its block does not run again.

### Code outside steps

Code outside steps runs again in every delivery that reaches it. Put random values, the current time and side effects inside a step, so that every delivery sees the same result.

::dont[The saved code is not the code in the email]

```blood [steps_tests.blood]
let code = Codes.create()

durable.Step.run_unit("email-code") { Codes.send(email, code) }?
durable.Step.delay("wait", 60_000)?
durable.Step.run_unit("save-code") { Codes.save(email, code) }?
```

The wait ends the first delivery. The second delivery creates a new code, and saves that one.

::

::do[Create the code in a step]

```blood [verify_email.blood]
let code = durable.Step.run("create-code") { Codes.create() }?

durable.Step.run_unit("email-code") { Codes.send(email, code) }?
durable.Step.delay("wait", 60_000)?
durable.Step.run_unit("save-code") { Codes.save(email, code) }?
```

::

The compiler refuses a workflow that [uses the clock or a random number directly](./workflows.md#function-signature-forbidden-services). It accepts the wrong example above, because it can't tell where a service of the app is called. A test with the [checker](./testing.md) reports the mistake:

```text [steps_tests.blood]
Codes.create was called outside the block of a step, so each replay repeats it
```

## Execution statuses

Every execution has one of six statuses:

| Status | Description |
| :--- | :--- |
| `.Admitted` | The execution is recorded, and no delivery has finished yet |
| `.Running` | A worker is currently running a delivery for the execution |
| `.Suspended` | The last delivery paused at a delay, poll, retry, store wait, effect, or join |
| `.Completed` | The workflow returned and finished |
| `.Failed` | The workflow raised a failure, or used its steps in a wrong way |
| `.Cancelled` | The execution stopped because of a cancellation request |

`.Completed`, `.Failed`, and `.Cancelled` are terminal statuses. Once an execution reaches a terminal status, Durable never delivers workflow code for it again.

## Step keys

Every step has a string key that identifies its recorded outcome within an execution. When a workflow replays, Durable matches each step to its stored record by key.

```blood [reminders.blood]
let overdue = durable.Step.run("load-overdue") { Invoices.overdue(customer_id) }?
```

The key is always the first argument. An empty key fails the execution.

### Unique keys and loops

No two steps in the same execution may share a key. Inside a loop, put something that is different in each iteration in the key, such as an ID or the loop index:

::dont[Every reminder has the same key]

```blood [steps_tests.blood]
for invoice in overdue {
    durable.Step.run_unit("remind") { Invoices.send_reminder(invoice) }?
}
```

```text [steps_tests.blood]
Step key "remind" is already used in this execution. Give each step its own key.
```

::

::do[Put the invoice ID in the key]

```blood [reminders.blood]
for invoice in overdue {
    durable.Step.run_unit("remind:${invoice.id}") { Invoices.send_reminder(invoice) }?
}
```

::

The compiler doesn't find a repeated key. The execution fails with this message, and the workflow can't catch it. The checker reports it too.

### No steps in a step

A step can't be requested in the block of another step. The execution then fails with ``Step "inner" was requested in the block of step "outer". Move it out of the block.``

## Changing workflows across deploys

Durable matches step records by step key, and not by the order of the steps. When you deploy updated workflow code while executions are suspended, the next delivery depends on how the keys changed:

| Code change | Next delivery behavior |
| :--- | :--- |
| Remove a finished step | The delivery diverges, because the recorded key is never requested |
| Add a new step before the suspended point | The delivery diverges, because a recorded step after it has not been requested |
| Rename a finished step key | The delivery diverges under the new key |
| Change code inside a finished step | The stored result is returned without running the new code |
| Change the type of a finished step | The delivery diverges if the stored result [doesn't fit](./replay-stability.md#type-changes) the new type |
| Reorder finished steps | Each step receives its own stored result by key |

Keep a step's key unchanged when updating its code. To change which steps an in-flight execution runs, gate the edit on a [workflow version or a patch](./replay-stability.md).
