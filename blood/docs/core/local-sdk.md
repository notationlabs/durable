<!-- code: code/executions -->
<!-- code: code -->

# Local SDK

The bundle `durable.Client` implements the service `durable.Executions`, which reads and writes [execution]{term} records directly in a database. Use it in API servers, command-line tools, or background jobs that run in the same process as the worker or share the same SQLite database file.

The client only [admits]{term="admission"} and updates execution records – it does not run workflow code. A [worker](../environments/running-a-program.md) must be running on the same database for admitted executions to progress.

## Creating and using the SDK

A function that manages executions lists `durable.Executions` in its `needs`. The program provides `durable.Client` over a database:

::code-group

```blood [quickstart/main.blood]
provide { durable.Client } {
    onboarding.trigger_and_wait(email)?
}
```

```blood [exports.blood]
pub fn start_export(
    account_id: str,
    month: str,
) -> str needs { durable.Executions } fails { durable.TriggerError, durable.Infrastructure } {
    let trigger = export_report.trigger(account_id, month).once("export:$account_id:$month")
    durable.Executions.trigger(trigger)?.execution_id
}
```

::

| Layer | What it provides |
| :--- | :--- |
| `durable_sqlite.File(path, .{})` | The connection to the database. `main` of the [Quickstart](./quickstart.md) provides it around the whole program |
| `durable.Client` | `durable.Executions`, [`durable.Stores`](./external-store-access.md) and [`durable.Pruning`](./retention.md#running-the-pruner) over this connection |

In a test, provide `durable_sqlite.Memory` and `durable.TestWorker` instead. See [Testing](./testing.md).

The workflow's functions carry the types:

- `export_report.trigger(account_id, month)` has the workflow ID and checks the params.
- `export_report.result(outcome)` gives the outcome of an execution its type.
- `export_report.trigger_and_wait(account_id, month)` does both.

A program that calls these functions therefore contains the code of the workflow, even if it does not run it.

## Waiting

`durable.wait(id, timeout_ms, poll_ms)` reads the execution immediately. If it is still active, the function reads it again every `poll_ms` milliseconds, which defaults to 25. With `timeout_ms: .None` it can wait indefinitely. A timeout returns the most recent view, so check its status. An unknown ID returns `.None`.

If the client shares a process with a [dispatcher](../reference/worker.md#manual-dispatch-and-completion), provide `durable.Executions.Notified(dispatcher.notifications())` after `durable.Client`. Local completions then wake the wait early. The client still polls because another process can finish the execution.

## Methods

| Function | Role |
| :--- | :--- |
| `durable.Executions.trigger` | Admits an execution and returns a `durable.TriggerAck` |
| `export_report.trigger_and_wait` | Admits an execution and returns the workflow's return value |
| `durable.trigger_and_wait` | Admits an execution from a `durable.Trigger` and returns its outcome |
| `durable.Executions.poll` | Reads the current execution once |
| `durable.wait` | Waits for a [terminal]{term="terminal status"} outcome or a timeout |
| `durable.Executions.list` | Pages through executions newest first |
| `durable.Executions.list_pruned` | Pages through the tombstones of pruned executions |
| `durable.Executions.cancel` | Records a graceful or forced cancellation request |
| `durable.Executions.clear_divergence` | Removes a parked execution's divergence and makes it due now |

`poll`, `wait`, `cancel` and `trigger_and_wait` raise a failure for a pruned execution. See [Execution Retention](./retention.md#observing-a-pruned-execution).
