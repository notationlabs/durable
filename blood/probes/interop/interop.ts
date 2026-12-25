/**
 * Runs the same executions in TypeScript and in Blood, on the same database file. Each
 * delivery runs one step and hands the execution over, so the languages can take turns at
 * every step. An execution must end with the same rows and the same calls, whichever
 * language ran which step. From the repository root:
 *
 *   (cd blood && blood build interop.main -o /tmp/interop)
 *   bun blood/probes/interop/interop.ts /tmp/interop [WORKFLOW]
 *
 * The workflows are also in workflows.blood.
 */
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkflowRunner, type Runtime } from "../../../packages/core/src/index";
import {
  RetryableError,
  WorkflowCancelledError,
  createLocalSdk,
  createWorkflowRouter,
  registerErrorClass,
  workflow,
} from "../../../packages/sdk/src/index";
import { createSqliteDb } from "../../../packages/sqlite-runtime/src/bun";
import { SqliteRuntime } from "../../../packages/sqlite-runtime/src/index";

const [binary, only] = process.argv.slice(2);
const quiet = { info() {}, warn() {}, debug() {}, error: console.error } as any;
type Language = "ts" | "blood";
const START = 1_700_000_000_000;

let callsPath = "";
function call(name: string): number {
  appendFileSync(callsPath, `${name}\n`);
  return readFileSync(callsPath, "utf8").split("\n").filter((line) => line === name).length;
}

class OutOfStockError extends Error {
  code = "E_STOCK";
  sku: string;
  constructor(message: string, sku: string) {
    super(message);
    this.name = "OutOfStockError";
    this.sku = sku;
  }
}
registerErrorClass("OutOfStockError", OutOfStockError);

const router = createWorkflowRouter({
  placeOrder: workflow({ version: 3 }, async function* (step: any, event: any): AsyncGenerator<any, any, any> {
    const { customerId, itemCount, gift } = event.params;
    const found = yield* step.run("load-customer", () => {
      call("load");
      return {
        id: customerId,
        score: 0.1 + 0.2,
        big: 9_007_199_254_740_993n,
        born: new Date(951_782_400_123),
        tags: new Set(["é", "😀", "\u{ffff}"]),
        limits: new Map([["day", 1e21], ["hour", 5e-7]]),
        address: { city: 'Zürich "HB"', zip: null },
        note: "line\n\u{1}",
      };
    });
    yield* step.run("notify", () => void call("notify"));
    yield* step.poll("wait-for-stock", { maxAttempts: 5, retryInterval: 250 }, () => call("poll") >= 3);
    const n = yield* step.run("reserve", () => {
      if (call("reserve") < 3) throw new RetryableError("The shop is busy", { maxAttempts: 4, retryInterval: 1_000 });
      return itemCount * 2;
    });
    yield* step.delay("settle", 60_000);
    let why = "wrapped";
    try {
      yield* step.run("wrap", () => {
        call("wrap");
        throw new OutOfStockError("No paper left", "paper");
      });
    } catch (err) {
      if (!(err instanceof OutOfStockError)) throw err;
      why = `${err.message}/${err.sku}/${err.code}`;
    }
    if (yield* step.patched("audit")) yield* step.run("audit", () => void call("audit"));
    yield* step.delay("no-wait", 0);
    return yield* step.run("finish", () => {
      call("finish");
      return { ...found, note: `${why} ${n} ${gift ?? false} finish` };
    });
  }),
  failsLate: workflow(async function* (step: any): AsyncGenerator<any, any, any> {
    yield* step.run("first", () => void call("first"));
    yield* step.run("second", () => {
      call("second");
      throw new OutOfStockError("Sold out", "s");
    });
  }),
  exhausts: workflow(async function* (step: any): AsyncGenerator<any, any, any> {
    yield* step.poll("never", { maxAttempts: 3, retryInterval: 100 }, () => call("never") > 9);
  }),
  cancels: workflow(async function* (step: any): AsyncGenerator<any, any, any> {
    yield* step.run("book", () => void call("book"));
    try {
      yield* step.run("prepare", () => void call("prepare"));
      yield* step.delay("trip", 1_000_000);
    } catch (err) {
      if (err instanceof WorkflowCancelledError) yield* step.run("release", () => void call(`release ${err.reason}`));
      throw err;
    }
  }),
  diverges: workflow(async function* (step: any): AsyncGenerator<any, any, any> {
    const run = (key: string) => step.run(key, () => void call(key));
    yield* run("a");
    switch (existsSync(`${callsPath}.change`) ? readFileSync(`${callsPath}.change`, "utf8") : "") {
      case "renamed":
        yield* run("b2");
        break;
      case "other kind":
        yield* step.delay("b", 5);
        break;
      case "removed at the end":
        return;
      case "throws":
        throw new OutOfStockError("Sold out", "s");
      case "repeats a key":
        yield* run("a");
        break;
      case "patched":
        yield* run((yield* step.patched("p")) ? "b3" : "b");
        break;
      case "added":
        yield* run("before");
        yield* run("b");
        break;
      case "added at the end":
        yield* run("b");
        yield* run("late");
        break;
      default:
        yield* run("b");
    }
    yield* run("c");
  }),
  shares: workflow(async function* (step: any): AsyncGenerator<any, any, any> {
    let who = "";
    for (let i = 0; i < 6; i++) {
      who += yield* step.run(`step-${i}`, () => "t");
      if (i === 2) yield* step.delay("pause", 20);
    }
    return who;
  }),
} as any);

