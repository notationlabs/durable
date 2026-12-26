# durable_sqlite

`durable_sqlite` supplies the `durable_db.Connection` service for the [local SQLite runtime](../environments/local-sqlite.md).

| Layer | Use |
| :--- | :--- |
| `durable_sqlite.File(path, options)` | Opens a file or creates it and its parent directory. Needs `std.sys.Fs` and `std.sys.Clock`. |
| `durable_sqlite.Memory` | Creates a private in-memory database. Tasks that use the same layer share the database. Closing the layer discards it. |

The file layer raises `durable.Infrastructure` if opening or preparing the database fails. Provide `durable.Client` for admission and observation, or `durable.Worker` and routes for a worker. For tests, `durable.TestWorker` includes a manual clock.

## Options

`durable_sqlite.Options.busy_ms` defaults to `5_000`. It limits how long an operation waits for the connection or a lock. It does not bound the total duration of a delivery. Storage code can receive `sql.Error.Busy`. Durable surfaces storage failures as `durable.Infrastructure`.

## Transactions and group commit

Open a file layer outside the worker loop. Each transaction uses that connection exclusively. When several writers are ready, the layer can save their changes in the same SQLite commit. All successful writers wait for that commit. A lone writer commits immediately.

| Transaction | Behavior |
| :--- | :--- |
| Immediate | Takes the write lock before reading. Can share a commit with other queued immediate writers. |
| Deferred, read-only or exclusive | Runs outside a group. |
| Rollback in a group | Undoes the current writer's changes before committing earlier writers. An error undoing the changes fails the group. |

Use the database with WAL and `synchronous = FULL`. The file layer configures both. Use SQLite's backup API for a live backup. Closing just one program does not stop other processes using the file.

## Storage interface

A custom connection implements `run`, `exec_script`, `begin`, `commit` and `rollback`. Use the transaction ID returned by `begin` for all operations in that transaction. A stale ID fails. A reader must never observe another task's uncommitted changes. For the complete contract see [Custom Runtimes](../authoring/runtimes.md).
