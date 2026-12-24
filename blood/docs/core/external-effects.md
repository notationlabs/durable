<!-- code: ../examples -->

# External Effects

Some operations must not happen twice, such as charging a payment card. An ordinary activity can run again after a crash, so it isn't safe for these operations. An operation with `effect` in its attribute is. Durable checks whether the operation already happened before it tries again. The external system must [support this check](#what-the-external-system-must-guarantee).

## The double-execution hazard

This workflow charges a customer with an ordinary activity:

::dont[An ordinary activity can charge a customer twice]

```blood [unsafe_charge.blood]
@derive(durable.Activity)
pub service Payments {
    /// Returns the ID of the payment.
    fn charge(order: str, pence: u64) -> str fails { durable.Stopped }
}

@derive(durable.Workflow)
pub fn unsafe_checkout(order: str, pence: u64) -> str needs { Payments } fails { durable.Stopped } {
    Payments.charge(order, pence)?
}
```

::

The worker can die or lose its [lease]{term} after the customer is charged, but before Durable saves the result. In the next [delivery]{term}, the step has no saved result, so Durable calls the operation again.

The [checker](./testing.md) finds this path. Its report shows what happened:

```text [external_effects_tests.blood]
test "the checker finds a customer who is charged twice" {
    let report = provide { durable.Checker, Payments.Checked } {
        durable.explore(.{}, { => unsafe_checkout.run("42", 1200) }, { path, _end =>
            if Payments.charge_count(path) > 1 { .Some("charged twice") } else { .None }
        })
    }
```

## Defining an effect

An effect has two operations instead of one. `charge` makes the payment, and `find_charge` looks for it:

::do[Durable looks for an earlier charge before it charges again]

::code-group

```blood [charge/charge.blood]
/// A payment provider that takes an idempotency key, and can find a payment by it.
@derive(durable.Activity)
pub service Payments {
    @durable.Activity(idempotent, effect: "acme:charge:order-{order}", lookup: "find_charge", fails_on: "Declined", interval: 60000, attempts: 5)
    fn charge(order: str, pence: u64) -> str fails { Declined, durable.OutcomeUnknown, durable.RequestMismatch, durable.Stopped }

    /// The provider lists a payment as soon as it accepts it.
    @durable.Activity(strict)
    fn find_charge(effect_id: str) -> str fails { Declined, durable.NotMade, durable.OutcomeUnknown, durable.Stopped }
}
```

```blood [charge/charge.blood (types)]
@derive(durable.Workflow)
pub fn charge_order(order: str, pence: u64) -> Receipt needs { Payments } fails { durable.RequestMismatch, durable.Stopped } {
    let charge = Payments.charge(order, pence) catch {
        Declined { .. } => return .Declined,
        durable.OutcomeUnknown { .. } => return .NeedsReview,
        _ => ?,
    }
    .Paid(charge)
}
```

::

::

| Option | Description |
| :--- | :--- |
| `effect` | The effect ID. It identifies this charge in every execution, and in the payment system. `{order}` is replaced by the argument |
| `lookup` | The operation that asks whether an earlier attempt made the charge |
| `fails_on` | The failures that prove that the charge didn't happen and never will |
| `interval` | The milliseconds to wait before the next attempt, when the result isn't known |
| `attempts` | The maximum number of attempts. Without it, Durable tries until the result is known |
| `operation` | A name for the kind of request. It is the name of the operation if you leave it out |

The workflow calls `Payments.charge` like any other operation. It can only see that the operation is an effect by its failures.

The layer that calls the payment system passes the effect ID on as the idempotency key. The derive writes `Payments.charge_id` for this:

```blood [charge/delivery_tests.blood]
let id = Payments.charge_id(order, pence)
```

Build the effect ID from values that don't change, such as the account, the action and the order. Never use the same ID for another operation.

Durable keeps the record of an effect after the execution ends. If you cancel an execution while the result isn't known, the external operation doesn't stop, and the record stays.