function blood(...args: string[]) {
  const done = spawnSync(binary!, args, { encoding: "utf8" });
  if (done.status !== 0) throw new Error(`blood ${args.join(" ")}: status ${done.status} ${done.stderr}`);
}

/** One language's view of the file. It closes the connection after each use. */
async function withTypescript<T>(path: string, now: number, body: (runtime: SqliteRuntime) => Promise<T>) {
  const db = createSqliteDb({ path });
  try {
    return await body(new SqliteRuntime(db, { clock: () => now }));
  } finally {
    db.close();
  }
}

async function trigger(language: Language, path: string, workflowId: string) {
  if (language === "blood") return blood("trigger", path, String(START), workflowId, "x");
  const params = workflowId === "placeOrder" ? { customerId: "c-1", itemCount: 2, gift: null } : undefined;
  const context = workflowId === "placeOrder" ? { trace: "t-1" } : undefined;
  await withTypescript(path, START, async (runtime) => {
    await createLocalSdk<any>(runtime as unknown as Runtime).trigger({ workflowId, params, context, executionId: "x" } as any);
  });
}

async function cancel(language: Language, path: string, now: number) {
  if (language === "blood") return blood("cancel", path, String(now), "x");
  await withTypescript(path, now, (runtime) => runtime.executions.cancel({ executionId: "x", reason: "no longer needed" }));
}

/** Takes the lease of an execution and dies, so that the lease has to expire. */
async function claim(language: Language, path: string, now: number) {
  if (language === "blood") return blood("claim", path, callsPath, String(now));
  await withTypescript(path, now, (runtime) => runtime.executions.claimDue({ limit: 1, duration: 30_000 }));
}

async function deliver(language: Language, path: string, now: number) {
  if (language === "blood") return blood("deliver", path, callsPath, String(now));
  await withTypescript(path, now, (runtime) => deliverDue(runtime, now));
}

