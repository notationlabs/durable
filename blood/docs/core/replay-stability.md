<!-- code: ../examples -->

# Replay Stability

Each [delivery]{term} runs the workflow from the top, and each step looks up its record by its [step key]{term}. A step with a record returns the recorded value instead of running again. [Replay]{term} is therefore correct only while the code requests the same step keys that the execution's history recorded.

A deploy can break this for executions that are in flight. This page describes how Notation Durable detects that the code no longer matches the history, what happens to such an execution, and the two ways to change a workflow safely while executions are in flight: workflow versions and patches.

The examples on this page use one workflow, `place_order`. It reserves stock, charges the card, and then waits two days for a courier:

```blood [stability/stability.blood]
@derive(durable.Workflow)
pub fn place_order(
    @durable.Workflow(version: 2) order: str,
) -> str needs { Warehouse, Payments, durable.Step } fails { durable.WorkflowCancelled, durable.Stopped } {
    durable.Step.run_unit("reserve-stock") { Warehouse.reserve(order) }?
    durable.Step.run_unit("charge") { Payments.charge(order) }?
    durable.Step.delay("courier", 2 * DAY)?
    "shipped"
}
```

Order 42 is waiting on the courier. Its history holds three records: `reserve-stock`, `charge` and `courier`.

These rules are the same in TypeScript, and so are the records. A workflow that you [rewrite in Blood](./moving-from-typescript.md) is therefore a deploy like any other, if it keeps the step keys.

## Step keys

Every step takes its key as the first argument. Keep the key stable across deploys. You can change the code in the block, or move the step, as long as the key stays the same.

## Divergence

A delivery diverges when the workflow code no longer matches the execution's history. Durable detects it with one rule: **no step does new work while a recorded step has not been requested.**

### Consumed steps

At the start of each delivery, Durable reads the list of step keys the execution has records for. During the delivery, a recorded step counts as consumed once workflow code requests its key.

For order 42 on the original code, the delivery after the courier delay requests `reserve-stock`, `charge` and `courier` in turn. All three records are consumed, and the workflow returns.

### When Durable checks

Durable checks that every recorded step is consumed at these points:

- before a step runs that has no record;
- before a step continues that has an unfinished record, such as a store, join or effect wait, a retry, or a delay whose time has not passed; and
- before the delivery ends, whether the workflow completed, failed, was cancelled or has to wait.

Three more cases diverge at any point:

- Workflow code requests a recorded key as a different kind of step, such as `durable.Step.delay("charge", ms)?` for a key recorded by `durable.Step.run`.
- A recorded value doesn't fit the type that the code has for it (see [Type changes](#type-changes)).
- The stored params don't fit the parameters of the workflow (see [Changed params](#changed-params)).

### Example: a renamed step

The shop starts charging tax, and a developer replaces `charge` with `charge-v3`:

```blood [stability/stability.blood]
durable.Step.run_unit("reserve-stock") { Warehouse.reserve(order) }?
durable.Step.run_unit("charge-v3") { Payments.charge_with_tax(order) }?
durable.Step.delay("courier", 2 * DAY)?
```

The next delivery of order 42 goes as follows:

1. `reserve-stock` replays from its record, and is consumed.
2. `charge-v3` has no record, so Durable checks the history before running it.
3. The record for `charge` has not been consumed, so the delivery diverges. `charge-v3` does not run.

Code that is edited to return or fail before a recorded step diverges in the same way. The check at the end finds the unconsumed record, so the edit cannot end the execution. When the new code fails, the divergence's `message` names that failure.

