<!-- code: ../examples -->

# Errors & Retries

A failure in Blood is part of the signature. When an activity raises a failure, Durable records it as the outcome of the step, so later [deliveries]{term} raise the same failure and don't run the operation again. To retry a failure before the workflow gets it, name the failure in the attribute of the operation.

This workflow updates a contact in a CRM. If the CRM is unavailable, Durable tries again up to five times. If the CRM refuses the contact, the workflow tells support:

::code-group

```blood [contact/contact.blood]
@derive(durable.Workflow)
pub fn sync_contact(
    customer: str,
) -> Status needs { Crm, Mailer } fails { Unavailable, durable.Stopped } {
    Crm.upsert_contact(customer) catch {
        InvalidContact { field } => {
            Mailer.send_invalid_contact(customer, field)?
            return .Invalid
        },
        _ => ?,
    }
    .Synced
}
```

```blood [contact/contact.blood (services)]
@derive(std.Json, durable.Sample)
pub struct InvalidContact {
    pub field: str
}

@derive(std.Json, durable.Sample)
pub struct Unavailable {}

@derive(durable.Activity)
pub service Crm {
    @durable.Activity(idempotent, retry: "Unavailable", attempts: 5, interval: 60000)
    fn upsert_contact(customer: str) fails { InvalidContact, Unavailable, durable.Stopped }
    fn is_recorded() -> bool { false }
}

@derive(durable.Activity)
pub service Mailer {
    fn send_invalid_contact(customer: str, field: str) fails { durable.Stopped }
    fn is_recorded() -> bool { false }
}
```

::

An operation can run more than once, so it must be safe to repeat. Here, `upsert_contact` updates the same contact each time, so it is marked as `idempotent`. For a payment, use an [external effect](./external-effects.md).

## Failures across replays

When `upsert_contact` raises `InvalidContact`, Durable saves the failure with its fields as the outcome of the step. If the workflow waits later and replays, the step raises the saved failure again and doesn't call the CRM.

A `catch` block runs in every delivery that reaches it. Its actions are activities like all others, so Durable records them too.

`_ => ?` at the end of a `catch` passes every other failure on. This includes `durable.Stopped`, which has to reach Durable.

## Uncaught failures

A failure that leaves the workflow ends the [execution]{term} with the status `.Failed`. The compiler makes sure that the signature lists every such failure:

::dont[`InvalidContact` isn't handled, and isn't in `fails`]

```blood [refused/unhandled.blood]
@derive(durable.Workflow)
fn sync_contact(customer: str) needs { Crm } fails { durable.Stopped } {
    Crm.upsert_contact(customer)?
}
```

```text [refused/unhandled.txt]
`refused.InvalidContact` is not handled here — add `refused.InvalidContact` to this function's `fails { ... }` clause
```

::

::do[The workflow handles `InvalidContact`, and lists `Unavailable`]

```blood [contact/contact.blood]
@derive(durable.Workflow)
pub fn sync_contact(
    customer: str,
) -> Status needs { Crm, Mailer } fails { Unavailable, durable.Stopped } {
    Crm.upsert_contact(customer) catch {
        InvalidContact { field } => {
            Mailer.send_invalid_contact(customer, field)?
            return .Invalid
        },
        _ => ?,
    }
    .Synced
}
```

::

The caller gets the failure with its type. `sync_contact.result(outcome)` raises `Unavailable` if the CRM stayed unavailable, and `durable.NoResult` if the execution has no result for another reason:

```blood [contact/contact_tests.blood]
let answer = try { sync_contact.result(played.outcome)? is .Synced } catch {
    Unavailable {} => false,
    durable.NoResult.Failed(_) | durable.NoResult.Cancelled { .. } | durable.NoResult.Unfinished => true,
}
```

| Failure | Meaning |
| :--- | :--- |
| A failure in the `fails` of the workflow | The workflow raised it |
| `durable.NoResult.Failed(failure)` | The execution failed in another way, for example because it reached the delivery limit |
| `durable.NoResult.Cancelled` | The execution was [cancelled](./cancellation.md) |
| `durable.NoResult.Unfinished` | The execution hasn't ended |

## Retrying

The attribute `@durable.Activity` sets how an operation retries:

```blood [contact/contact.blood]
@durable.Activity(idempotent, retry: "Unavailable", attempts: 5, interval: 60000)
fn upsert_contact(customer: str) fails { InvalidContact, Unavailable, durable.Stopped }
```

| Option | Behavior |
| :--- | :--- |
| `retry` | The names of the failures to retry, such as `"Unavailable, Busy"` |
| `attempts` | The maximum number of calls, including the first one |
| `interval` | The milliseconds between two calls. With `0`, the next call follows at once |

The execution waits between two attempts, and uses no task. The interval is always the same, without backoff or jitter.

- **No attempts left** – Durable records the last failure, and the workflow gets it.
- **Another failure** – A failure that `retry` doesn't name ends the retries at once.

The attempts are counted over all of the failures that `retry` names, and all of them have the same interval. In TypeScript, each `RetryableError` can bring its own policy.

This rule also applies to polling. See [Steps](./steps.md#polling).

> [!NOTE]
> Numbers in an attribute can't contain `_`, so write `60000` and not `60_000`.

## Traps

A trap, such as an index outside a list, isn't a failure. It ends the whole program, and Durable delivers the execution again when its [lease]{term} expires. This has no limit, unless you set `max_expired_deliveries` on the dispatcher. The execution then fails with `DeliveryLimitError`. In TypeScript, an unexpected error in a worker only fails the workflow. See [Running a program](../environments/running-a-program.md#traps).

## Compared with TypeScript

| TypeScript | Blood |
| :--- | :--- |
| `throw new RetryableError(message, { maxAttempts, retryInterval })` in the step | `retry`, `attempts` and `interval` on the operation |
| `registerErrorClass`, so that `instanceof` works after a replay | Not needed, because the type is in `fails` |
| `message`, `stack` and `cause` are recorded | Only the fields of the failure are recorded |
| `catch (err)` can receive any value | `catch` handles the failures in the signature |