## Decision flow

Durable keeps a record for each effect ID. When a workflow reaches `Payments.charge`:

1. If the ID is new, Durable saves it as pending, and then calls `charge`.
2. If it is still pending from an earlier attempt, for example after a crash, Durable calls `find_charge` first. It calls `charge` again only when `find_charge` raises `durable.NotMade`.
3. If the result still isn't known, the workflow waits for `interval`, and then continues from step 2.
4. When the result is known, Durable saves it, and the step returns the result or raises the failure.

A saved result is permanent. Every step or execution with the same effect ID gets it, and Durable doesn't call either operation again.

`find_charge` answers in one of these ways:

| Answer | Meaning |
| :--- | :--- |
| Returns a result | The operation succeeded |
| Raises a failure in `fails_on` | The operation failed permanently |
| Raises `durable.NotMade` | No operation was accepted, none is running, and none can still complete |
| Raises `durable.OutcomeUnknown`, or another failure | The external system can't tell yet |

## Failures

`charge_order` handles each of the ways in which the charge can fail:

- **`Declined`** is in `fails_on`. It proves that the customer wasn't charged. To try again, use a new effect ID.
- **`durable.OutcomeUnknown`** means that five attempts ended without a known result. The customer may have been charged, so a person has to check.
- **`durable.RequestMismatch`** means that the arguments or the operation changed for an effect ID that already exists.

A timeout doesn't prove that the charge failed. The layer raises `durable.OutcomeUnknown` for it, and Durable looks for the charge after the interval.

> [!NOTE]
> All of the arguments belong to the request. If you add a note or a label as an argument and change it, you get a `RequestMismatch`. In TypeScript, you choose what is in `input`.

If a deploy changes the effect ID itself, an execution that has reached the step [diverges](./replay-stability.md#divergence).

## What the external system must guarantee

Durable prevents a double execution only if the external system gives these guarantees for each effect ID:

- **Idempotent execution** – Repeated or simultaneous calls make at most one payment, and return the same result. Mark the operation as `idempotent` if this is true.
- **Strict absence check** – The lookup says `NotMade` only if no payment was accepted, none is in progress, and no earlier call can still make one. Mark the lookup as `strict` if this is true.
- **Permanent result** – A payment that was found never changes.
- **Permanent failure** – A failure in `fails_on` means that the payment can't succeed later.
- **Honest unknown status** – If the system can't tell, the lookup raises `durable.OutcomeUnknown`.

The marks `idempotent` and `strict` don't change how Durable runs the effect. They tell the checker what it can rely on. Without them, the checker shows you how the customer can be charged twice. This is its report for a lookup that isn't strict and a payment that isn't idempotent:

```text [charge/unsafe_tests.blood]
    if charges > 1 { .Some("charged twice") } else { .None }
}

test "a lookup that can't see a recent payment yet leads to a second one" {
    let report = provide { durable.Checker, Slow.Checked } {
        durable.explore(.{}, { => charge_slow.run("42") }, { path, _end => twice(Slow.charge_count(path)) })
    }
```

> [!WARNING]
> Use an idempotency key even if the lookup is strict. A worker that has lost its lease can still make the call that it was about to make. TypeScript checks the lease again before each call, which makes this less likely. Blood doesn't check it yet.

## Compared with TypeScript

| TypeScript | Blood |
| :--- | :--- |
| `step.effect(key, { .. })` in the workflow | `effect` and `lookup` in the attribute of the operation |
| `lookup` returns `{ status: "not-found" }` | `lookup` raises `durable.NotMade` |
| `failsOn` is a function | `fails_on` lists the names of failures. It can't look at the values in them |
| `WorkflowEffectError` with a code | The failures `durable.OutcomeUnknown` and `durable.RequestMismatch` |
| `INVALID_EFFECT_REQUEST` | The code doesn't compile |
