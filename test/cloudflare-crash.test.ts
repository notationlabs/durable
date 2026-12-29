import pino from "pino";
import { afterEach, expect, test, vi } from "vitest";
import { createDispatcherObject, createSqliteDb, type DurableObjectStorageLike } from "@durable/cloudflare";
import type { ExecutionLease, WorkflowRouter } from "@durable/core";
import { createLocalSdk, defineStore, workflow } from "@durable/sdk";
import { SqliteRuntime } from "@durable/sqlite-runtime";
import { testSchema } from "@durable/test-utils";
import { createFakeStorage, type FakeStorage } from "./durable-object-storage";

const START = Date.UTC(2026, 0, 1);
const LEASE = 3_000;
const logger = pino({ level: "silent" });
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

afterEach(() => vi.useRealTimers());

function clock() {
  vi.useRealTimers();
  vi.useFakeTimers({
    now: START,
    toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"],
  });
}

// Each boot gets its own storage capability. A dead pump may still have JS
// continuations, but it can neither release its lease nor replace the alarm.
function boot<W extends WorkflowRouter>(
  fake: FakeStorage,
  workflows: (kill: () => Promise<never>) => W,
  cut?: number
) {
  const points: string[] = [];
  let dead = false;
  let running: number | undefined;
  let flushed: ExecutionLease[] = [];
  const reset = new Error("isolate reset");
  const live = () => {
    if (dead) throw reset;
  };
  const kill = () => {
    dead = true;
    return new Promise<never>(() => {});
  };
  const point = (label: string) => {
    if (!dead && points.push(label) === cut) dead = true;
  };

  // Count changed transactions, not SQL statements or particular tables.
  // Throw inside the transaction to lose its uncommitted changes. On the
  // committed side include the alarm written synchronously by onCommit.
  const changes = () => fake.storage.sql.exec("SELECT total_changes() AS n").toArray()[0].n;
  let watching = false;
  let inside = false;
  let label = "";
  let pendingCommit: (() => void) | undefined;
  const boundary = (write: string) => {
    point("before " + write);
    live();
    const finish = () => {
      if (pendingCommit !== finish) return;
      pendingCommit = undefined;
      point("after " + write);
    };
    pendingCommit = finish;
    queueMicrotask(finish);
  };
  function transaction<R>(fn: () => R): R {
    live();
    if (!watching || inside) return fake.storage.transactionSync(fn);
    // A second transaction can start before the next microtask.
    pendingCommit?.();
    live();
    inside = true;
    const before = changes();
    try {
      return fake.storage.transactionSync(() => {
        const result = fn();
        if (changes() !== before) boundary(label);
        return result;
      });
    } finally {
      inside = false;
    }
  }
  const storage: DurableObjectStorageLike = {
    sql: {
      exec(query, ...args) {
        live();
        const run = () => fake.storage.sql.exec(query, ...args);
        if (!watching || /^\s*(SELECT|PRAGMA)\b/i.test(query)) return run();
        label = query.trim().replace(/\s+/g, " ").slice(0, 65);
        return inside ? run() : transaction(run);
      },
    },
    transactionSync: transaction,
    async getAlarm() {
      live();
      return fake.storage.getAlarm();
    },
    async setAlarm(at) {
      live();
      if (!pendingCommit && !inside) boundary("setAlarm");
      await fake.storage.setAlarm(at);
    },
    async deleteAlarm() {
      live();
      if (!pendingCommit && !inside) boundary("deleteAlarm");
      await fake.storage.deleteAlarm();
    },
    async sync() {
      live();
      await Promise.resolve();
      live();
      flushed = host.runtime.executions.liveLeases();
    },
  };
  const host = createDispatcherObject(
    { storage, id: { toString: () => "dispatcher" }, waitUntil() {} },
    { router: workflows(kill), logger, leaseDuration: LEASE, concurrency: 1, maxExpiredDeliveries: 3 }
  );
  watching = true;
  const sdk = createLocalSdk<W>(host.runtime, { invoker: host.invoker });
  return {
    sdk,
    runtime: host.runtime,
    points,
    get dead() {
      return dead;
    },
    get flushed() {
      return flushed;
    },
    async fire() {
      const at = fake.alarmAt;
      if (at === null) throw new Error("No alarm to drive recovery");
      await vi.advanceTimersByTimeAsync(Math.max(0, at - Date.now()));
      if (dead) return;
      running = fake.beginAlarm();
      const done = host.alarm().catch((err) => {
        if (err !== reset) throw err;
      });
      await settle();
      if (!dead) {
        await done;
        fake.endAlarm();
        running = undefined;
      }
    },
    async stop() {
      dead = true;
      vi.clearAllTimers();
      if (running !== undefined) {
        fake.endAlarm();
        // A handler that never returned is retried unless it replaced its alarm.
        if (fake.alarmAt === null) await fake.storage.setAlarm(running);
      }
      await settle();
      vi.clearAllTimers();
    },
  };
}

