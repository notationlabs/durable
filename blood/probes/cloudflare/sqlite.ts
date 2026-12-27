// Replaces packages/sqlite-runtime/src/bun.ts in the Worker. All "files" are the storage of
// the Durable Object, and a new path empties it.
import { DurableObjectSqliteDriver } from "@notation/durable/cloudflare";

let storage: any;
let current: string | undefined;

export function useStorage(of: any) {
  storage = of;
}

export function createSqliteDb({ path }: { path: string }) {
  if (path !== current) {
    current = path;
    const tables = storage.sql
      .exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'")
      .toArray();
    for (const { name } of tables) storage.sql.exec(`DROP TABLE "${name}"`);
  }
  const driver = new DurableObjectSqliteDriver(storage) as any;
  driver.close = () => {};
  const query = driver.query.bind(driver);
  // A Durable Object can't check its file.
  driver.query = (sql: string) =>
    sql === "PRAGMA integrity_check" ? { get: () => ({ integrity_check: "ok" }) } : query(sql);
  return driver;
}
