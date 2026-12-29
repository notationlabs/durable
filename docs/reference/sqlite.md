# @notation/durable/sqlite

`@notation/durable/sqlite` stores execution records, step records, [stores]{term}, effects, and [waiters]{term} in a single SQLite database file so multi-record guarantees commit atomically in synchronous `IMMEDIATE` transactions.

| Entry point | Exports |
| :--- | :--- |
| `@notation/durable/sqlite/bun` | All `/sqlite` exports plus `createSqliteDb` and `BunSqliteDriver` |
| `@notation/durable/sqlite/node` | All `/sqlite` exports plus `createSqliteDb` and `NodeSqliteDriver` |
| `@notation/durable/sqlite` | `SqliteRuntime`, SQLite client classes, and driver interfaces |

```ts [src/durable/runtime.ts]
import { SqliteRuntime, createSqliteDb } from "@notation/durable/sqlite/bun";

export const runtime = new SqliteRuntime(
  createSqliteDb({ path: "./.db/durable.sqlite" })
);
```

## createSqliteDb

`createSqliteDb` is exported by `@notation/durable/sqlite/bun` and `@notation/durable/sqlite/node`. It creates any missing parent directories, opens the SQLite file, sets `PRAGMA busy_timeout = 5000`, and activates WAL mode when configured:

```ts [@notation/durable/sqlite/bun]
export type SqliteDbOpts = {
  path?: string;
  wal?: boolean;
};

export function createSqliteDb(opts?: SqliteDbOpts): BunSqliteDriver;
```

```ts [@notation/durable/sqlite/node]
export function createSqliteDb(opts?: SqliteDbOpts): NodeSqliteDriver;
```

| Option | Description |
| :--- | :--- |
| `path` | Path to the SQLite database file |
| `wal` | Activates Write-Ahead Logging mode when true |

`path` defaults to `./.db/durable.sqlite` and `wal` defaults to true. When concurrent processes activate WAL mode on a new database simultaneously, `createSqliteDb` retries busy errors for up to 5 seconds.

Keep WAL databases on a local filesystem rather than network-attached storage, and include `-wal` and `-shm` companion files in consistent backups as described in [Local SQLite](../environments/local-sqlite.md).

## SqliteRuntime

