import type { SqliteDriver } from "./sqlite-driver";

/**
 * Runs `fn` in one transaction, and rolls back if `fn` throws. If the driver
 * has its own `transaction` method, this function uses that method.
 * Otherwise it runs `BEGIN IMMEDIATE … COMMIT`. `fn` is synchronous, so no
 * other operation on this connection can interleave. IMMEDIATE takes the
 * write lock at the start, so concurrent processes that share the database
 * file run their transactions one after another.
 */
export function runTransaction<R>(db: SqliteDriver, fn: () => R): R {
  if (db.transaction) return db.transaction(fn);
  db.run("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.run("COMMIT");
    return result;
  } catch (err) {
    db.run("ROLLBACK");
    throw err;
  }
}

/**
 * Adds the columns of `table` that are missing, under the write lock so
 * processes opening the file together add each one once. Each column is
 * given as its SQL definition, such as `step_kind TEXT`.
 */
export function addMissingColumns(db: SqliteDriver, table: string, columns: readonly string[]) {
  const missing = () => {
    const existing = new Set(
      db
        .query<{ name: string }>(`PRAGMA table_info(${table})`)
        .all()
        .map((column) => column.name)
    );
    return columns.filter((column) => !existing.has(column.split(" ")[0]!));
  };
  if (missing().length === 0) return;
  runTransaction(db, () => {
    for (const column of missing()) {
      db.run(`ALTER TABLE ${table} ADD COLUMN ${column}`);
    }
  });
}

/**
 * Whether the runtime's tables have the compact layout, which leaves out the
 * indexes and copies that few queries need. Cloudflare bills each row and each
 * index entry that a statement writes. A file that several processes can open
 * keeps the standard layout, because an earlier version or a Blood process may
 * use the file at the same time.
 */
export function usesCompactLayout(db: SqliteDriver): boolean {
  return db.singleOwner ?? false;
}
