# Local SQLite Coordination

`packages/sqlite` keeps executions, step records, [stores]{term}, [effects]{term="external effect"} and joins in one SQLite file. Durable makes changes that belong together in one transaction, and you don't need a database server.

Several processes on the same computer can use the file. Durable for Blood has no way to share it between computers yet. TypeScript has [Cloudflare coordination](./cloudflare-coordination.md) for this.

## Setup

`durable_sqlite.File` opens the file, and the bundle `durable.Client` starts and reads executions in it. This function saves an order for any process that uses the same file:

```blood [start_order.blood]
/// Saves an order in the database, for any process that shares the file.
pub fn start_order(
    file: str,
    order: str,
) needs { std.sys.Fs, std.sys.Clock, std.sys.Random } fails { durable.TriggerError, durable.Infrastructure } {
    provide { durable_sqlite.File(file, .{}), durable.Client } {
        let _ = durable.Executions.trigger(ship.trigger(order).with_id(order))?
    }
}
```

| Layer | What it does |
| :--- | :--- |
| `durable_sqlite.File(file, .{})` | Opens the file, and creates it and its folder if they don't exist |
| `durable.Client` | Executions, and stores for code outside a workflow |
| `durable.Worker` | Everything that a [worker](./running-a-program.md) needs from Durable |

The last two are bundles. You can also list the layers in them yourself, such as `durable.Clock.System`, `durable.Stored` and `durable.Stores.Stored`.

If the file can't be opened, `File` raises `durable.Infrastructure`, like the operations of Durable. The message says why, for example that the file isn't a database.

## Connections

A `File` layer has one connection. Provide it once, around everything in the program that uses the database, as in the [Quickstart](../core/quickstart.md). The threads of a worker then take turns.

A `File` for each thread also works, but it is slower. The connections then wait for each other's locks on the file. In our measurement with four workers on a Mac, a shared connection ran about 970 executions per second, and separate connections about 590.

SQLite lets one process write at a time. If another process is writing, a write waits for up to five seconds, and then fails. `.{ busy_ms: 10_000 }` sets another limit.

The write that waits keeps the connection of its program. Reads don't need the lock of the other process, but they need this connection, so they wait too. In a program with an HTTP server, all requests wait. The transactions of Durable are short, so this only matters if something else keeps the file locked, such as a long transaction in the `sqlite3` shell.

`durable_sqlite` uses WAL mode with `synchronous = FULL`, so a commit isn't lost when the power fails. The layer `sql.sqlite` in Blood's own package doesn't give this guarantee, so don't use it for Durable.

## WAL mode and backups

SQLite keeps two more files next to the database, `durable.sqlite-wal` and `durable.sqlite-shm`.

- **Use a local disk.** A database in WAL mode doesn't work on NFS or other network storage.
- **Copy all three files together**, or use the backup function of SQLite.

## Sharing the file between processes

Every process runs its own worker. Any of them can run any execution in the file, also one that another process has started. The [example worker](../../examples/worker/main.blood) can run in several processes at the same time.

A Blood process and a TypeScript process can't share a file, because their tables are different.

### Choosing executions with a filter

A dispatcher with a filter runs only some of the executions:

```blood [scoped.blood]
/// The options of a dispatcher that runs only these orders.
pub fn only(orders: Vec<str>) -> durable.DispatcherOptions {
    durable.DispatcherOptions {
        concurrency: 4,
        filter: durable.ClaimFilter { execution_ids: .Some(orders.clone()) },
    }
}
```

`ClaimFilter` can also have `workflow_ids`, which TypeScript doesn't have. A filter with an empty list traps when you create the dispatcher.
