# Execution Retention

By default, Durable keeps everything that an [execution]{term} writes: its params and outcome, the record of every step, and its waits. The database grows with every execution.

A retention policy says how long to keep an execution after it has ended. Durable then **prunes** it. Pruning deletes what the execution wrote, and leaves a small **tombstone** with its ID. The tombstone stays for good, so the ID can't be used again.

The examples are from a shop. `ship_order` ships an order, with an execution ID such as `order-42`. `charge_order` makes the payment.

## The policy

A policy is a function that returns a `durable.Retention`, with times in milliseconds:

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

- A period starts when Durable stores the outcome of the execution.
- An outcome without a period is kept for good. In the example, that is a cancelled `charge-order`.
- The policy of a workflow replaces `default` as a whole. `charge-order` therefore doesn't get the seven days for `cancelled` from `default`.

The policy isn't stored. If you deploy a shorter period, it also applies to executions that have already ended.

## Pruning in a worker

Pass the policy to [`durable.work`](../environments/running-a-program.md) as the option `retain`:

```blood [policy.blood]
/// The options for `durable.work`.
pub fn options() -> durable.DispatcherOptions {
    durable.DispatcherOptions { retain: .Some(policy()), prune_ms: 5 * 60_000 }
}
```

The worker prunes when it starts, and then again each time `prune_ms` has passed since it finished. The default is one minute. It uses one more thread for this.

A worker with a `filter` prunes all expired executions in the database, and not only those that match the filter. Several workers can prune the same database at the same time.

If an execution can't be pruned, the worker logs the error with its `execution_id`. The execution doesn't change, and the worker tries again in the next round.

### Pruning at a time that you choose

`durable.Pruning.prune` prunes a number of executions, starting with the one that ended first. Use it in a job of your own, instead of `retain`:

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

The bundle `durable.Client` provides `durable.Pruning`.

## What is pruned

Durable only prunes executions with the status `.Completed`, `.Failed` or `.Cancelled`. An execution that waits or is [parked](./replay-stability.md#divergence) stays, however old it is.

| Data | After pruning |
| :--- | :--- |
| Params, context and outcome | Deleted |
| Step records and waits | Deleted |
| The IDs of the execution and its workflow, its status, and the time of pruning | Kept in the tombstone |
| Child executions | Kept. They follow the policy of their own workflow |
| Records of [external effects](./external-effects.md) | Kept, because other executions can use the same effect ID |
| [Stores](./stores.md) | Kept, unless you set `prune_own_stores` |

`prune_own_stores: true` in a policy also deletes the stores whose ID is the execution ID, such as the one from `durable.Step.own_store`. Set it only if no other code reads these stores after the execution has ended. An execution that waits on such a store wakes, and finds a new one with the initial state.

Durable deletes the data and writes the tombstone in one transaction, so nobody sees an execution that is half deleted.

The SQLite file doesn't get smaller, because SQLite keeps the free space for new data. `VACUUM` gives it back to the disk.

### Executions that are still needed

An execution stays after its period in two cases:

- Another execution [joins](./child-workflows.md) it, and hasn't recorded its outcome yet.
- Its parent hasn't recorded that it started it.

It is pruned in the next round after that.

## Reading a pruned execution

`poll` raises `durable.ExecutionPruned`, which contains the tombstone. An ID that was never used gives `.None`, so you can tell the two apart:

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

These are the answers of the other operations:

| Operation | Pruned execution |
| :--- | :--- |
| `durable.Executions.cancel`, `durable.wait` | Raise `durable.ExecutionPruned` |
| `durable.Executions.list` | Leaves it out |
| `durable.Executions.list_pruned` | Returns its tombstone |
| `durable.Executions.clear_divergence` | Returns `.Some(false)`, because it isn't parked |

The HTTP routes give the same answers as those of TypeScript. A policy for `durable_http.Observation` that reads the execution with `durable.Executions.poll` has to handle `durable.ExecutionPruned`. A tombstone has no context, so decide what a user may see of it.

### Using the ID again

The ID of a pruned execution stays in use. A late retry of the trigger for `order-42` therefore doesn't ship the order twice:

| Trigger | Code of the `durable.TriggerError` |
| :--- | :--- |
| `.with_id("order-42")` | `EXECUTION_ID_CONFLICT` |
| `.once("order-42")` | `EXECUTION_PRUNED`, because the params to compare are gone |

### Joining a pruned execution

A join of an execution that was pruned before raises `durable.JoinError.Pruned`:

```blood [orders.blood]
/// Joins a shipment that another program has started.
@derive(durable.Workflow)
pub fn track_order(
    shipment_id: str,
) -> str needs { durable.Step, durable.Children } fails { durable.JoinError, durable.Stopped } {
    ship_order.join(shipment_id) catch {
        durable.JoinError.Pruned { .. } => "shipped long ago",
        _ => ?,
    }
}
```

This can't happen to a join that already waits, because Durable keeps the execution for it.

## Existing databases

A database from a version without retention gets the new column when a program opens it. Deploy the new version to every process that uses the file before one of them prunes.

A child that was started by the old version, and whose parent hasn't recorded the start, isn't kept for its parent.

## Compared with TypeScript

| TypeScript | Blood |
| :--- | :--- |
| `retain` is an option of the runtime | It is an option of `durable.work`, or an argument of `durable.Pruning.prune` |
| `pruneExecutionStores` | `prune_own_stores` |
| `pruneInterval` | `prune_ms` |
| `poll`, `wait` and `cancel` return a view with the status `pruned` | They raise `durable.ExecutionPruned` |
| `list({ status: "pruned" })` | `durable.Executions.list_pruned(.{})?` |
| Writes the tombstone first, and deletes the data in a second phase | Does both in one transaction, so there is no pending cleanup |
| A wrong policy throws a `TypeError` | The types don't allow a negative period |
