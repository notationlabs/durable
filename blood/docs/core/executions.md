# Executions

An execution is one run of a workflow. The service `durable.Executions` starts executions, reads their status and results, lists them, and cancels them. The [HTTP SDK](./http-sdk.md) has the same operations for other processes.

Neither of them runs workflow code. A trigger saves an execution and returns. A `Dispatcher` on the same database runs it.

These functions manage a workflow that exports a monthly report:

::code-group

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

pub enum Export {
    NotFound
    Pruned
    Ready { url: str }
    Failed { name: str }
    Cancelled
    Active(durable.Status)
}

pub fn get_export(execution_id: str) -> Export needs { durable.Executions } fails { durable.Infrastructure } {
    let found = durable.Executions.poll(execution_id) catch {
        durable.ExecutionPruned { .. } => return .Pruned,
        _ => ?,
    }
    let execution = found ?? return .NotFound
    let outcome = execution.outcome ?? return .Active(execution.status)
    try { .Ready(export_report.result(outcome)?) } catch {
        QuotaExceeded { .. } => .Failed("QuotaExceeded"),
        durable.NoResult.Failed(failure) => .Failed(failure.name.clone()),
        durable.NoResult.Cancelled { .. } => .Cancelled,
        durable.NoResult.Unfinished => .Active(execution.status),
    }
}

pub fn cancel_export(
    execution_id: str,
) -> Option<durable.Execution> needs { durable.Executions } fails { durable.ExecutionPruned, durable.Infrastructure } {
    durable.Executions.cancel(execution_id, .{ reason: .Some("cancelled by user") })?
}
```

```blood [export_report.blood]
@derive(Eq, std.Json, durable.Sample)
pub struct QuotaExceeded {
    pub limit: u64
}

@derive(durable.Activity)
pub service Reports {
    /// Writes the CSV file, and returns its URL.
    @durable.Activity(idempotent)
    fn export(account_id: str, month: str) -> str fails { QuotaExceeded, durable.Stopped }
}

@derive(durable.Workflow)
pub fn export_report(
    account_id: str,
    month: str,
) -> str needs { Reports, durable.Step } fails { QuotaExceeded, durable.Stopped } {
    durable.Step.delay(1_000)?
    Reports.export(account_id, month)?
}
```

::

## Starting executions

`trigger` saves the execution, makes it ready to run, and returns its ID. It doesn't wait until the workflow runs.

| Field of `durable.Trigger` | Purpose |
| :--- | :--- |
| `workflow_id` | The ID of the workflow in the [router]{term="workflow router"} |
| `params` | The params as JSON. `export_report.params(..)` writes them |
| `context` | A JSON object with metadata, such as the ID of the user |
| `execution_id` | An ID that you choose. Without it, Durable creates one |
| `idempotent` | Makes a repeated trigger with the same ID safe |

The compiler doesn't check that `workflow_id` belongs to `export_report`. The execution of an unknown ID fails in its first delivery.

### Chosen IDs and idempotent triggers

An execution ID is never used again, also not after the execution has ended. To start the same work only once, choose the ID and set `idempotent`:

::dont[The second request for this export fails]

```blood [executions_tests.blood]
let message = try {
    let _ = durable.Executions.trigger(durable.Trigger {
        workflow_id: "export-report",
        execution_id: .Some("export:acme:2026-11"),
        params: export_report.params("acme", "2026-11"),
    })?
    ""
} catch {
    durable.TriggerError { code, message } => "${code.as_str()}: $message",
    _ => ?,
}
```

The second trigger fails with this message:

```blood [executions_tests.blood]
        assert message == "EXECUTION_ID_CONFLICT: Execution \"export:acme:2026-11\" already exists"
    }
}

test "exports are listed from the newest, and a failure has its name" {
    provide { std.sys.Clock.Fixed, Runtime } {
        let _ = start_export("acme", "2026-11")?
        let big = start_export("big", "2026-11")?
        let late = start_export("late", "2026-11")?
        let _ = cancel_export(late)?
        run_all()?
        assert [e.execution_id.clone() for e in list_exports()?] == [late.clone(), big.clone(), "export:acme:2026-11"]
        assert [e.execution_id.clone() for e in failed_exports()?] == [big.clone()]
        assert get_export(big)? is .Failed("QuotaExceeded") && get_export(late)? is .Cancelled
    }
}

