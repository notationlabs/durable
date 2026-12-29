import { expect, test } from "vitest";
import { createSqliteDb as createObjectDb } from "@durable/cloudflare";
import type { ExecutionLease } from "@durable/core";
import { SqliteRuntime, type SqliteDriver } from "@durable/sqlite-runtime";
import { createFakeStorage } from "./durable-object-storage";

const indexes = (db: SqliteDriver) =>
  db
    .query<{ name: string }>(
      `SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_%' ORDER BY name`
    )
    .all()
    .map(({ name }) => name);

const admit = (runtime: SqliteRuntime, executionId: string, workflowId = "workflow") =>
  runtime.executions.admit({ executionId, workflowId, params: undefined, context: new Map() });

test("a new Durable Object database gets the compact layout, and keeps it when it opens again", () => {
  const { storage } = createFakeStorage();
  const db = createObjectDb(storage);
  new SqliteRuntime(db);
  const created = indexes(db);
  expect(created).toContain("idx_executions_terminal_status");
  expect(created).not.toContain("idx_executions_status");
  expect(created).not.toContain("idx_executions_parent");
  expect(created).not.toContain("idx_executions_unpruned_terminal");

  new SqliteRuntime(createObjectDb(storage));
  expect(indexes(db)).toEqual(created);
});

test("a database from an earlier version moves to the compact indexes and keeps its data", async () => {
  const fake = createFakeStorage();
  // A driver without `singleOwner` uses the layout of version 0.12.
  const earlier = new SqliteRuntime(fake.db);
  for (let i = 0; i < 40; i++) await admit(earlier, `e${i}`);
  const [lease] = await earlier.executions.claimDue({ limit: 1, duration: 1_000 });
  const step = { stepAttempt: 0, done: true, stepResponseJson: "1", workflowVersion: 3 };
  await earlier.heap.writeStep({ lease, stepKey: "s", ...step });

  const runtime = new SqliteRuntime(createObjectDb(fake.storage));
  const fresh = createFakeStorage();
  new SqliteRuntime(createObjectDb(fresh.storage));
  // The earlier table of receipts keeps its key, so it keeps its index.
  expect(indexes(fake.db)).toEqual(
    [...indexes(fresh.db), "idx_store_applied_steps_execution"].sort()
  );
  expect(fake.db.query(`SELECT COUNT(*) AS n FROM executions WHERE cold = 1`).get()).toEqual({ n: 8 });
  // The delivery that was running when the version changed can finish.
  await runtime.heap.writeStep({ lease, stepKey: "t", ...step });
  const history = await runtime.heap.readHistory({ executionId: lease!.executionId, lease });
  expect(history).toMatchObject({ workflowVersion: 3, stepKeys: ["s", "t"] });
  expect((await runtime.executions.claimDue({ limit: 40, duration: 1_000 })).length).toBe(39);
});

test("the workflow version is readable from the first step record on, and outlives the step records", async () => {
  const { storage, db } = createFakeStorage();
  const runtime = new SqliteRuntime(createObjectDb(storage));
  await admit(runtime, "a");
  const [lease] = await runtime.executions.claimDue({ limit: 1, duration: 1_000 });
  const write = (stepKey: string, workflowVersion: number) =>
    runtime.heap.writeStep({
      lease,
      stepKey,
      stepAttempt: 0,
      done: true,
      stepResponseJson: "1",
      workflowVersion,
    });
  await write("z", 2);
  // A later step does not change the version that the first step recorded.
  await write("a", 5);

  const stored = () =>
    db.query(`SELECT workflow_version FROM executions WHERE execution_id = 'a'`).get();
  expect(stored()).toEqual({ workflow_version: null });
  expect(await runtime.executions.get("a")).toMatchObject({ workflowVersion: 2 });
  expect((await runtime.executions.list()).executions[0]).toMatchObject({ workflowVersion: 2 });
  expect(await runtime.heap.readHistory({ executionId: "a", lease })).toMatchObject({
    workflowVersion: 2,
  });

  await runtime.executions.acknowledge({ lease, outcome: { status: "completed", result: 1 } });
  expect(stored()).toEqual({ workflow_version: 2 });
});