const Counter = defineStore("counter", testSchema<{ count: number }>(), {
  initial: () => ({ count: 0 }),
});
const order = { workflowId: "order", executionId: "order", idempotent: true } as const;
const payment = { operation: "charge", effectId: "payment" };

async function runOrder(cut?: number) {
  clock();
  const fake = createFakeStorage();
  let quotes = 0;
  let finishes = 0;
  let version = 7;
  let expectedVersion = 7;
  let committedQuote: number | undefined;
  let committedFinish: number | undefined;
  const workflows = () => ({
    child: workflow<{ quote: number }>(async function* (step, event) {
      yield* step.delay("prepare", 100);
      const counter = step.store(Counter, { id: "shared" });
      yield* counter.update("increment", (state) => {
        state.count++;
      });
      yield* step.delay("ship", 100);
      return event.params.quote;
    }),
    order: workflow({ version }, async function* (step, event) {
      const quote = yield* step.run("quote", () => ++quotes);
      observe("quote", quote);
      const { executionId } = yield* step.start("start", { workflowId: "child", params: { quote } });
      const counter = step.store(Counter, { id: "shared" });
      yield* counter.when("wait", (state) => state.count > 0);
      const joined = yield* step.join("join", executionId);
      const paid = yield* step.effect("pay", {
        ...payment,
        input: { quote },
        retryIn: 86_400_000,
        perform: async () => {
          throw new Error("No reply");
        },
        lookup: async () => ({ status: "unknown" }),
      });
      const finish = yield* step.run("finish", () => ++finishes);
      observe("finish", finish);
      return { quote, joined, paid, finish, version: event.workflowVersion };
    }),
  });
  // Check at generator resumption, before a later commit could hide a
  // buffered result. An assertion thrown in workflow code becomes an outcome.
  const missing: string[] = [];
  function observe(key: string, value: number) {
    if (instance.dead) return;
    const record = instance.runtime.heap.readSteps("order").get(key);
    if (!record?.meta.done || JSON.parse(record.stepResponseJson).result !== value) {
      missing.push(key);
    }
  }
  let instance = boot(fake, workflows, cut);
  const original = instance;
  let acknowledged = false;
  const restart = async () => {
    await instance.stop();
    // Check coverage before the new constructor can repair a missing alarm.
    const pending = fake.db.query("SELECT 1 FROM executions WHERE next_claim_at IS NOT NULL").get();
    if (pending) expect(fake.alarmAt).not.toBeNull();
    const [snapshot] = fake.storage.sql.exec(`
      SELECT (SELECT version FROM stores WHERE store_id = 'shared') AS version,
             (SELECT COUNT(*) FROM store_applied_steps) AS receipts,
             (SELECT COUNT(*) FROM start_requests) AS starts,
             (SELECT COUNT(*) FROM executions WHERE workflow_id = 'child') AS children
    `).toArray();
    expect(snapshot.receipts).toBe(snapshot.version ?? 0);
    expect(snapshot.starts).toBe(snapshot.children);
    version = 8;
    instance = boot(fake, workflows);
    await settle();
    const view = await instance.sdk.poll("order");
    if (acknowledged) expect(view).toBeDefined();
    const steps = instance.runtime.heap.readSteps("order");
    if (steps.has("quote")) {
      committedQuote = quotes;
      expect(view).toMatchObject({ workflowVersion: 7 });
    } else {
      expectedVersion = version;
    }
    if (steps.has("finish")) committedFinish = finishes;
  };
  try {
    for (let round = 0; round < 30; round++) {
      if (instance.dead) await restart();
      const { runtime, sdk } = instance;
      const view = await sdk.poll("order");
      if (view?.status === "completed") break;
      try {
        if (!view) {
          expect(acknowledged).toBe(false);
          const ack = await sdk.trigger(order);
          acknowledged = true;
          expect(ack.status).toBe("accepted");
        } else if (
          view.status === "suspended" &&
          (await runtime.effects.getEffect(payment.effectId))?.status === "pending"
        ) {
          await runtime.effects.settle({ ...payment, status: "settled", result: "paid" });
        } else {
          await instance.fire();
        }
      } catch (err) {
        if (!instance.dead) throw err;
      }
      await settle();
    }
    const { runtime, sdk } = instance;
    expect(instance.dead).toBe(false);
    expect(missing).toEqual([]);
    expect(Date.now() - START).toBeLessThan(60_000);
    const result = await sdk.wait("order", { timeout: 0 });
    expect(result).toMatchObject({
      status: "completed",
      workflowVersion: expectedVersion,
      result: { quote: quotes, joined: quotes, paid: "paid", finish: finishes, version: expectedVersion },
    });
    if (committedQuote !== undefined) expect(quotes).toBe(committedQuote);
    if (committedFinish !== undefined) expect(finishes).toBe(committedFinish);
    expect(await runtime.executions.get("order")).toMatchObject({
      outcome: { status: "completed", result: { quote: quotes, finish: finishes } },
      unacknowledgedDeliveryCount: 0,
      expiredDeliveryCount: 0,
    });
    expect((await sdk.trigger(order)).status).toBe("existing");
    const page = await sdk.list({ limit: 1 });
    expect(page.executions).toMatchObject([{ workflowId: "child", status: "completed" }]);
    expect(page.cursor).toBeDefined();
    expect((await sdk.list({ cursor: page.cursor })).executions).toEqual([result]);
    expect(await runtime.stores.getStore({ definition: Counter, id: "shared" })).toMatchObject({
      state: { count: 1 }, version: 1,
    });
    if (cut !== undefined) expect(instance).not.toBe(original);
    if (cut === undefined) {
      expect(quotes).toBe(1);
      expect(finishes).toBe(1);
      expect(Date.now() - START).toBe(200);
    }
    return original.points;
  } finally {
    await instance.stop();
    fake.close();
  }
}

