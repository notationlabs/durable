<!-- code: ../examples -->

# Replay Stability

Each [delivery]{term} runs the workflow from the top, and each step looks for its record at its position. [Replay]{term} is correct only while the code calls the same steps in the same order as the recorded history.

A deploy can break this for executions that are in progress. This page describes how Durable finds out that the code no longer matches the history, what happens to such an execution, and how to change a workflow safely.

The examples use one workflow, `place_order`. It reserves stock, charges the card, and then waits for two days for a courier:

```blood [stability/stability.blood]
@derive(durable.Workflow)
pub fn place_order(
    order: str,
) -> str needs { Warehouse, Payments, durable.Step } fails { durable.Stopped } {
    durable.Step.version(2)?
    Warehouse.reserve(order)?
    Payments.charge(order)?
    durable.Step.delay(2 * DAY)?
    "shipped"
}
```

Order 42 is waiting for the courier. Its history has these records:

| Position | Request |
| :--- | :--- |
| `0` | `Warehouse.reserve "42"` |
| `1` | `Payments.charge "42"` |
| `2` | The delay |

## Step positions

Blood has no step keys, so you have no keys to choose or to keep stable. The options for keyless steps, such as `requireStepKeys`, don't exist.

A position is the number of the step in the execution. A step in a branch has a position below its combinator, such as `3.0.1`. The record also contains the operation and its arguments, and Durable compares all of them.

Positions are stricter than keys. These changes are safe in TypeScript, and diverge in Blood:

- Finished steps change places.
- An argument of a finished call changes.

## Divergence

A delivery diverges when a step doesn't match the record at its position, or when the workflow ends before it has reached every record.

### Example: a replaced call

The shop starts to charge tax, and a developer replaces `charge` with `charge_with_tax`:

```blood [stability/stability.blood]
/// Charges tax, and breaks the orders in progress.
@derive(durable.Workflow)
pub fn charges_tax(
    order: str,
) -> str needs { Warehouse, Payments, durable.Step } fails { durable.Stopped } {
    Warehouse.reserve(order)?
    Payments.charge_with_tax(order)?
    durable.Step.delay(2 * DAY)?
    "shipped"
}
```

The next delivery of order 42 goes as follows:

1. `Warehouse.reserve` matches the record at position `0`, and returns the saved result.
2. `Payments.charge_with_tax` asks for position `1`, but the record there is `Payments.charge`.
3. The delivery diverges, and the card isn't charged again.

A step that is inserted before a recorded step diverges in the same way. A step after the last record is safe.

### What a divergence does

A divergence isn't a failure of the workflow:

- **The workflow can't catch it.**
- **No new step starts.** A call that is already running in another branch is still recorded.
- **The execution has no outcome.** Its status stays as it was, such as `.Suspended`.
- **The execution is parked.** Delays, stores and children no longer wake it.

`execution.divergence` says what happened. For order 42:

| Field | Value |
| :--- | :--- |
| `code` | `NONDETERMINISTIC_REPLAY` |
| `position` | `1` |
| `message` | ``Step 1 is recorded as `Payments.charge "42"`, but replay asked for `Payments.charge_with_tax "42"` `` |

| Code | Cause |
| :--- | :--- |
| `NONDETERMINISTIC_REPLAY` | A step doesn't match its record, or a recorded step wasn't reached |
| `STEP_SCHEMA_CHANGED` | A recorded value no longer fits its type |
| `STORE_SCHEMA_CHANGED` | The state of a store no longer fits its type |
| `START_REQUEST_MISMATCH` | A child was started with other arguments, and the start wasn't recorded |
| `PATCH_IN_COMBINATOR` | `durable.Step.patched` was called in a branch |

### Finding diverged executions

`list` has a filter for them:

```blood [diverged.blood]
pub fn diverged_orders() -> Vec<durable.Execution> needs { durable.Executions } fails { durable.ListRequestError, durable.Infrastructure } {
    durable.Executions.list(.{ workflow_id: .Some("place-order"), diverged: .Some(true) })?.executions
}
```

### Clearing a divergence

There are two ways to resolve a diverged execution:

