# Remote runtime

The native client in `packages/remote` speaks the same protocol as the TypeScript client in `packages/cloudflare/src/remote.ts`. Run the local interoperability test with `npm test remote` in `probes/cloudflare`.

## Connection

`socket.blood` converts the URL to a WebSocket URL, adds `?protocol=1` and authenticates with a bearer token. The first message must be a `hello` with the protocol number, the object's time and `delivery-leases` in its capabilities. This check also runs on reconnect. Version 0.12.0 speaks protocol 1 but ignores delivery leases on several writes. The client adds elapsed monotonic time to that timestamp to estimate the time of a delay. The object decides when a lease expires.

The connection serializes calls under a mutex. A request contains a unique call ID, client name, method and a string containing the durable encoding of the argument array. A reply echoes the ID. A `wake` can arrive between any pair of messages. A short read between polls detects wakes when no call is running.

## Recovering a lost reply

The object runs a write and stores its reply in the same transaction. If the socket drops before the process receives the reply, the process resends the same request with the same call ID. The object returns the saved reply. Read-only methods can run again.

The next call confirms the preceding reply. Closing the layer sends outstanding confirmations. The object can delete unconfirmed replies after an hour. The client stops retrying when either the monotonic clock or the wall clock reaches the reconnect deadline. This prevents a process that wakes after a long suspension from repeating a write after the object has forgotten the reply. A protocol refusal also stops retries. Reconnection uses a randomized exponential delay capped at ten seconds.

A retry **by the application** is a new call. If admission may have succeeded, repeat the same idempotent trigger. For an external effect, use the original effect ID with the external service.

## A delivery

1. `executions.blood` claims leases and loads the event for each execution. It skips a terminal or pruned execution if cancellation or cleanup won the race.
2. `heap.blood` loads the step copy. A null entry means that the record exceeded the copy budget. The client reads that record separately. It then calls `heap.readHistory` with the lease and checks that the returned step keys match the copy. A stale lease stops the delivery before replay.
3. `steps.blood` renews the lease before a store commit, a child start or an external effect call. The server checks the token inside the transaction for each store write, waiter registration and child start. The remote API has separate requests for these operations and the heap write.
4. A store change saves its receipt with the changed state. On replay, the client checks the receipt before running the updater. A wait records its deadline before registering the waiter. The object checks the version again during registration.
5. The worker acknowledges with the lease. A stale token ends the delivery without replacing the newer worker's outcome.

## Cleanup

The object first marks expired executions as pruned. `pruning.blood` lists pending cleanups and asks the heap, store, effect and join clients to remove data. It clears the pending mark last. A later pass resumes after an interruption. The `cleaned` count includes new tombstones cleaned in the same pass.
