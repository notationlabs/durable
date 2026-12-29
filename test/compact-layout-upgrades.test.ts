import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { createDispatcherObject, createSqliteDb } from "@durable/cloudflare";
import { workflow } from "@durable/sdk";
import { SqliteExecutionClient, SqliteRuntime } from "@durable/sqlite-runtime";
import { createFakeStorage, type FakeStorage } from "./durable-object-storage";

describe("opening a Durable Object database with other tables or an earlier layout", () => {
  let fake: FakeStorage;
  beforeEach(() => {
    fake = createFakeStorage();
  });
  afterEach(() => fake.close());
  const open = () => new SqliteRuntime(createSqliteDb(fake.storage));
  const event = { workflowId: "work", executionId: "id", params: {}, context: new Map() };

  test("an object with application tables only gets the compact layout", () => {
    fake.db.run("CREATE TABLE application_data (id INTEGER PRIMARY KEY)");
    open();
    expect(fake.db.query("SELECT name FROM pragma_table_info('executions') WHERE name = 'cold'").get())
      .toEqual({ name: "cold" });
  });

  test("the exported execution client can read back its own admission", async () => {
    const executions = new SqliteExecutionClient(createSqliteDb(fake.storage));
    expect((await executions.admit(event)).status).toBe("accepted");
    expect(await executions.get("id")).toMatchObject({ status: "admitted" });
  });

  test("a caught cancellation at the first step needs no second result row", async () => {
    const { executions } = open();
    await executions.admit(event);
    await executions.cancel({ executionId: "id", reason: "stop" });
    const router = {
      work: workflow({ version: 7 }, async function* (step) {
        try {
          yield* step.run("work", () => 1);
          return "ran";
        } catch {
          return "handled";
        }
      }),
    };
    const host = createDispatcherObject(
      { storage: fake.storage, id: { toString: () => "test" }, waitUntil() {} },
      { router }
    );
    await host.alarm();
    const { runtime } = host;
    expect(await runtime.executions.get("id")).toMatchObject({
      workflowVersion: 7, outcome: { status: "completed", result: "handled" },
    });
    expect((await runtime.heap.readHistory({ executionId: "id" })).stepKeys).toEqual(["work"]);
  });

  test("a database that version 0.12 created is refused, and keeps its executions", async () => {
    // A driver without `singleOwner` uses the layout of version 0.12.
    const earlier = new SqliteRuntime(fake.db);
    await earlier.executions.admit(event);
    expect(open).toThrow("Deploy version 0.13");
    expect(await earlier.executions.get("id")).toMatchObject({ status: "admitted" });
  });

  test("a compact database that version 0.12 has opened since is refused", () => {
    open();
    new SqliteRuntime(fake.db);
    expect(open).toThrow("Deploy version 0.13");
  });

  test("an application index can have the name of an earlier runtime index", () => {
    fake.db.run(`
      CREATE TABLE app_events (status TEXT);
      CREATE INDEX idx_executions_status ON app_events(status);
      CREATE INDEX idx_stores_store_id ON app_events(status);
    `);
    open();
    expect(open).not.toThrow();
  });
});
