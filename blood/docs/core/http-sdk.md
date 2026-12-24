# HTTP SDK

`durable_http.Client` calls a Durable [HTTP server](./http-server.md) to start, read, list, wait for and cancel [executions]{term} from a process that can't open the database. The server can be written in Blood or TypeScript.

## Creating a client

`Client.new` takes the URL of the routes, with the `base_path` of the server. `with_bearer` adds a token to every request:

```blood [exports.blood]
pub fn client_for_user(url: str, session_token: str) -> durable_http.Client {
    durable_http.Client.new(url).with_bearer(session_token)
}

pub fn start_export(
    client: durable_http.Client,
    account_id: str,
    month: str,
) -> str needs { http.Client } fails {
    durable_http.Rejected,
    durable_http.RouteError,
    durable_http.BadResponse,
    durable_http.Unreachable,
} {
    let ack = client.trigger(.{
        workflow_id: executions.export_report.id(),
        execution_id: .Some("export:$account_id:$month"),
        idempotent: true,
        params: .Some(executions.export_report.params(account_id, month)),
    })?
    ack.execution_id()
}

pub fn cancel_export(
    client: durable_http.Client,
    execution_id: str,
) -> Option<durable_http.CancelResult> needs { http.Client } fails {
    durable_http.RouteError,
    durable_http.BadResponse,
    durable_http.Unreachable,
} {
    client.cancel(execution_id, .Some("cancelled by user"))?
}
```

| Function | Purpose |
| :--- | :--- |
| `Client.new(url)` | The address of the routes, without `/` at the end |
| `with_bearer(token)` | Sends the header `Authorization: Bearer ..` |
| `with_header(name, value)` | Sends another header |

Creating a client sends no request. The functions that send one need `http.Client`, which is a service of Blood's HTTP package. The program provides its layer `http.ClientFetch`, where it also sets timeouts.

> [!WARNING]
> The HTTP package of Blood says that its TLS isn't ready for production.

The compiler has no router type to check a trigger with. `executions.export_report.params(..)` checks the params, if the client's program can import the package with the workflow. The workflow ID is ordinary text.

## Operations

| Method | Behavior |
| :--- | :--- |
| `trigger(admission)?` | Starts an execution, and returns its ID |
| `poll(id)?` | Reads an execution once |
| `wait(id, timeout)?` | Waits until the execution ends, or the time is over |
| `wait_for_result<T>(id)?` | Waits without a limit, and returns the result as `T` |
| `list(request)?` | Returns a page of executions |
| `cancel(id, reason, force)?` | Requests a cancellation |
| `clear_divergence(id)?` | Makes a parked execution run again |

`poll`, `wait`, `cancel` and `clear_divergence` return `.None` for an unknown ID.

## Waiting for a result

`wait_for_result` returns the result, or raises a failure for each other way in which the execution can turn out:

```blood [wait_for_export.blood]
/// Returns the URL of the file, or a message for the user.
pub fn wait_for_export(
    client: durable_http.Client,
    execution_id: str,
) -> str needs { http.Client, std.sys.Clock } {
    try {
        client.wait_for_result<str>(execution_id)?
    } catch {
        durable_http.ExecutionFailed { failure } => {
            let e = durable_http.ExecutionFailed { failure }
            if e.decode<executions.QuotaExceeded>("QuotaExceeded") is .Some(quota) {
                "You can export ${quota.limit} reports a month"
            } else {
                "The export failed: ${e.failure.name}"
            }
        },
        durable_http.ExecutionCancelled { .. } => "The export was cancelled",
        durable_http.ExecutionPruned { .. } => "The export is too old",
        durable_http.UnknownExecution {} => "There is no such export",
        durable_http.RouteError { status, .. } => if status == 401 { "Your session has expired" } else { "HTTP $status" },
        durable_http.BadResponse { message } => message.clone(),
        durable_http.Unreachable { message } => message.clone(),
    }
}
```

The server ends each request after its `max_wait`. `wait` and `wait_for_result` then send another one, until the execution has ended or the timeout is over. To stop a wait earlier, cancel the task that waits.

### Failures of the workflow

`ExecutionFailed` contains the name of the failure and its fields as JSON. `decode<E>(name)` reads it as a type, and returns `.None` if the failure has another name or shape. TypeScript uses `registerErrorClass` for this.

## Failures of a request

| Failure | Cause |
| :--- | :--- |
| `durable_http.Rejected` | The server refused the trigger. `code` says why |
| `durable_http.BadListRequest` | The server refused the arguments of `list` |
| `durable_http.RouteError` | Any other error response, with `status`, `code` and `message` |
| `durable_http.BadResponse` | The response isn't what a Durable server sends |
| `durable_http.Unreachable` | The request couldn't be sent, or no complete response came back |

After `Unreachable`, you don't know whether a trigger was saved. Choose the ID and set `idempotent`, as `start_export` does. You can then send the same trigger again.

A `404` from a proxy is a `RouteError`. Only the answer of a Durable server that the execution doesn't exist becomes `.None`.

## Compared with TypeScript

| TypeScript | Blood |
| :--- | :--- |
| `createHttpSdkFactory<Router>()` | `durable_http.Client.new(url)`, without the types of the router |
| Runs in a browser | Runs in a native program |
| `execution.waitForResult()` on the handle of a trigger | `client.wait_for_result<T>(id)?` |
| `signal` | Cancelling the task |