async function crashAtEveryWrite(run: (cut?: number) => Promise<string[]>) {
  const points = await run();
  expect(points.length).toBeGreaterThan(0);
  for (const [i, point] of points.entries()) {
    try {
      const trace = await run(i + 1);
      expect(trace).toEqual(points.slice(0, i + 1));
    } catch (err) {
      throw new Error(`Crash ${i + 1}/${points.length} ${point}`, { cause: err });
    }
  }
}

test("the dispatcher recovers on both sides of every workflow commit", async () => {
  await crashAtEveryWrite(runOrder);
}, 30_000);

test("a step that resets every isolate exhausts its durable delivery limit", async () => {
  clock();
  const fake = createFakeStorage();
  const starts: number[] = [];
  const workflows = (kill: () => Promise<never>) => ({
    crash: workflow(async function* (step) {
      yield* step.run("reset", () => {
        starts.push(Date.now());
        // A CPU reset cannot throw through the runner. That would release or
        // settle the lease instead of leaving it for the next instance.
        return kill();
      });
    }),
  });
  let instance = boot(fake, workflows);
  let stale: ExecutionLease | undefined;
  try {
    await instance.sdk.trigger({ workflowId: "crash", executionId: "crash" });
    await settle();
    for (let i = 0; i < 3; i++) {
      expect(instance.dead).toBe(true);
      const [lease] = instance.flushed;
      expect(lease).toMatchObject({ executionId: "crash", token: i + 1, expiresAt: starts[i] + LEASE });
      await instance.stop();
      expect(fake.alarmAt).not.toBeNull();
      instance = boot(fake, workflows);
      await settle();
      const { executions, heap } = instance.runtime;
      if (stale) {
        expect(await heap.writeStep({
          lease: stale, stepKey: "reset", stepAttempt: 0, done: true, stepResponseJson: "{}",
        })).toEqual({ status: "lost" });
        expect(await executions.acknowledge({
          lease: stale, outcome: { status: "completed", result: "late" },
        })).toEqual({ status: "lost" });
      }
      stale = lease;
      expect(await executions.get("crash")).toMatchObject({
        status: "running", expiredDeliveryCount: i, unacknowledgedDeliveryCount: i,
      });
      const next = lease.expiresAt + 1000 * 2 ** i;
      expect(executions.nextClaimAt()).toBe(next);
      for (let j = 0; !instance.dead && executions.nextClaimAt() !== null && j < 4; j++) {
        await instance.fire();
      }
      expect(Date.now()).toBe(next);
    }
    expect(starts).toEqual([START, START + LEASE + 1000, START + 2 * LEASE + 3000]);
    expect(await instance.sdk.poll("crash")).toMatchObject({
      status: "failed", error: { name: "DeliveryLimitError", deliveries: 3 },
    });
    expect(await instance.runtime.heap.readStep({ executionId: "crash", stepKey: "reset" })).toBeNull();
  } finally {
    await instance.stop();
    fake.close();
  }
});

