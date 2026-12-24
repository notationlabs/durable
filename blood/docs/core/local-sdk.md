<!-- code: code/executions -->
<!-- code: code -->

# Local SDK

Blood has no `createLocalSdk`. The service `durable.Executions` has the same operations, and reads and writes [executions]{term} directly in the database. Use it in a server, a command-line tool or a background job that can open the SQLite file.

The service doesn't run workflow code. A `Dispatcher` has to run on the same database, in this process or another one.

## Providing the service

A function that manages executions lists `durable.Executions` in `needs`. It doesn't know where the database is:

```blood [exports.blood]
pub fn start_export(
    account_id: str,
    month: str,
) -> str needs { durable.Executions } fails { durable.TriggerError, durable.Infrastructure } {
    let ack = durable.Executions.trigger(durable.Trigger {
        workflow_id: "export-report",
        execution_id: .Some("export:$account_id:$month"),
        idempotent: true,
        params: export_report.params(account_id, month),
    })?
    ack.execution_id
}
```

The program provides the layers. This is how the [Quickstart](./quickstart.md) does it:

```blood [quickstart/main.blood]
let outcome = provide { durable_sqlite.File(file, .{}), durable.Clock.System, durable.Stored } {
    durable.trigger_and_wait(trigger)?
}
```

| Layer | What it does |
| :--- | :--- |
| `durable_sqlite.File(file, .{})` | Opens the database |
| `durable.Clock.System` | Gives Durable the time |
| `durable.Stored` | Implements `durable.Executions`, over this database |

A test provides `durable_sqlite.Memory` and `durable.Clock.Manual` instead. See [Testing](./testing.md).

## Operations

| Operation | TypeScript | Role |
| :--- | :--- | :--- |
| `durable.Executions.trigger(..)?` | `trigger` | Saves an execution, and returns its ID |
| `durable.trigger_and_wait(..)?` | `triggerAndWait` | Saves an execution, and returns its outcome |
| `durable.Executions.poll(id)?` | `poll` | Reads an execution once |
| `durable.wait(id, timeout)?` | `wait` | Waits until an execution ends, or the time is over |
| `durable.Executions.list(..)?` | `list` | Returns a page of executions, the newest first |
| `durable.Executions.cancel(id, ..)?` | `cancel` | Requests a cancellation |
| `durable.Executions.clear_divergence(id)?` | `clearDivergence` | Makes a parked execution run again |

[Executions](./executions.md) explains each of them.

## Types

`createLocalSdk<Router>` checks the workflow ID, the params and the result together. Blood checks them in separate places:

- `export_report.params(account_id, month)` checks the params.
- `export_report.result(outcome)?` gives the result and the failures their types.
- The compiler doesn't check that the `workflow_id` belongs to the same function.

## Waiting

`durable.wait` and `durable.trigger_and_wait` read the execution at a fixed interval. There is no option like `invoker`, which ends a wait at once when the dispatcher runs in the same process.
