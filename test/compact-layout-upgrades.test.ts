import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { createDispatcherObject, createSqliteDb } from "@durable/cloudflare";
import { workflow } from "@durable/sdk";
import { SqliteExecutionClient, SqliteRuntime } from "@durable/sqlite-runtime";
import { createFakeStorage, type FakeStorage } from "./durable-object-storage";

describe("opening a Durable Object database with other tables or an older layout", () => {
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

  test("a wake survives a rollback to a version that does not know the window", async () => {
    const { executions } = open();
    await executions.admit({ ...event, executionId: "oldest" });
    // The earlier version installs the standard indexes. It inserts rows
    // without marking the ones that leave the window.
    fake.db.run("CREATE INDEX idx_executions_status ON executions(status)");
    for (let i = 0; i < 40; i++) {
      fake.db.run(`
        INSERT INTO executions (execution_id, workflow_id, params, context, status,
          admitted_at, updated_at, due_at, next_claim_at)
        VALUES ('later-${i}', 'work', '{}', '[]', 'completed', 1, 1, NULL, NULL)
      `);
    }
    expect(executions.nextClaimAt()).toBeNull();
    const reopened = open().executions;
    expect(reopened.nextClaimAt()).not.toBeNull();
    expect(await reopened.claimDue({ limit: 1, duration: 1_000 })).toMatchObject([
      { executionId: "oldest" },
    ]);
  });

  test("a compact database created before the window retains its oldest wake", async () => {
    const { executions } = open();
    for (let i = 0; i < 33; i++) {
      await executions.admit({ ...event, executionId: String(i) });
    }
    // Recreate the schedule schema from 68e6a943, before cold existed.
    fake.db.run(`
      DROP INDEX idx_executions_cold_next_claim_at;
      DROP INDEX idx_executions_cold_open;
      ALTER TABLE executions DROP COLUMN cold;
      CREATE INDEX idx_executions_next_claim_at ON executions(next_claim_at)
        WHERE next_claim_at IS NOT NULL;
    `);
    const [lease] = await open().executions.claimDue({
      limit: 1, duration: 60_000, filter: { executionIds: ["0"] },
    });
    expect(lease).toMatchObject({ executionId: "0" });
  });

  test("the pre-list database opens without a status index", async () => {
    // Same legacy columns as test/execution-client-conformance.test.ts.
    fake.db.run(`
      CREATE TABLE executions (
        execution_id TEXT PRIMARY KEY, workflow_id TEXT NOT NULL,
        params TEXT NOT NULL, context TEXT NOT NULL, status TEXT NOT NULL, outcome TEXT,
        admitted_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, due_at INTEGER,
        claimed_due_at INTEGER, lease_token INTEGER NOT NULL DEFAULT 0, lease_expires_at INTEGER,
        unacknowledged_delivery_count INTEGER NOT NULL DEFAULT 0, redeliver_at INTEGER,
        next_claim_at INTEGER, parent_execution_id TEXT, parent_step_key TEXT
      );
      INSERT INTO executions (execution_id, workflow_id, params, context, status, admitted_at,
                              updated_at, due_at, next_claim_at)
      VALUES ('id', 'work', '{}', '[]', 'admitted', 1, 1, 1, 1);
    `);
    const { executions } = open();
    expect(executions.nextClaimAt()).toBe(1);
    expect((await executions.list()).executions).toMatchObject([{ executionId: "id" }]);
  });

  test("a second index cannot change the version chosen on replay", async () => {
    const runtime = open();
    await runtime.executions.admit(event);
    const [lease] = await runtime.executions.claimDue({ duration: 60_000, limit: 1 });
    await runtime.heap.writeStep({
      lease, stepKey: "x", stepAttempt: 0, done: true,
      workflowVersion: 7, stepResponseJson: '{"type":"step-result","result":42}',
    });
    const read = (r: SqliteRuntime) => r.heap.readHistory({ executionId: "id", lease });
    expect((await read(runtime)).workflowVersion).toBe(7);
    fake.db.run("CREATE INDEX IF NOT EXISTS idx_executions_status ON executions(status)");
    expect((await read(open())).workflowVersion).toBe(7);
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

  test("the migration keeps an application index that has the name of a runtime index", () => {
    fake.db.run(`
      CREATE TABLE coupons (code TEXT);
      CREATE UNIQUE INDEX idx_stores_store_id ON coupons(code);
    `);
    new SqliteRuntime(fake.db);
    open();
    fake.db.run("INSERT INTO coupons VALUES ('a')");
    expect(() => fake.db.run("INSERT INTO coupons VALUES ('a')")).toThrow();
  });

  test("an open execution whose steps have no version gets version 1", async () => {
    const earlier = new SqliteRuntime(fake.db);
    await earlier.executions.admit(event);
    await earlier.executions.admit({ ...event, executionId: "no steps" });
    const [lease] = await earlier.executions.claimDue({
      limit: 1, duration: 60_000, filter: { executionIds: ["id"] },
    });
    await earlier.heap.writeStep({
      lease, stepKey: "s", stepAttempt: 0, done: true, stepResponseJson: "1",
    });
    const { heap } = open();
    expect((await heap.readHistory({ executionId: "id" })).workflowVersion).toBe(1);
    expect((await heap.readHistory({ executionId: "no steps" })).workflowVersion).toBeUndefined();
  });

  test("a rollback is repaired when application indexes have the names of the runtime indexes", async () => {
    fake.db.run(`
      CREATE TABLE app_events (status TEXT);
      CREATE INDEX IDX_EXECUTIONS_STATUS ON app_events(status);
      CREATE INDEX idx_executions_next_claim_at ON app_events(status);
      CREATE INDEX idx_executions_parent ON app_events(status);
    `);
    await open().executions.admit({ ...event, executionId: "oldest" });
    const earlier = new SqliteRuntime(fake.db);
    for (let i = 0; i < 40; i++) await earlier.executions.admit({ ...event, executionId: `${i}` });
    const claimed = await open().executions.claimDue({ limit: 50, duration: 1_000 });
    expect(claimed.map((lease) => lease.executionId)).toContain("oldest");
    expect(claimed).toHaveLength(41);
  });
});