async function deliverDue(runtime: SqliteRuntime, now: number) {
  const runner = new WorkflowRunner(runtime as unknown as Runtime, { router: router as any, logger: quiet });
  for (const lease of await runtime.executions.claimDue({ limit: 1, duration: 30_000 })) {
    const record = (await runtime.executions.get(lease.executionId)) as any;
    const { workflowId, executionId, params, context, cancellation } = record;
    const outcome = await runner.run({ workflowId, executionId, params, context }, {
      lease,
      signal: new AbortController().signal,
      // It has passed, so the delivery runs one step.
      deadline: now,
      ...(cancellation ? { cancellation } : {}),
    });
    await runtime.executions.acknowledge({ lease, outcome });
  }
}

type Rows = { execution: Record<string, unknown>; steps: Record<string, unknown>[]; calls: string };

/** Only TypeScript records a stack. */
const withoutStack = (text: unknown) =>
  typeof text === "string" ? text.replace(/,"stack":"(?:[^"\\]|\\.)*"/g, "") : text;

function read(path: string): Rows {
  const db = createSqliteDb({ path });
  const execution = db.query<any>("SELECT * FROM executions").get()!;
  // Only the claim of TypeScript stores these, for a dispatcher that restarts.
  delete execution.lease_duration;
  execution.outcome = withoutStack(execution.outcome);
  const steps = db
    .query<any>("SELECT * FROM step_responses ORDER BY execution_id, step_key, step_attempt")
    .all()
    .map((row: any) => ({ ...row, step_response: withoutStack(row.step_response) }));
  const check = db.query<any>("PRAGMA integrity_check").get()!;
  if (Object.values(check)[0] !== "ok") throw new Error(`the file is damaged: ${JSON.stringify(check)}`);
  db.close();
  return { execution, steps, calls: readFileSync(callsPath, "utf8") };
}

type Plan = { trigger: Language; language: (delivery: number) => Language; cancelBefore?: number; change?: { before: number; to: string }; dies?: number };

async function play(workflowId: string, plan: Plan): Promise<{ rows: Rows; deliveries: number }> {
  const dir = mkdtempSync(join(tmpdir(), "durable-interop-"));
  const path = join(dir, "x.db");
  callsPath = join(dir, "calls");
  appendFileSync(callsPath, "");
  try {
    await trigger(plan.trigger, path, workflowId);
    let now = START;
    let deliveries = 0;
    while (deliveries < 60) {
      if (deliveries === plan.change?.before) appendFileSync(`${callsPath}.change`, plan.change.to);
      if (deliveries === plan.cancelBefore) await cancel(plan.language(deliveries), path, now);
      const db = createSqliteDb({ path });
      const row = db.query<any>("SELECT next_claim_at FROM executions").get()!;
      db.close();
      if (row.next_claim_at === null) break;
      now = Math.max(now, Number(row.next_claim_at));
      await (deliveries === plan.dies ? claim : deliver)(plan.language(deliveries), path, now);
      deliveries++;
    }
    return { rows: read(path), deliveries };
  } finally {
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  }
}

let failures = 0;
let runs = 0;

function compare(what: string, expected: Rows, got: Rows) {
  runs++;
  const lines = (rows: Rows) => [
    ...Object.entries(rows.execution).map(([k, v]) => `${k} = ${v}`),
    ...rows.steps.map((step) => JSON.stringify(step)),
    `calls: ${rows.calls.split("\n").join(" ")}`,
  ];
  const [a, b] = [lines(expected), lines(got)];
  const missing = a.filter((line) => !b.includes(line));
  const extra = b.filter((line) => !a.includes(line));
  if (missing.length === 0 && extra.length === 0) return;
  failures++;
  console.log(`FAIL ${what}`);
  for (const line of missing) console.log(`  - ${line}`);
  for (const line of extra) console.log(`  + ${line}`);
}

const other = (language: Language): Language => (language === "ts" ? "blood" : "ts");