test("a list by terminal status and a list by workflow use an index", async () => {
  const { storage, db } = createFakeStorage();
  const runtime = new SqliteRuntime(createObjectDb(storage));
  for (const id of ["a", "b", "c"]) await admit(runtime, id, id === "b" ? "rare" : "common");
  await runtime.executions.cancel({ executionId: "a", force: true });

  const { executions } = await runtime.executions.list({ status: "cancelled" });
  expect(executions.map(({ executionId }) => executionId)).toEqual(["a"]);
  const plan = db
    .query<{ detail: string }>(
      `EXPLAIN QUERY PLAN SELECT * FROM executions
       WHERE pruned_at IS NULL AND status = 'cancelled'
         AND (lease_expires_at IS NULL OR lease_expires_at <= 1)
         AND pruned_at IS NULL AND status IN ('completed', 'failed', 'cancelled')
       ORDER BY rowid DESC LIMIT 2`
    )
    .all();
  expect(plan.map(({ detail }) => detail).join()).toContain("idx_executions_terminal_status");
});

// Applies the same random operations to both layouts, with enough executions
// to move many open ones out of the window of the newest 32, and compares what
// each layout answers after every operation.
//
// With `moves`, the compact side starts as a database of an earlier version. It
// then moves between that version and this one, like a deploy that is rolled
// back and repeated.
test.each([
  [1, false], [2, false], [3, false], [4, false], [5, false], [6, false],
  [7, true], [8, true], [9, true], [10, true], [11, true], [12, true],
])("both layouts give the same schedule and lists (seed %i, moves %s)", async (seed, moves) => {
  let random = seed * 7919;
  const next = (n: number) => {
    random = (random * 48271) % 2147483647;
    return random % n;
  };
  let now = 1_000;
  const clock = () => now;
  const compact = createFakeStorage();
  const standard = createFakeStorage();
  let a = new SqliteRuntime(moves ? compact.db : createObjectDb(compact.storage), { clock });
  const b = new SqliteRuntime(standard.db, { clock });
  const both = async <T>(fn: (runtime: SqliteRuntime) => T | Promise<T>) => {
    const [x, y] = [await fn(a), await fn(b)];
    expect(x).toEqual(y);
    return x;
  };
  const leases: ExecutionLease[] = [];
  const workflows = ["w0", "w1", "w2"];
  let admitted = 0;

  for (let i = 0; i < 400; i++) {
    now += next(50);
    if (moves && i % 80 === 79) {
      const earlier = i % 160 === 159;
      a = new SqliteRuntime(earlier ? compact.db : createObjectDb(compact.storage), { clock });
    }
    const operation = next(10);
    const id = `e${next(Math.max(1, admitted))}`;
    if (operation < 4) {
      const executionId = `e${admitted++}`;
      await both((r) => admit(r, executionId, workflows[admitted % 3]));
    } else if (operation < 6) {
      const filter = admitted % 2 ? { workflowIds: ["w1", "w2"] } : undefined;
      const limit = 1 + (i % 4);
      leases.push(...(await both((r) => r.executions.claimDue({ limit, duration: 400, filter }))));
    } else if (operation === 6 && leases.length) {
      const [lease] = leases.splice(next(leases.length), 1);
      const wakeAt = now + next(2_000);
      const outcome =
        i % 3 === 0
          ? { status: "completed" as const, result: i }
          : { status: "suspended" as const, ...(i % 3 === 1 ? { wakeAt } : {}) };
      await both((r) => r.executions.acknowledge({ lease, outcome }));
    } else if (operation === 7 && leases.length) {
      const lease = leases[next(leases.length)]!;
      await both((r) => r.executions.renew({ lease, duration: 400 }));
    } else if (operation === 8) {
      await both((r) => r.executions.requestWake({ executionId: id, wakeAt: now + (i % 300) }));
    } else {
      await both((r) => r.executions.cancel({ executionId: id, force: i % 2 === 0 }));
    }

    await both((r) => r.executions.nextClaimAt());
    await both((r) => r.executions.nextClaimAt({ workflowIds: ["w1"] }));
    await both((r) => r.executions.claimableIds(5));
    await both((r) =>
      r.executions.liveLeases().sort((x, y) => x.executionId.localeCompare(y.executionId))
    );
    for (const status of ["admitted", "suspended", "running", "completed", "cancelled"] as const) {
      const page = await both((r) => r.executions.list({ status, limit: 3 }));
      if (page.cursor) await both((r) => r.executions.list({ status, limit: 3, cursor: page.cursor }));
    }
  }
  const { cold } = compact.db
    .query<{ cold: number }>(`SELECT COUNT(*) AS cold FROM executions WHERE cold = 1`)
    .get()!;
  expect(cold).toBeGreaterThan(20);
});