1. Deploy code that matches the history, and clear the divergence. The code usually keeps the old step for the old executions, with a [version](#workflow-versions) or a [patch](#patches).
2. [Force the execution to end](./cancellation.md#forced-cancellation).

`clear_divergence` makes the execution ready to run. It returns `.None` for an unknown ID, and `.Some(false)` if there was no divergence:

```blood [diverged.blood]
pub fn clear_order(execution_id: str) -> Option<bool> needs { durable.Executions } fails { durable.Infrastructure } {
    durable.Executions.clear_divergence(execution_id)?
}
```

If the code still doesn't match, the next delivery diverges again.

### In branches

A changed step in a branch diverges when the workflow reaches it. Durable makes the calls of branches at the same time, so another branch can start a new call before the divergence is found. Use a version for a change in a branch.

## Workflow versions

A workflow can declare a version before its first step. The first record of an execution keeps the version, and `durable.Step.version` returns the recorded one in every later delivery:

```blood [stability/stability.blood]
/// Charges tax on new orders only.
@derive(durable.Workflow)
pub fn charges_tax_from_version_3(
    order: str,
) -> str needs { Warehouse, Payments, durable.Step } fails { durable.Stopped } {
    let version = durable.Step.version(3)?
    Warehouse.reserve(order)?
    if version < 3 {
        Payments.charge(order)?
    } else {
        Payments.charge_with_tax(order)?
    }
    durable.Step.delay(2 * DAY)?
    "shipped"
}
```

Order 42 started with version 2, so it continues with `charge`. A new order records version 3, and pays tax.

- A workflow that declares no version has version 1.
- If a delivery dies before its first record, the next one records the version of the code that is deployed then.
- The version of an execution is in `execution.workflow_version`.

## Patches

`durable.Step.patched(id)` is for a smaller change. It says whether this execution came to this point after the patch was deployed.

The shop wants to send a receipt after the charge. The new step comes before the delay, which would make order 42 diverge. With a patch, it doesn't:

```blood [stability/stability.blood]
/// Sends a receipt for an order that hasn't come to the courier yet.
@derive(durable.Workflow)
pub fn sends_receipt_with_patch(
    order: str,
) -> str needs { Warehouse, Payments, Mail, durable.Step } fails { durable.Stopped } {
    Warehouse.reserve(order)?
    Payments.charge(order)?
    if durable.Step.patched("send-receipt")? {
        Mail.receipt(order)?
    }
    durable.Step.delay(2 * DAY)?
    "shipped"
}
```

`patched` decides in this order:

1. If this patch is recorded at this position, it returns `true`.
2. If another step is recorded at this position, the execution passed this point before the patch. It returns `false`, and records nothing.
3. If nothing is recorded at this position, it records the patch and returns `true`.

| Execution | `patched("send-receipt")` |
| :--- | :--- |
| Order 42, which waits for the courier | `false` |
| Order 43, which started after the deploy | `true` |

Keep the call of `patched` in the code while an execution that recorded it can still run. If you remove it, that execution diverges.

`patched` can't be used in a branch. In Blood this parks the execution with the code `PATCH_IN_COMBINATOR`, and in TypeScript it raises an error in the branch. Call `patched` before the combinator, and use the answer in the branch.

## Checking a deploy

`durable.upgrade` takes the old and the new code. It stops the old code at every point at which an execution can be, and continues with the new code:

```blood [stability/stability_tests.blood]
/// Deploys new code at every point of every order.
priv fn upgrade_to(code: Code) -> str {
    provide { durable.Checker, Warehouse.Checked, Payments.Checked, Mail.Checked } {
        durable.upgrade(.{}, { => place_order.run("42") }, { => match code {
            .Tax => charges_tax.run("42"),
            .TaxFromVersion3 => charges_tax_from_version_3.run("42"),
            .Receipt => sends_receipt.run("42"),
            .ReceiptWithPatch => sends_receipt_with_patch.run("42"),
        } }, { path, end =>
            let charges = Payments.charge_count(path) + Payments.charge_with_tax_count(path)
            if charges > 1 {
                .Some("charged twice")
            } else if end is .Done(_) && (charges != 1 || path.now != 2 * DAY) {
                .Some("shipped too early")
            } else {
                .None
            }
        })
    }.text()
}
```

For the replaced call, the report begins with `the new code doesn't fit the journal`. The versions with `Step.version` and `Step.patched` are proved. TypeScript has no equivalent.

To use it, keep the old function in the code until no execution runs it anymore.

## Type changes

A recorded value is JSON, and replay reads it with the type that the code has now. If the value no longer fits, the delivery diverges with the code `STEP_SCHEMA_CHANGED`. This also happens if a recorded failure is no longer in the `fails` of the operation.

| Change | Old records |
| :--- | :--- |
| A new field with a default | Can be read |
| A new field with the type `Option` and the default `.None` | Can be read |
| A new field without a default | Diverge |
| A field with another type | Diverge |

Use a version or a patch for a change that old records don't fit.
