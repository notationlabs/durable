/**
 * Measures the TypeScript version as `main.blood` measures the Blood version. The
 * workflows run in the process of the dispatcher. From the repository root:
 *
 *   bun blood/probes/speed/compare.ts [--old=N] [--long=N] [--nodes=N] [SCENARIO]...
 *
 * It sets `synchronous = FULL` as Blood does. `--own-sync` keeps the setting that
 * the TypeScript version has in production.
 *
 * On macOS the two still flush a commit in different ways. SQLite calls `fsync`, and
 * `bsqlite` uses `F_BARRIERFSYNC`, which takes longer. `--fullfsync` makes SQLite use
 * `F_FULLFSYNC`, which takes longer than both.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ExecutionDispatcher, WorkflowRunner, type Runtime } from "../../../packages/core/src/index";
import { createLocalSdk, createWorkflowRouter, defineStore, workflow } from "../../../packages/sdk/src/index";
import { createSqliteDb } from "../../../packages/sqlite-runtime/src/bun";
import { SqliteRuntime } from "../../../packages/sqlite-runtime/src/index";
import { createWorkflowInvoker } from "../../../packages/test-invoker/src/index";

const args = process.argv.slice(2);
const scenarios = args.filter((arg) => !arg.startsWith("--"));
const wants = (scenario: string) => scenarios.length === 0 || scenarios.includes(scenario);
const option = (name: string, fallback: number) =>
  Number(args.find((arg) => arg.startsWith(`--${name}=`))?.split("=")[1] ?? fallback);
const ownSync = args.includes("--own-sync");

const logger = { info() {}, warn() {}, debug() {}, error: console.error } as any;
const anyCount = { "~standard": { version: 1, vendor: "speed", validate: (value: any) => ({ value }) } } as any;
const Counter = defineStore<any, any>("counter", anyCount, { initial: () => ({ count: 0 }) });

async function* calls(step: any, steps: number): AsyncGenerator<any, number, any> {
  let sum = 0;
  for (let i = 0; i < steps; i++) sum += yield* step.run(`call-${i}`, () => i);
  return sum;
}

const router = createWorkflowRouter({
  chain: workflow<{ steps: number }>(async function* (step, event) {
    return yield* calls(step, event.params.steps);
  }),
  waits: workflow<{ steps: number }>(async function* (step, event) {
    const sum = yield* calls(step, event.params.steps);
    yield* step.delay("wait", 50);
    return sum;
  }),
  stores: workflow<{ changes: number }>(async function* (step, event) {
    const counter = step.store(Counter);
    for (let i = 0; i < event.params.changes; i++) {
      yield* counter.update(`update-${i}`, (draft) => {
        draft.count += 1;
      });
    }
  }),
  effects: workflow<{ run: string; count: number }>(async function* (step, event) {
    for (let n = 0; n < event.params.count; n++) {
      yield* step.effect(`pay-${n}`, {
        effectId: `pay:${event.params.run}:${event.executionId}:${n}`,
        operation: "pay",
        input: { n },
        retryIn: 60_000,
        lookup: async () => ({ status: "not-found" }),
        perform: async () => n,
      });
    }
  }),
  graph: workflow<{ nodes: number; width: number }>(async function* (step, event) {
    const { nodes, width } = event.params;
    yield* step.dag("graph", (node) => {
      const all: any[] = [];
      for (let i = 0; i < nodes; i++) {
        all.push(
          i < width
            ? node(`n${i}`, () => step.run(`call-${i}`, () => i))
            : node(`n${i}`, [all[i - width]], ([n]) => step.run(`call-${i}`, () => n as number))
        );
      }
      return [];
    }, { concurrency: 64 } as any);
  }),
});

function say(name: string, value: number, unit: string) {
  console.log(`${name.padEnd(52)}${value.toFixed(1).padStart(10)} ${unit}`);
}

function open(path: string) {
  const db = createSqliteDb({ path });
  if (!ownSync) db.run("PRAGMA synchronous = FULL");
  if (args.includes("--fullfsync")) db.run("PRAGMA fullfsync = ON");
  return db;
}

/** Triggers the executions, and then runs them with `concurrency` at the same time. */
async function run(path: string, workflowId: string, params: any, count: number, concurrency: number, writers = 1) {
  const db = open(path);
  const runtime = new SqliteRuntime(db) as Runtime;
  const sdk = createLocalSdk<any>(runtime);
  const began = performance.now();
  const admit = async (i: number) => {
    for (let index = i; index < count; index += writers) {
      await sdk.trigger({ workflowId, params } as any);
    }
  };
  if (writers === 1) {
    await admit(0);
  } else {
    await Promise.all(Array.from({ length: writers }, (_, i) => admit(i)));
  }
  const triggerMs = performance.now() - began;

  const runner = new WorkflowRunner(runtime, { router: router as any, logger });
  const inner = createWorkflowInvoker({ runner, logger });
  let first = 0;
  let last = 0;
  let firstMs = 0;
  let lastMs = 0;
  let deliveries = 0;
  let ended = 0;
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  const invoker = {
    ...inner,
    async deliver(event: any, options: any) {
      const start = performance.now();
      first ||= start;
      const outcome = await inner.deliver(event, options);
      lastMs = performance.now() - start;
      if (++deliveries === 1) firstMs = lastMs;
      return outcome;
    },
  };
  const acknowledge = runtime.executions.acknowledge.bind(runtime.executions);
  runtime.executions.acknowledge = async (request) => {
    const result = await acknowledge(request);
    if (result.status === "completed") {
      last = performance.now();
      if (++ended === count) resolve();
    } else if (result.status !== "suspended") {
      reject(result.status === "failed" ? result.error : new Error(`${workflowId} ended with ${result.status}`));
    }
    return result;
  };
  const dispatcher = new ExecutionDispatcher(runtime, { invoker, logger, concurrency });
  dispatcher.start();
  try {
    await promise;
  } finally {
    await dispatcher.stop();
    db.close();
  }
  const expected = workflowId === "waits" ? 2 : count;
  if (ended !== count || deliveries !== expected) {
    throw new Error(`${workflowId}: expected ${expected} deliveries, got ${deliveries}`);
  }
  return { triggerMs, runMs: last - first, firstMs, lastMs };
}

