<!-- code: ../examples -->

# Errors & Retries

Workflows handle failures with `catch`. When a step fails, Notation Durable records the failure as that step's outcome, so later [deliveries]{term} raise the same failure at the same step without running the block again. To retry transient failures before the workflow gets them, give the failure a `durable.Retry`.

This workflow updates a contact in a CRM. If the CRM is unavailable, Durable tries again up to five times. If the CRM refuses the contact, the workflow tells support:

::code-group

```blood [contact/contact.blood]
@derive(durable.Workflow)
pub fn sync_contact(
    @durable.Workflow(name: "customerId") customer: str,
) -> Contact needs { durable.Step, Crm, Mailer } fails { CrmFailure, durable.WorkflowCancelled, durable.Stopped } {
    durable.Step.try_run_unit("push-to-crm", CrmFailure.raise) { try Crm.upsert_contact(customer) } catch {
        CrmFailure.InvalidContact { field } => {
            durable.Step.run_unit("email-support") { Mailer.send_invalid_contact(customer, field) }?
            return Contact { status: .Invalid }
        },
        _ => ?,
    }
    Contact { status: .Synced }
}
```

```blood [contact/contact.blood (services)]
@derive(Eq, durable.Failure, durable.Sample)
pub enum CrmFailure {
    @durable.Failure(name: "InvalidContactError")
    InvalidContact { field: str }
    /// The step asks five times, a minute apart.
    @durable.Failure(name: "RetryableError")
    Unavailable {
        message: str = "CRM unavailable"
        retry: durable.Retry = durable.Retry { max_attempts: 5, interval_ms: 60_000 }
    }
}

@derive(durable.Activity)
pub service Crm {
    @durable.Activity(idempotent)
    fn upsert_contact(customer: str) fails { CrmFailure }
}

@derive(durable.Activity)
pub service Mailer {
    fn send_invalid_contact(customer: str, field: str)
}
```

::

The block of a step can run more than once, so it must be safe to repeat. Here, `upsert_contact` updates the same contact each time. For a payment, use an [external effect](./external-effects.md).

## Steps that can fail

`durable.Step.run` accepts only a block that can't fail. A block that can fail goes into `durable.Step.try_run`, or into `durable.Step.try_run_unit` if it returns nothing:

