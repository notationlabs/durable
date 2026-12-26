# durable_http

The server exposes the execution API over HTTP. Use [`durable_http.Client`](./client.md#http-client) to call these routes, or see [HTTP Server](../core/http-server.md) for a complete server.

## Install the package

A standalone server with local storage needs the [SQLite quickstart dependencies](../core/quickstart.md#use-durable-in-a-separate-project) and two more packages.

- Add `durable_http` from `blood/packages/http` at the same Git revision. Give it `.Clock`, `.Fs`, `.Net`, `.Process`, `.Random` and `.Scheduler`.
- Add Blood’s `http` package and the three grants for `schedule`, `tls` and `tls.io` in the [coordination manifest](../environments/cloudflare-coordination.md#use-a-separate-project).

Run `blood pkg lock` after updating the manifest.

## Serving requests

| API | Purpose |
| :--- | :--- |
| `durable_http.serve(options, config)?` | Runs the server until `durable.Shutdown` or task cancellation. Needs `durable_http.Server`. |
| `durable_http.serve_with_port(options, config, ready)?` | Also passes the bound port to `ready`. Use it when the OS chooses the port. |
| `durable_http.Routes(options)` | Implements `http.Exchange`, `http.Ticker` and `http.WorkerLane` for an existing server. Invalid options raise `BadRouteOptions`. |
| `durable_http.server_config(options, config)` | Sets the tick interval needed by open waits. Use it when mounting the routes yourself. |

`RouteOptions.base_path` defaults to the empty string. A supplied prefix must begin with `/`. `poll_interval` defaults to 25 ms and `max_wait` to 8,000 ms. Both must be positive. A client can request a shorter wait. On shutdown, the server ends active `/wait` requests with `timed-out` and closes active `/events` requests.

## Policies

Provide both services. `Trigger.Admit` accepts valid triggers. Wrap it with a layer for `durable_http.Trigger` to check the caller and set trusted context. Clear incoming values that a workflow will trust before attaching the caller's identity.

`durable_http.Observation.decide(req, request)` runs before an execution is read. Return `.Allow`, `.Unauthorized` (401) or `.Forbidden` (403). The request distinguishes `Poll`, `Wait`, `Events`, `List`, `ListPruned`, `Cancel` and `ClearDivergence`. List requests have no execution ID. A cancel includes the requested `force` value.

`Observation.Open` allows every operation including cancellation and clearing divergence. Give write access only to callers allowed to change the execution. A slow policy delays other requests on this server.

## POST routes

All paths are relative to `base_path`. Use the durable JSON encoding for request and response bodies.

| Path | Input | Success |
| :--- | :--- | :--- |
| `/trigger` | `workflowId`, optional `executionId`, `params`, `context`, `idempotent` | 202 with `accepted`, or 200 with `existing` for an idempotent repeat |
| `/poll` | `executionId` | 200 with an execution view |
| `/wait` | `executionId` and optional `timeout` in milliseconds | 200 with a terminal or pruned view, or `timed-out` and the latest active view |
| `/list` | Optional `workflowId`, `status`, `diverged`, `limit`, `cursor` | 200 with a page and a cursor when more results exist. Use `pruned` for tombstones. |
| `/cancel` | `executionId`, optional `reason` and `force` | 202 with `requested` and the active view, or 200 with a terminal or pruned view |
| `/clear-divergence` | `executionId` | 200 with `status` equal to `cleared` or `not-diverged` |
| `/events` | `executionId` | Deprecated. Waits for the execution to end and returns its raw result on success. |

## Failures

- A malformed request returns 400. An unknown execution returns 404 with `EXECUTION_NOT_FOUND`.
- An admission conflict returns 409. A repeated idempotent request for a pruned ID returns `EXECUTION_PRUNED`.
- Clearing divergence makes the execution due again. Check that the deployed code can replay its history before clearing it.
- A storage error returns 500 with `INTERNAL_ERROR`, including when a later read fails during a wait.
- The legacy `/events` route returns 410 after pruning or 500 with the recorded failure or cancellation error.