/** Writes the rows that `fill` writes in `main.blood`. */
function fill(path: string, count: number) {
  const db = open(path);
  new SqliteRuntime(db);
  const rows = (n: number) => `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i + 1 < ${n})`;
  db.run("BEGIN");
  db.run(`${rows(count)} INSERT INTO executions (execution_id, workflow_id, params, context, status, outcome, admitted_at, updated_at)
    SELECT 'old-' || i, 'chain', '{"steps":3}', '[]', 'completed', '3', 1, 2 FROM n`);
  db.run(`${rows(count * 3)} INSERT INTO step_responses (execution_id, step_key, step_attempt, step_done, step_response)
    SELECT 'old-' || (i / 3), 'call-' || (i % 3), 0, 1, '1' FROM n`);
  db.run(`${rows(count)} INSERT INTO stores (instance_id, store_name, store_id, version, state)
    SELECT 'instance-' || i, 'counter', 'old-' || i, 1, '{"count":1}' FROM n`);
  db.run(`${rows(count)} INSERT INTO effects (effect_id, operation, input, status, result)
    SELECT 'pay:old-' || i, 'pay', '{"n":0}', 'settled', '0' FROM n`);
  db.run(`${rows(Math.ceil(count / 10))} INSERT INTO store_waiters (workflow_id, execution_id, step_key, store_name, store_id, since_version, read_paths)
    SELECT 'chain', 'waiting-' || i, 'wait', 'counter', 'old-' || i, 1, '[]' FROM n`);
  db.run("COMMIT");
  db.close();
}

