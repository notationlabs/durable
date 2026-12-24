# HTTP Server

`durable_http` serves the operations on [executions]{term} as HTTP routes. The [HTTP SDK](./http-sdk.md), the TypeScript SDK and plain JSON clients can use them to start, read, list, wait for and cancel executions.

The routes only read and write executions. Run a [worker](../environments/running-a-program.md) on the same database, in this process or another one, so that the executions run.

This server lets users start executions, and see only their own:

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

        event.context = "{}"
        event.set_context("userId", user)
        durable_http.Trigger.trigger(req, move event)?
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
            && details.text("userId") == .Some(user) {
            return .Allow
        }
        .Forbidden
    }
}
```

::

`serve` needs `durable.Executions`, so the program provides the database around it. The example [`blood/examples/server`](../../examples/server/main.blood) is a complete program, with a worker in the same process.

`durable_http.serve` returns when the program is [told to stop](../environments/running-a-program.md#stopping-a-program), after it has answered the requests that have begun. `durable.Shutdown` is the service that says so. The bundle `durable_host.Serving` has a layer for it that receives SIGTERM and Ctrl-C.

### The address

The server accepts connections only from the same computer, because `http.ServerConfig` has the address `127.0.0.1` by default. In a container, or for clients on other computers, set `addr` too:

```blood [every_address.blood]
/// Accepts connections from other computers too.
pub fn every_address(port: u16) -> http.ServerConfig {
    http.ServerConfig { addr: http.ANY_ADDR, port }
}
```

The server logs its address when it starts, such as `Listening on http://0.0.0.0:8080`.

`durable_http.serve_with_port` also calls a function of yours with the port. A test can then use the port `0`, for which the system chooses a free port.

## The layers

| Layer | What it does |
| :--- | :--- |
| `durable_http.Trigger.Admit` | Saves the execution for a request to `/trigger` |
| `RequireUser` | Your own layer around `Trigger.Admit`. It is the equivalent of `middleware` |
| `OwnExecutionsOnly` | Your own decision about all other routes. It is the equivalent of `observationMiddleware` |

## Routes

`base_path` comes before every route. All of them are `POST` routes:

| Path | Operation |
| :--- | :--- |
| `/trigger` | Saves an execution. Responds `202`, or `200` if an idempotent trigger found one |
| `/poll` | Returns an execution, or `404` |
| `/wait` | Waits up to `max_wait` for an outcome |
| `/list` | Returns a page of executions |
| `/cancel` | Requests a cancellation |
| `/clear-divergence` | Makes a parked execution run again |
| `/events` | Deprecated. Use `/wait` |

The routes, bodies and error codes are the same as in TypeScript, so a client in either language can use a server in either language. `/events` is different for an active execution. Blood responds `503` with the code `EXECUTION_ACTIVE`, while TypeScript keeps the request open.

## Long waits

`/wait` keeps the connection open until the execution ends or `max_wait` has passed. It then responds `timed-out`, and the SDK sends another request.

The server also responds `timed-out` to every open wait when the program has to stop. If another process serves the same address, such as one behind the same load balancer, the next request goes there. Otherwise the wait of the client fails, because it can't connect.

| Option | Default | Description |
| :--- | :--- | :--- |
| `max_wait` | `8000` | The longest wait, in milliseconds. Keep it below the idle timeout of a proxy or load balancer |
| `poll_interval` | `25` | How often an open wait reads the execution, in milliseconds |

`durable_http.serve` raises `durable.Infrastructure` if one of them is zero. There is no option like `invoker`, so an outcome is seen after `poll_interval` at the latest.

## Plain JSON clients

Every route takes and returns JSON:

```sh [Terminal]
curl -X POST http://localhost:8080/durable/trigger \
  -H "content-type: application/json" \
  -H "authorization: Bearer your-session-token" \
  -d '{"workflowId":"export-report","params":{"account_id":"acct-1","month":"2026-10"}}'
```

The names in `params` are the names of the arguments of the workflow, such as `account_id`.

The server reads the body before it calls your layers, so a wrong body gets `400` even without a token. If storage or a layer raises `durable.Infrastructure`, the server logs it, and responds `500` with the code `INTERNAL_ERROR` and without the message.

TypeScript can send values that JSON doesn't have, such as a `Date`. Blood reads them as the nearest JSON value. A date becomes text, and a set becomes a list.

## Who can use the routes

Triggers and the other routes have separate layers, because a trigger creates an execution, and the other routes show results and can end an execution.

### Triggers

`RequireUser` wraps the layer before it. If it returns a response without calling `durable_http.Trigger.trigger`, no execution is saved.

> [!CAUTION]
> `event.context` starts with what the caller sent. Clear it, or replace every value that your application trusts with `event.set_context(name, text)`. Otherwise a caller can claim to be another user.

### All other routes

`OwnExecutionsOnly` implements `durable_http.Observation`. The routes ask it before they read or change an execution, and it answers with one of these decisions:

| Decision | Response |
| :--- | :--- |
| `.Allow` | The result of the route |
| `.Unauthorized` | `401` |
| `.Forbidden` | `403` |

The request is an enum with the variants `Poll`, `Wait`, `Events`, `List`, `ListPruned`, `Cancel` and `ClearDivergence`. `request.execution_id()` returns `.None` for the two lists. `ListPruned` is a request to `/list` with the status `pruned`.

A policy reads the execution with `durable.Executions.poll`. The context is in `execution.details`, which the routes never send. A pruned execution has no context any more, so `OwnExecutionsOnly` hides it from everybody.

A program that provides no `Observation` layer doesn't compile. In TypeScript, the routes would be open, with a warning at the start:

::dont[The program doesn't say who can see the executions]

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

Follow these rules when you write a policy:

- **Don't say which IDs exist.** Answer `.Forbidden` for an unknown ID too, as `OwnExecutionsOnly` does.
- **Name what you allow, and refuse the rest.** `/list` makes two kinds of request, `List` and `ListPruned`. A policy that refuses only `List` still shows the executions that were pruned.
- **Separate reading from changing.** The policy also decides about `Cancel` and `ClearDivergence`. Match on the request if a user may read an execution but not cancel it.
- **Protect chosen IDs.** The policy doesn't apply to `/trigger`, which says that an ID exists if a caller chooses one that is taken.

## Limits

- All requests share one thread. A policy or a storage call that is slow delays every other request.
- The server refuses a body larger than 1 MiB, unless `http.ServerConfig` says otherwise.
- The HTTP package of Blood says that its TLS isn't ready for production. Put a proxy in front of the server that ends TLS.
