# HTTP SDK

`durable_http.Client` calls a Notation Durable [HTTP server](./http-server.md) to start, inspect, list, wait on, cancel, and clear the divergence of [executions]{term} from processes that cannot access the database directly. The server can be written in Blood or in TypeScript.

The client runs in native programs. For a browser, use the [TypeScript SDK](../../../docs/core/http-sdk.md).

## Creating a client

Create a client per server URL or per authenticated user session:

::code-group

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
    let trigger = executions.export_report.trigger(account_id, month).once("export:$account_id:$month")
    client.trigger(trigger)?.execution_id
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

```blood [main.blood]
const URL: str = "https://durable.example.com/durable"

pub fn main() fails {
    durable.Infrastructure,
    durable.ExecutionPruned,
    durable.TriggerError,
    durable_http.RequestError,
} {
    provide { std.sys.SystemEnv, durable.host.Live, http.DnsLookup, http.ClientFetch(.{}) } {
        let token = std.os.env("SESSION_TOKEN") ?? fail durable.Infrastructure { message: "set SESSION_TOKEN" }
        let client = client_for_user(URL, token)
        let args = std.os.args()
        if args.len() == 3 && args[0] == "start" {
            std.sys.Stdio.eprintln(start_export(client, args[1], args[2])?)
        } else if args.len() == 2 && args[0] == "wait" {
            std.sys.Stdio.eprintln(wait_for_export(client, args[1]))
        } else if args.len() == 2 && (args[0] == "cancel" || args[0] == "cancel-if-active") {
            let found = if args[0] == "cancel" {
                cancel_export(client, args[1])?
            } else {
                abort_export(client, args[1])?
            }
            std.sys.Stdio.eprintln(if found is .Some(e) { e.status.as_str() } else { "There is no such export" })
        } else {
            fail durable.Infrastructure { message: "use start ACCOUNT MONTH, wait ID, cancel ID or cancel-if-active ID" }
        }
    }
}
```

::

| Function | Purpose |
| :--- | :--- |
| `Client.new(url)` | Base URL of the Durable routes including any server `base_path`, without `/` at the end |
| `with_bearer(token)` | Sends the header `Authorization: Bearer ..` with every request |
| `with_header(name, value)` | Sends another header with every request |

Creating a client performs no network requests. The functions that send requests need `http.Client`, a service of Blood's `http` package. `main` provides these layers for it:

| Layer | What it does |
| :--- | :--- |
| `durable.host.Live` | Provides the network, the clock and the certificates that the computer trusts |
| `http.DnsLookup` | Finds the address of a host name |
| `http.ClientFetch(.{})` | Sends the requests |

> [!WARNING]
> Blood is pre-alpha software, and its TLS implementation has not been audited.

### Servers in a private network

By default, `http.ClientFetch` refuses URLs that start with `http://`, and servers with a private address such as `127.0.0.1`. Every request then raises `durable_http.RequestError`. Pass this config to allow both:

```blood [internal.blood]
/// For a server in a private network without TLS.
pub fn internal_network() -> http.ClientFetchConfig {
    http.ClientFetchConfig { allow_http: true, allow_private_ips: true }
}
```

Do not use `allow_http` on a network that you do not trust, because the client then sends tokens and results without encryption.

## Triggering and waiting for results

The client has the same operations as [`durable.Executions`](./executions.md), with the same arguments and return values:

| Method | Behavior |
| :--- | :--- |
| `trigger` | [Admits]{term="admission"} an execution and returns a `durable.TriggerAck` |
| `poll` | Reads the current execution once |
| `wait` | Waits for a terminal outcome or a timeout |
| `wait_for_result<T>` | Waits without a timeout for an execution and returns its result as a `T` |
| `list`, `list_pruned` | Page through executions, or tombstones, newest first |
| `cancel` | Records a graceful or forced cancellation request |
| `clear_divergence` | Removes a parked execution's divergence and makes it due now |

`execution.details` is always `.None`, because the server does not send the params and the context.

If your program can import the workflow, use `wait` with the workflow's `result` function. It returns the typed result, or raises the workflow's failure:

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
        durable.NoResult.Failed(error) => "The export failed: ${error.message}",
        durable.NoResult.Cancelled { .. } => "The export was cancelled",
        durable.NoResult.Unfinished => "The export needs more time",
        durable.ExecutionPruned { .. } => "The export is too old",
        durable_http.RequestError { status, message, .. } => if status == .Some(401u16) { "Your session has expired" } else { message.clone() },
    }
}
```

Without the workflow, use `wait_for_result<T>`. It raises `durable.NoResult` if there is no result, and `durable_http.UnknownExecution` if the execution ID does not exist. To trigger a workflow that your program cannot import, write the `durable.Trigger` yourself, with the workflow ID as text.

### Automatic loop across server `max_wait`

The HTTP server caps each wait request at its configured `max_wait` duration, returning a timed-out status when the cap expires. Both `wait` and `wait_for_result` loop with follow-up requests until the execution finishes or your client-side timeout elapses.

To stop a wait earlier, cancel the task that waits.

## SDK-agnostic helpers

`durable_http.Remote(client)` is a layer for `durable.Executions` that sends requests to the server. Functions that need `durable.Executions`, such as [`cancel_if_active`](./executions.md#writing-sdk-agnostic-helpers), then run over HTTP:

```blood [remote_queries.blood]
pub fn abort_export(
    client: durable_http.Client,
    execution_id: str,
) -> Option<durable.Execution> needs { http.Client } fails { durable.ExecutionPruned, durable.Infrastructure } {
    provide { durable_http.Remote(client) } { executions.cancel_if_active(execution_id)? }
}
```

`durable.wait` and `durable.trigger_and_wait` work with this layer too.

The operations of `durable.Executions` cannot raise a `RequestError`, so the layer raises `durable.Infrastructure` with a message. Use the client itself if your program has to tell a denial from a lost connection.

## Error handling

### Reading workflow failures

The HTTP server preserves the fields of an error across the wire. `result` of the workflow turns the error into the workflow's own failure type, such as `executions.QuotaExceeded` above. If your program cannot import the workflow, `durable.NoResult.Failed` has the error as a [`durable.Thrown`](./errors-and-retries.md#failures-without-a-type-of-their-own), with its `name`, `message` and `code`.

### HTTP route errors

| Response | Client behavior |
| :--- | :--- |
| Missing execution | Returns `.None` from `poll`, `wait`, `cancel` and `clear_divergence` |
| Pruned execution | Raises `durable.ExecutionPruned` from `poll`, `wait` and `cancel` |
| Admission error | Raises `durable.TriggerError` with the server's `code` |
| List validation error | Raises `durable.ListRequestError` |
| Any other error | Raises `durable_http.RequestError` with `status`, `message` and optional `code` |

Upstream or misconfigured proxy 404 errors still raise `RequestError`. Only a server missing-execution response becomes `.None`.

The `status` is `.None` if the client could not send the request or did not get a complete response. The execution may still have been admitted. Choose the execution ID and use `once`, as `start_export` does, so that the same trigger can be sent again.
