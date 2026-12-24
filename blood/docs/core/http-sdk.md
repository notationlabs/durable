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
    durable.TriggerError,
    durable_http.RequestError,
} {
    let ack = client.trigger(.{
        workflow_id: executions.export_report.id(),
        execution_id: .Some("export:$account_id:$month"),
        idempotent: true,
        params: executions.export_report.params(account_id, month),
    })?
    ack.execution_id
}

pub fn cancel_export(
    client: durable_http.Client,
    execution_id: str,
) -> Option<durable.Execution> needs { http.Client } fails {
    durable.ExecutionPruned,
    durable_http.RequestError,
} {
    client.cancel(execution_id, .{ reason: .Some("cancelled by user") })?
}
```

| Function | Purpose |
| :--- | :--- |
| `Client.new(url)` | The address of the routes, without `/` at the end |
| `with_bearer(token)` | Sends the header `Authorization: Bearer ..` |
| `with_header(name, value)` | Sends another header |

Creating a client sends no request. The functions that send one need `http.Client`, which is a service of Blood's HTTP package. This program provides a layer for it:

```blood [main.blood]
const URL: str = "https://durable.example.com/durable"

pub fn main() {
    provide { std.sys.SystemEnv, durable_host.Live, http.DnsLookup, http.ClientFetch(.{}) } {
        let client = client_for_user(URL, std.os.env("SESSION_TOKEN") ?? "")
        std.sys.Stdio.eprintln(wait_for_export(client, "export:acct-1:2026-10"))
    }
}
```

| Layer | What it does |
| :--- | :--- |
| `durable_host.Live` | The network, the clock and the certificates that the computer trusts |
| `http.DnsLookup` | Finds the address of a host name |
| `http.ClientFetch(.{})` | Sends the requests |

### Servers without TLS or in a private network

`http.ClientFetch(.{})` refuses a URL that starts with `http://`, and a server with a private address, such as `127.0.0.1` or `10.0.0.5`. Every request then raises `durable_http.RequestError`. Pass this config to `http.ClientFetch` to allow both, for example for a server on your own computer:

```blood [internal.blood]
/// For a server in a private network without TLS.
pub fn internal_network() -> http.ClientFetchConfig {
    http.ClientFetchConfig { allow_http: true, allow_private_ips: true }
}
```

`allow_http` sends tokens and results without encryption, so don't use it on a network that you don't trust.

### Timeouts

The timeouts are part of the client, because a request to `/wait` can take long. A request fails if the client can't connect within 10 seconds, or if the server sends nothing for 5 minutes. To limit a whole wait, pass a timeout to [`wait`](#operations).

> [!WARNING]
> The HTTP package of Blood says that its TLS isn't ready for production.

The compiler has no router type to check a trigger with. `executions.export_report.params(..)` checks the params, if the client's program can import the package with the workflow. The workflow ID is ordinary text.

## Operations

| Method | Behavior |
| :--- | :--- |
| `trigger(trigger)?` | Starts an execution, and returns its ID |
| `poll(id)?` | Reads an execution once |
| `wait(id, timeout)?` | Waits until the execution ends, or the time is over |
| `wait_for_result<T>(id)?` | Waits without a limit, and returns the result as `T` |
| `list(request)?` | Returns a page of executions |
| `list_pruned(request)?` | Returns a page of tombstones |
| `cancel(id, options)?` | Requests a cancellation |
| `clear_divergence(id)?` | Makes a parked execution run again |

The arguments and results have the same types as those of [`durable.Executions`](./executions.md), such as `durable.Trigger` and `durable.Execution`. Only `execution.details` is always `.None`, because the server doesn't send the params, the context and the delivery counts.

`poll`, `wait`, `cancel` and `clear_divergence` return `.None` for an unknown ID. `poll`, `wait` and `cancel` raise `durable.ExecutionPruned` for a pruned execution.

## Waiting for a result

