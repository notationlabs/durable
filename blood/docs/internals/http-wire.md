# HTTP wire protocol

The Blood routes in `packages/http/routes.blood` and the TypeScript handlers use the same POST paths, camel-case JSON fields and durable value tags. See the [route table](../reference/http.md#post-routes) for the request fields.

## Request lifecycle

1. Match the method and path. Parse the body and check the fields for this operation.
2. For admission, run the trigger chain. For all other routes, pass an `ObservationRequest` to the observation policy. A denial ends the request before lookup.
3. Read or change the execution. A clear-divergence request is a write. It removes a divergence and schedules a new delivery.
4. Serialize an execution view without the original event details. A pruned view contains the ID, workflow, terminal status and pruning time. The client converts this to `ExecutionPruned`.

The direct client keeps HTTP errors distinct from workflow errors. A generic proxy 404 is a request failure. It takes a structured `EXECUTION_NOT_FOUND` response for a lookup to return `.None`.

## Open waits

An open `/wait` or `/events` request uses the server’s `http.WorkerLane`. The reactor can serve other requests while it waits. It keeps the request and connection IDs, execution ID, time of the next read, local notification counter and, for `/wait`, a deadline.

On each tick the server checks which requests need another read. A local dispatcher can signal a completion and bring the read forward. The server samples the counter before reading storage so it sees any completion during that read on the next tick. Closing the connection removes the request.

The server sends the status and body together. A storage failure on any read returns 500 with `INTERNAL_ERROR`. A `/wait` timeout returns 200 with the latest execution view. The deprecated `/events` route waits for the raw outcome and uses its status to choose the response code.

## Testing both directions

From `blood/`, run the TypeScript client against Blood and the Blood client against the TypeScript routes.

```sh
blood build http_probe.server.main -o /tmp/probe-server
blood build http_probe.client.main -o /tmp/probe-client
node ../node_modules/tsx/dist/cli.mjs probes/http/interop.ts /tmp/probe-server /tmp/probe-client
```

The comparison covers policy failures, idempotent triggers, listing, timeouts, cancellation, pruning and divergence.
