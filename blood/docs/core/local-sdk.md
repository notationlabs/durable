<!-- code: code/executions -->
<!-- code: code -->

# Local SDK

Blood has no `createLocalSdk`. The service `durable.Executions` has the same operations, and reads and writes [executions]{term} directly in the database. Use it in a server, a command-line tool or a background job that can open the SQLite file.

The service doesn't run workflow code. A [worker](../environments/running-a-program.md) has to run on the same database, in this process or another one.

## Providing the service

A function that manages executions lists `durable.Executions` in `needs`. It doesn't know where the database is:

```blood [exports.blood]
pub fn start_export(
    account_id: str,
    month: str,
) -> str needs { durable.Executions } fails { durable.TriggerError, durable.Infrastructure } {
    let trigger = export_report.trigger(account_id, month).once("export:$account_id:$month")
    durable.Executions.trigger(trigger)?.execution_id
}
```

The program provides the layers. This is how the [Quickstart](./quickstart.md) does it:

```blood [quickstart/main.blood]
provide { durable.Client } {
    onboarding.trigger_and_wait(email)?
}
```

| Layer | What it does |
| :--- | :--- |
| `durable_sqlite.File(FILE, .{})` | Opens the database. `main` provides it once for the whole program |
| `durable.Client` | A bundle that implements `durable.Executions` and `durable.Stores` over this database |

A test provides `durable_sqlite.Memory` and `durable.TestWorker` instead. See [Testing](./testing.md).

## Operations

| Operation | TypeScript | Role |
| :--- | :--- | :--- |
| `durable.Executions.trigger(..)?` | `trigger` | Saves an execution, and returns its ID |
| `export_report.trigger_and_wait(..)?` | `triggerAndWait` | Saves an execution, and returns its result |
| `durable.trigger_and_wait(..)?` | | Saves an execution from a `durable.Trigger`, and returns its outcome |
| `durable.Executions.poll(id)?` | `poll` | Reads an execution once |
| `durable.wait(id, timeout)?` | `wait` | Waits until an execution ends, or the time is over |
| `durable.Executions.list(..)?` | `list` | Returns a page of executions, the newest first |
| `durable.Executions.cancel(id, ..)?` | `cancel` | Requests a cancellation |
| `durable.Executions.clear_divergence(id)?` | `clearDivergence` | Makes a parked execution run again |

[Executions](./executions.md) explains each of them.

## Types

`createLocalSdk<Router>` checks the workflow ID, the params and the result together. In Blood, the functions of the workflow do this:

- `export_report.trigger(account_id, month)` has the ID, and checks the params.
- `export_report.trigger_and_wait(account_id, month)?` also returns the result, and raises the failures of the workflow.
- `export_report.result(outcome)?` gives the outcome of an execution its type.

## Waiting

`durable.wait` and `durable.trigger_and_wait` read the execution at a fixed interval. There is no option like `invoker`, which ends a wait at once when the dispatcher runs in the same process.
