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
import { binary, bloodRouter, only, finishScene } from "./side";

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
        big: 3n ** 65n,
        born: new Date(951_782_400_123),
        tags: new Set(["é", "😀", "\u{ffff}"]),
        limits: new Map([["day", 1e21], ["hour", 5e-7]]),
        address: { city: 'Zürich "HB"', zip: null },
        nickname: undefined,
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
  checks: workflow(async function* (step: any): AsyncGenerator<any, any, any> {
    const [stock, score, notes] = yield* step.all("checks", [
      step.run("stock", () => call("stock") > 0),
      (async function* () {
        yield* step.delay("settle", 500);
        const score = yield* step.run("score", () => {
          if (call("score") < 3) throw new RetryableError("The shop is busy", { maxAttempts: 4, retryInterval: 1_000 });
          return 7;
        });
        yield* step.run("score-again", () => void call("score-again"));
        return score;
      })(),
      step.all("notes", ["a", "b", "c"].map((item) => step.run(`note-${item}`, () => `${item}${call(`note-${item}`)}`)), { concurrency: 2 }),
    ]);
    yield* step.run("after", () => void call("after"));
    return `${stock} ${score} ${notes.join("")}`;
  }),
  rejects: workflow(async function* (step: any): AsyncGenerator<any, any, any> {
    let reserved = false;
    let shipped = "shipped";
    try {
      yield* step.all("ship", [
        (async function* () {
          yield* step.run("reserve", () => void call("reserve"));
          reserved = true;
          yield* step.run("pack", () => void call("pack"));
          yield* step.delay("dry", 5_000);
          yield* step.run("load", () => void call("load"));
        })(),
        (async function* () {
          yield* step.delay("truck", 50);
          yield* step.run("truck-ship", () => {
            call("truck-ship");
            throw new OutOfStockError("No truck", "truck");
          });
        })(),
        step.race("slow", [step.delay("slow-1", 9_000), step.delay("slow-2", 8_000)]),
      ]);
    } catch (err) {
      if (!(err instanceof OutOfStockError)) throw err;
      shipped = err.message;
    }
    if (reserved) yield* step.run("release", () => void call("release"));
    return shipped;
  }),
  settles: workflow(async function* (step: any): AsyncGenerator<any, any, any> {
    const settled = yield* step.all("quotes", ["dhl", "ups", "post"].map((carrier) =>
      step.run(`quote-${carrier}`, () => {
        call(`quote-${carrier}`);
        if (carrier === "ups") throw new OutOfStockError("No quote", carrier);
        return carrier.length;
      })
    ), { mode: "settle" });
    return settled.map((r: any) => (r.status === "fulfilled" ? r.value : r.error.message)).join(" ");
  }),
  races: workflow(async function* (step: any): AsyncGenerator<any, any, any> {
    const answer = yield* step.race("answer", [
      (async function* () {
        yield* step.run("ask", () => void call("ask"));
        yield* step.poll("wait-for-answer", { maxAttempts: 10, retryInterval: 400 }, () => call("wait-for-answer") > 9);
        return "answered";
      })(),
      (async function* () {
        yield* step.delay("too-late", 1_000);
        yield* step.run("give-up", () => void call("give-up"));
        return "too late";
      })(),
      step.delay("way-too-late", 100_000),
    ]);
    const second = yield* step.race("second", [step.delay("long", 700), step.run("quick", () => call("quick"))]);
    return `${answer.index} ${answer.value} ${second.index}`;
  }),
  allFail: workflow(async function* (step: any): AsyncGenerator<any, any, any> {
    const fails = (key: string) => step.run(key, () => {
      call(key);
      throw new OutOfStockError(`No ${key}`, key);
    });
    try {
      yield* step.race("first", [fails("a"), fails("b")]);
    } catch (err: any) {
      yield* step.run("note", () => `${err.name} ${err.message} ${err.errors.length}`);
    }
    yield* step.race("last", [step.all("pair", [fails("c"), step.delay("wait", 60)]), fails("d")]);
  }),
  deploys: workflow(async function* (step: any): AsyncGenerator<any, any, any> {
    const make = (name: string) => step.run(`create-${name}`, () => `${name}${call(`create-${name}`)}`);
    return yield* step.dag("deploy", (node: any) => {
      const queue = node("queue", () => make("queue"));
      const table = node("table", async function* () {
        const name = yield* make("table");
        yield* step.delay("warm-up", 300);
        return name;
      });
      const fn = node("fn", [queue, table], ([q, t]: string[]) => make(`fn-${q}-${t}`));
      node("alarm", [queue], async function* ([q]: string[]) {
        const checked = yield* step.dag("alarm-parts", (part: any) => {
          const topic = part("topic", () => make(`topic-${q}`));
          return part("rule", [topic], ([t]: string[]) => make(`rule-${t}`));
        });
        return checked;
      });
      return node("api", [fn], ([f]: string[]) => make(`api-${f}`));
    });
  }),
  dagFails: workflow(async function* (step: any): AsyncGenerator<any, any, any> {
    const run = (key: string) => step.run(key, () => key + call(key));
    yield* step.dag("graph", (node: any) => {
      const a = node("a", () => run("a"));
      node("b", async function* () {
        yield* run("b");
        yield* step.delay("b-wait", 10_000);
      });
      const c = node("c", [a], async function* () {
        yield* step.delay("c-wait", 100);
        yield* step.run("c", () => {
          call("c");
          throw new OutOfStockError("No c", "c");
        });
      });
      const d = node("d", [c], () => run("d"));
      return node("e", [a, d], () => run("e"));
    });
  }),
  cancelsBranches: workflow(async function* (step: any): AsyncGenerator<any, any, any> {
    const cleans = async function* (name: string, ms: number): AsyncGenerator<any, any, any> {
      try {
        yield* step.run(name, () => void call(name));
        yield* step.delay(`${name}-wait`, ms);
        return name;
      } catch (err) {
        if (!(err instanceof WorkflowCancelledError)) throw err;
        yield* step.run(`${name}-undo`, () => void call(`${name}-undo`));
        yield* step.delay(`${name}-undo-wait`, 20);
        yield* step.run(`${name}-undo-2`, () => void call(`${name}-undo-2`));
        throw err;
      }
    };
    yield* step.run("start", () => void call("start"));
    try {
      yield* step.all("trip", [
        cleans("hotel", 2_000),
        step.race("travel", [cleans("train", 3_000), cleans("plane", 1_500)]),
        // Every branch is a generator, so that TypeScript gets to their steps in their order.
        (async function* () {
          yield* step.run("letter", () => void call("letter"));
        })(),
      ]);
      yield* step.run("pay", () => void call("pay"));
    } catch (err) {
      if (err instanceof WorkflowCancelledError) yield* step.run("refund", () => void call(`refund ${err.reason}`));
      throw err;
    }
  }),
  cancelsDag: workflow(async function* (step: any): AsyncGenerator<any, any, any> {
    yield* step.dag("graph", (node: any) => {
      const a = node("a", async function* () {
        try {
          yield* step.run("a", () => void call("a"));
          yield* step.delay("a-wait", 500);
        } catch (err) {
          yield* step.run("a-undo", () => void call("a-undo"));
        }
      });
      const b = node("b", async function* () {
        yield* step.run("b", () => void call("b"));
      });
      const c = node("c", [b], async function* () {
        yield* step.run("c", () => void call("c"));
        yield* step.delay("c-wait", 400);
      });
      return node("d", [a, c], () => step.run("d", () => void call("d")));
    });
  }),
  changesBranches: workflow(async function* (step: any): AsyncGenerator<any, any, any> {
    const change = existsSync(`${callsPath}.change`) ? readFileSync(`${callsPath}.change`, "utf8") : "";
    const run = (key: string) => step.run(key, () => void call(key));
    const wait = async function* (key: string): AsyncGenerator<any, any, any> {
      yield* run(key);
      yield* step.delay(`${key}-wait`, 100);
      if (change !== "shorter branch" || key !== "a") yield* run(`${key}-2`);
      if (change === "longer branch" && key === "a") yield* run("a-3");
    };
    const second = async function* (): AsyncGenerator<any, any, any> {
      yield* run("c");
      yield* step.delay("c-wait", 50);
      yield* step.run("c-fail", () => {
        call("c-fail");
        if (change !== "fixed") throw new OutOfStockError("No c", "c");
      });
      if (change === "goes on") yield* run("c-more");
    };
    const third = async function* (): AsyncGenerator<any, any, any> {
      yield* run("d");
    };
    const branches = [wait("a"), wait("b")];
    if (change === "more branches") branches.push(wait("n"));
    if (change === "less branches") branches.pop();
    if (change === "all to race") yield* step.race("both", branches);
    else if (change === "renamed") yield* step.all("both-2", branches);
    else yield* step.all("both", branches);
    try {
      yield* step.all("fails", change === "moved" ? [third(), second()] : [second(), ...(change === "removed" ? [] : [third()])]);
    } catch (err) {
      if (!(err instanceof OutOfStockError)) throw err;
    }
    yield* run("end");
  }),
  patchesBranch: workflow(async function* (step: any): AsyncGenerator<any, any, any> {
    yield* step.run("first", () => void call("first"));
    yield* step.all("both", [
      (async function* () {
        if (yield* step.patched("p")) yield* step.run("a", () => void call("a"));
      })(),
    ]);
  }),
  repeatsKey: workflow(async function* (step: any): AsyncGenerator<any, any, any> {
    yield* step.all("both", [step.run("a", () => void call("a")), step.run("a", () => void call("a"))]);
  }),
  /** Each number has a fraction. Blood has whole milliseconds, and rounds them up. */
  fractions: workflow(async function* (step: any): AsyncGenerator<any, any, any> {
    yield* step.delay("settle", 2.5);
    yield* step.run("reserve", () => {
      if (call("reserve") < 3) throw new RetryableError("The shop is busy", { maxAttempts: 4, retryInterval: 337.5 });
    });
    yield* step.poll("wait", { maxAttempts: 5, retryInterval: 100.25 }, () => call("wait") >= 3);
    yield* step.run("busy", () => {
      call("busy");
      throw new RetryableError("Still busy", { maxAttempts: 2, retryInterval: 0.5 });
    });
  }),
  invalidStep: workflow(async function* (step: any): AsyncGenerator<any, any, any> {
    let said = "";
    try {
      yield* step.run("mean", () => {
        call("mean");
        return { mean: NaN };
      });
    } catch (err: any) {
      if (err.name !== "WorkflowValueError") throw err;
      said = `${err.code} ${err.stepKey}`;
    }
    yield* step.run("say", () => void call(said));
    return yield* step.run("most", () => {
      call("most");
      return [1, Infinity];
    });
  }),
  invalidResult: workflow(async function* (step: any): AsyncGenerator<any, any, any> {
    yield* step.run("only", () => void call("only"));
    return NaN;
  }),
  cancelsItself: workflow(async function* (): AsyncGenerator<any, any, any> {
    throw new WorkflowCancelledError({ reason: "own" });
  }),
  shares: workflow(async function* (step: any): AsyncGenerator<any, any, any> {
    let who = "";
    for (let i = 0; i < 6; i++) {
      who += yield* step.run(`step-${i}`, () => "t");
      if (i === 2) yield* step.delay("pause", 20);
    }
    return who;
  }),
  sharesBranches: workflow(async function* (step: any): AsyncGenerator<any, any, any> {
    const parts = yield* step.all("both", [0, 1, 2].map(async function* (n): AsyncGenerator<any, any, any> {
      const before = yield* step.run(`before-${n}`, () => "t");
      yield* step.race(`race-${n}`, [step.delay(`pause-${n}`, 10 + 5 * n), step.delay(`never-${n}`, 1_000_000)]);
      return before + (yield* step.run(`after-${n}`, () => "t"));
    }));
    return parts.join("");
  }),
} as any);

