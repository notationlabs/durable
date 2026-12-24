<!-- code: ../packages/db -->

# Custom Runtimes

A runtime keeps workflow executions, step records, stores and effects. In TypeScript, it is a class with five clients. In Blood, it is a set of layers, and a program chooses each of them in `provide`.

Durable for Blood has one runtime, which keeps everything in SQLite. In a file, several processes can use it. In memory, it is for tests.

## The services

These services are what the rest of Durable needs from a runtime:

| Service | TypeScript | Responsibility | Layer |
| :--- | :--- | :--- | :--- |
| `durable.Executions` | `executions` | Triggers, reads, lists and cancellations | `durable.Stored` |
| `durable.Leases` | `executions` | Claims, renewals, releases and outcomes | `durable.Stored` |
| `durable.Heap` | `heap` | Step records, written under a lease | `durable.Stored` |
| `durable.Children` | `joins` | Starts of children, and joins | `durable.Stored` |
| `durable.StoreSteps` | `stores` | Stores in a workflow | `durable.StoreSteps.Stored` |
| `durable.Stores` | `stores` | Stores outside a workflow | `durable.Stores.Stored` |
| `durable.Effects` | `effects` | The records of external effects | `durable.Effects.Stored` |
| `durable.Clock` | `clock` | The time in milliseconds | `durable.Clock.System` |

All of the layers in the last column, apart from the clock, use one more service. It is `durable_db.Connection`, a connection to a SQLite database.

## Another way to open SQLite

To keep the data in SQLite but open it in another way, write a layer for `durable_db.Connection`. It has five operations:

```blood [db.blood]
pub shareable service Connection {
    fn run(tx: sql.TxScope, kind: sql.BatchKind, s: str, params: [sql.Val]) -> sql.BatchOut fails { sql.Error }
    fn exec_script(s: str) fails { sql.Error }
    fn begin(mode: sql.TxMode) -> u64 fails { sql.Error }
    fn commit(tx_id: u64) fails { sql.Error }
    fn rollback(tx_id: u64) fails { sql.Error }
}

/// The database of a `Connection`. It opens nothing, so it can be provided for each
/// call.
pub layer Over: sql.Db needs { Connection } {
    fn dialect() -> sql.Dialect { .Sqlite }
    fn run(tx: sql.TxScope, kind: sql.BatchKind, s: str, params: [sql.Val], _stmt_id: u64) -> sql.BatchOut fails { sql.Error } { Connection.run(tx, kind, s, params)? }
    fn exec_script(s: str) fails { sql.Error } { Connection.exec_script(s)? }
    fn begin(mode: sql.TxMode) -> u64 fails { sql.Error } { Connection.begin(mode)? }
    fn commit(tx_id: u64) fails { sql.Error } { Connection.commit(tx_id)? }
    fn rollback(tx_id: u64) fails { sql.Error } { Connection.rollback(tx_id)? }
}
```

`durable_sqlite.File` is such a layer. A new one has to give these guarantees:

- **A transaction has the connection to itself.** Other threads wait until it ends.
- **`begin` in the mode for writing takes the write lock at once.** Two processes then can't both read a lease and take it.
- **A commit is still there after a crash.** Durable acts on a commit as soon as it returns.

## Another database

Durable doesn't support Postgres or another database. The layers write SQL for SQLite, and `durable_db.Over` always uses the dialect of SQLite.

To support another database, you have to implement each service in the table. The rules of an execution are in functions that use no database, as in TypeScript. For example, `ExecutionState.acknowledge` in [`execution.blood`](../../packages/durable/execution.blood) checks the lease and changes the state. Your layer reads the state in a transaction, calls the function, and saves the state.

## Changes that belong together

These changes have to be in the same transaction. Otherwise a crash between them can leave an execution that waits for ever:

| Change | Also in the transaction |
| :--- | :--- |
| A store changes | The executions that wait for it wake |
| An effect gets a result | The executions that wait for it wake |
| An execution ends | The executions that join it wake |
| A step is finished | Its waits are removed |
| An execution is cancelled | Its children are cancelled, unless they are detached |

Waiting has the same rule. A layer looks at the store and saves the wait in one transaction, so a change can't come between them.

## What is different from TypeScript

- There are no optional members for slow connections, such as `wakes` and `readStepRecords`. The dispatcher always polls.
- There are no separate pages for the clients of a runtime. The doc comments of each service describe its operations. `blood show --docs durable.Leases` prints them.

[Conformance](./conformance.md) describes the tests for a runtime.
