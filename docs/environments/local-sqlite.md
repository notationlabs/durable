# Local SQLite Coordination

`SqliteRuntime` coordinates Notation Durable executions, step records, [stores]{term}, [effects]{term="external effect"}, and joins in a single local SQLite database file. Multi-record guarantees commit atomically inside synchronous transactions, with no external database server to operate.

Use local SQLite when your [Bun/Node](./bun-and-node.md) server processes run on a single host. To share coordination across multiple machines, laptops, or CI runners, use [Cloudflare coordination](./cloudflare-coordination.md) instead.

## Setup

Import `SqliteRuntime` and `createSqliteDb` from the entrypoint matching your JavaScript runtime:

::code-group

```ts [src/durable/runtime.ts (Bun)]
import { SqliteRuntime, createSqliteDb } from "@notation/durable/sqlite/bun";

const db = createSqliteDb({
  path: "./.db/durable.sqlite",
});

export const runtime = new SqliteRuntime(db);
```

```ts [src/durable/runtime.ts (Node)]
import { SqliteRuntime, createSqliteDb } from "@notation/durable/sqlite/node";

const db = createSqliteDb({
  path: "./.db/durable.sqlite",
});

export const runtime = new SqliteRuntime(db);
```

::

`createSqliteDb` creates missing parent directories automatically, opens the database file (`./.db/durable.sqlite` by default), sets WAL mode (`wal: true`), and sets a 5-second busy timeout.

## WAL mode and backups

In WAL mode, SQLite maintains two companion files alongside the main database file: `durable.sqlite-wal` and `durable.sqlite-shm`.

- **Local filesystem required** – Keep all three files on a local disk. Never place a WAL database on NFS or network-attached storage that lacks POSIX shared memory and file locking.
- **Consistent backups** – Copy all three files atomically or use SQLite's online backup API when taking snapshots or moving the database.

## Sharing one SQLite file across processes

Multiple server processes on the same machine can share a single SQLite file. Each process runs its own `ExecutionDispatcher` (claiming up to 10 concurrent [deliveries]{term="delivery"} by default), and any process sharing the file can claim and deliver any due [execution]{term} – including executions admitted by another process.

Concurrent writes across processes wait up to 5 seconds for the SQLite write lock before failing with `database is locked`, including when multiple processes open a new database simultaneously and activate WAL mode.

### Scoping work with `filter`

To restrict a dedicated process or dispatcher to specific executions in a shared SQLite file, pass `filter: { executionIds }` to `ExecutionDispatcher`:

```ts [src/scoped-dispatcher.ts]
import pino from "pino";
import { ExecutionDispatcher } from "@notation/durable";
import { createWorkflowInvoker } from "@notation/durable/worker";
import { runtime } from "./durable/runtime";

const logger = pino({ level: "warn" });

const invoker = createWorkflowInvoker({
  workerPath: new URL("./durable/worker.ts", import.meta.url).href,
  logger,
});

const dispatcher = new ExecutionDispatcher(runtime, {
  invoker,
  logger,
  filter: { executionIds: ["order-42", "order-43"] },
});
```

`filter.executionIds` leaves unrelated executions unclaimed without accumulating redelivery backoff. Passing an empty `executionIds` array throws `RangeError`.

## Cross-process schema upgrades

`SqliteRuntime` automatically adds missing columns when opening an existing database file under the write lock. When multiple processes share one SQLite file, upgrade all of them together before adopting features that add new metadata:

| Feature | Upgrade requirement |
| :--- | :--- |
| Cancellation | Upgrade every server and worker sharing the file before calling `sdk.cancel()` |
| Delivery limits | Upgrade every process before setting `maxExpiredDeliveries` so progress resets the count |
| Joins and calls | Upgrade every process before admitting workflows that call `step.join` or `step.call` |
