# Local SQLite Coordination

`packages/sqlite` keeps executions, step records, [stores]{term}, [effects]{term="external effect"} and joins in one SQLite file. Durable makes changes that belong together in one transaction, and you don't need a database server.

Several processes on the same computer can use the file. Durable for Blood has no way to share it between computers yet. TypeScript has [Cloudflare coordination](./cloudflare-coordination.md) for this.

## Setup

`durable_sqlite.File` opens the file, and `durable.Stored` stores executions in it. This function saves an order for any process that uses the same file:

```blood [start_order.blood]
/// Saves an order in the database, for any process that shares the file.
pub fn start_order(
    file: str,
    order: str,
) needs { std.sys.Fs, std.sys.Clock, std.sys.Random } fails { durable.TriggerError, durable.Infrastructure } {
    try {
        provide { durable_sqlite.File(file, .{}), durable.Clock.System, durable.Stored } {
            let _ = durable.Executions.trigger(durable.Trigger {
                workflow_id: "ship",
                execution_id: .Some(order.clone()),
                params: ship.params(order),
            })?
        }
    } catch {
        durable.TriggerError { code, message } => fail durable.TriggerError { code, message },
        durable.Infrastructure { message } => fail durable.Infrastructure { message },
        e => fail durable.storage_failed(e),
    }
}
```

| Layer | What it does |
| :--- | :--- |
| `durable_sqlite.File(file, .{})` | Opens the file, and creates it if it doesn't exist. The folder has to exist |
| `durable.Clock.System` | The clock of the computer |
| `durable.Stored` | Executions, leases and step records |
| `durable.Stores.Stored` | Stores, for code outside a workflow |
| `durable.StoreSteps.Stored` | Stores, for workflows |
| `durable.Effects.Stored` | [External effects](../core/external-effects.md) |

Provide the last three layers only if your program uses them.

The `catch` is needed because opening the file raises `sql.Error`, while Durable's own operations raise `durable.Infrastructure`. `durable.storage_failed(e)` turns the first one into the second one.

## Connections

A `File` layer has one connection. A task that writes makes the other tasks with the same layer wait. The tasks of a dispatcher therefore each provide their own `File`, as in the [Quickstart](../core/quickstart.md).

If another process is writing, an operation waits for up to five seconds, and then fails. `.{ busy_ms: 10_000 }` sets another limit.

`durable_sqlite` uses WAL mode with `synchronous = FULL`, so a commit isn't lost when the power fails. The layer `sql.sqlite` in Blood's own package doesn't give this guarantee, so don't use it for Durable.

## WAL mode and backups

SQLite keeps two more files next to the database, `durable.sqlite-wal` and `durable.sqlite-shm`.

- **Use a local disk.** A database in WAL mode doesn't work on NFS or other network storage.
- **Copy all three files together**, or use the backup function of SQLite.

## Sharing the file between processes

Every process runs its own `Dispatcher`. Any of them can run any execution in the file, also one that another process has started. The [example worker](../../examples/worker/main.blood) can run in several processes at the same time.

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