async function compareAll(name: string, workflowId: string, more: Pick<Plan, "cancelBefore" | "change" | "dies"> = {}) {
  const base = await play(workflowId, { trigger: "ts", language: () => "ts", ...more });
  const before = failures;
  const plans: [string, Plan][] = [
    ["Blood alone", { trigger: "blood", language: () => "blood" }],
    ["in turns, TypeScript first", { trigger: "ts", language: (n) => (n % 2 ? "blood" : "ts") }],
    ["in turns, Blood first", { trigger: "blood", language: (n) => (n % 2 ? "ts" : "blood") }],
  ];
  for (const first of ["ts", "blood"] as const) {
    for (let n = 0; n < base.deliveries; n++) {
      plans.push([`${n} deliveries in ${first}, then the other`, { trigger: first, language: (k) => (k < n ? first : other(first)) }]);
    }
  }
  for (const [what, plan] of plans) {
    const got = await play(workflowId, { ...plan, ...more });
    compare(`${name}: ${what}`, base.rows, got.rows);
  }
  console.log(`${failures === before ? "ok" : "FAIL"} ${name}: ${base.rows.execution.divergence_code ?? base.rows.execution.status}, ${base.deliveries} deliveries, ${plans.length} ways to share them`);
}

/** A worker of each language works on the same file at the same time. */
async function shareFile() {
  const dir = mkdtempSync(join(tmpdir(), "durable-interop-"));
  const path = join(dir, "x.db");
  const count = 40;
  const db = createSqliteDb({ path });
  const runtime = new SqliteRuntime(db);
  const sdk = createLocalSdk<any>(runtime as unknown as Runtime);
  for (let i = 0; i < count; i++) await sdk.trigger({ workflowId: "shares", executionId: `x${i}` } as any);
  const worker = spawn(binary!, ["work", path, "15000"], { stdio: ["ignore", "ignore", "inherit"] });
  const exited = new Promise<number | null>((resolve) => worker.on("exit", resolve));
  const rows = () => db.query<any>("SELECT status, outcome FROM executions").all() as any[];
  const until = Date.now() + 60_000;
  while (Date.now() < until && rows().some((row) => row.status !== "completed")) {
    await deliverDue(runtime, Date.now());
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  worker.kill();
  await exited;
  const results = rows().map((row) => (row.status === "completed" ? JSON.parse(row.outcome).result : row.status) as string);
  const steps = db.query<any>("SELECT count(*) AS n FROM step_responses WHERE step_kind = 'run'").get()!.n;
  const intact = Object.values(db.query<any>("PRAGMA integrity_check").get()!)[0];
  db.close();
  rmSync(dir, { recursive: true, force: true });
  runs++;
  const mixed = results.filter((who) => who.includes("t") && who.includes("b")).length;
  const ok = results.every((who) => /^[tb]{6}$/.test(who)) && Number(steps) === count * 6 && intact === "ok" && mixed > 0;
  if (!ok) failures++;
  console.log(`${ok ? "ok" : "FAIL"} two workers at once: ${count} executions, ${mixed} of them run by both languages, ${steps} steps, integrity ${intact}`);
  if (!ok) console.log(results.join(" "));
}

for (const workflowId of ["placeOrder", "failsLate", "exhausts"]) {
  if (!only || only === workflowId) await compareAll(workflowId, workflowId);
}
if (!only || only === "dies") {
  for (const n of [0, 3, 8]) await compareAll(`placeOrder, whose worker dies in delivery ${n}`, "placeOrder", { dies: n });
}
if (!only || only === "cancels") {
  for (let n = 0; n < 4; n++) await compareAll(`cancels before delivery ${n}`, "cancels", { cancelBefore: n });
}
if (!only || only === "diverges") {
  for (const to of ["renamed", "other kind", "removed at the end", "throws", "repeats a key", "patched", "added", "added at the end"]) {
    for (const before of [1, 2]) await compareAll(`${to} before delivery ${before}`, "diverges", { change: { before, to } });
  }
}
if (!only || only === "shares") await shareFile();
console.log(`${runs} runs compared, ${failures} different`);
process.exit(failures === 0 ? 0 : 1);
