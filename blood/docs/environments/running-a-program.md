<!-- code: ../examples/server -->

# Running a Program

A program with Durable for Blood is one native executable. It has no worker processes. This page is the equivalent of [Bun/Node Execution](../../../docs/environments/bun-and-node.md).

## Threads instead of processes

`durable.work` runs workflow code on several threads of the same process:

| | TypeScript | Blood |
| :--- | :--- | :--- |
| A [delivery]{term} runs in | A new worker process | A thread of the worker |
| Deliveries at the same time | `concurrency`, `10` by default | `concurrency`, `10` by default |
| A workflow that crashes | Ends its worker | Ends the whole program |
| Memory and caches | Are lost after each delivery | Stay in the layers of the thread |

Each thread calls a function of yours, which provides the layers and calls `worker.run()`:

```blood [main.blood]
/// Runs workflows on one thread, with a database connection of its own.
priv fn work(worker: durable.Dispatcher, file: str) needs { durable_host.Live } fails { durable.Infrastructure } {
    provide { durable_sqlite.File(file, .{}), durable.Worker, Email.Printed, approval.Email.Recorded, approval.expense.Route } {
        worker.run()?
    }
}
```

- `durable.Worker` is a bundle with everything that Durable needs to run workflows.
- `Email.Printed` implements the activity, and `approval.Email.Recorded` records its results.
- `approval.expense.Route` adds the workflow. A program with more workflows has a `Route` for each of them.

There is one thread more than `concurrency`, because one of them renews the [leases]{term="lease"}. With [`retain`](../core/retention.md) there is another one, which prunes.

The worker checks these layers when it starts. If a layer `Recorded` is missing, two workflows have the same ID, or the database can't be opened, `durable.work` raises `durable.Infrastructure`.

## A server

This program serves the [HTTP routes](../core/http-server.md) and runs the workflows. `all` runs both, and returns when both have ended:

```blood [main.blood]
let _ = all {
    listen(args[0], port.to_u16())?,
    durable.work(options) { worker => try work(worker, args[0]) }?,
}
```

`listen` provides the database and the routes:

```blood [main.blood]
/// Serves the routes until the program has to stop.
priv fn listen(file: str, port: u16) needs { durable_host.Live } fails { durable.Infrastructure } {
    provide { durable_sqlite.File(file, .{}), durable.Client, durable_server.Runtime, durable_http.Trigger.Admit, Everybody } {
        durable_server.serve(.{ base_path: "/durable" }, http.ServerConfig { port })?
    }
}
```

`main` provides `durable_host.Live` around both, and `std.sys.SystemEnv` to read its arguments. The bundle `durable_host.Live` has the threads, files, network and clock of the computer, prints log events on stderr, and receives the signals that stop the program.

Build it, and start it with a file and a port:

```sh [Terminal]
blood build server.main -o /tmp/server
/tmp/server app.db serve 8080
```

## Several processes

You can start the program several times with the same file. You can also separate the parts. A program without a worker can start executions, and another one without routes can run them. See [Local SQLite](./local-sqlite.md#sharing-the-file-between-processes).

## Traps

A trap, such as an index outside a list, ends the whole program with everything that runs in it. The other deliveries in the program end too, and Durable runs them again later. In TypeScript, only the worker of that delivery ends.

A workflow that always traps can therefore end the program again after each restart. Set `max_expired_deliveries` in the options of `durable.work`, so that such an execution fails with `DeliveryLimitError`:

- Every delivery that a restart interrupts counts too, so don't choose a low limit.
- A finished step sets the count back to zero.

An operation that never returns keeps its thread for ever. Durable can't stop it, so set a timeout in the layer that makes the call.

## Stopping a program

`SIGTERM` and Ctrl-C stop the program in an orderly way:

1. The worker starts no new deliveries and stops pruning. The HTTP server accepts no new requests.
2. A call that is running continues, and Durable records its result. The worker goes on renewing the lease.
3. The delivery ends before its next call. The execution is due again at once, so another process can take it over without waiting for a lease.
4. `durable.work` and `durable_server.serve` return, and `main` ends.

If a call takes longer than `stop_ms`, which is 20 seconds by default, the worker releases its lease and ends the program with the exit status 1. Another process then makes the call again. Set `stop_ms` below the time that your system waits before it kills a program. A second signal ends the program at once.

In TypeScript, you call `dispatcher.stop()` in a signal handler of your own. It waits for the whole delivery, and not only for the call.

The worker also stops if its scope is cancelled, for example because another branch of `race` has ended. It then lets the running deliveries finish.

To stop for another reason, write a layer for `durable.Shutdown`. `durable.Shutdown.Never` is a layer for programs without signals.

### After a crash

A crash, a trap or `SIGKILL` leaves the leases behind. The following happens:

1. The leases of the program expire. This takes up to 30 seconds, or `lease_ms` if you set it.
2. Another process or the restarted program takes the executions over, after a delay of at least one second.
3. Each execution replays its recorded steps, and runs the interrupted step again.

An interrupted step may already have called an external system. Use an [external effect](../core/external-effects.md) if that call must not happen twice.

## Deploying a new version

A suspended execution continues with the code that is deployed when it wakes. Use [versions and patches](../core/replay-stability.md) for changes, and `durable.upgrade` to check them.

If old and new processes run at the same time, an execution can go to either of them.