const wasm = bloodRouter?.({ call, change: () => (existsSync(`${callsPath}.change`) ? readFileSync(`${callsPath}.change`, "utf8") : "") }, 6);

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
  const fromBlood = language === "blood" && binary !== undefined;
  const isOrder = workflowId === "placeOrder";
  if (fromBlood) {
    blood("trigger", path, String(START), workflowId, "x");
    if (!isOrder) return;
  }
  const params = isOrder ? { customerId: "c-1", itemCount: 2, gift: undefined } : undefined;
  const context = isOrder ? { trace: "t-1" } : undefined;
  await withTypescript(path, START, async (runtime) => {
    const sdk = createLocalSdk<any>(runtime as unknown as Runtime);
    const ack = await sdk.trigger({ workflowId, params, context, executionId: "x", idempotent: fromBlood } as any);
    if (fromBlood && ack.status !== "existing") {
      throw new Error("TypeScript did not recognise the Blood trigger");
    }
  });
  if (binary && language === "ts" && isOrder) {
    blood("repeat", path, String(START), workflowId, "x");
  }
}

async function cancel(language: Language, path: string, now: number) {
  if (language === "blood" && binary) return blood("cancel", path, String(now), "x");
  await withTypescript(path, now, (runtime) => runtime.executions.cancel({ executionId: "x", reason: "no longer needed" }));
}