`SqliteRuntime` extends [`Runtime`](./runtime.md#runtime) and initializes all required tables and indexes when constructed:

```ts [@notation/durable/sqlite]
export type SqliteRuntimeOptions = RuntimeOptions;

export class SqliteRuntime extends Runtime {
  readonly clock: () => number;
  readonly executions: SqliteExecutionClient;
  readonly effects: SqliteEffectClient;
  readonly heap: SqliteHeapClient;
  readonly joins: SqliteJoinClient;
  readonly stores: SqliteStoreClient;

  constructor(db: SqliteDriver, options?: SqliteRuntimeOptions);
}
```

| Property | Client class |
| :--- | :--- |
| `clock` | Clock function used by every client |
| `executions` | `SqliteExecutionClient` |
| `effects` | `SqliteEffectClient` |
| `heap` | `SqliteHeapClient` |
| `joins` | `SqliteJoinClient` |
| `stores` | `SqliteStoreClient` |

`options.clock` defaults to `() => Date.now()`, evaluated lazily on each call so fake timers installed after construction still apply. `options.requireStepKeys` parks an execution that reaches a keyless step with no record (see [Replay Stability](../core/replay-stability.md#step-keys-requirestepkeys)). `options.retain` prunes terminal executions after the configured periods (see [Execution Retention](../core/retention.md)). Always construct clients through `SqliteRuntime` rather than instantiating them separately so all clients share one `SqliteDriver`, one clock, and one `SqliteExecutionClient`.

## Client classes

`@notation/durable/sqlite` exports each SQLite client class and its option types:

```ts [@notation/durable/sqlite]
export type SqliteExecutionClientOptions = {
  clock?: () => number;
};

export class SqliteExecutionClient implements ExecutionClient {
  constructor(db: SqliteDriver, options?: SqliteExecutionClientOptions);
  // The earliest time claimDue could return an execution, or null.
  nextClaimAt(): number | null;
}

export class SqliteEffectClient implements EffectClient {
  constructor(params: {
    db: SqliteDriver;
    executions?: SqliteExecutionClient;
    clock?: () => number;
  });
}

export class SqliteHeapClient implements HeapClient {
  constructor(db: SqliteDriver, options?: { clock?: () => number });
  // The record readStep returns for every step of the execution that has one, by step key.
  readSteps(executionId: string): Map<string, HeapRecord>;
}

export class SqliteJoinClient implements JoinClient {
  constructor(db: SqliteDriver);
}

export class SqliteStoreClient extends CasStoreClient {
  constructor(params: { db: SqliteDriver; executions?: SqliteExecutionClient });
}
```

When `executions` is omitted on effect or store clients, the constructor creates an execution client automatically on the same driver.

## Listing and upgrades

- **Admission order and cursors** – `executions.list` orders executions newest first by SQLite `rowid`, assigned under the write lock regardless of process clock skew. Running `VACUUM` can renumber `rowid` values and invalidate active pagination cursors; restart pagination from the first page after a `VACUUM`.
- **Filtered queries** – Filtering `executions.list` by workflow ID or non-running status uses indexes, whereas filtering by running status scans newest first because running state derives from lease expiration.
- **Automatic schema migrations** – Opening an existing database adds any missing columns under the write lock, so concurrent processes apply each `ALTER TABLE` once.
- **Cross-process rollouts** – Upgrade every process sharing a SQLite file to a release supporting `step.join`, `step.call`, or `cancel()` before any workflow or caller uses those features; see [Local SQLite](../environments/local-sqlite.md).

## Custom drivers

`SqliteRuntime` accepts any synchronous implementation of `SqliteDriver`:

```ts [@notation/durable/sqlite]
export type SqliteParameterValue =
  | string
  | number
  | bigint
  | boolean
  | Uint8Array
  | null;

export type SqliteParameters = Record<`$${string}`, SqliteParameterValue>;

export type SqliteRunResult = {
  changes: number | bigint;
};

export interface SqliteStatement<Row> {
  get(parameters?: SqliteParameters): Row | undefined;
  all(parameters?: SqliteParameters): Row[];
  run(parameters?: SqliteParameters): SqliteRunResult;
}

export interface SqliteDriver {
  readonly singleOwner?: boolean;
  run(sql: string): void;
  query<Row>(sql: string): SqliteStatement<Row>;
  transaction?<R>(fn: () => R): R;
  close(): void;
}
```

`transaction` is optional; drivers without it wrap writes in SQL immediate transactions through `run`. Databases that reject explicit transaction statements – such as the [Durable Object driver](./cloudflare.md) – implement `transaction` instead, committing when `fn` returns and rolling back when it throws.

Set `singleOwner` to `true` only if no other process can open the database, as in a Durable Object. The runtime then uses a table layout that writes fewer rows.

`@notation/durable/sqlite/bun` and `@notation/durable/sqlite/node` also export their concrete driver classes:

```ts [@notation/durable/sqlite/bun]
export class BunSqliteDriver implements SqliteDriver {
  constructor(database: Database);
  run(sql: string): void;
  query<Row>(sql: string): SqliteStatement<Row>;
  close(): void;
}
```

```ts [@notation/durable/sqlite/node]
export class NodeSqliteDriver implements SqliteDriver {
  constructor(database: DatabaseSync);
  run(sql: string): void;
  query<Row>(sql: string): SqliteStatement<Row>;
  close(): void;
}
```

Custom drivers must satisfy three requirements:

- **Synchronous execution** – All methods on `SqliteDriver` and `SqliteStatement` must execute synchronously so nothing awaits between `BEGIN IMMEDIATE` and `COMMIT`, or inside `transaction`.
- **Exact named parameters** – Queries bind `$`-prefixed named keys matching the SQL statement exactly, because native drivers vary on whether unused keys are ignored or throw.
- **Undefined for missing rows** – `SqliteStatement.get` must return `undefined` rather than `null` when no row matches.
