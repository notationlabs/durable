<!-- code: code/http_server -->
<!-- code: ../examples -->

# HTTP Server

The package `durable_http` serves Notation Durable's execution lifecycle over POST routes. The [HTTP SDK](./http-sdk.md), the [TypeScript SDK](../../../docs/core/http-sdk.md) or plain JSON clients can trigger, inspect, list, wait on, and cancel [executions]{term}.

The routes only read and write execution records. Run a [worker](../environments/running-a-program.md) on the same database in this process or another process so [admitted]{term="admission"} executions run:

::code-group

```blood [serve.blood]
/// Serves the routes until the program has to stop.
pub fn serve(port: u16) needs {
    Sessions,
    durable.Executions,
    durable.Shutdown,
    std.sys.Net,
    std.sys.Poll,
    std.sys.Clock,
    std.Log,
} fails { durable.Infrastructure } {
    provide {
        durable_http.Trigger.Admit,
        RequireUser,
        OwnExecutionsOnly,
    } {
        durable_http.serve(.{ base_path: "/durable" }, http.ServerConfig { port })?
    }
}
```

```blood [auth.blood]
/// Knows which user a session token belongs to.
pub shareable service Sessions {
    fn user_of(token: str) -> Option<str>
}

/// Puts the user in the context of each execution.
pub layer RequireUser: durable_http.Trigger needs { durable_http.Trigger, Sessions } {
    fn trigger(
        req: http.Request,
        move event: durable.Trigger,
    ) -> http.Response fails { durable.Infrastructure } {
        let user = Sessions.user_of(req.bearer() ?? "")
            ?? return http.Response.error_json(401, "UNAUTHORIZED", "Sign in first")

        event.context = "[]"
        durable_http.Trigger.trigger(req, event.with_context("userId", user))?
    }
}

/// Lets a user see and cancel only the executions that they started.
pub layer OwnExecutionsOnly: durable_http.Observation needs { durable.Executions, Sessions } {
    fn decide(
        req: http.Request,
        request: durable_http.ObservationRequest,
    ) -> durable_http.Decision fails { durable.Infrastructure } {
        let user = Sessions.user_of(req.bearer() ?? "") ?? return .Unauthorized
        let id = request.execution_id() ?? return .Forbidden

        let found = durable.Executions.poll(id) catch {
            durable.ExecutionPruned { .. } => return .Forbidden,
            _ => ?,
        }
        if found is .Some(execution)
            && execution.details is .Some(details)
            && details.value<str>("userId") == .Some(user) {
            return .Allow
        }
        .Forbidden
    }
}
```

::

