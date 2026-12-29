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

/**
 * Callers must supply exactly the named parameters used by the SQL, including
 * each `$` prefix. Connectors do not normalize additional names because native
 * drivers differ: some ignore them while others throw.
 */
export interface SqliteStatement<Row> {
  get(parameters?: SqliteParameters): Row | undefined;
  all(parameters?: SqliteParameters): Row[];
  run(parameters?: SqliteParameters): SqliteRunResult;
}

export interface SqliteDriver {
  run(sql: string): void;
  query<Row>(sql: string): SqliteStatement<Row>;
  /**
   * Runs `fn` in one write transaction: it commits when `fn` returns and
   * rolls back when `fn` throws. Implement this method if the database does
   * not accept `BEGIN` and `COMMIT` as statements. Durable Object storage is
   * such a database. If this method is absent, the runtime runs
   * `BEGIN IMMEDIATE`, `COMMIT` and `ROLLBACK` through `run`.
   */
  transaction?<R>(fn: () => R): R;
  /**
   * True if no other process, and no other implementation of the runtime, can
   * open the database. A new database then gets a layout that writes fewer
   * rows. A database that already has the runtime's tables keeps its layout.
   */
  readonly singleOwner?: boolean;
  close(): void;
}