async function measure(path: string, label: string) {
  if (wants("commit")) {
    const db = open(path);
    db.run("CREATE TABLE commits (n INTEGER PRIMARY KEY, text TEXT)");
    const began = performance.now();
    for (let i = 0; i < 200; i++) {
      db.run("BEGIN IMMEDIATE");
      db.run(`INSERT INTO commits (n, text) VALUES (${i}, 'a step with a short result')`);
      db.run("COMMIT");
    }
    say(`commit: write one row in a transaction, ${label}`, ((performance.now() - began) * 1000) / 200, "µs");
    db.close();
  }
  if (wants("chain")) {
    const m = await run(path, "chain", { steps: 100 }, 2, 1);
    say(`chain: 100 steps one after another, ${label}`, 200_000 / m.runMs, "steps/s");
  }
  if (wants("burst")) {
    const one = await run(path, "chain", { steps: 1 }, 200, 10);
    say(`burst: trigger one at a time, ${label}`, 200_000 / one.triggerMs, "triggers/s");
    say(`burst: 1 step, 10 at a time, ${label}`, 200_000 / one.runMs, "executions/s");
    const four = await run(path, "chain", { steps: 1 }, 100, 4);
    say(`burst: 1 step, 4 at a time, ${label}`, 100_000 / four.runMs, "executions/s");
    const three = await run(path, "chain", { steps: 3 }, 200, 10, 10);
    say(`burst: trigger 10 at a time, ${label}`, 200_000 / three.triggerMs, "triggers/s");
    say(`burst: 3 steps, 10 at a time, ${label}`, 200_000 / three.runMs, "executions/s");
  }
  if (wants("stores")) {
    const m = await run(path, "stores", { changes: 20 }, 2, 1);
    say(`stores: updates of a store, ${label}`, 40_000 / m.runMs, "updates/s");
    const many = await run(path, "stores", { changes: 20 }, 20, 10);
    say(`stores: 10 executions at a time, ${label}`, 400_000 / many.runMs, "updates/s");
  }
  if (wants("effects")) {
    const m = await run(path, "effects", { run: label, count: 20 }, 1, 1);
    say(`effects: effects one after another, ${label}`, 20_000 / m.runMs, "effects/s");
    const many = await run(path, "effects", { run: label, count: 20 }, 20, 10);
    say(`effects: 10 executions at a time, ${label}`, 400_000 / many.runMs, "effects/s");
  }
}

const dir = mkdtempSync(join(tmpdir(), "durable-speed-"));
try {
  const old = option("old", 5_000);
  const long = option("long", 2_000);
  const nodes = option("nodes", 800);
  const db = open(join(dir, "new.db"));
  const sync = Object.values(db.query<Record<string, number>>("PRAGMA synchronous").get() ?? {})[0];
  const version = Object.values(db.query<Record<string, string>>("SELECT sqlite_version()").get() ?? {})[0];
  console.log(`bun ${Bun.version}, SQLite ${version}, synchronous = ${sync}`);
  db.close();
  await measure(join(dir, "new.db"), "new file");
  if (old > 0) {
    fill(join(dir, "old.db"), old);
    await measure(join(dir, "old.db"), `${old} old`);
  }
  if (wants("long")) {
    const m = await run(join(dir, "long.db"), "waits", { steps: long }, 1, 1);
    say(`long: ${long} steps`, (long * 1000) / m.firstMs, "steps/s");
    say("long: replay them in the second delivery", m.lastMs, "ms");
  }
  if (wants("graph")) {
    for (const n of [nodes, nodes * 4]) {
      const m = await run(join(dir, `graph-${n}.db`), "graph", { nodes: n, width: 40 }, 1, 1);
      say(`graph: ${n} nodes in 40 chains`, (n * 1000) / m.runMs, "nodes/s");
      const wide = await run(join(dir, `wide-${n}.db`), "graph", { nodes: n, width: n / 5 }, 1, 1);
      say(`graph: ${n} nodes in chains of 5`, (n * 1000) / wide.runMs, "nodes/s");
    }
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
process.exit(0);
