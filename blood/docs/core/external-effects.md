<!-- code: ../examples -->

# External Effects

Some operations must not happen twice, such as charging a payment card. `durable.Step.run` can run its block again after a crash, so it is not safe for these operations. Use `durable.Step.effect` instead. It checks whether the operation already happened before it tries again. The external system must [support this check](#idempotency-requirements-on-the-external-api).

## The double-execution hazard

Consider charging a customer inside `durable.Step.run`:

::dont[`durable.Step.run` can charge a customer twice]

```blood [unsafe_charge.blood]
@derive(durable.Workflow)
pub fn unsafe_checkout(@durable.Workflow(name: "orderId") order: str, amount: u64) -> str needs { Payments, durable.Step } fails { durable.WorkflowCancelled, durable.Stopped } {
    durable.Step.run("charge") { Payments.charge(order, amount) }?
}
```

::

The worker can crash or lose its [lease]{term} after the customer is charged, but before Durable saves the result. In the next [delivery]{term}, the step has no saved result, so `durable.Step.run` runs the block again and charges the card twice.

`durable.Step.effect` takes two closures instead of one. The closure `perform` makes the charge, and the closure `lookup` checks whether the charge was made.

## Defining an effect

Both closures call an activity of the payment system. `Performed` and `Found` are the answers that they can give:

```blood [charge_order.blood (types)]
@derive(durable.Activity)
pub service Provider {
    /// Charges once for each `effect_id`, however often it is called.
    @durable.Activity(idempotent)
    fn charge(effect_id: str, order: str, amount: u64) -> durable.Performed<str, CardDeclined>

    /// Looks for the charge that an earlier attempt may have made.
    @durable.Activity(strict)
    fn find_charge(effect_id: str) -> durable.Found<str, CardDeclined>
}
```

The step takes a [step key]{term}, a description of the operation, and the closures. This workflow uses `try_effect`, because the charge can fail with `CardDeclined`:

::do[An effect looks for an earlier charge before it charges again]

::code-notes

```blood [charge_order.blood]
@derive(durable.Workflow)
pub fn charge_order(
    @durable.Workflow(name: "orderId") order: str,
    amount: u64,
) -> Charged needs { Provider, durable.Step, durable.EffectSteps } fails { CardDeclined, durable.EffectError, durable.WorkflowCancelled, durable.Stopped } {
    let request = durable.EffectRequest {
        effect_id: "acme:charge:order-$order",
        operation: "charge-v1",
        input: ChargeInput { amount },
        retry_in_ms: 60_000,
        max_attempts: .Some(5),
    }

    let charge = durable.Step.try_effect(
        "charge",
        request,
        CardDeclined.raise,
        { effect_id => Provider.find_charge(effect_id) },
        { effect_id => Provider.charge(effect_id, order, amount) },
    ) catch {
        durable.EffectError { code, .. } if code is .OutcomeUnknown => return .NeedsReview,
        _ => ?,
    }
    .Paid(charge)
}
```

- `effect_id:`: Identifies this charge in every execution, and in the payment system.
- `operation:` to `input:`: Describe the request. Durable saves them, and raises an error if they change for the same effect ID.
- `retry_in_ms:`: The time in milliseconds to wait before the next attempt, when the result is not known.
- `{ effect_id => Provider.find_charge(effect_id) },`: The `lookup`. It asks the payment system whether an earlier attempt made the charge.
- `{ effect_id => Provider.charge(effect_id, order, amount) },`: The `perform`. It makes the charge. The effect ID is the idempotency key, so the payment system can recognise a repeated request.

::

::

A workflow with an effect lists `durable.EffectSteps` in its `needs`.

| Function | Use it when the operation |
| :--- | :--- |
| `effect` | Returns a value, and never fails for certain |
| `effect_unit` | Returns nothing, and never fails for certain |
| `try_effect` | Returns a value or a failure |
| `try_effect_unit` | Returns nothing or a failure |

The `input` and the results must be [durable values](./step-values.md).

### Step key vs effect ID

The step key identifies a step in one execution. The effect ID identifies the operation everywhere, in all executions and in the external system.

Build the effect ID from values that do not change, such as the account, the action and the order ID. Never use the same effect ID for a different operation.

Durable keeps the record of an effect after the execution ends. If you cancel an execution while the result is not known, the external operation does not stop, and the record stays.

## Decision flow

Durable keeps a record for each effect ID. When a workflow reaches the effect:

1. If the effect ID is new, Durable saves it as pending, and then calls `perform`.
2. If it is still pending from an earlier attempt, for example after a crash, Durable calls `lookup` first. It calls `perform` again only when `lookup` returns `.NotFound`.
3. If the result is still not known, the workflow waits for `retry_in_ms`, and then continues from step 2.
4. When the result is known, Durable saves it, and the step returns the result or raises the failure.

A saved result or failure is permanent. Every step or execution with the same effect ID gets it, and Durable does not call `lookup` or `perform` again.

`lookup` returns one of these `durable.Found` values:

| Value | Meaning |
| :--- | :--- |
| `.Settled(result)` | Operation succeeded with `result` |
| `.Failed(failure)` | Operation failed permanently with `failure` |
| `.NotFound` | No operation was accepted, none is running, and none can still complete |
| `.Unknown` | External state is not yet determinable |

## Definite failures and uncertain retries

An error of the payment system does not prove that the operation failed. After a timeout, for example, the customer may or may not have been charged. The layer that calls the payment system therefore says what it knows. `perform` returns one of these `durable.Performed` values:

| Value | Meaning |
| :--- | :--- |
| `.Settled(result)` | Operation succeeded with `result` |
| `.Failed(failure)` | The operation did not happen and never will |
| `.Unknown` | Anything else. Durable waits for `retry_in_ms`, and then calls `lookup` |

### Failures that are certain

Return `.Failed` only for errors that prove that the operation did not happen, such as a declined card. Durable saves the failure, and `try_effect` raises it as `CardDeclined`. To try the operation again, use a new effect ID.

Return `.Unknown` for timeouts, lost connections and unclear server errors.

### Results that cannot be recorded

If the result has a value that [cannot be recorded](./step-values.md#values-that-cannot-be-recorded), such as an infinite number, the effect stays pending. The delivery stops with an error in the log. A later delivery calls `lookup`, so the operation does not run a second time.

### A limit on attempts

Without `max_attempts`, the step tries again until the result is known. `charge_order` stops after five attempts:

```blood [charge_order.blood]
) catch {
    durable.EffectError { code, .. } if code is .OutcomeUnknown => return .NeedsReview,
    _ => ?,
}
```

After five attempts without a known result, the step raises a `durable.EffectError`. The customer may have been charged, so a person has to check. The record of the effect stays pending.

With `max_attempts: .Some(1)`, the step raises this error after the first attempt, without waiting.

## Idempotency requirements on the external API

An effect prevents double execution only when the external API upholds these guarantees for each effect ID:

- **Idempotent execution** – Repeated or concurrent calls to `perform` execute at most one operation and return one consistent result. Pass the effect ID as the API's idempotency key.
- **Strict absence check** – Return `.NotFound` from `lookup` only when no operation was accepted, none is currently in flight, and no prior call can still finish. If `lookup` returns `.NotFound` for a call that is in flight, Durable calls `perform` again.
- **Immutable settlement** – A settled status always returns the same result produced by execution and never changes afterward.
- **Permanent failure** – `.Failed` guarantees the operation did not succeed and cannot succeed later.
- **Honest unknown status** – When the API cannot confirm success, failure, or absence, `lookup` returns `.Unknown` so Durable retries later.

### Checking the guarantees

Mark an activity as `idempotent` or `strict` if the external API gives the first or the second guarantee. The marks don't change how Durable runs the effect. They tell the [checker](./testing.md) what it can rely on.

Without the marks, the checker shows how a customer can be charged twice. This is its report for a payment system whose list of payments is behind:

```text [charge/unsafe_tests.blood]
charged twice
  Slow.charge "42" -> 1, then the worker dies
  Slow.find "acme:slow:order-42" -> not made, because it can't see it yet
  Slow.charge "42" -> 1
```

## Validation, mismatches, and conflicts

A `durable.EffectError` has one of these codes:

| Code | In the record | Cause |
| :--- | :--- | :--- |
| `.InvalidRequest` | `INVALID_EFFECT_REQUEST` | A field has an invalid value |
| `.RequestMismatch` | `EFFECT_REQUEST_MISMATCH` | `operation` or `input` changed for an existing effect ID |
| `.OutcomeUnknown` | `EFFECT_OUTCOME_UNKNOWN` | The result is not known after `max_attempts` |

These values are valid:

- `effect_id` and `operation` are strings that are not empty.
- `input` is a struct of durable values.
- `max_attempts` is at least 1.

If a deploy changes the operation name or the input for an effect ID that is already recorded – such as changing the charge amount without changing the ID – the step raises `.RequestMismatch` before calling `lookup` or `perform`.

Keep the same effect ID when updating `lookup` or `perform` only if the new closures preserve the same external contract.

If two callers settle the same effect ID concurrently with different outcomes, the first recorded outcome wins. Durable logs a warning and records the discrepancy as a conflict on the effect record.
