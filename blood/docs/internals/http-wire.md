# HTTP wire protocol

The Blood routes in `packages/http/routes.blood` and the TypeScript handlers use the same POST paths, camel-case JSON fields and durable value tags. See the [route table](../reference/http.md#post-routes) for the request fields.

## Request lifecycle

1. Match the method and path. Parse the body and check the fields for this operation.
2. For admission, run the trigger chain. For all other routes, pass an `ObservationRequest` to the observation policy. A denial ends the request before lookup.
3. Read or change the execution. A clear-divergence request is a write. It removes a divergence and schedules a new delivery.
4. Serialize an execution view without the original event details. A pruned view contains the ID, workflow, terminal status and pruning time. The client converts this to `ExecutionPruned`.

The direct client keeps HTTP errors distinct from workflow errors. A generic proxy 404 is a request failure. It takes a structured `EXECUTION_NOT_FOUND` response for a lookup to return `.None`.

## Open waits

The server reads the execution once. For an active execution and a positive timeout, `http.Exchange` starts a pull response with a 200 status. The server remembers the request ID, execution ID, next read, deadline, local notification counter and latest encoded view.

A tick checks the next read time. If a local dispatcher notified the server, the wait can read again immediately. Reading the counter before the execution prevents a completion during the read from being missed. The body is sent in parts. Closing a request removes its state even when the client disconnects.

The status is already on the wire when a later storage read fails. The Blood route logs the failure and returns the latest view as a timeout. The TypeScript route can still return 500 in this case. The legacy `/events` endpoint needs a status based on the final outcome and therefore cannot use this pull response for a live execution.

## Testing both directions

From `blood/`, run the TypeScript client against Blood and the Blood client against the TypeScript routes.

```sh
blood build http_probe.server.main -o /tmp/probe-server
blood build http_probe.client.main -o /tmp/probe-client
node ../node_modules/tsx/dist/cli.mjs probes/http/interop.ts /tmp/probe-server /tmp/probe-client
```

The comparison covers policy failures, idempotent triggers, listing, timeouts, cancellation, pruning and divergence.
