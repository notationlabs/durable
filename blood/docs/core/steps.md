<!-- code: ../examples/deploy -->
<!-- code: code/steps -->

# Steps

Steps perform actions, pauses and polling inside a workflow. Durable records the outcome of each step, so that a [replay]{term} returns the saved result and doesn't run finished work again.

This workflow builds a site, publishes it, and clears a cache five minutes later:

::code-group

```blood [deploy.blood]
const MINUTE: u64 = 60_000

@derive(durable.Workflow)
pub fn deploy_site(
    site: str,
) needs { Builds, Hosting, Cdn, durable.Step } fails { Building, durable.Stopped } {
    let build = Builds.start(site)?
    Builds.wait_for(build)?
    Hosting.publish(site, build)?
    durable.Step.delay(5 * MINUTE)?
    Cdn.purge(site)?
}
```

```blood [deploy.blood (services)]
/// The build hasn't finished.
@derive(std.Json, durable.Sample)
pub struct Building {}

@derive(durable.Activity)
pub service Builds {
    @durable.Activity(idempotent)
    fn start(site: str) -> str fails { durable.Stopped }

    /// Fails with `Building` until the build has finished. This is how a
    /// workflow polls.
    @durable.Activity(idempotent, retry: "Building", attempts: 30, interval: 10000)
    fn wait_for(build: str) fails { Building, durable.Stopped }
    fn is_recorded() -> bool { false }
}

@derive(durable.Activity)
pub service Hosting {
    @durable.Activity(idempotent)
    fn publish(site: str, build: str) fails { durable.Stopped }
    fn is_recorded() -> bool { false }
}

@derive(durable.Activity)
pub service Cdn {
    @durable.Activity(idempotent)
    fn purge(site: str) fails { durable.Stopped }
    fn is_recorded() -> bool { false }
}
```

::

## Activities

An activity is an operation of a service with `@derive(durable.Activity)`. It is the equivalent of `step.run`. The workflow calls it like any other function:

```blood [deploy.blood]
let build = Builds.start(site)?
```

- The service says [what the operation takes and returns]{mark="Builds.start(site)"}, and not how it works.
- A layer implements the operation. The program chooses one layer, and a test chooses another one.
- Durable saves the [result]{mark="let build"}.

After the result is saved, a replay returns it and doesn't call the layer again.

If the process stops before the result is saved, the operation runs again. For a payment, or anything else that must not happen twice, use an [external effect](./external-effects.md).

An operation can say that it is safe to repeat:

```blood [deploy.blood]
@durable.Activity(idempotent)
fn start(site: str) -> str fails { durable.Stopped }
```

`idempotent` doesn't change how Durable runs the operation. It is for the [checker](./testing.md), which otherwise counts an operation that ran twice as two actions.

An operation that raises a failure ends in that failure, and the workflow can handle it. See [Errors & Retries](./errors-and-retries.md).

### The layer that records

The derive writes a layer `Builds.Recorded`, which saves the results of the layer before it:

```blood [deploy_tests.blood]
Builds.Fake(world),
Builds.Recorded,
```

The operation `is_recorded` is for this layer. Your own layers leave it out, and `Builds.Recorded` answers it with `true`. A program that provides `Builds.Fake` without `Builds.Recorded` compiles, but its workflows don't run. The worker stops at the start with this message:

```text [output]
The calls of `deploy.Builds` aren't recorded, so a replay would repeat them. Provide `deploy.Builds.Recorded` next to your own layer
```

## `durable.Step.delay`

`durable.Step.delay` pauses the execution for a number of milliseconds:

```blood [deploy.blood]
durable.Step.delay(5 * MINUTE)?
```

When the workflow reaches the delay for the first time, Durable records the time at which it ends and ends the delivery. No task or thread stays active during the wait.

When that time has passed, the [dispatcher]{term} starts a new delivery, and the workflow continues after the delay. If you deploy another duration, it doesn't change a delay that has begun.

## Polling

Blood has no `step.poll`. An activity polls if it raises a failure until the answer is there, and retries that failure:

```blood [deploy.blood]
/// Fails with `Building` until the build has finished. This is how a
/// workflow polls.
@durable.Activity(idempotent, retry: "Building", attempts: 30, interval: 10000)
fn wait_for(build: str) fails { Building, durable.Stopped }
```

| Option | Description |
| :--- | :--- |
| `retry` | The failure that means "not yet" |
| `interval` | The milliseconds between the checks |
| `attempts` | The maximum number of checks, including the first |

