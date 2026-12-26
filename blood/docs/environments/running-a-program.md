<!-- code: ../examples/server -->

# Running a Program

A program with Durable for Blood is one native executable. It runs your workflows on several threads, and can serve HTTP routes at the same time.

Pair it with [Local SQLite](./local-sqlite.md) on a single machine.

## The worker

`durable.work` starts the threads of the worker. The threads claim executions that are due, and run a [delivery]{term} for each of them. Each thread calls a function of yours, which provides its layers and calls `worker.run()`:

```blood [main.blood]
/// Runs workflows on one thread.
priv fn work(worker: durable.Dispatcher) needs { durable_db.Connection, durable_host.Serving } fails { durable.Infrastructure } {
    provide { durable.Worker, Email.Printed, approval.expense.Route } {
        worker.run()?
    }
}
```

- `durable.Worker` is a bundle with everything that Durable needs to run workflows.
- `Email.Printed` is this app's implementation of a service that the workflow uses.
- `approval.expense.Route` adds the workflow. A program with more workflows has a `Route` for each of them.

The worker checks these layers when it starts. If two workflows have the same ID, or the database cannot be opened, `durable.work` raises `durable.Infrastructure`.

These are the options of `durable.work` that you use most:

| Option | Default | Description |
| :--- | :--- | :--- |
| `concurrency` | 10 | How many deliveries run at the same time |
| `lease_ms` | 30,000 | How long a [lease]{term} lasts without a renewal |
| `max_expired_deliveries` | No limit | How many deliveries in a row can end in a [crash](#traps) before the execution fails |
| `stop_ms` | 20,000 | How long a step can go on after the program [has to stop](#graceful-shutdown) |
| `filter` | All executions | Which executions to run. See [Local SQLite](./local-sqlite.md#sharing-one-sqlite-file-across-processes-scoping-work-with-filter) |
| `retain` | None | How long to keep executions. See [Execution Retention](../core/retention.md) |

The worker has one more thread than `concurrency`, which renews the leases. With `retain`, it has another one, which prunes.

## A server

This program serves the [HTTP routes](../core/http-server.md) and runs the workflows. `all` runs both, and returns when both have ended:

```blood [main.blood]
provide { durable_host.Signals, durable_sqlite.File(args[0], .{}) } {
    let _ = all {
        listen(port)?,
        durable.work(options) { worker => try work(worker) }?,
    }
}
```

The worker and the server share the database connection. `listen` provides the routes:

```blood [main.blood]
/// Serves the routes until the program has to stop.
priv fn listen(port: u16) needs { durable_db.Connection, durable_host.Serving } fails { durable.Infrastructure } {
    provide { durable.Client, durable_http.Trigger.Admit, Everybody } {
        durable_http.serve(.{ base_path: "/durable" }, http.ServerConfig { port })?
    }
}
```

The package `durable_host` connects a program to the computer:

| Layer | What it does |
| :--- | :--- |
| `durable_host.Live` | A bundle with the threads, files, network and clock of the computer. It prints log events on stderr |
| `durable_host.Signals` | Lets `SIGTERM` and Ctrl-C [stop](#graceful-shutdown) the worker and the server |
| `durable_host.Serving` | A bundle with both |

A program with a worker or a server provides `durable_host.Serving` in `main`, as the [Quickstart](../core/quickstart.md) does. The example server has a command that only changes a store and ends by itself. It therefore provides `Live` in `main`, and `Signals` only where it serves.

Build the example from the folder `blood` of the repository, and start it with a file and a port:

```sh [Terminal]
blood build server.main -o /tmp/server
/tmp/server app.db serve 8080
```

## Several processes

You can start the program several times with the same file. You can also separate the parts. A program without a worker can start executions, and another one without routes can run them. See [Local SQLite](./local-sqlite.md#sharing-one-sqlite-file-across-processes).

## Traps

By default the worker runs deliveries on threads. A trap, such as an index outside a list, ends the program. Another worker can recover all interrupted executions after their leases expire.

For isolation, provide [`durable_host.Processes`](../reference/worker.md#separate-worker-processes) as the parent router. A child process runs each delivery. A trap then ends only that delivery. The program in `blood/examples/isolated` demonstrates both sides of the protocol.

A workflow that always traps can therefore end the program again after each restart. Set `max_expired_deliveries`, so that such an execution fails with `DeliveryLimitError`:

- Every delivery that a restart interrupts counts too, so do not choose a low limit.
- A finished step sets the count back to zero.

Set a timeout in the layer making an external call. A thread stays busy until that call returns. For an isolated worker you can also set `ProcessOptions.timeout_ms` to end a child that runs too long.

## Graceful shutdown

`SIGTERM` and Ctrl-C stop the program in this order:

1. The worker claims no new executions. The HTTP server accepts no new requests, and answers open requests to `/wait` with `timed-out`.
2. A step that is running finishes, and Durable records its result.
3. The delivery ends before its next step. The execution is due again at once, so another process can take it over without waiting for a lease.
4. `durable.work` and `durable_http.serve` return, and `main` ends.

If a step takes longer than `stop_ms`, the worker releases its lease and ends the program with the exit status 1. Another process then runs the step again. Set `stop_ms` below the time that your system waits before it kills a program. A second signal ends the program at once.

A worker without a layer for `durable.Shutdown`, such as `durable_host.Signals`, does not compile:

::dont[The worker cannot be told to stop]

```blood [refused/no_signals.blood]
fn work(worker: durable.Dispatcher) needs { durable_db.Connection, durable_host.Live } fails { durable.Infrastructure } {
    provide { durable.Worker } {
        worker.run()?
    }
}
```

```text [refused/no_signals.txt]
layer `durable.Step.HandsOver` needs `durable.Shutdown`, which nothing provides here
```

::

Do not provide `durable_host.Signals` in a program that calls neither `durable.work` nor `durable_http.serve`. The program would then ignore the first `SIGTERM`.

### After a crash

If a program crashes or is killed before it has stopped:

1. Its leases are no longer renewed, and expire. This takes up to 30 seconds, or `lease_ms` if you set it.
2. Another process, or the restarted program, claims the executions after a delay of at least one second.
3. Each execution replays its recorded steps, and runs the interrupted step again.

Because an interrupted step may have already called an external API before the crash, use an [external effect](../core/external-effects.md) if that call must not happen twice.

## Rolling upgrades

A suspended execution continues with the code that is deployed when it wakes. Use [versions and patches](../core/replay-stability.md) for changes, and `durable.upgrade` to [check them](../core/replay-stability.md#checking-a-deploy).

If old and new processes run at the same time, an execution can go to either of them.