/** Takes the lease of an execution and dies, so that the lease has to expire. */
async function claim(language: Language, path: string, now: number) {
  if (language === "blood" && binary) return blood("claim", path, callsPath, String(now));
  await withTypescript(path, now, (runtime) => runtime.executions.claimDue({ limit: 1, duration: 30_000 }));
}

async function deliver(language: Language, path: string, now: number) {
  if (language === "blood" && binary) return blood("deliver", path, callsPath, String(now));
  await withTypescript(path, now, (runtime) => deliverDue(runtime, now, language === "blood" ? wasm : router));
}

async function deliverDue(runtime: SqliteRuntime, now: number, workflows: any = router) {
  const runner = new WorkflowRunner(runtime as unknown as Runtime, { router: workflows, logger: quiet });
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

/** Blood says why a value can't be recorded in other words. */
const withoutWhy = (text: unknown) =>
  typeof text === "string" ? text.replace(/(is not a durable value): (?:[^"\\]|\\.)*/g, "$1") : text;

/** Blood has whole milliseconds, and rounds up what TypeScript has recorded. */
const inWholeMs = (value: unknown) =>
  typeof value === "number"
    ? Math.ceil(value)
    : typeof value === "string"
      ? value.replace(/"(retryInterval|wakeAt)":(\d+\.\d+)/g, (_, name, ms) => `"${name}":${Math.ceil(Number(ms))}`)
      : value;

const normal = (row: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(row).map(([key, value]) => [key, inWholeMs(withoutWhy(withoutStack(value)))]));

function read(path: string): Rows {
  const db = createSqliteDb({ path });
  const execution = normal(db.query<any>("SELECT * FROM executions").get()!);
  // Only the claim of TypeScript stores these, for a dispatcher that restarts.
  delete execution.lease_duration;
  const steps = db
    .query<any>("SELECT * FROM step_responses ORDER BY execution_id, step_key, step_attempt")
    .all()
    .map(normal);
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
      now = Math.max(now, Math.ceil(Number(row.next_claim_at)));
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
    // Branches make their calls in any order.
    `calls: ${rows.calls.split("\n").sort().join(" ")}`,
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
  await finishScene?.();
  console.log(`${failures === before ? "ok" : "FAIL"} ${name}: ${base.rows.execution.divergence_code ?? base.rows.execution.status}, ${base.deliveries} deliveries, ${plans.length} ways to share them`);
}

/** A worker of each language works on the same file at the same time. */
async function shareFile(workflowId: string) {
  const dir = mkdtempSync(join(tmpdir(), "durable-interop-"));
  const path = join(dir, "x.db");
  const count = 40;
  const db = createSqliteDb({ path });
  const runtime = new SqliteRuntime(db);
  const sdk = createLocalSdk<any>(runtime as unknown as Runtime);
  for (let i = 0; i < count; i++) await sdk.trigger({ workflowId, executionId: `x${i}` } as any);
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
  console.log(`${ok ? "ok" : "FAIL"} two workers at once, ${workflowId}: ${count} executions, ${mixed} of them run by both languages, ${steps} steps, integrity ${intact}`);
  if (!ok) console.log(results.join(" "));
}

/** Makes all comparisons, and returns how many of them are different. */
export async function main(): Promise<number> {
  for (const workflowId of ["placeOrder", "failsLate", "exhausts", "checks", "rejects", "settles", "races", "allFail", "deploys", "dagFails", "patchesBranch", "repeatsKey", "fractions", "invalidStep", "invalidResult", "cancelsItself"]) {
    if (!only || only === workflowId) await compareAll(workflowId, workflowId);
  }
  if (!only || only === "dies") {
    for (const n of [0, 3, 8]) await compareAll(`placeOrder, whose worker dies in delivery ${n}`, "placeOrder", { dies: n });
    for (const [workflowId, at] of [["checks", [0, 3, 6]], ["rejects", [0, 1, 3, 6]]] as const) {
      for (const n of at) await compareAll(`${workflowId}, whose worker dies in delivery ${n}`, workflowId, { dies: n });
    }
  }
  if (!only || only === "cancels") {
    for (let n = 0; n < 4; n++) await compareAll(`cancels before delivery ${n}`, "cancels", { cancelBefore: n });
  }
  if (!only || only === "cancelsItself") {
    // The workflow has no step that could receive the request.
    await compareAll("cancelsItself, cancelled before it runs", "cancelsItself", { cancelBefore: 0 });
  }
  if (!only || only === "diverges") {
    for (const to of ["renamed", "other kind", "removed at the end", "throws", "repeats a key", "patched", "added", "added at the end"]) {
      for (const before of [1, 2]) await compareAll(`${to} before delivery ${before}`, "diverges", { change: { before, to } });
    }
  }
  for (const workflowId of ["cancelsBranches", "cancelsDag"]) {
    if (only && only !== workflowId) continue;
    for (let n = 0; n < 8; n++) await compareAll(`${workflowId} before delivery ${n}`, workflowId, { cancelBefore: n });
  }
  if (!only || only === "changesBranches") {
    for (const to of ["", "shorter branch", "longer branch", "more branches", "less branches", "all to race", "renamed", "fixed", "goes on", "moved", "removed"]) {
      for (const before of [3, 6, 9, 11]) await compareAll(`${to || "same code"} before delivery ${before}`, "changesBranches", { change: { before, to } });
    }
  }
  for (const workflowId of ["shares", "sharesBranches"]) {
    if (binary && (!only || only === workflowId)) await shareFile(workflowId);
  }
  if (!runs) {
    throw new Error(`No comparisons matched "${only ?? ""}"`);
  }
  console.log(`${runs} runs compared, ${failures} different`);
  return failures;
}

if (import.meta.main) process.exit((await main()) === 0 ? 0 : 1);