test.each([false, true])("cancellation and cleanup survive a reset (force=%s)", async (force) => {
  await crashAtEveryWrite(async (cut) => {
    clock();
    const fake = createFakeStorage();
    const workflows = () => ({
      parent: workflow(async function* (step) {
        const child = yield* step.start("start", { workflowId: "child" });
        yield* step.join("join", child.executionId);
      }),
      child: workflow(async function* (step) {
        yield* step.store(Counter, { id: "shared" }).when("wait", (state) => state.count > 0);
      }),
    });
    let instance = boot(fake, workflows);
    try {
      await instance.sdk.trigger({ executionId: "parent", workflowId: "parent" });
      await settle();
      const waiting = await instance.sdk.list({ status: "suspended" });
      expect(waiting.executions).toHaveLength(2);
      const child = waiting.executions[0].executionId;
      await instance.stop();
      instance = boot(fake, workflows, cut);
      const original = instance;
      let checked = false;
      for (let round = 0; round < 15; round++) {
        if (instance.dead) {
          await instance.stop();
          instance = boot(fake, workflows);
          await settle();
        }
        const { sdk, runtime } = instance;
        const parent = await sdk.poll("parent");
        try {
          if (!checked) {
            if (parent?.status === "suspended" && !parent.cancellation) {
              await sdk.cancel("parent", { force, reason: "stop" });
            } else if ((await sdk.list({ status: "cancelled" })).executions.length < 2) {
              await instance.fire();
            } else {
              for (const executionId of ["parent", child]) {
                const cancelled = await sdk.poll(executionId);
                if (cancelled?.status !== "cancelled") throw new Error("Expected cancellation");
                const { cancellation } = cancelled;
                expect(cancellation).toMatchObject({ reason: "stop", forced: force });
                expect(cancellation?.deliveredAt !== undefined).toBe(!force);
              }
              expect(await runtime.joins.getWaiters(child)).toEqual([]);
              expect(fake.db.query("SELECT 1 FROM store_waiters").get()).toBeUndefined();
              checked = true;
            }
          } else if (parent?.status !== "pruned") {
            await runtime.executions.prune({ retain: { default: { cancelled: 0 } }, limit: 2 });
          } else {
            const cleanup = await runtime.prune();
            if (!instance.dead) {
              expect(cleanup.errors).toEqual([]);
              break;
            }
          }
        } catch (err) {
          if (!instance.dead) throw err;
        }
        await settle();
      }
      expect(checked).toBe(true);
      expect(await instance.sdk.list()).toEqual({ executions: [] });
      expect((await instance.sdk.list({ status: "pruned" })).executions).toHaveLength(2);
      expect(await instance.runtime.heap.getAllSteps()).toEqual([]);
      expect(await instance.runtime.executions.listPendingPrunes({ limit: 2 })).toEqual([]);
      await expect(instance.sdk.trigger({
        executionId: "parent", workflowId: "parent", idempotent: true,
      })).rejects.toMatchObject({ code: "EXECUTION_PRUNED" });
      return original.points;
    } finally {
      await instance.stop();
      fake.close();
    }
  });
});

