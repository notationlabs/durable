<!-- code: ../packages/durable/db -->

# Custom Runtimes

A [runtime]{term} persists workflow executions, step records, stores, external effects, and [waiters]{term} across processes. In Blood, a runtime is a set of layers, and a program chooses them in `provide`.

Use `durable.sqlite.File` for processes that share a file on the same machine, and `durable.sqlite.Memory` for tests. For a native process backed by a Cloudflare Durable Object, provide [`durable_remote.Client` and `durable_remote.Steps`](../reference/remote.md). The table below shows the local SQLite layers.

## The services of a runtime

| Service | Responsibility | Layer |
| :--- | :--- | :--- |
| [`durable.Executions`](./execution-client.md) | Admission, reads, lists and cancellation requests | `durable.Stored` |
| [`durable.Leases`](./execution-client.md) | Claims, renewals, releases and outcomes under [leases]{term} | `durable.Stored` |
| [`durable.Heap`](./heap-client.md) | Step records, written under a lease | `durable.Stored` |
| `durable.Pruning` | [Retention](../core/retention.md) | `durable.Stored` |
| [`durable.Children`](./join-client.md) | Starts of children, and joins | `durable.Children.Stored` |
| [`durable.StoreSteps`](./store-client.md) | Stores in a workflow | `durable.StoreSteps.Stored` |
| [`durable.Stores`](./store-client.md) | Stores outside a workflow | `durable.Stores.Stored` |
| [`durable.EffectSteps`](./effect-client.md) | External effects in a workflow | `durable.EffectSteps.Stored` |
| [`durable.Effects`](./effect-client.md) | The records of external effects, outside a workflow | `durable.Effects.Stored` |
| `durable.Clock` | The time in milliseconds | `durable.Clock.System` |

The bundles `durable.Worker` and `durable.Client` contain these layers. The doc comments of each service describe its operations, and `blood show --docs durable.Leases` prints them.

## Opening SQLite in another way

All layers with the name `Stored` use the service `durable.db.Connection`, a connection to a SQLite database. To keep the data in SQLite but open it in another way, write a layer for this service:

```blood [db.blood]
pub shareable service Connection {
    fn run(tx: sql.TxScope, kind: sql.BatchKind, s: str, params: [sql.Val]) -> sql.BatchOut fails { sql.Error }
    fn exec_script(s: str) fails { sql.Error }
    fn begin(mode: sql.TxMode) -> u64 fails { sql.Error }
    fn commit(tx_id: u64) fails { sql.Error }
    fn rollback(tx_id: u64) fails { sql.Error }
}
```

`durable.sqlite.File` is such a layer. A new one has to give these guarantees:

- **One transaction uses the connection at a time.** A [group commit](../reference/sqlite.md#transactions-and-group-commit) can pass the connection to another writer before acknowledging the first. Ordinary reads outside the group must wait for the outcome.
- **A write transaction takes the lock at the start.** Two processes cannot both read the same lease and claim it.
- **A commit survives a crash.** Durable acts on a commit as soon as `commit` returns successfully. If a shared commit fails, every writer awaiting that commit must receive the error.

## Using another database

Durable for Blood does not support Postgres or another database yet. The `Stored` layers contain SQL for SQLite.

To support another database, implement each service in the table. The rules of an execution are in functions that perform no I/O, such as `ExecutionState.acknowledge` in `blood/packages/durable/execution.blood`. Your layer reads the state in a transaction, calls the function, and saves the new state.

## Atomic companion writes

Several operations require a companion write. If the primary write commits and a crash drops the companion write, waiting executions can stall permanently. Execute both writes inside the same transaction:

| Triggering write | Required companion write |
| :--- | :--- |
| Store mutation | Request a wake on each execution watching a changed path |
| Effect settles or fails | Request a wake on every waiting execution |
| Execution reaches terminal status | Request a wake on every joining execution |
| A step is recorded as finished | Delete the store, effect, and join waiters of the step |
| Execution is cancelled | Propagate to [non-detached children]{term="detached child"}. Force-cancel also deletes waiters and wakes joiners |

Registering a waiter has the same rule. Read the store, the effect or the target execution in the transaction that saves the waiter, so that a change cannot come between them.

## Verifying a runtime

Run the [conformance suites](./conformance.md) against fresh storage and against storage reopened after a simulated restart.
