# External Effects

Some operations must not happen twice, such as charging a payment card. `step.run` can run its function again after a crash, so it is not safe for these operations. Use `step.effect` instead. It checks whether the operation already happened before it tries again. The external system must [support this check](#idempotency-requirements-on-the-external-api).

## The double-execution hazard

Consider charging a customer inside `step.run`:

::dont[`step.run` can charge a customer twice]

```ts [src/workflows/unsafe-charge.ts]
import { workflow } from "@notation/durable";

export const unsafeCheckout = workflow<{ orderId: string; amount: number }>(
  async function* (step, event) {
    return yield* step.run("charge", async () => {
      return await payments.charge({
        orderId: event.params.orderId,
        amount: event.params.amount,
      });
    });
  }
);
```

::

The worker can crash or lose its [lease]{term} after the customer is charged, but before Durable saves the result. In the next [delivery]{term}, the step has no saved result, so `step.run` runs the function again and charges the card twice.

`step.effect` takes two functions instead of one. `perform` makes the charge, and `lookup` checks whether the charge was made.

## Defining an effect with `step.effect`

Give `step.effect` a [step key]{term} and an object that describes the operation:

::do[`step.effect` looks for an earlier charge before it charges again]

::code-notes

```ts [src/workflows/charge-order.ts]
import { workflow } from "@notation/durable";

export const chargeOrder = workflow<{ orderId: string; amount: number }>(
  async function* (step, event) {
    const { orderId, amount } = event.params;

    const charge = yield* step.effect("charge", {
      effectId: `acme:charge:order-${orderId}`,
      operation: "charge-v1",
      input: { amount },
      retryIn: 60_000,

      lookup: async (effectId) => {
        const found = await payments.findByIdempotencyKey(effectId);
        return found
          ? { status: "settled", result: found }
          : { status: "not-found" };
      },

      perform: async (effectId) => {
        return await payments.charge({
          orderId,
          amount,
          idempotencyKey: effectId,
        });
      },
    });

    return charge;
  }
);
```

- `effectId:`: Identifies this charge in every execution, and in the payment system.
- `operation:` to `input:`: Describe the request. Durable saves them, and throws an error if they change for the same `effectId`.
- `retryIn:`: The time in milliseconds to wait before the next attempt, when the result is not known.
- `lookup:` to `},`: Asks the payment system whether an earlier attempt made the charge.
- `perform:` to `},`: Makes the charge. The `effectId` is the idempotency key, so the payment system can recognise a repeated request.

::

::

The `input`, and the results of `perform` and `lookup`, must be [durable values](./step-values.md). If `perform` returns nothing, the result of the step is `undefined`.

### `stepKey` vs `effectId`

The step key identifies a step in one execution. The `effectId` identifies the operation everywhere, in all executions and in the external system.

Build the `effectId` from values that do not change, such as the account, the action and the order ID. Never use the same `effectId` for a different operation.

Durable keeps the record of an effect after the execution ends. If you cancel an execution while the result is not known, the external operation does not stop, and the record stays.

## Decision flow

Durable keeps a record for each `effectId`. When a workflow reaches `step.effect`:

1. If the `effectId` is new, Durable saves it as pending, and then calls `perform`.
2. If it is still pending from an earlier attempt, for example after a crash, Durable calls `lookup` first. It calls `perform` again only when `lookup` returns `not-found`.
3. If the result is still not known, the workflow waits for `retryIn`, and then continues from step 2.
4. When the result is known, Durable saves it, and the step returns the result or throws the error.

A saved result or failure is permanent. Every step or execution with the same `effectId` gets it, and Durable does not call `lookup` or `perform` again.

`lookup` must return one of these `EffectLookup` values:

| Status | Meaning |
| :--- | :--- |
| `{ status: "settled", result }` | Operation succeeded with `result` |
| `{ status: "failed", error }` | Operation failed permanently with `error` |
| `{ status: "not-found" }` | No operation was accepted, none is running, and none can still complete |
| `{ status: "unknown" }` | External state is not yet determinable |

If `lookup` throws an error, Durable treats the result as not known.

## Definite failures and uncertain retries

An error from `perform` does not prove that the operation failed. After a timeout, for example, the customer may or may not have been charged. Durable therefore waits for `retryIn` after any error, and then calls `lookup`.

The optional fields `failsOn` and `maxAttempts` change this.

### Failures that are certain

Some errors prove that the operation did not happen and never will, such as a declined card. Return `true` from `failsOn` for these errors:

```ts [src/workflows/charge-order.ts]
const charge = yield* step.effect("charge", {
  // ...the fields from the first example
  failsOn: (err) => err instanceof CardDeclinedError, // [!code highlight]
});
```

Durable saves the failure, and the step throws the error. To try the operation again, use a new `effectId`.

Return `false` for timeouts, lost connections and unclear server errors. Durable calls `failsOn` only for errors from `perform`, not for errors from `lookup`.

### A limit on attempts

Without a limit, the step tries again until the result is known. Set `maxAttempts` to stop earlier, and handle the error:

```ts [src/workflows/charge-order.ts]
try {
  return yield* step.effect("charge", {
    // ...the fields from the first example
    maxAttempts: 5, // [!code highlight]
  });
} catch (err) {
  if (
    err instanceof WorkflowEffectError &&
    err.code === "EFFECT_OUTCOME_UNKNOWN"
  ) {
    return { status: "needs-review" as const };
  }
  throw err;
}
```

After five attempts without a known result, the step throws a `WorkflowEffectError`. The customer may have been charged, so a person has to check. The record of the effect stays pending.

With `maxAttempts: 1`, the step throws this error after the first attempt, without waiting.

## Idempotency requirements on the external API

`step.effect` prevents double execution only when the external API upholds five guarantees for each effect ID:

- **Idempotent execution** – Repeated or concurrent calls to `perform` execute at most one operation and return one consistent result. Pass `effectId` as the API's idempotency key.
- **Strict absence check** – Return `{ status: "not-found" }` from `lookup` only when no operation was accepted, none is currently in flight, and no prior call can still finish. Returning not-found for an in-flight call causes `step.effect` to call `perform` again.
- **Immutable settlement** – A settled status always returns the same result produced by execution and never changes afterward.
- **Permanent failure** – A failed lookup result or an error matched by `failsOn` guarantees the operation did not succeed and cannot succeed later.
- **Honest unknown status** – When the API cannot confirm success, failure, or absence, `lookup` returns `{ status: "unknown" }` or rejects so Durable retries later.

## Validation, mismatches, and conflicts

Durable validates effect descriptors and tracks request consistency across deliveries and concurrent workers:

| [Code]{copy} | Cause |
| :--- | :--- |
| `INVALID_EFFECT_REQUEST` | A field is missing or has an invalid value |
| `EFFECT_REQUEST_MISMATCH` | `operation` or `input` changed for an existing `effectId` |

These values are valid:

- `effectId` and `operation` are strings that are not empty.
- `input` is a plain object of durable values.
- `retryIn` is a finite number that is not negative.
- `maxAttempts` is a positive integer.

If a deploy changes the operation name or input payload for an already-recorded effect ID – such as changing the charge amount without changing the ID – `step.effect` throws `WorkflowEffectError` with `EFFECT_REQUEST_MISMATCH` before calling `lookup` or `perform`.

Keep the same `effectId` when updating `lookup` or `perform` logic only if the new callbacks preserve the same external contract.

If two callers settle the same `effectId` concurrently with different outcomes, the first recorded outcome wins. Durable logs a warning and records the discrepancy as a conflict on the effect record.
