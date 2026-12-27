# Worker IPC

The parent and child use `packages/durable/host/process.blood`. The parent starts a child for each delivery with piped stdin and stdout. The child inherits stderr. No SQLite connection or live Blood value crosses the process boundary.

## Messages

1. The child opens storage, provides its router and calls `durable.host.listen`. It writes `durable/1` and a newline to stdout.
2. The parent checks the greeting. It writes a JSON `durable.Delivery` and a newline to stdin. The delivery contains the lease, workflow ID, encoded params, context and cancellation request.
3. The child starts a task that watches stdin for an unexpected end of file. It delivers the workflow on another task. The child needs at least two task carriers.
4. The child marks its reply ready and writes a newline-terminated `Reply`. `Finished` carries a `RunOutcome`, `Lost` reports lease loss, and `Failed` carries an infrastructure error message.
5. The parent closes stdin and reaps the child. The dispatcher checks that it still has the lease before trying to acknowledge the outcome.

Keep both endpoints on the same protocol version. A TypeScript worker process uses a different IPC protocol. Switching languages works through the shared execution records.

## Interruption

| Interruption | Result |
| :--- | :--- |
| Startup or greeting fails | The parent reports an infrastructure failure. The dispatcher can release the lease. |
| Child disappears during a delivery or sends an invalid reply | `Dispatcher.abandon` removes the lease from renewal. The execution can be claimed after expiry and the redelivery delay. |
| Parent disappears | EOF before the reply makes the watcher exit with `durable.host.ORPHANED`, status 75. |
| Renewal loses the lease | The parent discards the outcome and ends the child immediately. A positive `abort_grace_ms` gives the child that long to respond to SIGTERM first. |
| System shutdown | The parent sends SIGTERM to a running child. A child using `durable.Worker` can finish its current call and hand the work back. |

The child writes step records directly. A child that dies after writing a step and before replying leaves a record for the next delivery. An external call made just before a crash may have no such record.

## Reproduce

From `blood/`, build and run the isolation test.

```sh
blood build isolated.main -o /tmp/isolated
node examples/isolated/check.mjs /tmp/isolated
```

The test exercises replay, messages larger than a pipe buffer, an abnormal child exit, a delivery timeout, force cancellation and the death of the parent. It starts only local processes and uses temporary SQLite files.
