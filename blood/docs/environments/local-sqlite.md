# Local SQLite Coordination

The namespace `durable.sqlite` coordinates Notation Durable executions, step records, [stores]{term}, [effects]{term="external effect"}, and joins in a single local SQLite database file. Changes that belong together commit atomically inside a transaction, with no external database server to operate.

Use local SQLite when your [programs](./running-a-program.md) run on a single host. For workers on different machines, see [Cloudflare Coordination](./cloudflare-coordination.md).

## Setup

`durable.sqlite.File` opens the file. This function saves an order for any process that uses the same file:

```blood [start_order.blood]
/// Saves an order in the database, for any process that shares the file.
pub fn start_order(
    file: str,
    order: str,
) needs { std.sys.Fs, std.sys.Clock, std.sys.Random } fails { durable.TriggerError, durable.Infrastructure } {
    provide { durable.sqlite.File(file, .{}), durable.Client } {
        let _ = durable.Executions.trigger(ship.trigger(order).with_id(order))?
    }
}
```

| Layer | What it does |
| :--- | :--- |
| `durable.sqlite.File(path, .{})` | Opens the file, and creates it and its folder if they do not exist |
| `durable.sqlite.Memory` | Keeps the database in memory, for [tests](../core/testing.md) |
| `durable.Client` | Starts and reads executions, and reads and changes stores |
| `durable.Worker` | Runs workflows. See [Running a Program](./running-a-program.md) |

`durable.sqlite.File` sets WAL mode and a busy timeout of 5 seconds. It uses `synchronous = FULL` and waits for the filesystem to confirm each commit. If the file cannot be opened, it raises `durable.Infrastructure` with a message.

### One connection for the program

A `durable.sqlite.File` layer has one connection. Provide it once, around everything in the program that uses the database, as in the [Quickstart](../core/quickstart.md). The threads then take turns.

Threads with a `File` layer each would wait for each other's locks on the file, which is slower.

### Group commit

When several tasks are ready to write, the connection can save up to 64 immediate transactions in the same commit. Each task finishes its statements before the next starts. All successful writers wait for SQLite to commit. The connection does not wait for a group to form, so a sequence of steps in a single workflow still pays for each commit.

Group commit works across tasks sharing this layer. Separate processes and connections commit independently. See [`durable.sqlite`](../reference/sqlite.md#transactions-and-group-commit) for rollback behavior.

## WAL mode and backups

In WAL mode, SQLite maintains two companion files alongside the main database file: `durable.sqlite-wal` and `durable.sqlite-shm`.

- **Local filesystem required** – Keep all three files on a local disk. Never place a WAL database on NFS or network-attached storage that lacks POSIX shared memory and file locking.
- **Consistent backups** – Copy all three files atomically or use SQLite's online backup API when taking snapshots or moving the database.

## Sharing one SQLite file across processes

Multiple processes on the same machine can share a single SQLite file. Each process runs its own worker, and any process sharing the file can claim and deliver any due [execution]{term} – including executions admitted by another process.

Some of these processes can run TypeScript, because both languages use the same tables. A workflow then needs to have the same ID and the same steps in both languages, or its executions need a [filter](#sharing-one-sqlite-file-across-processes-scoping-work-with-filter). See [Moving from TypeScript](../core/moving-from-typescript.md).

Concurrent writes across processes wait up to 5 seconds for the SQLite write lock before they fail. The option `.{ busy_ms: 10_000 }` of `durable.sqlite.File` changes this limit. While a write waits, the other reads and writes of its program wait too, because they share the connection.

### Scoping work with `filter`

To restrict a worker to specific executions in a shared SQLite file, use the option `filter`:

```blood [scoped.blood]
/// The options of a dispatcher that runs only these orders.
pub fn only(orders: Vec<str>) -> durable.DispatcherOptions {
    durable.DispatcherOptions {
        concurrency: 4,
        filter: durable.ClaimFilter { execution_ids: .Some(orders.clone()) },
    }
}
```

The filter leaves unrelated executions unclaimed without accumulating redelivery backoff. `workflow_ids` filters by workflow. A filter with an empty list traps when the worker starts.

## Cross-process schema upgrades

`durable.sqlite` adds missing columns when it opens a database file that an earlier version has created. When multiple processes share one SQLite file, upgrade all of them together before using features that add new metadata, such as [retention](../core/retention.md).