A new step inserted before a recorded step also diverges. If the developer adds a step `receipt` between `charge` and `courier`, order 42 reaches `receipt` with `courier` unconsumed. A new step after the last recorded step is safe, because by then every record has been consumed. [Patches](#patches) make the first kind of edit safe.

### What a divergence does

Divergence is not a failure of the workflow. Durable ends the delivery itself:

- **Workflow code cannot catch it.**
- **No new work starts.** The step that would have run does not run.
- **No outcome is recorded.** The execution gets a `divergence` instead, and its status stays as it was, such as `.Suspended`.
- **The execution is parked.** While `divergence` is set, no wake delivers the execution. Wakes from delays, stores and joins stay pending, so the execution does not run again in a loop.
- **It is not a failed delivery.** It does not count towards the delivery limit.

For order 42, `execution.divergence` now has these fields:

| Field | Value |
| :--- | :--- |
| `code` | `NONDETERMINISTIC_REPLAY` |
| `step_key` | `charge-v3`, the step that would have run |
| `message` | `Step "charge-v3" would run, but replay did not reach recorded step "charge"` |
| `detected_at` | The time in milliseconds since the epoch |

| Code | Cause |
| :--- | :--- |
| `NONDETERMINISTIC_REPLAY` | A recorded step was not requested, or a recorded key was requested as another kind of step |
| `STEP_SCHEMA_CHANGED` | The record of a step doesn't fit the type in the code |
| `STORE_SCHEMA_CHANGED` | The state of a [store](./stores.md) doesn't fit its type |
| `PARAMS_SCHEMA_CHANGED` | The stored params don't fit the parameters of the workflow |

A deadline can be added to a `when` that is still waiting, or removed from it, without a divergence.

A [graceful cancellation](./cancellation.md) of a diverged execution is recorded but not delivered, because no delivery runs while the divergence is set.

### Finding diverged executions

`list` takes a `diverged` filter, and every execution carries `divergence` while it is set:

```blood [diverged.blood]
pub fn diverged_orders() -> Vec<durable.Execution> needs { durable.Executions } fails { durable.ListRequestError, durable.Infrastructure } {
    durable.Executions.list(.{ workflow_id: .Some("place-order"), diverged: .Some(true) })?.executions
}
```

`diverged: .Some(false)` returns only executions without a divergence.

### Clearing a divergence

An operator has two ways to resolve a diverged execution:

1. Deploy code that matches the history, and call `clear_divergence`. Usually the fix is to keep the old step for executions that recorded it, behind a [version gate](#workflow-versions) or a [patch](#patches).
2. [Force-cancel the execution](./cancellation.md#forced-cancellation).

`clear_divergence` removes the divergence and makes the execution due now:

```blood [diverged.blood]
pub fn clear_order(execution_id: str) -> Option<bool> needs { durable.Executions } fails { durable.Infrastructure } {
    durable.Executions.clear_divergence(execution_id)?
}
```

It returns `.Some(true)` if it cleared a divergence, `.Some(false)` if there was none, and `.None` for an unknown ID.

The next delivery replays the execution on the code deployed by then. If that code still diverges, the delivery sets `divergence` again with a new `detected_at`.

### Inside combinators

The steps in the branches of a [combinator](./concurrent-steps.md) finish in a different order on each delivery, so the check before each step does not apply inside a branch. These checks still cover combinators:

- A settled combinator whose branches no longer reach its recorded decision diverges. For example, an `all2` recorded that every branch returned, and a branch now fails.
- Before the delivery ends, every recorded step must be consumed. An unsettled combinator whose branch step was renamed diverges at that point.

**Detection inside an unsettled combinator happens late.** The check runs only at the end of the delivery, so a new branch step may already have run and been recorded. If `place_order` renames a step inside an `all2` that has not settled, the renamed step runs before the delivery diverges. Gate changes to branches on a [workflow version](#workflow-versions).

## Workflow versions

A workflow can declare a version on its first parameter. The first step record of each execution keeps the version, and every later delivery exposes the recorded version as `durable.Step.event().workflow_version`, whatever version the current code declares:

```blood [stability/stability.blood]
/// Charges tax on new orders only.
@derive(durable.Workflow)
pub fn charges_tax_from_version_3(
    @durable.Workflow(version: 3) order: str,
) -> str needs { Warehouse, Payments, durable.Step } fails { durable.WorkflowCancelled, durable.Stopped } {
    durable.Step.run_unit("reserve-stock") { Warehouse.reserve(order) }?
    if durable.Step.event().workflow_version < 3 {
        durable.Step.run_unit("charge") { Payments.charge(order) }?
    } else {
        durable.Step.run_unit("charge-v3") { Payments.charge_with_tax(order) }?
    }
    durable.Step.delay("courier", 2 * DAY)?
    "shipped"
}
```

Order 42 started under version 2, so it keeps the `charge` step and replays without divergence. A new order records version 3 and charges tax.

- A version is a non-negative integer. The compiler refuses any other value.
- A workflow that declares no version is version 1.
- If a delivery ends before any step record, for example because the worker crashed, no history exists yet. The next delivery records the version deployed by then.
- `execution.workflow_version` has the version once it is recorded.

## Patches

`durable.Step.patched(id)` makes a smaller change than a version. It answers one question: did this execution reach this point before or after the patch was deployed?

The shop wants to email a receipt after the charge. The new step goes between `charge` and `courier`, which would make order 42 diverge (see [Example: a renamed step](#divergence-example-a-renamed-step)). With a patch, it does not:

```blood [stability/stability.blood]
durable.Step.run_unit("charge") { Payments.charge(order) }?
if durable.Step.patched("send-receipt")? {
    durable.Step.run_unit("receipt") { Mail.receipt(order) }?
}
durable.Step.delay("courier", 2 * DAY)?
```

`patched` decides in three steps:

1. If a marker for `send-receipt` is recorded, it returns `true`.
2. Otherwise, if any recorded step has not been consumed, the original run passed this point without the patch. It returns `false` and records nothing.
3. Otherwise replay is at the end of the history. It records a marker under the step key `$$patch$$:send-receipt` and returns `true`.

| Execution | `patched("send-receipt")` | Why |
| :--- | :--- | :--- |
| Order 42, waiting on `courier` | `false` | `courier` is recorded and not yet consumed |
| Order 43, admitted after the deploy | `true`, and records a marker | Nothing after this point is recorded |
| Order 43, on a later delivery | `true` | The marker is recorded |
| An order suspended on a retry of `charge` at the deploy | `true`, and records a marker | Every record is consumed when it reaches the patch |

A second `patched` call with the same ID in the same delivery returns the same answer as the first.

A marker counts as a recorded step. Keep the `patched` call in the code while any execution that recorded the marker can still be delivered. Without the call the marker stays unconsumed, and the execution diverges.

### Patches inside combinators

Inside a branch, whether the execution passed a point depends on how the branches interleave. A `patched` call inside a branch therefore fails the branch with the code `PATCH_IN_COMBINATOR`, and records nothing.

Call `durable.Step.patched` before the combinator and use the result in the branches, or gate the change on `workflow_version`.

## Type changes

Replay reads a recorded value with the type that the code has now. If the value no longer fits, the delivery diverges with the code `STEP_SCHEMA_CHANGED`. This also happens if a recorded failure is no longer one that the block can raise.

| Change | Old records |
| :--- | :--- |
| A new field with a default | Can be read |
| A new field without a default | Diverge |
| A field with another type | Diverge |

Gate such a change on the workflow version or on a patch, and keep the old type for the old executions.

## Changed params

Durable stores the params of an execution when it is triggered. A deploy that changes the parameters of the workflow also applies to executions in flight:

| Change | Executions in flight |
| :--- | :--- |
| A new parameter of the type `Option` | Get `.None` |
| Any other new parameter | Diverge with `PARAMS_SCHEMA_CHANGED` |
| A renamed parameter | Diverge, unless `@durable.Workflow(name: "..")` keeps the old name |
| A removed parameter | Go on. The stored value isn't read |

An execution without any step record fails with `InvalidParams` instead, because it was probably triggered with the wrong params.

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

| New code | Report |
| :--- | :--- |
| `charges_tax`, which renames the step | Begins with `the new code doesn't fit the recorded steps` |
| `charges_tax_from_version_3` | Begins with `proved` |
| `sends_receipt`, which inserts a step | Begins with `the new code doesn't fit the recorded steps` |
| `sends_receipt_with_patch` | Begins with `proved` |

To use this test, keep the old function in the code until no execution runs it anymore.