`wait` returns the execution. If the program can import the workflow, `<fn>.result` turns the outcome into the result or a failure of the workflow, as it does for a local execution:

```blood [wait_for_export.blood]
/// Returns the URL of the file, or a message for the user.
pub fn wait_for_export(
    client: durable_http.Client,
    execution_id: str,
) -> str needs { http.Client, std.sys.Clock } {
    try {
        let execution = client.wait(execution_id, .Some(60_000))? ?? return "There is no such export"
        let outcome = execution.outcome ?? return "The export needs more time"
        executions.export_report.result(outcome)?
    } catch {
        executions.QuotaExceeded { limit } => "You can export $limit reports a month",
        durable.NoResult.Failed(failure) => "The export failed: ${failure.name}",
        durable.NoResult.Cancelled { .. } => "The export was cancelled",
        durable.NoResult.Unfinished => "The export needs more time",
        durable.ExecutionPruned { .. } => "The export is too old",
        durable_http.RequestError { status, message, .. } => if status == .Some(401u16) { "Your session has expired" } else { message.clone() },
    }
}
```

The server ends each request after its `max_wait`. `wait` then sends another one, until the execution has ended or the timeout is over. In the second case, `execution.outcome` is `.None`. To stop a wait earlier, cancel the task that waits.

### Without the workflow

`wait_for_result<T>` reads the result as a type that you choose. It raises `durable.NoResult.Failed` or `durable.NoResult.Cancelled` if there is no result, and `durable_http.UnknownExecution` for an unknown ID.

`NoResult.Failed` contains the name of the failure and its fields as JSON. `failure.decode<E>(name)` reads it as a type, and returns `.None` if the failure has another name or shape. TypeScript uses `registerErrorClass` for this.

## Code that works locally and over HTTP

`durable_http.Remote(client)` is a layer for `durable.Executions` that sends requests to the server. A function that needs `durable.Executions`, such as `cancel_if_active` in [Executions](./executions.md#code-that-works-locally-and-over-http), can then use the server:

```blood [remote_queries.blood]
pub fn abort_export(
    client: durable_http.Client,
    execution_id: str,
) -> Option<durable.Execution> needs { http.Client } fails { durable.ExecutionPruned, durable.Infrastructure } {
    provide { durable_http.Remote(client) } { executions.cancel_if_active(execution_id)? }
}
```

`durable.wait` and `durable.trigger_and_wait` work with this layer too. They use `/wait`, so they don't send a request for every read.

The functions of `durable.Executions` can't raise `RequestError`. The layer raises `durable.Infrastructure` instead, and the message says what happened. Use the client itself if your program has to tell a denial from a lost connection.

## Failures of a request

| Failure | Cause |
| :--- | :--- |
| `durable.TriggerError` | The server refused the trigger. `code` says why |
| `durable.ListRequestError` | The server refused the arguments of `list` |
| `durable_http.RequestError` | Every other problem, with a `message` |

The `status` of a `RequestError` says what kind of problem it is:

| `status` | Cause |
| :--- | :--- |
| `.Some(401)` or another number | An error response, such as a denial. It can also have a `code` |
| `.None` | The request couldn't be sent, no complete response came back, or the response isn't what a Durable server sends |

If there is no `status`, or it comes from a proxy, such as `502`, you don't know whether a trigger was saved. Choose the ID and set `idempotent`, as `start_export` does. You can then send the same trigger again.

A `404` from a proxy is a `RequestError`. Only the answer of a Durable server that the execution doesn't exist becomes `.None`.

## Compared with TypeScript

| TypeScript | Blood |
| :--- | :--- |
| `createHttpSdkFactory<Router>()` | `durable_http.Client.new(url)`, without the types of the router |
| Runs in a browser | Runs in a native program |
| `execution.waitForResult()` on the handle of a trigger | `client.wait_for_result<T>(id)?`, or `<fn>.result` with the outcome of `client.wait` |
| `signal` | Cancelling the task |
