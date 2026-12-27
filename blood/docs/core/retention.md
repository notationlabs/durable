# Execution Retention

By default, the runtime keeps everything an [execution]{term} writes: its execution record, with its params and outcome, every attempt of every step, a receipt for every store update, its start requests and its waiters. The database therefore grows with every execution.

With a retention policy, the runtime prunes terminal executions once they are older than a configured period. Pruning deletes the execution's history and replaces its record with a small tombstone. The tombstone stays for good, so the execution ID is never admitted again, and `poll` can still tell a pruned execution from an ID that was never used.

The examples on this page are from a shop. The workflow `ship_order` ships an order, with an execution ID such as `order-42`. The workflow `charge_order` makes the payment.

## Configuring retention

A policy is a `durable.Retention`:

```blood [policy.blood]
pub const DAY: u64 = 24 * 60 * 60_000

pub fn policy() -> durable.Retention {
    durable.Retention {
        default: .{ completed: .Some(7 * DAY), failed: .Some(30 * DAY), cancelled: .Some(7 * DAY) },
        workflows: [
            // Keep payments for a year, for audit.
            .{ workflow_id: charge_order.id(), policy: .{ completed: .Some(365 * DAY), failed: .Some(365 * DAY) } },
        ],
    }
}
```

Pass it to [`durable.work`](../environments/running-a-program.md) as the option `retain`:

```blood [policy.blood]
/// The options for `durable.work`.
pub fn options() -> durable.DispatcherOptions {
    durable.DispatcherOptions { retain: .Some(policy()), prune_ms: 5 * 60_000 }
}
```

- Each period is in milliseconds, counted from when the execution's terminal outcome was recorded.
- An omitted period keeps executions with that outcome forever. In the example, a cancelled `charge-order` execution is never pruned.
- A workflow's entry replaces `default` as a whole. It is not merged with it. That is why `charge-order` has no `cancelled` period, even though `default` has one.
- A workflow with no entry uses `default`.
- Without `retain`, the worker does not prune.

The policy is not stored. A new period in the next deploy also applies to executions that are already terminal. Shortening `completed` from 7 days to 1 day prunes every completed execution older than 1 day at the next pruning pass.

## Which executions are pruned

