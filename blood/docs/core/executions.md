# Executions

An execution is one admitted run of a workflow. The service `durable.Executions` exposes the lifecycle operations – starting executions, inspecting status, paging through history, and requesting cancellation. It works on the database directly (see [Local SDK](./local-sdk.md)) or over HTTP (see [HTTP SDK](./http-sdk.md)).

The service does not run workflow code itself. A trigger writes an execution record and returns, while a [worker](../environments/running-a-program.md) on the same database claims due executions and [delivers]{term="delivery"} them.

These functions manage a monthly CSV export workflow (`export_report`):

::code-group

```blood [exports.blood]
pub fn start_export(
    account_id: str,
    month: str,
) -> str needs { durable.Executions } fails { durable.TriggerError, durable.Infrastructure } {
    let trigger = export_report.trigger(account_id, month).once("export:$account_id:$month")
    durable.Executions.trigger(trigger)?.execution_id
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
@derive(durable.Workflow)
pub fn export_report(
    @durable.Workflow(name: "accountId") account_id: str,
    month: str,
) -> str needs { Reports, durable.Step } fails { QuotaExceeded, durable.WorkflowCancelled, durable.Stopped } {
    durable.Step.delay("settle", 1_000)?
    durable.Step.try_run("export", QuotaExceeded.raise) { try Reports.export(account_id, month) }?
}
```

```blood [export_report.blood (types)]
@derive(Eq, durable.Failure, durable.Sample)
pub struct QuotaExceeded {
    pub limit: u64
}

@derive(durable.Activity)
pub service Reports {
    /// Writes the CSV file, and returns its URL.
    @durable.Activity(idempotent)
    fn export(account_id: str, month: str) -> str fails { QuotaExceeded }
}
```

::

## Starting executions

`durable.Executions.trigger` admits an execution, makes it due immediately, and returns a `durable.TriggerAck` once the write commits. It does not wait for a worker to claim or start the execution.

`export_report.trigger(account_id, month)` makes the `durable.Trigger` for a workflow. It has the workflow's ID, and the compiler checks the params. These functions add to it:

| Function | Purpose |
| :--- | :--- |
| `.with_id(id)` | Caller-chosen unique identifier for the execution. Without it, Durable generates a random UUID |
| `.once(id)` | The same, and deduplicates repeated triggers |
| `.with_context(name, value)` | Per-request metadata, which a workflow reads from [the event](./workflows.md#the-event) |

`durable.Trigger` is a struct, so you can also write it yourself. Do this only if the workflow ID comes from outside, as in an HTTP request.

### Chosen IDs and idempotent triggers

Execution IDs are unique and never reused, even after an execution completes, fails, or is cancelled. To start the same work only once, choose the ID and use `once`:

::dont[The second request for this export fails]

```blood [executions_tests.blood]
let message = try {
    let _ = durable.Executions.trigger(export_report.trigger("acme", "2026-11").with_id("export:acme:2026-11"))?
    ""
} catch {
    durable.TriggerError { code, message } => "${code.as_str()}: $message",
    _ => ?,
}
assert message == "EXECUTION_ID_CONFLICT: Execution \"export:acme:2026-11\" already exists"
```

::

::do[The second request gets the same execution]

```blood [exports.blood]
let trigger = export_report.trigger(account_id, month).once("export:$account_id:$month")
durable.Executions.trigger(trigger)?.execution_id
```

::

With `once`, Durable checks whether the ID already exists and compares the incoming request against the recorded execution:

| Record state | Outcome |
| :--- | :--- |
| ID does not exist | Admits a new execution. `existing` is `false` |
| Matching workflow ID and params | Admits nothing. `existing` is `true` |
| Different workflow ID or params | Raises `durable.TriggerError` with `EXECUTION_REQUEST_MISMATCH` |

- **Key order ignored** – The order of the fields in the params does not matter.
- **Context excluded** – The context is not compared because it holds per-request metadata such as caller identity or request traces.
- **Status ignored** – A matching repeat returns the execution whether it is still active or already terminal. A pruned ID raises `durable.TriggerError` with `EXECUTION_PRUNED`, because the params it would compare are gone.

`code.as_str()` returns the code as text. The codes are those of TypeScript's [`ExecutionAdmissionError`](../../../docs/reference/errors.md).

## Reading an execution

`durable.Executions.poll(execution_id)` reads the execution record once. It returns `.None` when no execution has that ID.

| Field | Meaning |
| :--- | :--- |
| `execution_id` | Unique identifier of the execution |
| `workflow_id` | ID of the workflow |
| `status` | Current [execution status](./steps.md#execution-statuses) |
| `outcome` | How a terminal execution ended. It is `.None` while the execution is active |
| `admitted_at` | Time when admission committed |
| `updated_at` | Time of the most recent record update |
| `parent` | Caller `execution_id`, `step_key`, and `detached` flag of a child execution |
| `cancellation` | Recorded [cancellation request](./cancellation.md) |
| `workflow_version` | Recorded [workflow version](./replay-stability.md#workflow-versions), once a step has been recorded |
| `divergence` | Present while the execution is [parked](./replay-stability.md#divergence) |
| `details` | The params, the context, and the number of failed deliveries |

All times are in milliseconds since the epoch. `details` is `.None` for an execution that was read over HTTP, because callers could see data in it that is not for them.

`outcome` is not tied to a single workflow signature. `export_report.result(outcome)?` turns it into the workflow's return value or raises the workflow's failure, as in `get_export` above. If the execution ended in another way, `result` raises `durable.NoResult`:

| `durable.NoResult` | Meaning |
| :--- | :--- |
| `.Failed(error)` | The execution failed with an error that the workflow does not declare |
| `.Cancelled { reason, source }` | The execution was cancelled |
| `.Unfinished` | The execution has not ended |

`poll` raises `durable.ExecutionPruned` for a pruned execution. See [Execution Retention](./retention.md#observing-a-pruned-execution).

## Waiting for outcomes

`durable.wait(execution_id, timeout)` waits until the execution reaches a terminal status, or until the timeout in milliseconds elapses:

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
| Execution is already or becomes terminal | Returns the execution with its `outcome` |
| Timeout elapses before termination | Returns the execution with a status that is not terminal |
| Execution ID does not exist | Returns `.None` immediately |
| The waiting task is cancelled | Raises `std.tasks.Cancelled` |

With the timeout `.None`, `wait` waits indefinitely until the execution terminates. Because `wait` reads the durable execution record, it observes outcomes recorded by any process sharing the database and survives restarts.

### Starting and waiting in one call

`export_report.trigger_and_wait` admits an execution and waits without a timeout, returning the workflow's return value:

```blood [run_export.blood]
pub fn run_export(
    account_id: str,
    month: str,
) -> str needs { durable.Executions, std.sys.Clock, std.tasks.Tasks } fails { QuotaExceeded, durable.NotCompleted } {
    export_report.trigger_and_wait(account_id, month)?
}
```

If the workflow fails, `trigger_and_wait` raises its failure, such as `QuotaExceeded`. In every other case, such as a cancellation, it raises `durable.NotCompleted` with a message.

To choose the execution ID, or to handle the other cases one by one, use `durable.trigger_and_wait(trigger)`. It returns the outcome for `export_report.result`.

## Listing execution history

`durable.Executions.list` returns a page ordered newest first by admission sequence, including child executions.

```blood [export_history.blood]
pub fn list_exports() -> Vec<durable.Execution> needs { durable.Executions } fails { durable.ListRequestError, durable.Infrastructure } {
    let results: Vec<durable.Execution> = []
    let cursor: Option<str> = .None
    loop {
        let page = durable.Executions.list(.{
            workflow_id: .Some(export_report.id()),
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
| `workflow_id` | Filters to executions of one workflow |
| `status` | Filters to executions matching that status |
| `diverged` | `.Some(true)` returns only parked diverged executions; `.Some(false)` returns only the others |
| `limit` | Sets maximum executions returned per page |
| `cursor` | Resumes after the last execution of the previous page |

`limit` defaults to `50` and is clamped to at most `1000`. Paging remains stable while new executions arrive: no execution is returned twice, and executions admitted after the first page are excluded from later pages.

A limit of 0 or a malformed cursor raises `durable.ListRequestError`.

If the database has a row that Blood cannot read, for example because it was changed by hand, the page leaves it out and has its execution ID in `unreadable`. `list_pruned` does the same. A worker logs an error with the ID of such an execution, and continues with the other executions.

## Cancelling executions

`durable.Executions.cancel(execution_id, options)` records a cancellation request on an execution and its [non-detached]{term="detached child"} descendants, then returns immediately without waiting for workflow code to stop. See [Cancellation](./cancellation.md) for what it returns, and for how workflows run cleanup steps.

## Clearing a divergence

`durable.Executions.clear_divergence(execution_id)` removes a parked execution's `divergence` and makes it due now. See [Replay Stability](./replay-stability.md#divergence-clearing-a-divergence).

## Writing SDK-agnostic helpers

A function that lists `durable.Executions` in its `needs` runs in-process or over HTTP. The program decides which, when it provides the service:

```blood [export_queries.blood]
/// Cancels the export unless it has ended, and returns how it is now.
pub fn cancel_if_active(
    execution_id: str,
) -> Option<durable.Execution> needs { durable.Executions } fails { durable.ExecutionPruned, durable.Infrastructure } {
    let execution = durable.Executions.poll(execution_id)? ?? return .None
    if execution.status.is_terminal() { return .Some(execution) }
    durable.Executions.cancel(execution_id, .{ reason: .Some("aborted by operator") })?
}
```