::dont[The block can fail, and the step can't record that]

```blood [refused/needs_try_run.blood]
durable.Step.run_unit("push-to-crm") { Crm.upsert_contact(customer)? }?
```

```text [refused/needs_try_run.txt]
this `fail` raises a type the signature does not name
```

::

::do[`try_run_unit` records the failure]

```blood [refused/unhandled.blood]
durable.Step.try_run_unit("push-to-crm", InvalidContact.raise) { try Crm.upsert_contact(customer) }?
```

::

- `try` turns the failure into a value, so that Durable can record exactly what the block returned or failed with.
- `InvalidContact.raise` turns the recorded value back into a failure of the workflow. `@derive(durable.Failure)` writes it.

A block has one type of failure. If it can fail in several ways, use an enum such as `CrmFailure`.

## Catching step failures across replays

When `push-to-crm` fails with `InvalidContact`, Durable saves the failure as the step's recorded outcome and raises it in the workflow. If the workflow later suspends and [replays]{term}, `push-to-crm` reads its recorded failure and raises it again without calling the CRM.

Code in a `catch` block runs on every delivery that reaches it. Keep all side effects, such as `Mailer.send_invalid_contact`, inside a step.

`_ => ?` at the end of a `catch` passes every other failure on. This includes `durable.Stopped`, which has to reach Durable.

## Uncaught failures

A failure that leaves the workflow ends the [execution]{term} with the status `.Failed`, and Durable stores the failure in the execution's `outcome`. The compiler makes sure that the signature lists every such failure:

::dont[`InvalidContact` isn't handled, and isn't in `fails`]

```blood [refused/unhandled.blood]
@derive(durable.Workflow)
fn sync_contact(customer: str) needs { durable.Step, Crm } fails { durable.WorkflowCancelled, durable.Stopped } {
    durable.Step.try_run_unit("push-to-crm", InvalidContact.raise) { try Crm.upsert_contact(customer) }?
}
```

```text [refused/unhandled.txt]
`refused.InvalidContact` is not handled here — add `refused.InvalidContact` to this function's `fails { ... }` clause
```

::

The caller gets the failure with its type. Here, the CRM is still unavailable after five attempts, and `sync_contact` does not handle that failure:

```blood [sync_customer.blood]
/// Syncs a contact, and says what came of it.
pub fn sync_customer(
    customer: str,
) -> str needs { durable.Executions, std.sys.Clock, std.tasks.Tasks } fails { durable.NotCompleted } {
    try {
        match contact.sync_contact.trigger_and_wait(customer)?.status {
            .Synced => "The contact is up to date",
            .Invalid => "Support will look at the contact",
        }
    } catch {
        contact.CrmFailure.Unavailable { message, .. } => "Could not sync the contact: $message",
        contact.CrmFailure.InvalidContact { field } => "The CRM refused the field $field",
        _ => ?,
    }
}
```

`trigger_and_wait` raises `durable.NotCompleted` if the execution has no result for another reason, such as a cancellation. [Executions](./executions.md#reading-an-execution) explains how to read the outcome yourself.

### What the record of a failure keeps

A failure is recorded as a JavaScript error, so that a TypeScript worker can read it too. `@derive(durable.Failure)` writes these parts:

- **`name`** – The name of the struct or the variant. `@durable.Failure(name: "InvalidContactError")` sets another one.
- **`message`** – The field `message`. Without one, the message is the name.
- **`code`** – The field `code`, when it is a `str` or an `Option<str>`.
- **Custom fields** – All other fields. `@durable.Failure(name: "..")` on a field sets its name in the record.

If the recorded failure doesn't fit the type in the code, the delivery [diverges](./replay-stability.md#type-changes) with `STEP_SCHEMA_CHANGED`.

## Retrying with `durable.Retry`

A failure with a field of the type `durable.Retry` runs the step again before the workflow gets it:

```blood [contact/contact.blood]
Unavailable {
    message: str = "CRM unavailable"
    retry: durable.Retry = durable.Retry { max_attempts: 5, interval_ms: 60_000 }
}
```

| Option | Behavior |
| :--- | :--- |
| `max_attempts` | Maximum number of runs for the block, including the first attempt |
| `interval_ms` | Fixed milliseconds to wait between failed attempts |

The field has a default here, so `fail CrmFailure.Unavailable {}` uses this policy. The code that raises the failure can also choose another policy.

Any positive `interval_ms` suspends the execution between attempts and wakes it after that fixed interval. With `0`, the next attempt is due at once. Durable does not add backoff or jitter.

`durable.RetryableError` is a ready-made failure with a `message` and a `retry`. [`durable.Step.poll`](./steps.md#durablesteppoll) raises it after its last check.

### Retry exhaustion and mixed failures

Each attempt takes its retry policy from the failure of that attempt:

- **Attempts exhausted** – Once the final attempt fails, the step records that failure and raises it in the workflow.
- **Failure without a policy** – A failure without a `durable.Retry` ends the retries immediately, and the step records and raises it.
- **Changing policy** – A failure with a smaller `max_attempts` stops the retries once the total attempt count reaches that new limit.

Only `run`, `poll` and their `try_` forms retry. A failure with a `durable.Retry` that the workflow raises outside a step fails the execution like any other. [External effects](./external-effects.md) configure their own retry schedule directly on the effect step.

## Failures without a type of their own

`durable.Thrown` stands for any recorded error. It has the `name`, the `message`, the `code` and the `fields`. Use it for errors that your code has no type for, such as those that a TypeScript worker recorded.

An enum can have a variant with only a `durable.Thrown`. It receives each error that no other variant has the name of:

```blood [failures.blood]
/// What the CRM steps of the TypeScript workflow recorded.
@derive(Eq, durable.Failure, durable.Sample)
pub enum RecordedFailure {
    @durable.Failure(name: "InvalidContactError")
    InvalidContact { field: str }
    /// Every other error.
    Other(durable.Thrown)
}
```

## Traps

A trap, such as an index outside a list, isn't a failure, and a workflow can't catch it. A trap ends the whole process. Durable delivers the execution again when its [lease]{term} has expired, so the same trap can happen again. The option `max_expired_deliveries` of the worker sets a limit, after which the execution fails with `DeliveryLimitError`. See [Running a Program](../environments/running-a-program.md#traps).