test "a wait ends when the export has" {
    provide { std.sys.Clock.Live, std.tasks.PoolTasks, Runtime } {
        let id = start_export("acme", "2026-11")?
        run_all()?
        assert is_exported(id)? && !is_exported("nobody")?
    }
}
```

::

::do[The second request gets the same execution]

```blood [exports.blood]
let ack = durable.Executions.trigger(durable.Trigger {
    workflow_id: "export-report",
    execution_id: .Some("export:$account_id:$month"),
    idempotent: true,
    params: export_report.params(account_id, month),
})?
```

::

With `idempotent: true`, Durable compares the request with the execution that has this ID:

| Execution | Result |
| :--- | :--- |
| There is none | Saves a new one. `ack.existing` is `false` |
| The same workflow and params | Saves nothing. `ack.existing` is `true` |
| Another workflow or other params | Raises `durable.TriggerError` with `EXECUTION_REQUEST_MISMATCH` |

The order of the keys in `params` doesn't matter, and Durable doesn't compare the context. It doesn't matter either whether the execution has ended.

`idempotent` without an ID raises `durable.TriggerError` with the code `IDEMPOTENT_TRIGGER_REQUIRES_ID`. TypeScript refuses this when it checks the types.

## Reading an execution

`poll` returns the execution, or `.None` if there is no execution with this ID. These are the fields that you use most:

| Field | Meaning |
| :--- | :--- |
| `execution_id`, `workflow_id` | What was started |
| `status` | The [status](./steps.md#execution-statuses) |
| `outcome` | How the execution ended. It is `.None` while it is active |
| `admitted_at`, `updated_at` | Times in milliseconds since the epoch |
| `parent` | The execution that started it, for a child |
| `cancellation` | The request to [cancel](./cancellation.md) it |
| `workflow_version` | The [version](./replay-stability.md#workflow-versions) that it started with |
| `divergence` | Why it is [parked](./replay-stability.md#divergence) |

`outcome` contains JSON. `export_report.result(outcome)?` turns it into the result or the failure of the workflow, with their types. `get_export` above handles every way in which the export can end.

Unlike the view in TypeScript, `Execution` also contains the params and the context. The HTTP routes leave them out.

## Waiting for an outcome

`durable.wait` reads the execution until it has ended, or until a number of milliseconds has passed:

```blood [wait_export.blood]
/// Waits for up to 30 seconds. Answers `false` if the export needs longer, or if
/// there is none.
pub fn is_exported(
    execution_id: str,
) -> bool needs { durable.Executions, std.sys.Clock, std.tasks.Tasks } fails { std.tasks.Cancelled, durable.ExecutionPruned, durable.Infrastructure } {
    let execution = durable.wait(execution_id, .Some(30_000))? ?? return false
    execution.status.is_terminal()
}
```

| Condition | Result |
| :--- | :--- |
| The execution ends, or has ended | The execution, with a terminal status |
| The time is over | The execution as it is now. TypeScript returns `timed-out` |
| There is no execution with this ID | `.None` |
| The task that waits is cancelled | Raises `std.tasks.Cancelled` |

With `.None` instead of a time, `wait` has no limit. It reads the database, so it also sees an outcome that another process has recorded.

### Starting and waiting in one call

`durable.trigger_and_wait` does both, and returns the outcome:

```blood [run_export.blood]
pub fn run_export(
    account_id: str,
    month: str,
) -> str needs { durable.Executions, std.sys.Clock, std.tasks.Tasks } fails {
    QuotaExceeded,
    durable.NoResult,
    durable.TriggerError,
    durable.ExecutionPruned,
    durable.Infrastructure,
    std.tasks.Cancelled,
} {
    let outcome = durable.trigger_and_wait(durable.Trigger {
        workflow_id: "export-report",
        params: export_report.params(account_id, month),
    })?
    export_report.result(outcome)?
}
```

The `fails` of `run_export` lists each way in which there is no URL. TypeScript throws the same cases without a list.

## Listing executions

`list` returns a page with the newest executions first. Children are in the list too:

```blood [export_history.blood]
pub fn list_exports() -> Vec<durable.Execution> needs { durable.Executions } fails { durable.ListRequestError, durable.Infrastructure } {
    let results: Vec<durable.Execution> = []
    let cursor: Option<str> = .None
    loop {
        let page = durable.Executions.list(.{
            workflow_id: .Some("export-report"),
            limit: 100,
            cursor: cursor.clone(),
        })?
        for execution in page.executions {
            results.push(execution.clone())
        }
        if page.cursor.is_none() {
            return results
        }
        cursor = page.cursor.clone()
    }
}
```

| Option | Behavior |
| :--- | :--- |
| `workflow_id` | Only executions of this workflow |
| `status` | Only executions with this status |
| `diverged` | `.Some(true)` for parked executions only, and `.Some(false)` for all others |
| `limit` | The size of a page. The default is `50`, and the maximum is `1000` |
| `cursor` | Continues after the page that returned it |

An execution that starts after the first page isn't in the later pages. A larger limit counts as `1000`. A limit of `0` or a cursor that Durable didn't return raises `durable.ListRequestError`.

For example, this function finds the latest failures:

```blood [export_history.blood]
pub fn failed_exports() -> Vec<durable.Execution> needs { durable.Executions } fails { durable.ListRequestError, durable.Infrastructure } {
    durable.Executions.list(.{ workflow_id: .Some("export-report"), status: .Some(.Failed), limit: 20 })?.executions
}
```

## Cancelling and clearing a divergence

`cancel` requests a [cancellation](./cancellation.md) and returns without waiting for the workflow. `clear_divergence` makes a [parked](./replay-stability.md#clearing-a-divergence) execution run again.

## Code that works locally and over HTTP

In TypeScript, the local SDK and the HTTP SDK have the same interface. In Blood, `durable.Executions` and `durable_http.Client` have similar operations and different types, so a function can't accept both.