Only terminal executions are pruned: `.Completed`, `.Failed` and `.Cancelled`. An execution that is admitted, running or suspended is never pruned, whatever its age. Neither is an execution parked with a [divergence](./replay-stability.md#divergence), because it is not terminal.

With the policy above, `order-42`, completed on 1 October, is pruned at the first pruning pass after 8 October.

An execution that another execution is still joining is kept, even after its period has passed. See [Joins](#joins).

## What pruning deletes

Pruning an execution deletes:

- its step records, every attempt of every step, including the decisions of combinators and the markers of patches;
- its store receipts, which let [replay]{term} return an update's result without applying it again;
- the start requests it recorded as a caller;
- any store, effect and join waiters it still has;
- the contents of its execution record: params, context, outcome, cancellation, parent, workflow version and divergence; and
- with `prune_own_stores: true` in its policy, every store whose ID equals the execution ID.

When another execution waits on one of those stores, the same write wakes it. The woken execution reads the store again, and finds it created again from its starting state.

A store from `durable.Step.own_store` has the execution ID as its ID. Such stores are kept unless the policy sets `prune_own_stores`. Set it only when no other code reads the store after the execution ends.

The SQLite file does not get smaller, because SQLite keeps the free space for new data. `VACUUM` gives it back to the disk.

## What pruning keeps

- **The tombstone.** It has the execution ID, the workflow ID, the terminal status and the time of pruning. Tombstones are never deleted.
- **Children.** A child follows its own workflow's policy.
- **Shared stores**, the stores with an ID that is not the execution ID.
- **Effect records.** An effect ID can be shared with other executions, and an effect's settled result must not be deleted.

## Tombstones

`durable.Executions.poll` raises `durable.ExecutionPruned` for a pruned execution, and returns `.None` for an ID that was never admitted:

```blood [check_order.blood]
pub fn check_order(order_id: str) -> str needs { durable.Executions } fails { durable.Infrastructure } {
    let found = durable.Executions.poll(order_id) catch {
        durable.ExecutionPruned { tombstone } => return "${tombstone.terminal_status.as_str()}, and pruned",
        _ => ?,
    }
    let execution = found ?? return "unknown"
    execution.status.as_str()
}
```

The `tombstone` has the fields `execution_id`, `workflow_id`, `terminal_status` and `pruned_at`.

Because the tombstone stays, the execution ID stays in use:

| Trigger | Code of the `durable.TriggerError` |
| :--- | :--- |
| `.with_id("order-42")` | `EXECUTION_ID_CONFLICT`, as for any used ID |
| `.once("order-42")` | `EXECUTION_PRUNED`. The params it would compare are gone |

So a late retry of the trigger for `order-42` cannot ship the order a second time.

## Joins

A [`join`](./child-workflows.md#start-and-join) reads the target's outcome from its record. A target is therefore not pruned while another execution that has not ended waits for its outcome. Once the joiner has recorded its join step, the target can be pruned.

A `join` or `call` that reads a target after it was pruned raises `durable.ChildError` with the code `.Pruned`:

```blood [orders.blood]
/// Joins a shipment that another program has started.
@derive(durable.Workflow)
pub fn track_order(
    shipment_id: str,
) -> str needs { durable.Step, durable.Children } fails { durable.ChildError, durable.WorkflowCancelled, durable.Stopped } {
    ship_order.join("shipment", shipment_id) catch {
        durable.ChildError { code: .Pruned, .. } => "shipped long ago",
        _ => ?,
    }
}
```

## Observing a pruned execution

| Call | Pruned execution | ID never admitted |
| :--- | :--- | :--- |
| `durable.Executions.poll` | Raises `durable.ExecutionPruned` | `.None` |
| `durable.wait` | Raises `durable.ExecutionPruned`, at once | `.None` |
| `durable.Executions.list` | Left out | – |
| `durable.Executions.list_pruned` | Included, as its tombstone | – |
| `durable.Executions.cancel` | Raises `durable.ExecutionPruned` | `.None` |
| `durable.Executions.clear_divergence` | `.Some(false)` | `.None` |
| `join`, `call` | Raise `durable.ChildError` with `.Pruned` | Raise `durable.ChildError` with `.NotFound` |

### Over HTTP

The [HTTP server](./http-server.md) answers in the same way as the TypeScript server:

| Route | Pruned execution |
| :--- | :--- |
| `POST /poll` | `200` with the pruned view |
| `POST /wait` | `200` with the pruned view, at once |
| `POST /list` | Left out, unless `status` is `"pruned"` |
| `POST /cancel` | `200` with the pruned view |
| `POST /clear-divergence` | `200` with `{ status: "not-diverged" }` |
| `POST /trigger` | `409` `EXECUTION_ID_CONFLICT`, or `409` `EXECUTION_PRUNED` with `idempotent: true` |
| `POST /events` | `410 Gone` with `EXECUTION_PRUNED` |

A policy that reads the execution with `durable.Executions.poll` has to handle `durable.ExecutionPruned`. A tombstone has no params or context, so decide what a caller may see of it.

## Running the pruner

A worker whose options have `retain` prunes in the background. It starts a pruning run when it starts, and another one every `prune_ms` milliseconds after the previous run ends (60 seconds by default). A worker with a `filter` prunes every expired execution in the database, not only the filtered ones.

To prune at a time you choose, for example from a scheduled job, call `durable.Pruning.prune` yourself. The bundle `durable.Client` provides it:

```blood [prune_job.blood]
/// Prunes everything that has expired, and returns how many executions that were.
pub fn prune_now() -> u64 needs { durable.Pruning, std.Log } fails { durable.Infrastructure } {
    let total: u64 = 0
    loop {
        let result = durable.Pruning.prune(policy(), 500)?
        for f in result.failed {
            std.Log.error("Failed to prune ${f.execution_id}: ${f.message}")
        }
        if result.pruned == 0 {
            return total
        }
        total += result.pruned
    }
}
```

One pass prunes up to `limit` expired executions, oldest outcome first. Each execution is pruned in one atomic write, so a reader sees either the whole execution or the tombstone.

| Field of the result | Value |
| :--- | :--- |
| `pruned` | The number of executions that were pruned |
| `cleaned` | The number of tombstones of a TypeScript process whose data was still there, and is now deleted |
| `failed` | The `execution_id` and `message` of each execution that could not be pruned. The next pass tries it again |

Several processes can prune the same database at once, also if some of them run TypeScript.