| Layer | What it does |
| :--- | :--- |
| `durable_http.Trigger.Admit` | Admits the execution for a request to `/trigger` |
| `RequireUser` | [Trigger middleware](#auth-and-execution-privacy-trigger-middleware) of this app |
| `OwnExecutionsOnly` | [Observation policy](#auth-and-execution-privacy-observation-policy) of this app |

## Serving the routes

`durable_http.serve(options, config)` runs the server until the program [has to stop](../environments/running-a-program.md). It then answers the requests that have begun, and returns. The server checks `durable.Shutdown`. The layer `durable_host.Signals` shares the stop request that `with_signals` receives on `SIGTERM` or Ctrl-C.

This is how the example server runs the routes and a worker in the same process:

```blood [server/main.blood]
priv fn run(port: u16, options: durable.DispatcherOptions) needs { durable_db.Connection, durable_host.Live, durable.Shutdown } fails { durable.Infrastructure } {
    // Both stop on shutdown. A failure in one stops the other.
    let _ = all {
        listen(port)?,
        durable.work(options) { worker => try work(worker) }?,
    }
}
// ...
provide { std.sys.Signals.Live, durable_sqlite.File(args[0], .{}) } {
    let result = durable_host.with_signals() { move stop =>
        provide { durable_host.Signals(move stop) } { try run(port, options) }
    }?
    result?
}
```

The server accepts connections only from the same computer, because the default address is `127.0.0.1`. In a container, or for clients on other computers, set `addr`:

```blood [every_address.blood]
/// Accepts connections from other computers too.
pub fn every_address(port: u16) -> http.ServerConfig {
    http.ServerConfig { addr: http.ANY_ADDR, port }
}
```

Passing a `base_path` such as `"/durable"` prefixes every route. Omitting it mounts them at the root:

| Path | Operation |
| :--- | :--- |
| `/trigger` | Admits an execution and responds `202` or `200` on idempotent match |
| `/poll` | Returns an execution's current view or `404` |
| `/wait` | Keeps the request open up to `max_wait` for a [terminal]{term="terminal status"} outcome or `timed-out` |
| `/list` | Returns a cursor-paginated page of executions |
| `/cancel` | Records a cancellation request and returns active or terminal view |
| `/clear-divergence` | Removes a parked execution's divergence and makes it due now |
| `/events` | Deprecated wait endpoint kept for legacy callers |

The routes, request schemas and status codes are the same as in TypeScript, so a client of either language can use a server of either language. See the [route table](../reference/http.md#post-routes) for the request fields and outcomes.

The deprecated `/events` route waits for a final outcome without a time limit. Use `/wait` for new clients. Its bounded requests let a client reconnect to a different server when the program restarts.

## Long waits and `max_wait`

`/wait` keeps a connection open until the execution terminates or `max_wait` elapses. When `max_wait` expires first, the server returns a `timed-out` status with the current execution view, and the HTTP SDK sends a follow-up request automatically. On shutdown, the server returns `timed-out` for each `/wait` request whose execution is still active. It closes any `/events` request that has no outcome yet.

| Option | Default | Description |
| :--- | :--- | :--- |
| `max_wait` | 8000 | Longest wait in milliseconds. Keep it shorter than the idle timeout of any proxy or load balancer in front of the server |
| `poll_interval` | 25 | How often each open wait reads the execution record, in milliseconds |

`durable_http.serve` raises `durable.Infrastructure` if either option is zero.

When the server shares a process with a [dispatcher](../reference/worker.md#manual-dispatch-and-completion), provide `durable.Executions.Notified(dispatcher.notifications())` after the execution client. A completion then prompts an early read. The server keeps polling for executions that finish in another process.

## Wire format and plain JSON clients

Request and response bodies use Durable's JSON value codec, which encodes values outside plain JSON – such as bigints, dates, maps, sets, and errors – as tagged objects while accepting standard JSON inputs unchanged. Plain HTTP clients such as `curl` can call every route directly:

```sh [Terminal]
curl -X POST http://localhost:8080/durable/trigger \
  -H "content-type: application/json" \
  -H "authorization: Bearer your-session-token" \
  -d '{"workflowId":"export-report","params":{"accountId":"acct-1","month":"2026-10"}}'
```

The names in `params` are the [stored names of the params](./workflows.md#function-signature-attributes), such as `accountId`.

Request bodies are parsed and validated before your layers run, so malformed JSON or invalid field types return `400` even for unauthenticated requests. If a layer or the database raises `durable.Infrastructure`, the server logs it and returns `500` with `{ code: "INTERNAL_ERROR", message: "Internal error" }`, keeping internal messages off the wire.

## Auth and execution privacy

Trigger admission and execution observation use separate layers because `/trigger` creates records, whereas the observation and cancel routes expose execution outcomes and allow termination.

### Trigger middleware

A layer such as `RequireUser` implements `durable_http.Trigger` and wraps the layer that is provided before it. Returning a response without calling `durable_http.Trigger.trigger` rejects the request and admits nothing.

> [!CAUTION]
> `event.context` starts with whatever `context` the caller sent in the request body. Always clear it, as `RequireUser` does with `event.context = "[]"`, so callers cannot forge attributes such as `userId`.

### Observation policy

A layer for `durable_http.Observation` decides about every route except `/trigger`, before the route reads or changes any record:

| Decision | Response |
| :--- | :--- |
| `.Allow` | The result of the route |
| `.Unauthorized` | `401` |
| `.Forbidden` | `403` |

The compiler refuses a server without such a layer:

::dont[The program does not say who can see the executions]

```blood [refused/no_policy.blood]
provide { durable_http.Trigger.Admit } {
    durable_http.serve(.{ base_path: "/durable" }, http.ServerConfig { port: 8080 })?
}
```

```text [refused/no_policy.txt]
this call needs `durable_http.Observation`, which the enclosing definition does not hold
```

::

If everyone who can reach the server may see and cancel every execution, provide `durable_http.Observation.Open`.

The request is one of these variants:

| Request | Route |
| :--- | :--- |
| `.Poll`, `.Wait`, `.Events` | `/poll`, `/wait` and `/events` |
| `.Cancel`, `.ClearDivergence` | `/cancel` and `/clear-divergence` |
| `.List` | `/list` |
| `.ListPruned` | `/list` with the status `"pruned"` |

`request.execution_id()` returns the ID, or `.None` for the lists. To look at the params or the context, read the execution with `durable.Executions.poll`, as `OwnExecutionsOnly` does. Follow these rules when writing a policy:

- **Hide ID existence on denial** – Deny both executions of other users and unknown IDs with `.Forbidden`, so callers cannot probe which execution IDs exist.
- **Name what you allow, and refuse the rest** – A policy that refuses only `.List` still shows the tombstones of pruned executions.
- **Separate read, cancel, and clear-divergence permissions** – Match on the request if a role may inspect executions without cancelling them or clearing a divergence.
- **Protect caller-chosen IDs on `/trigger`** – The policy does not guard admission, where an existing execution ID triggers conflict or idempotent match responses. Protect `/trigger` with trigger middleware or let the runtime assign random UUIDs.

## Limits

- All requests share one thread. A policy or a database call that is slow delays every other request.
- The server refuses a body larger than 1 MiB, unless `http.ServerConfig` says otherwise.
- Blood's TLS implementation has not been audited. Put a proxy that ends TLS in front of the server.
