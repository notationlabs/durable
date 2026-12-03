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