test("a dispatcher replays history in a rowid table that version 0.13 migrated", async () => {
  clock();
  const fake = createFakeStorage();
  // The migration kept the table of step records, whose records can have neither
  // a kind nor a workflow version. It stored version 1 on the execution.
  const migrated = new SqliteRuntime(createSqliteDb(fake.storage));
  await migrated.executions.admit({
    executionId: "old", workflowId: "old", params: {}, context: new Map(),
  });
  fake.db.run(`
    DROP TABLE step_responses;
    CREATE TABLE step_responses (
      execution_id TEXT NOT NULL, step_key TEXT NOT NULL, step_attempt INTEGER NOT NULL,
      step_done BOOL NOT NULL, step_response TEXT NOT NULL,
      PRIMARY KEY (execution_id, step_key, step_attempt)
    );
    INSERT INTO step_responses VALUES ('old', 'saved', 0, 1, '{"type":"step-result","result":42}');
    UPDATE executions SET workflow_version = 1;
  `);
  await fake.storage.setAlarm(START);
  const workflows = () => ({
    old: workflow({ version: 7 }, async function* (step, event) {
      const value = yield* step.run("saved", () => -1);
      return { value, version: event.workflowVersion };
    }),
  });
  let instance = boot(fake, workflows);
  try {
    await instance.fire();
    await instance.stop();
    instance = boot(fake, workflows);
    expect(await instance.sdk.poll("old")).toMatchObject({
      status: "completed", result: { value: 42, version: 1 },
    });
    expect(fake.db.query("SELECT rowid, step_kind FROM step_responses WHERE step_key = 'saved'").get())
      .toEqual({ rowid: 1, step_kind: null });
  } finally {
    await instance.stop();
    fake.close();
  }
});

test("a delayed wake survives a restart at the edge of the schedule window", async () => {
  await crashAtEveryWrite(async (cut) => {
    clock();
    const fake = createFakeStorage();
    const workflows = () => ({
      sleeper: workflow(async function* (step) {
        yield* step.delay("nap", 100);
        return "awake";
      }),
      short: workflow(async function* () {
        return "done";
      }),
    });
    let instance = boot(fake, workflows);
    try {
      await instance.sdk.trigger({ workflowId: "sleeper", executionId: "first" });
      await settle();
      for (let i = 1; i < 32; i++) {
        await instance.sdk.trigger({ workflowId: "short", executionId: String(i) });
        await settle();
      }
      await instance.stop();
      instance = boot(fake, workflows, cut);
      const original = instance;
      const admit = () => instance.sdk.trigger({
        workflowId: "short", executionId: "32", idempotent: true,
      });
      try {
        await admit();
      } catch (err) {
        if (!instance.dead) throw err;
      }
      await settle();
      await instance.stop();
      expect(fake.alarmAt).not.toBeNull();
      instance = boot(fake, workflows);
      await admit();
      await settle();
      expect((await instance.sdk.list({ status: "suspended" })).executions)
        .toMatchObject([{ executionId: "first" }]);
      expect(instance.runtime.executions.nextClaimAt()).toBe(START + 100);
      await instance.fire();
      expect(await instance.sdk.poll("first")).toMatchObject({ status: "completed", result: "awake" });
      return original.points;
    } finally {
      await instance.stop();
      fake.close();
    }
  });
});
