# Execution clients

Use `durable.Executions` in a function that can run against different backends. Use `durable_http.Client` directly when you need HTTP status codes. Neither client runs the workflow. A [worker](./worker.md) must be serving the same storage.

## Choosing a layer

| Source of state | Provide |
| :--- | :--- |
| A local file | `durable_sqlite.File(path, .{})`, then `durable.Client` |
| A Cloudflare Durable Object | `durable_remote.Connect(options)`, then `durable_remote.Client` |
| A server exposing the execution routes | `http.Client` and `durable_http.Remote(client)` |

The file and object also support store access, effect inspection and pruning. The HTTP routes expose a smaller execution view. They omit `details`, including params and context.

## Executions

| Call | Result |
| :--- | :--- |
| `durable.Executions.trigger(request)?` | `TriggerAck` with `execution_id` and `existing` |
| `durable.Executions.poll(id)?` | `Option<Execution>`. An unknown ID returns `.None`. |
| `durable.wait(id, timeout_ms, poll_ms)?` | Same type as `poll`. Returns the latest view at timeout, even if the execution is active. |
| `durable.trigger_and_wait(request)?` | A terminal `RunOutcome`. Use the workflow's `.result` to decode it. |
| `durable.Executions.list(request)?` | `ExecutionPage` with the newest matching executions first |
| `durable.Executions.list_pruned(request)?` | `PrunedPage` containing tombstones |
| `durable.Executions.cancel(id, options)?` | Current view after the request, or `.None` for an unknown ID |
| `durable.Executions.clear_divergence(id)?` | `.Some(true)` if cleared, `.Some(false)` if there was no divergence, `.None` for an unknown ID |

Use `workflow.trigger(args)` to encode parameters. `.with_id(id)` requests a particular ID and rejects duplicates. `.once(id)` permits a repeat with the same workflow and canonical parameters. Context is excluded from this comparison. `.with_context(name, value)` attaches a value to the event.

`timeout_ms: .None` waits without a time limit. The default `poll_ms` is 25. [Local notifications](../core/local-sdk.md#waiting) can shorten the wait. Cancelling the waiting task leaves the execution alone.

`ListRequest` accepts `workflow_id`, `status`, `diverged`, `limit` and `cursor`. Use the cursor from the previous page with the same filters. `PrunedRequest` has `workflow_id`, `limit` and `cursor`. Inspect `unreadable` for local rows that could not be decoded.

## HTTP client

`durable_http.Client.new(url)` takes the route prefix. Chain `.with_bearer(token)` or `.with_header(name, value)` before providing `durable_http.Remote(client)`. The direct methods are `trigger`, `poll`, `wait`, `wait_for_result<T>`, `list`, `list_pruned`, `cancel` and `clear_divergence`. They need `http.Client`. The wait helpers also need `std.sys.Clock`.

`client.wait(id, timeout)?` repeats the server's bounded waits up to the caller's timeout. `client.wait_for_result<T>(id)?` waits until the execution ends and decodes the result. An unknown ID raises `durable_http.UnknownExecution`. A failed or cancelled execution raises `durable.NoResult`.

## Failures

`poll`, `wait` and `cancel` raise `durable.ExecutionPruned` for a pruned execution. Its tombstone identifies the original workflow, terminal status and pruning time.

Direct HTTP calls raise `durable_http.RequestError` for a denial, an invalid response or a connection failure. It has `status`, `code` and `message`. A missing status means there was no complete HTTP response. The `Remote` layer maps request errors to `durable.Infrastructure`. See [HTTP SDK](../core/http-sdk.md#error-handling).
