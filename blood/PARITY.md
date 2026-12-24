# Parity with TypeScript

| TypeScript | Blood | Status |
|---|---|---|
| `step.run` | `@derive(durable.Activity)` on a service | Works |
| Typed errors with `registerErrorClass` | `fails` | Works |
| No equivalent | `durable.check` tries every path | Works for activities |
| No equivalent | `durable.upgrade` tries a deploy at every point | Works for activities |
| `createRoutes` | `durable_http.serve`, or the layer `durable_http.Routes` | Works with executions in memory. The adapter to the runtime is missing |
| `/trigger`, `/poll`, `/wait`, `/list`, `/cancel`, `/clear-divergence` | The same routes, bodies and codes | Works, also between the languages |
| `/events` (deprecated) | The same route | Works for ended executions. Answers `503` for an active one |
| `createMiddleware` | A layer that wraps `durable_http.Trigger` | Works |
| `observationMiddleware` | A layer for `durable_http.Observation` | Works, and the compiler asks for one |
| `invoker` option, to end waits early | None | Missing. A wait ends within `poll_interval` |
| `createHttpSdkFactory` | `durable_http.Client` | Works, with JSON params and a text workflow ID |
| `waitForResult` | `Client.wait_for_result<T>` | Works |
| `HttpRouteError`, `ExecutionAdmissionError`, `ExecutionListRequestError` | `RouteError`, `Rejected`, `BadListRequest` | Works |
| `registerErrorClass` in the client | `ExecutionFailed.decode<E>(name)` | Works |
| `signal` on `wait` | Cancelling the task that waits | Not tested |