The workflow waits between the checks, and uses no task. If the last check still raises `Building`, the workflow gets this failure. That is why `deploy_site` has it in `fails`.

## Deliveries and replay

A workflow runs in **deliveries**. Each delivery runs the workflow from its first line. When the workflow has to wait, the delivery ends. When the wait is over, the dispatcher starts a new delivery.

For example, the workflow in the [Quickstart](./quickstart.md) sends an email, waits three seconds and sends another email. It needs two deliveries:

| Step | Delivery 1 | Delivery 2 |
| :--- | :--- | :--- |
| `Email.send` (welcome) | Runs | Returns the saved result |
| `durable.Step.delay` | Starts to wait | Has finished |
| `Email.send` (tips) | Not reached | Runs |

A step that has finished returns its saved result, or raises its saved failure. The operation doesn't run again.

### Code outside steps

Code outside steps runs again in every delivery that reaches it. In TypeScript, you have to remember to put random values and the current time inside a step. In Blood, the compiler refuses a workflow that uses them directly:

::dont[The saved code would not be the code in the email]

```blood [refused/clock.blood]
@derive(durable.Workflow)
fn verify_email(email: str) needs { Codes, durable.Step, std.sys.Clock } fails { durable.Stopped } {
    let code = "${std.sys.Clock.now()}"
    Codes.send(email, code)?
    durable.Step.delay(60_000)?
}
```

::

::do[Create the code in an activity]

```blood [verify_email.blood]
@derive(durable.Workflow)
pub fn verify_email(email: str) needs { Codes, durable.Step } fails { durable.Stopped } {
    let code = Codes.create()?

    Codes.send(email, code)?
    durable.Step.delay(60_000)?
    Codes.save(email, code)?
}
```

::

[Workflows](./workflows.md#forbidden-services) shows the message of the compiler, and what the compiler can't find.

A workflow with [concurrent steps](./concurrent-steps.md) runs from the top several times in the same delivery, once for each result. Code outside steps therefore runs more often there.

## Execution statuses

Every execution has one of these statuses:

| Status | Description |
| :--- | :--- |
| `.Admitted` | The execution is recorded, and no delivery has finished yet |
| `.Running` | A delivery of the execution is running |
| `.Suspended` | The last delivery ended at a wait, such as a delay, a retry, a store or a child |
| `.Completed` | The workflow returned a value |
| `.Failed` | The workflow raised a failure |
| `.Cancelled` | The execution ended because of a cancellation request |

`.Completed`, `.Failed` and `.Cancelled` are terminal. Durable never runs workflow code again for an execution with a terminal status.

## Step positions

Blood has no step keys. Durable gives each step a position, which is its number in the order of the execution. When a workflow replays, Durable compares each step with the record at the same position. The kind of step, the operation and its arguments all have to be the same.

A loop therefore needs nothing special:

::code-group

```blood [reminders.blood]
@derive(durable.Workflow)
pub fn reminders(customer_id: str) needs { Invoices } fails { durable.Stopped } {
    let overdue = Invoices.overdue(customer_id)?
    for invoice in overdue {
        Invoices.send_reminder(invoice)?
    }
}
```

```blood [reminders.blood (types)]
@derive(Eq, std.Json)
pub struct Invoice {
    pub id: str
    pub email: str
}

// ...
@derive(durable.Activity)
pub service Invoices {
    fn overdue(customer_id: str) -> Vec<Invoice> fails { durable.Stopped }
    fn send_reminder(invoice: Invoice) fails { durable.Stopped }
    fn is_recorded() -> bool { false }
}
```

::

## Changing workflows across deploys

A step that doesn't match the record at its position [diverges](./replay-stability.md#divergence). Durable then parks the execution, and doesn't run the step.

Positions make this stricter than in TypeScript. If you deploy new code while executions are suspended, the next delivery behaves as follows:

| Code change | TypeScript | Blood |
| :--- | :--- | :--- |
| Remove a finished step | Diverges | Diverges |
| Add a step before the suspended point | Diverges | Diverges |
| Rename a finished step or operation | Diverges | Diverges |
| Reorder finished steps | Each step gets its own result | Diverges |
| Change an argument of a finished call | Uses the saved result | Diverges |
| Change the layer that implements an operation | Uses the saved result | Uses the saved result |
| Add a step after the suspended point | Runs the step | Runs the step |

To change which steps an execution runs, use a [workflow version or a patch](./replay-stability.md). `durable.upgrade` can check a change against every point at which an execution can be suspended.
