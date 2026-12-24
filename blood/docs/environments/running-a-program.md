<!-- code: ../examples/server -->

# Running a Program

A program with Durable for Blood is one native executable. It has no worker processes. This page is the equivalent of [Bun/Node Execution](../../../docs/environments/bun-and-node.md).

## Tasks instead of processes

A `Dispatcher` runs workflow code in tasks of the same process:

| | TypeScript | Blood |
| :--- | :--- | :--- |
| A [delivery]{term} runs in | A new worker process | A task of the dispatcher |
| Deliveries at the same time | `concurrency`, `10` by default | `concurrency`, `10` by default |
| A workflow that crashes | Ends its worker | Ends the whole program |
| Memory and caches | Are lost after each delivery | Stay in the layers of the task |

`dispatcher.tasks()` says how many tasks you have to start. It is one more than `concurrency`, because one task renews the [leases]{term="lease"}. Each task calls `dispatcher.run(task)` in its own layers:

```blood [main.blood]
/// Runs one task of the dispatcher, with a database connection of its own.
priv fn work(
    file: str,
    dispatcher: durable.Dispatcher,
    task: u64,
) needs { std.tasks.Tasks, std.sys.Fs, std.sys.Clock, std.sys.Random, std.sys.Stdio, std.Log } fails { durable.Infrastructure } {
    try {
        provide {
            durable_sqlite.File(file, .{}),
            durable.Clock.System,
            durable.Stored,
            durable.StoreSteps.Stored,
            durable.Step.Live,
            Email.Printed,
            approval.Email.Recorded,
            Workflows,
        } {
            dispatcher.run(task)
        }
    } catch {
        durable.Infrastructure { message } => fail durable.Infrastructure { message },
        e => fail durable.storage_failed(e),
    }
}

/// Runs the workflows until it is cancelled, so it only returns the message of an
/// error.
priv fn work_all(
    file: str,
    dispatcher: durable.Dispatcher,
) -> str needs { std.tasks.Tasks, std.sys.Fs, std.sys.Clock, std.sys.Random, std.sys.Stdio, std.Log } {
    let ended = std.tasks.all_n(dispatcher.tasks(), dispatcher.tasks()) { task => try work(file, dispatcher, task) }
    match move ended {
        .Ok(_) => "the dispatcher stopped",
        .Err(e) => e.message.clone(),
    }
}
```

## A server

This program serves the [HTTP routes](../core/http-server.md) and runs the workflows. `race` runs both, and ends when one of them ends:

```blood [main.blood]
let dispatcher = durable.Dispatcher.new(.{
    concurrency: 2,
    lease_ms: 2_000,
    retain: .Some(.{ default: .{ completed: .Some(7 * DAY), failed: .Some(30 * DAY), cancelled: .Some(7 * DAY) } }),
})
let said = race { listen(args[0], port.to_u16()), work_all(args[0], dispatcher) }
durable.Dispatcher.close(move dispatcher)
std.sys.Stdio.eprintln(said)
1
```

`listen` provides the database and the routes:

```blood [main.blood]
/// Serves the routes until the server stops, and says why it did.
priv fn listen(
    file: str,
    port: u16,
) -> str needs { std.sys.Fs, std.sys.Clock, std.sys.Random, std.sys.Net, std.sys.Poll, std.sys.Stdio, std.Log } {
    try {
        provide {
            durable_sqlite.File(file, .{}),
            durable.Clock.System,
            durable.Stored,
            durable_server.Runtime,
            durable_http.Trigger.Admit,
            Everybody,
        } {
            let served = try {
                durable_http.serve(.{ base_path: "/durable" }, http.ServerConfig { port }) { handle =>
                    std.sys.Stdio.eprintln("listening on port ${handle.port()}")
                }?
                ""
            } catch {
                durable_http.BadRouteOptions { message } => message.clone(),
                std.sys.IoError { path, .. } => "I/O error: $path",
                http.RouteConflict.Duplicate { .. }
                    | http.RouteConflict.AmbiguousParam { .. }
                    | http.RouteConflict.AmbiguousAffix { .. }
                    | http.RouteConflict.DuplicateRouteId { .. }
                    | http.RouteConflict.InvalidPattern { .. }
                    | http.RouteConflict.BacktrackLimitExceeded { .. } => "the routes don't fit together",
            }
            if !served.is_empty() {
                return served
            }
        }
        "the server stopped"
    } catch {
        durable.Infrastructure { message } => message.clone(),
        e => durable.storage_failed(e).message.clone(),
    }
}
```

Build it, and start it with a file and a port:

```sh [Terminal]
blood build server.main -o /tmp/server
/tmp/server app.db serve 8080
```

## Several processes

You can start the program several times with the same file. You can also separate the parts. A program without a dispatcher can start executions, and another one without routes can run them. See [Local SQLite](./local-sqlite.md#sharing-the-file-between-processes).

## Traps

A trap, such as an index outside a list, ends the whole program with everything that runs in it. The other deliveries in the program end too, and Durable runs them again later. In TypeScript, only the worker of that delivery ends.

A workflow that always traps can therefore end the program again after each restart. Set `max_expired_deliveries` on the dispatcher, so that such an execution fails with `DeliveryLimitError`:

- Every delivery that a restart interrupts counts too, so don't choose a low limit.
- A finished step sets the count back to zero.

An operation that never returns keeps its task for ever. Durable can't stop it, so set a timeout in the layer that makes the call.

## Stopping a program

If the scope of the dispatcher is cancelled, for example because another branch of `race` has ended, the dispatcher starts no new deliveries. It waits for those that are running.

The examples don't handle signals. `SIGTERM` therefore ends the program at once, in the same way as a crash. TypeScript servers call `dispatcher.stop()` instead.

After a crash, the following happens:

1. The leases of the program expire. This takes up to 30 seconds, or `lease_ms` if you set it.
2. Another process or the restarted program takes the executions over, after a delay of at least one second.
3. Each execution replays its recorded steps, and runs the interrupted step again.

An interrupted step may already have called an external system. Use an [external effect](../core/external-effects.md) if that call must not happen twice.

## Deploying a new version

A suspended execution continues with the code that is deployed when it wakes. Use [versions and patches](../core/replay-stability.md) for changes, and `durable.upgrade` to check them.

If old and new processes run at the same time, an execution can go to either of them.
