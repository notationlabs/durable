/**
 * The steps that write state of their own, in TypeScript and in Blood on the same database
 * file: stores, effects and children. Like interop.ts, it delivers one step at a time and
 * changes the language at every point. Compare all final rows and calls. For a graph whose
 * race can start in different orders, also check each handoff against the records already
 * saved on that path. From the repository root:
 *
 *   (cd blood && blood build interop.state.main -o /tmp/interop-state)
 *   bun blood/probes/interop/state.ts /tmp/interop-state [PATTERN OF A NAME]
 *
 * The workflows are also in state.blood. Those with branches are in state_branches.ts and
 * state_branches.blood.
 */
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InfrastructureError, WorkflowRunner, type Runtime } from "../../../packages/core/src/index";
import {
  WorkflowCancelledError,
  WorkflowEffectError,
  WorkflowJoinError,
  WorkflowStartError,
  createLocalSdk,
  createWorkflowRouter,
  defineStore,
  registerErrorClass,
  workflow,
} from "../../../packages/sdk/src/index";
import { createSqliteDb } from "../../../packages/sqlite-runtime/src/bun";
import { SqliteRuntime } from "../../../packages/sqlite-runtime/src/index";
import { binary, bloodRouter, only, finishScene } from "./side";
import { GraphHistory } from "./graph_history";
import { branchScenes, branchWorkflows } from "./state_branches";

const quiet = { info() {}, warn() {}, debug() {}, error: () => {} } as any;
type Language = "ts" | "blood";
const START = 1_700_000_000_000;
type Steps = AsyncGenerator<any, any, any>;

let callsPath = "";
function call(name: string): number {
  appendFileSync(callsPath, `${name}\n`);
  return readFileSync(callsPath, "utf8").split("\n").filter((line) => line === name).length;
}

class OverdrawnError extends Error {
  by: number;
  constructor(by: number) {
    super("Not enough money");
    this.name = "OverdrawnError";
    this.by = by;
  }
}
registerErrorClass("OverdrawnError", OverdrawnError);

class CardDeclinedError extends Error {
  reason: string;
  constructor(reason: string) {
    super(`The card was declined: ${reason}`);
    this.name = "CardDeclinedError";
    this.reason = reason;
  }
}
registerErrorClass("CardDeclinedError", CardDeclinedError);

/**
 * The bank follows a script with one letter for each call that it gets for an order:
 * o(k), d(eclined), s(ettled), f(ailed), n(ot found) and u(nknown).
 */
function bank(what: string, order: string, script: string): string {
  const n = call(`bank ${order}`);
  call(`${what} ${order}`);
  return script[n - 1] ?? "u";
}
/** Pays an order, and tells how it went. */
async function* payment(step: any, key: string, order: string, script: string, limit?: number, amount = 5): Steps {
  try {
    const paid = yield* step.effect(key, {
      effectId: order && `pay-${order}`,
      operation: PAY,
      input: { amount },
      retryIn: 1_000,
      maxAttempts: limit,
      lookup: async () => {
        const answer = bank("find", order, script);
        if (answer === "s") return { status: "settled", result: receipt(order) };
        if (answer === "f") return { status: "failed", error: new CardDeclinedError("no funds") };
        return { status: answer === "n" ? "not-found" : "unknown" };
      },
      perform: async () => {
        const answer = bank("charge", order, script);
        if (answer === "d") throw new CardDeclinedError("no funds");
        if (answer !== "o") throw new Error("timeout");
        return receipt(order);
      },
      failsOn: (err: unknown) => err instanceof CardDeclinedError,
    });
    return `${paid.id} ${paid.paidAt.getTime()}`;
  } catch (err) {
    if (err instanceof CardDeclinedError) return `declined ${err.reason}`;
    if (err instanceof WorkflowEffectError) return `${err.code} ${err.message}`;
    throw err;
  }
}
const receipt = (order: string) => ({ id: `ch-${order}`, paidAt: new Date(951_782_400_123) });
const PAY = "pay-v1";

const Desk = defineStore(
  "desk",
  { "~standard": { version: 1, vendor: "interop", validate: (value: any) => ({ value }) } } as any,
  {
    initial: (id: string) => ({
      label: `desk ${id}`,
      approved: false,
      by: null,
      inbox: [],
      openedAt: new Date(951_782_400_123),
      totals: new Map(),
      seen: new Set(),
    }),
  } as any
) as any;

const Gauge = defineStore(
  "gauge",
  { "~standard": { version: 1, vendor: "interop", validate: (value: any) => ({ value }) } } as any,
  { initial: () => ({ level: 1.5 }) } as any
) as any;

/** What a step that starts or joins an execution came to, as text. */
async function* told(result: Steps): Steps {
  try {
    const got = yield* result;
    if (got?.status === "timed-out") return "late";
    const done = got?.status === "completed" ? got.result : got;
    return done === undefined ? "nothing" : `${done.how} ${done.at.getTime()}`;
  } catch (err) {
    if (err instanceof OverdrawnError) return `overdrawn by ${err.by}`;
    if (err instanceof WorkflowStartError) return `${err.code} ${err.message}`;
    if (!(err instanceof WorkflowJoinError)) throw err;
    if (err.cause instanceof OverdrawnError) return `overdrawn by ${err.cause.by}`;
    return [err.code, err.message, err.reason ?? "-", err.source ?? "-", err.cause?.message ?? "-"].join("|");
  }
}

/** What code outside the workflows does to a store. */
const outside: Record<string, (runtime: any, id: string, arg: string) => Promise<unknown>> = {
  approve: (runtime, id, arg) =>
    runtime.stores.store(Desk, id).update((draft: any) => {
      draft.approved = true;
      draft.by = arg;
    }),
  push: (runtime, id, arg) => runtime.stores.store(Desk, id).update((draft: any) => void draft.inbox.push(arg)),
  delete: (runtime, id) => runtime.stores.deleteStore({ definition: Desk, id }),
};

const router = createWorkflowRouter({
  ...branchWorkflows({ call, Desk, payment, told, Overdrawn: OverdrawnError }),
  tour: workflow(async function* (step: any): Steps {
    const desk = step.store(Desk);
    const first = yield* desk.get("first");
    yield* desk.update("fill", (draft: any) => {
      draft.inbox.push("a", 'é"');
      draft.totals.set("paper", 9_007_199_254_740_993n);
      draft.seen.add("x");
      draft.openedAt = new Date(0);
    });
    const lost = yield* desk.updateFrom("lost", first, (draft: any) => void draft.inbox.push("lost"));
    const second = yield* desk.get("second");
    const third = yield* desk.updateFrom("third", second, (draft: any) => void draft.inbox.push("b"));
    const after = yield* desk.update("same", () => {});
    let by = 0;
    try {
      yield* desk.update("refused", (draft: any) => {
        draft.inbox.length = 0;
        throw new OverdrawnError(7);
      });
    } catch (err) {
      if (!(err instanceof OverdrawnError)) throw err;
      by = err.by;
    }
    const picked = yield* desk.select("picked", (state: any) => state.inbox.length);
    const kept = yield* desk.deleteFrom("keep", second);
    const last = yield* desk.get("last");
    const gone = yield* desk.deleteFrom("delete", last);
    const other = step.store(Desk, { id: "shared" });
    const made = yield* other.update("make", (draft: any) => void (draft.approved = true));
    const again = yield* desk.get("again");
    return [
      lost.updated, third.version, after.previousVersion, after.version, by, picked, kept.deleted, last.version,
      gone.deleted, made.version, again.version, again.state.label, again.state.inbox.length,
    ].join(" ");
  }),
  /** Each step has a value that can't be recorded. */
  unrecordable: workflow(async function* (step: any): Steps {
    const gauge = step.store(Gauge);
    const refused = async function* (steps: Steps): Steps {
      try {
        yield* steps;
        return "recorded";
      } catch (err: any) {
        if (err.name !== "WorkflowValueError") throw err;
        return `${err.code} ${err.stepKey}`;
      }
    };
    const said = [
      yield* refused(gauge.update("set", (draft: any) => void (draft.level = NaN))),
      yield* refused(gauge.select("read", (state: any) => state.level / 0)),
      yield* refused(gauge.when("wait", () => -Infinity)),
      yield* refused(gauge.take("take", () => NaN, (draft: any) => void (draft.level = 7))),
    ];
    return `${said.join(", ")}, ${(yield* gauge.get("get")).state.level}`;
  }),
  approval: workflow(async function* (step: any): Steps {
    const desk = step.store(Desk, { id: "7" });
    yield* desk.when("approved", (state: any) => state.approved);
    const by = yield* desk.when("by", (state: any) => state.by);
    yield* step.run("tell", () => void call(`tell ${by}`));
    return by;
  }),
  timed: workflow(async function* (step: any, event: any): Steps {
    const desk = step.store(Desk, { id: "7" });
    const seen = yield* desk.when("seen", (state: any) => state.inbox[1], { deadline: event.params.deadline });
    yield* step.delay("pause", 10);
    return seen.status === "matched" ? seen.value : "late";
  }),
  takes: workflow(async function* (step: any): Steps {
    const desk = step.store(Desk, { id: "7" });
    let got = "";
    for (let i = 0; i < 2; i++) {
      got += yield* desk.take(`take-${i}`, (state: any) => state.inbox[0], (draft: any) => void draft.inbox.shift());
    }
    return got;
  }),
  cancelled: workflow(async function* (step: any): Steps {
    const desk = step.store(Desk, { id: "7" });
    try {
      yield* desk.update("open", (draft: any) => void draft.inbox.push("open"));
      yield* desk.when("approved", (state: any) => state.approved);
      yield* desk.take("take", (state: any) => state.inbox[1], () => {});
    } catch (err) {
      if (err instanceof WorkflowCancelledError) yield* desk.update("close", (draft: any) => void (draft.by = "nobody"));
      throw err;
    }
  }),
  pay: workflow(async function* (step: any, event: any): Steps {
    const { order, amount, script, limit } = event.params;
    const said = yield* payment(step, "pay", order, script, limit, amount);
    yield* step.effect("tell", {
      effectId: `tell-${order}-${amount}`,
      operation: "tell",
      input: {},
      retryIn: 0,
      lookup: async () => ({ status: "unknown" }),
      perform: async () => void call(`tell ${said}`),
    });
    return said;
  }),
  doWork: workflow(async function* (step: any, event: any): Steps {
    const { howItGoes: how } = event.params;
    const at = yield* step.run("do", () => new Date(951_782_400_123));
    if (how === "waits") yield* step.delay("pause", 1_000);
    if (how === "fails") throw new OverdrawnError(7);
    if (how === "breaks") throw new Error("broken");
    return { how, at };
  }),
  quiet: workflow(async function* (step: any): Steps {
    yield* step.delay("pause", 500);
  }),
  parent: workflow(async function* (step: any, event: any): Steps {
    const { how, deadline, detached } = event.params;
    const target = { workflowId: "doWork", params: { howItGoes: how } };
    const options = deadline === undefined ? { detached } : { detached, deadline };
    const said = yield* told(step.call("work", target, options));
    yield* step.run("tell", () => void call(`tell ${said}`));
    return said;
  }),
  /** Lets the error of its child through. */
  middle: workflow(async function* (step: any, event: any): Steps {
    return yield* step.call("work", { workflowId: "doWork", params: { howItGoes: event.params.how } });
  }),
  top: workflow(async function* (step: any, event: any): Steps {
    return yield* told(step.call("middle", { workflowId: "middle", params: { how: event.params.how } }));
  }),
  family: workflow(async function* (step: any, event: any): Steps {
    const { deadline } = event.params;
    const { executionId: first } = yield* step.start("first", { workflowId: "doWork", params: { howItGoes: "waits" } });
    const { executionId: second } = yield* step.start("second", { workflowId: "quiet" }, { detached: true });
    const said = [
      yield* told(step.join("first-late", first, { deadline })),
      yield* told(step.join("first-done", first)),
      yield* told(step.join("again", first)),
      yield* told(step.join("second-done", second)),
      yield* told(step.join("in-time", second, { deadline })),
    ];
    return said.join(", ");
  }),
  joins: workflow(async function* (step: any, event: any): Steps {
    return yield* told(step.join("join", event.params.target));
  }),
  cleans: workflow(async function* (step: any): Steps {
    try {
      yield* step.start("on", { workflowId: "doWork", params: { howItGoes: "waits" } }, { detached: true });
      yield* step.call("work", { workflowId: "doWork", params: { howItGoes: "waits" } });
    } catch (err) {
      if (err instanceof WorkflowCancelledError) yield* step.start("late", { workflowId: "doWork", params: { howItGoes: "ok" } });
      throw err;
    }
  }),
} as any);

// The rows depend on which branch is first at a store, so only one runs at a time.
const wasm = bloodRouter?.({ call, change: () => "" }, 1);

/** One language's view of the file. It closes the connection after each use. */
async function withTypescript<T>(path: string, now: number, body: (runtime: any) => Promise<T>, retain?: unknown) {
  const db = createSqliteDb({ path });
  try {
    return await body(new SqliteRuntime(db, { clock: () => now, retain } as any));
  } finally {
    db.close();
  }
}

type Start = { workflowId: string; id: string; params?: Record<string, unknown> };

async function trigger(language: Language, path: string, start: Start, now = START) {
  if (language === "blood" && binary) return binary.run("trigger", path, String(now), start.workflowId, start.id, start.params ? JSON.stringify(start.params) : '{"$type":"undefined"}');
  await withTypescript(path, now, (runtime) =>
    createLocalSdk<any>(runtime as Runtime).trigger({ workflowId: start.workflowId, params: start.params, executionId: start.id } as any)
  );
}

type Periods = { completed?: number; failed?: number; cancelled?: number; pruneExecutionStores?: boolean };

/** What the clients answer about an execution that is pruned. The text is the same in Blood. */
async function whatIsLeft(runtime: any, id: string, workflowId: string): Promise<string> {
  const sdk = createLocalSdk<any>(runtime as Runtime);
  const refusal = (idempotent: boolean) =>
    sdk.trigger({ workflowId, executionId: id, idempotent } as any).then(
      () => "accepted",
      (err: any) => `${err.code} ${err.message}`
    );
  const seen = (await sdk.poll(id)) as any;
  const poll = seen?.status === "pruned" ? `${seen.workflowId} ${seen.terminalStatus} at ${seen.prunedAt}` : seen?.status;
  const cancel = ((await sdk.cancel(id, { force: true })) as any).status;
  const cleared = ((await sdk.clearDivergence(id)) as any).status === "cleared";
  const listed = (await sdk.list()).executions.length;
  const pruned = (await sdk.list({ status: "pruned" })).executions.length;
  return `left of ${id}: ${poll}, ${cancel}, ${await refusal(false)}, ${await refusal(true)}, ${cleared}, ${listed}, ${pruned}`;
}

/** Something that happens before a delivery. */
type Happening =
  | { store: string; id: string; arg?: string }
  | { cancel: string; force?: boolean }
  /** What a worker leaves that dies between the record of an effect and the call. */
  | { begins: string; amount: number }
  /** A late worker, or an operator, settles an effect. */
  | { settles: string; paid: string }
  /** Retention removes the executions of a workflow, by the end that has a period. */
  | ({ prunes: string } & Periods)
  /** Like `prunes`, by a TypeScript process that dies between the tombstone and the cleanup. */
  | ({ prunesHalf: string } & Periods)
  /** Notes what a client gets for an execution that is pruned. */
  | { looksAt: string; workflowId: string }
  | { starts: Start }
  /** The worker dies after it started a child for the step. */
  | { startsAndDies: { stepKey: string; workflowId: string; how: string } }
  /** The execution is cancelled after the worker took the lease, so the delivery doesn't know. */
  | { cancelsLate: true; force: boolean }
  /** The worker takes the lease and dies, and the lease has to expire. */
  | { dies: true }
  /** Like `dies`, after the step has changed its own tables. The native Blood has one write for both. */
  | { losesRecord: true }
  /** The worker comes this much later. */
  | { passes: number };

async function happen(language: Language, path: string, now: number, what: Happening) {
  if ("store" in what) {
    if (language === "blood" && binary) return binary.run("store", path, String(now), what.store, what.id, what.arg ?? "");
    return withTypescript(path, now, (runtime) => outside[what.store]!(runtime, what.id, what.arg ?? ""));
  }
  if ("starts" in what) return trigger(language, path, what.starts, now);
  if ("prunes" in what || "prunesHalf" in what) {
    const { completed, failed, cancelled, pruneExecutionStores } = what;
    const workflowId = "prunes" in what ? what.prunes : what.prunesHalf;
    if (language === "blood" && binary && "prunes" in what) {
      const periods = [completed, failed, cancelled].map((period) => String(period ?? "-"));
      return binary.run("prune", path, String(now), workflowId, ...periods, String(pruneExecutionStores ?? false));
    }
    const retain = { workflows: { [workflowId]: { completed, failed, cancelled, pruneExecutionStores } } };
    return withTypescript(
      path,
      now,
      async (runtime) => {
        if ("prunesHalf" in what) return runtime.executions.prune({ retain: runtime.retain, limit: 100 });
        const { errors } = await runtime.prune();
        if (errors.length > 0) throw errors[0];
      },
      retain
    );
  }
  if ("looksAt" in what) {
    if (language === "blood" && binary) return binary.run("look", path, callsPath, String(now), what.looksAt, what.workflowId);
    return withTypescript(path, now, async (runtime) => void call(await whatIsLeft(runtime, what.looksAt, what.workflowId)));
  }
  if ("begins" in what) {
    if (language === "blood" && binary) return binary.run("begin", path, String(now), what.begins, String(what.amount));
    return withTypescript(path, now, (runtime) =>
      runtime.effects.begin({ effectId: `pay-${what.begins}`, operation: PAY, input: { amount: what.amount }, executionId: "x", stepKey: "pay" })
    );
  }
  if ("settles" in what) {
    if (language === "blood" && binary) return binary.run("settle", path, String(now), what.settles, what.paid);
    return withTypescript(path, now, (runtime) =>
      runtime.effects.settle({ effectId: `pay-${what.settles}`, operation: PAY, status: "settled", result: receipt(what.paid) })
    );
  }
  if ("cancel" in what) {
    if (language === "blood" && binary) return binary.run("cancel", path, String(now), what.cancel, String(what.force ?? false));
    return withTypescript(path, now, (runtime) => runtime.executions.cancel({ executionId: what.cancel, reason: "stop", force: what.force }));
  }
}

async function deliver(language: Language, path: string, now: number, id: string, happenings: Happening[], whole: boolean) {
  const how = happenings.some((what) => "dies" in what) ? "dies" : happenings.some((what) => "losesRecord" in what) ? "losesRecord" : "runs";
  const child = happenings.flatMap((what) => ("startsAndDies" in what ? [what.startsAndDies] : []))[0];
  const late = happenings.flatMap((what) => ("cancelsLate" in what ? [what] : []))[0];
  if (language === "blood" && binary) {
    if (child) return binary.run("start", path, callsPath, String(now), id, child.stepKey, child.workflowId, child.how);
    if (late) return binary.run("late", path, callsPath, String(now), id, String(late.force));
    return binary.run(how === "runs" ? "deliver" : "claim", path, callsPath, String(now), id, String(whole));
  }
  await withTypescript(path, now, async (runtime) => {
    const [lease] = await runtime.executions.claimDue({ limit: 1, duration: 30_000, filter: { executionIds: [id] } });
    if (child) {
      const { stepKey, workflowId, how } = child;
      await runtime.executions.start({ requestId: { executionId: id, stepKey }, workflowId, params: { howItGoes: how } });
      return;
    }
    if (how === "dies") return;
    const { workflowId, executionId, params, context, cancellation } = await runtime.executions.get(id);
    if (late) await runtime.executions.cancel({ executionId: id, reason: "stop", force: late.force });
    if (how === "losesRecord") {
      runtime.heap.writeStep = async () => {
        throw new Error("the worker died");
      };
    }
    const workflows = language === "blood" ? wasm : router;
    const runner = new WorkflowRunner(runtime as Runtime, { router: workflows as any, logger: quiet });
    try {
      const outcome = await runner.run({ workflowId, executionId, params, context }, {
        lease,
        signal: new AbortController().signal,
        // It has passed, so the delivery runs one step.
        ...(whole ? {} : { deadline: now }),
        ...(cancellation ? { cancellation } : {}),
      });
      if (late?.force) throw new Error("A revoked delivery returned an outcome");
      await runtime.executions.acknowledge({ lease, outcome });
    } catch (err) {
      if (late?.force && InfrastructureError.is(err) && err.cause instanceof Error && err.cause.name === "LeaseLostError") {
        return;
      }
      if (how !== "losesRecord") throw err;
    }
  });
}

/** Blood says why a value can't be recorded in other words. */
const withoutWhy = (text: unknown) =>
  typeof text === "string" ? text.replace(/(is not a durable value): (?:[^"\\]|\\.)*/g, "$1") : text;
/** Only TypeScript records a stack. */
const withoutStack = (text: unknown) =>
  typeof text === "string" ? text.replace(/,"stack":"(?:[^"\\]|\\.)*"/g, "") : text;

const TABLES: [table: string, order: string][] = [
  ["executions", "rowid"],
  ["step_responses", "(SELECT rowid FROM executions e WHERE e.execution_id = step_responses.execution_id), step_key, step_attempt"],
  ["stores", "store_name, store_id"],
  ["store_applied_steps", "store_name, store_id, execution_id, step_key"],
  ["store_waiters", "store_name, store_id, execution_id, step_key"],
  ["start_requests", "(SELECT rowid FROM executions e WHERE e.execution_id = caller_execution_id), step_key"],
  ["join_waiters", "(SELECT rowid FROM executions e WHERE e.execution_id = join_waiters.execution_id), step_key"],
  ["effects", "effect_id"],
  ["effect_conflicts", "effect_id, conflicting_result"],
  ["effect_waiters", "effect_id, execution_id, step_key"],
];

/** All rows as text. Each random ID has a number, in the order in which they appear. */
function read(path: string, inOrder: boolean): string[] {
  const db = createSqliteDb({ path });
  const lines: string[] = [];
  for (const [table, order] of TABLES) {
    for (const found of db.query<any>(`SELECT * FROM ${table} ORDER BY ${order}`).all() as any[]) {
      // The scenes look for these columns in this order. A Durable Object has another one.
      const { execution_id, workflow_id, params, context, status, outcome, ...rest } = found;
      const row = table === "executions"
        ? { execution_id, workflow_id, params, context, status, outcome, ...rest }
        : found;
      // Blood can't see which parts of a state a closure reads, so it waits for all of it.
      delete row.read_paths;
      for (const key of Object.keys(row)) row[key] = withoutWhy(withoutStack(row[key]));
      lines.push(`${table} ${JSON.stringify(row)}`);
    }
  }
  const check = db.query<any>("PRAGMA integrity_check").get()!;
  if (Object.values(check)[0] !== "ok") throw new Error(`the file is damaged: ${JSON.stringify(check)}`);
  db.close();
  const calls = readFileSync(callsPath, "utf8").split("\n");
  // Branches make their calls in any order.
  lines.push(`calls: ${(inOrder ? calls : calls.sort()).join(" ")}`);
  const ids = new Map<string, string>();
  return lines.map((line) =>
    line.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, (id) => {
      if (!ids.has(id)) ids.set(id, `<id ${ids.size + 1}>`);
      return ids.get(id)!;
    })
  );
}

type Scene = {
  name: string;
  starts: Start[];
  /** What happens before the delivery with this number. It can also come when nothing is due. */
  before?: Partial<Record<number, Happening[]>>;
  /** What happens when nothing is due any more, each by the next language of the plan. */
  lastly?: Happening[];
  /** What the first execution has to end with, so that a scene can't pass by doing nothing. */
  ends: string;
  /** Texts that other rows or the calls have to contain. */
  also?: string[];
  /** Changes the language only next to this delivery. A long scene takes too long otherwise. */
  around?: number;
  /** Run until the workflow suspends. Calls in different branches can arrive in either order. */
  whole?: boolean;
};

type Plan = { first: Language; language: (delivery: number) => Language };

async function play(scene: Scene, plan: Plan, history?: GraphHistory): Promise<{ lines: string[]; deliveries: number }> {
  const dir = mkdtempSync(join(tmpdir(), "durable-interop-"));
  const path = join(dir, "x.db");
  callsPath = join(dir, "calls");
  appendFileSync(callsPath, "");
  try {
    for (const start of scene.starts) await trigger(plan.first, path, start);
    let now = START;
    let deliveries = 0;
    let lastly = scene.lastly ?? [];
    for (; deliveries < 80; deliveries++) {
      const language = plan.language(deliveries);
      const happenings = scene.before?.[deliveries] ?? [];
      for (const what of happenings) await happen(language, path, now, what);
      for (const what of happenings) if ("passes" in what) now += what.passes;
      const db = createSqliteDb({ path });
      let due: { execution_id: string; next_claim_at: number } | undefined;
      try {
        due = db.query<{ execution_id: string; next_claim_at: number }>(
          "SELECT execution_id, next_claim_at FROM executions WHERE next_claim_at IS NOT NULL ORDER BY next_claim_at, rowid LIMIT 1"
        ).get();
        history?.observe(db, deliveries, due?.execution_id, readFileSync(callsPath, "utf8"));
      } finally {
        db.close();
      }
      if (!due) {
        if (lastly.length === 0) break;
        for (const [i, what] of lastly.entries()) await happen(plan.language(deliveries + i), path, now, what);
        lastly = [];
        continue;
      }
      now = Math.max(now, Number(due.next_claim_at));
      await deliver(language, path, now, due.execution_id, happenings, scene.whole ?? false);
    }
    if (deliveries === 80) throw new Error(scene.name + " did not settle in 80 deliveries");
    return { lines: read(path, !scene.whole), deliveries };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

let failures = 0;
let runs = 0;
const other = (language: Language): Language => (language === "ts" ? "blood" : "ts");

async function compareAll(scene: Scene) {
  if (only && !new RegExp(only).test(scene.name)) return;
  const base = await play(scene, { first: "ts", language: () => "ts" });
  const has = (text: string) => base.lines.some((line) => line.includes(text));
  let ok = base.lines[0]!.includes(scene.ends) && (scene.also ?? []).every(has) && Math.max(0, ...Object.keys(scene.before ?? {}).map(Number)) <= base.deliveries;
  if (!ok) {
    console.log(`FAIL ${scene.name}: TypeScript ends with\n  ${base.lines.join("\n  ")}\n  after ${base.deliveries} deliveries`);
    failures++;
  }
  const plans: [string, Plan][] = [
    ["Blood alone", { first: "blood", language: () => "blood" }],
    ["in turns, TypeScript first", { first: "ts", language: (n) => (n % 2 ? "blood" : "ts") }],
    ["in turns, Blood first", { first: "blood", language: (n) => (n % 2 ? "ts" : "blood") }],
  ];
  for (const first of ["ts", "blood"] as const) {
    for (let n = 1; n < base.deliveries; n++) {
      if (scene.around !== undefined && n !== scene.around && n !== scene.around + 1) continue;
      plans.push([`${n} deliveries in ${first}, then the other`, { first, language: (k) => (k < n ? first : other(first)) }]);
    }
  }
  for (const [what, plan] of plans) {
    runs++;
    const got = await play(scene, plan).catch((err) => ({ lines: [String(err)], deliveries: 0 }));
    const missing = base.lines.filter((line) => !got.lines.includes(line));
    const extra = got.lines.filter((line) => !base.lines.includes(line));
    if (missing.length === 0 && extra.length === 0) continue;
    failures++;
    ok = false;
    console.log(`FAIL ${scene.name}: ${what}`);
    for (const line of missing) console.log(`  - ${line.slice(0, 1500)}`);
    for (const line of extra) console.log(`  + ${line.slice(0, 1500)}`);
  }
  await finishScene?.();
  console.log(`${ok ? "ok" : "FAIL"} ${scene.name}: ${base.deliveries} deliveries, ${plans.length} ways to share them`);
}

const one = (workflowId: string, params?: Record<string, unknown>): Start[] => [{ workflowId, id: "x", params }];
const push = (arg: string): Happening => ({ store: "push", id: "7", arg });
const approve: Happening = { store: "approve", id: "7", arg: "ann" };

const pay = (script: string, more: Record<string, unknown> = {}, id = "x"): Start => ({
  workflowId: "pay",
  id,
  params: { order: "7", amount: 5, script, ...more },
});
const PAID = '\\"ch-7 951782400123\\"';

const scenes: Scene[] = [
  { name: "every operation on a store", starts: one("tour"), ends: '\\"false 2 2 3 7 3 false 3 true 1 0 desk x 0\\"' },
  ...[0, 1, 2, 4, 5, 8, 10, 11].map((n) => ({
    name: `a worker dies after its change of a store, in delivery ${n}`,
    starts: one("tour"),
    before: { [n]: [{ losesRecord: true } as const] },
    around: n,
    ends: '\\"false 2 2 3 7 3 false 3 true 1 0 desk x 0\\"',
  })),
  {
    name: "values that can't be recorded",
    starts: one("unrecordable"),
    ends: "INVALID_STEP_VALUE set, INVALID_STEP_VALUE read, INVALID_STEP_VALUE wait, INVALID_STEP_VALUE take, 1.5",
  },
  { name: "a wait for a store", starts: one("approval"), before: { 1: [approve] }, ends: '\\"ann\\"' },
  { name: "a store that has what is waited for", starts: one("approval"), before: { 0: [approve] }, ends: '\\"ann\\"' },
  {
    name: "a store that is deleted during a wait",
    starts: one("approval"),
    before: { 1: [{ store: "delete", id: "7" }], 2: [approve] },
    ends: '\\"ann\\"',
  },
  { name: "a worker dies in a wait", starts: one("approval"), before: { 0: [{ dies: true }], 2: [approve, { dies: true }] }, ends: '\\"ann\\"' },
  { name: "a wait whose deadline passes", starts: one("timed", { deadline: START + 500 }), ends: '\\"late\\"' },
  { name: "a wait whose deadline has passed", starts: one("timed", { deadline: START - 5 }), ends: '\\"late\\"' },
  {
    name: "a change before the deadline",
    starts: one("timed", { deadline: START + 500 }),
    before: { 1: [push("a")], 2: [push("b")] },
    ends: '\\"b\\"',
  },
  {
    name: "a change that doesn't end the wait before its deadline",
    starts: one("timed", { deadline: START + 500 }),
    before: { 1: [push("a")] },
    ends: '\\"late\\"',
  },
  {
    name: "a queue with two takers",
    starts: [{ workflowId: "takes", id: "x" }, { workflowId: "takes", id: "y" }],
    before: { 2: [push("a")], 5: [push("b"), push("c")], 8: [push("d")] },
    ends: "completed",
  },
  ...[0, 1].map((n) => ({
    name: `a worker dies after it took item ${n}`,
    starts: one("takes"),
    before: { 0: [push("a"), push("b"), push("c")], [n]: [...(n === 0 ? [push("a"), push("b"), push("c")] : []), { losesRecord: true } as const] },
    ends: '\\"ab\\"',
  })),
  ...[0, 1, 2, 3].map((n) => ({
    name: `a cancellation before delivery ${n} of a wait for a store`,
    starts: one("cancelled"),
    before: { ...(n > 2 ? { 2: [approve] } : {}), [n]: [{ cancel: "x" } as const] },
    ends: "cancelled",
  })),
  { name: "a new effect", starts: [pay("o")], ends: PAID },
  { name: "an effect that is declined", starts: [pay("d")], ends: "declined no funds" },
  { name: "an effect whose answer is lost", starts: [pay("us")], ends: PAID },
  { name: "an effect that a lookup finds declined", starts: [pay("uf")], ends: "declined no funds" },
  { name: "an effect that wasn't made", starts: [pay("uno")], ends: PAID },
  { name: "an effect that isn't made for long", starts: [pay("unuuuno")], ends: PAID },
  { name: "an effect that gives up", starts: [pay("uuu", { limit: 3 })], ends: "EFFECT_OUTCOME_UNKNOWN" },
  { name: "an effect that gives up at once", starts: [pay("u", { limit: 1 })], ends: "after 1 attempt" },
  { name: "an effect without an ID", starts: [pay("o", { order: "" })], ends: "INVALID_EFFECT_REQUEST" },
  { name: "an effect with a limit of 0", starts: [pay("o", { limit: 0 })], ends: "maxAttempts" },
  { name: "two executions with one effect", starts: [pay("uno"), pay("uno", {}, "y")], ends: PAID },
  { name: "an effect ID for two payments", starts: [pay("o"), pay("o", { amount: 6 }, "y")], ends: PAID },
  { name: "a declined effect in two executions", starts: [pay("d"), pay("d", {}, "y")], ends: "declined" },
  {
    name: "a worker dies before it makes an effect",
    starts: [pay("no")],
    before: { 0: [{ begins: "7", amount: 5 }, { dies: true }] },
    ends: PAID,
  },
  { name: "a worker dies in the wait for an effect", starts: [pay("us")], before: { 1: [{ dies: true }] }, ends: PAID },
  { name: "a worker dies before it records an effect", starts: [pay("o")], before: { 0: [{ losesRecord: true }] }, ends: PAID },
  { name: "an effect that is settled during the wait", starts: [pay("u")], before: { 1: [{ settles: "7", paid: "7" }] }, ends: PAID },
  {
    name: "an effect that is settled twice",
    starts: [pay("o")],
    before: { 1: [{ settles: "7", paid: "8" }, { settles: "7", paid: "8" }, { settles: "7", paid: "7" }] },
    ends: PAID,
  },
  {
    name: "a payment of a declined effect",
    starts: [pay("d")],
    before: { 1: [{ settles: "7", paid: "7" }] },
    ends: "declined",
  },
  ...[0, 1, 2].map((n) => ({
    name: `a cancellation before delivery ${n} of an effect`,
    starts: [pay("uuo")],
    before: { [n]: [{ cancel: "x" } as const] },
    ends: "cancelled",
  })),
  ...["ok", "waits", "fails", "breaks"].map((how) => ({
    name: `a call of a child that ${how}`,
    starts: one("parent", { how }),
    ends: { ok: "ok 951782400123", waits: "waits 951782400123", fails: "overdrawn by 7", breaks: "JOINED_EXECUTION_FAILED" }[how]!,
  })),
  { name: "a detached call", starts: one("parent", { how: "waits", detached: true }), ends: "waits 951" },
  { name: "a call that ends before its deadline", starts: one("parent", { how: "waits", deadline: START + 5_000 }), ends: "waits 951" },
  { name: "a call whose deadline passes", starts: one("parent", { how: "waits", deadline: START + 500 }), ends: "late" },
  { name: "a call whose deadline has passed", starts: one("parent", { how: "waits", deadline: START - 5 }), ends: "late" },
  { name: "a timed call of a child that fails", starts: one("parent", { how: "fails", deadline: START + 500 }), ends: "overdrawn by 7" },
  { name: "a call of a child whose child fails", starts: one("top", { how: "fails" }), ends: "failed: Joined execution" },
  { name: "started children, joined in every way", starts: one("family", { deadline: START + 200 }), ends: "late, waits 951782400123, waits 951782400123, nothing, nothing" },
  { name: "a join of a missing execution", starts: one("joins", { target: "nobody" }), ends: "JOIN_TARGET_NOT_FOUND" },
  { name: "a join of itself", starts: one("joins", { target: "x" }), ends: "JOIN_SELF" },
  {
    name: "a join of a pruned execution",
    starts: [{ workflowId: "quiet", id: "y" }],
    lastly: [{ prunes: "quiet", completed: 0 }, { starts: { workflowId: "joins", id: "x", params: { target: "y" } } }],
    ends: '"params":""',
    also: ["JOIN_TARGET_PRUNED"],
  },
  {
    name: "an execution that another one joins is pruned after the join is recorded",
    starts: [{ workflowId: "joins", id: "x", params: { target: "y" } }, { workflowId: "doWork", id: "y", params: { howItGoes: "waits" } }],
    before: { 4: [{ prunes: "doWork", completed: 0 }, { looksAt: "y", workflowId: "doWork" }] },
    lastly: [{ prunes: "doWork", completed: 0 }, { looksAt: "y", workflowId: "doWork" }],
    ends: "waits 951",
    also: ["left of y: completed, completed", "left of y: doWork completed at"],
  },
  {
    name: "an execution whose joiner was cancelled is pruned",
    starts: [{ workflowId: "joins", id: "x", params: { target: "y" } }, { workflowId: "quiet", id: "y" }],
    before: { 1: [{ cancel: "x", force: true }] },
    lastly: [{ prunes: "quiet", completed: 0 }],
    ends: "cancelled",
    also: ['"execution_id":"y","workflow_id":"quiet","params":""'],
  },
  ...[true, false].map((pruneExecutionStores) => ({
    name: `a pruned execution whose own stores ${pruneExecutionStores ? "go" : "stay"}`,
    starts: one("tour"),
    lastly: [{ prunes: "tour", completed: 0, pruneExecutionStores }, { looksAt: "x", workflowId: "tour" }],
    around: 2,
    ends: `"prune_cleanup_pending":0,"prune_execution_stores":${pruneExecutionStores ? 1 : 0}`,
    also: ["left of x: tour completed at"],
  })),
  {
    name: "a tombstone that TypeScript left unfinished",
    starts: one("tour"),
    lastly: [
      { prunesHalf: "tour", completed: 0, pruneExecutionStores: true },
      { looksAt: "x", workflowId: "tour" },
      { prunes: "tour" },
      { looksAt: "x", workflowId: "tour" },
    ],
    around: 2,
    ends: '"prune_cleanup_pending":0,"prune_execution_stores":1',
    also: ["left of x: tour completed at"],
  },
  {
    name: "a wait for a store that is pruned",
    starts: [{ workflowId: "approval", id: "x" }, { workflowId: "quiet", id: "7" }],
    before: { 3: [{ prunes: "quiet", completed: 0, pruneExecutionStores: true }], 4: [approve] },
    ends: '\\"ann\\"',
    also: ['"execution_id":"7","workflow_id":"quiet","params":""'],
  },
  {
    name: "a wait for a store whose cleanup TypeScript left",
    starts: [{ workflowId: "approval", id: "x" }, { workflowId: "quiet", id: "7" }],
    before: { 3: [{ prunesHalf: "quiet", completed: 0, pruneExecutionStores: true }, { prunes: "quiet" }], 4: [approve] },
    ends: '\\"ann\\"',
  },
  {
    name: "pruned children",
    starts: one("family", { deadline: START + 200 }),
    lastly: [{ prunes: "doWork", completed: 0 }, { prunes: "quiet", completed: 0 }],
    ends: "late, waits 951782400123",
    also: ['"workflow_id":"doWork","params":""'],
  },
  {
    name: "a pruned parent",
    starts: one("family", { deadline: START + 200 }),
    lastly: [{ prunes: "family", completed: 0 }, { looksAt: "x", workflowId: "family" }],
    ends: '"params":"","context":"","status":"completed","outcome":null',
    also: ["left of x: family completed at"],
  },
  {
    name: "a pruned payment, whose effect stays",
    starts: [pay("d")],
    lastly: [{ prunes: "pay", completed: 0 }],
    ends: '"pruned_at":17',
  },
  {
    name: "a period that isn't over, and one for another end",
    starts: one("quiet"),
    lastly: [{ prunes: "quiet", completed: 1, failed: 0, cancelled: 0 }],
    ends: '"pruned_at":null',
  },
  {
    name: "a failed execution is pruned",
    starts: one("doWork", { howItGoes: "fails" }),
    lastly: [{ prunes: "doWork", failed: 0 }, { looksAt: "x", workflowId: "doWork" }],
    ends: '"status":"failed","outcome":null',
    also: ["left of x: doWork failed at"],
  },
  ...[true, false].map((force) => ({
    name: `an execution that was cancelled${force ? " by force" : ""} is pruned`,
    starts: one("cleans"),
    before: { [force ? 1 : 0]: [{ cancel: "x", force } as const] },
    ends: "cancelled",
    lastly: [{ prunes: "cleans", cancelled: 0 }, { looksAt: "x", workflowId: "cleans" }] as Happening[],
    also: ["left of x: cleans cancelled at"],
  })),
  {
    name: "a join of an execution that is cancelled",
    starts: [{ workflowId: "joins", id: "x", params: { target: "y" } }, { workflowId: "doWork", id: "y", params: { howItGoes: "waits" } }],
    before: { 3: [{ cancel: "y" }] },
    ends: "was cancelled: stop|stop|-",
  },
  {
    name: "a join of an execution that is cancelled by force",
    starts: [{ workflowId: "joins", id: "x", params: { target: "y" } }, { workflowId: "doWork", id: "y", params: { howItGoes: "waits" } }],
    before: { 3: [{ cancel: "y", force: true }] },
    ends: "was cancelled: stop|stop|-",
  },
  {
    name: "two executions that join one",
    starts: [
      { workflowId: "joins", id: "x", params: { target: "z" } },
      { workflowId: "joins", id: "y", params: { target: "z" } },
      { workflowId: "doWork", id: "z", params: { howItGoes: "waits" } },
    ],
    ends: "waits 951",
  },
  ...["call", "start"].map((kind) => ({
    name: `a worker dies after it started a child for a ${kind}`,
    starts: one(kind === "call" ? "parent" : "family", { how: "waits", deadline: START + 200 }),
    before: { 0: [{ startsAndDies: { stepKey: kind === "call" ? "work" : "first", workflowId: "doWork", how: "waits" } }] },
    ends: "waits 951",
  })),
  {
    name: "a worker dies after it started another child",
    starts: one("parent", { how: "ok" }),
    before: { 0: [{ startsAndDies: { stepKey: "work", workflowId: "doWork", how: "waits" } }] },
    ends: "START_REQUEST_MISMATCH",
  },
  {
    name: "a child that is pruned before its parent records the start",
    starts: one("parent", { how: "ends" }),
    before: {
      0: [{ startsAndDies: { stepKey: "work", workflowId: "doWork", how: "ends" } }],
      2: [{ prunes: "doWork", completed: 0 }],
    },
    ends: "JOIN_TARGET_PRUNED",
    also: ['"workflow_id":"doWork","params":""'],
  },
  { name: "a worker dies in a join", starts: one("parent", { how: "waits" }), before: { 1: [{ dies: true }], 4: [{ dies: true }] }, ends: "waits 951" },
  ...[0, 1, 2, 3, 4, 5].flatMap((n) =>
    [false, true].map((force) => ({
      name: `a cancellation${force ? " by force" : ""} before delivery ${n} of a parent`,
      starts: one("cleans"),
      before: { [n]: [{ cancel: "x", force } as const] },
      ends: "cancelled",
    }))
  ),
  ...[0, 1].flatMap((n) =>
    [false, true].map((force) => ({
      name: `a cancellation${force ? " by force" : ""} during delivery ${n} of a parent`,
      starts: one("cleans"),
      before: { [n]: [{ cancelsLate: true, force } as const] },
      ends: "cancelled",
    }))
  ),
];
/** A worker of each language works on the same file at the same time, with whole deliveries. */
async function shareFile(count: number) {
  const name = "two workers at once";
  if (only && !new RegExp(only).test(name)) return;
  const dir = mkdtempSync(join(tmpdir(), "durable-interop-"));
  const path = join(dir, "x.db");
  const db = createSqliteDb({ path });
  try {
    const runtime = new SqliteRuntime(db) as any;
    const sdk = createLocalSdk<any>(runtime as Runtime);
    for (let i = 0; i < count; i++) await sdk.trigger({ workflowId: "sharesState", executionId: `x${i}` } as any);
    const runner = new WorkflowRunner(runtime as Runtime, { router: router as any, logger: quiet });
    const rows = (sql: string) => db.query<any>(sql).all() as any[];
    await binary.work(path, 60_000, async () => {
      const until = Date.now() + 60_000;
      while (Date.now() < until && rows("SELECT 1 FROM executions WHERE status <> 'completed'").length > 0) {
        for (const lease of await runtime.executions.claimDue({ limit: 1, duration: 30_000 })) {
          const { workflowId, executionId, params, context } = await runtime.executions.get(lease.executionId);
          const outcome = await runner.run({ workflowId, executionId, params, context }, { lease, signal: new AbortController().signal });
          await runtime.executions.acknowledge({ lease, outcome });
        }
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
    });
    const ended = rows("SELECT status, outcome, divergence_message FROM executions WHERE workflow_id = 'sharesState'");
    const results = ended.map((row) => (row.status === "completed" ? JSON.parse(row.outcome).result : `${row.status} ${row.divergence_message}`) as string);
    const children = rows("SELECT 1 FROM executions WHERE workflow_id = 'doWork' AND status = 'completed'").length;
    const waiters = rows("SELECT execution_id FROM store_waiters UNION ALL SELECT execution_id FROM join_waiters").length;
    const intact = Object.values(rows("PRAGMA integrity_check")[0])[0];
    runs++;
    const mixed = results.filter((text) => text.slice(0, 3).includes("t") && text.slice(0, 3).includes("b")).length;
    const right = results.every((text) => /^[tb]{3} x ok 951782400123 0 0 2$/.test(text));
    const ok = results.length === count && right && children === count && waiters === 0 && intact === "ok" && mixed > 0;
    if (!ok) failures++;
    console.log(`${ok ? "ok" : "FAIL"} ${name}: ${count} executions, ${mixed} of them run by both languages, ${children} children, ${waiters} waiters left, integrity ${intact}`);
    if (!ok) console.log([...new Set(results)].join("\n"));
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Switch workers before and after the decision, checking the saved steps at every handoff. */
async function checkGraphHandoffs() {
  let count = 0;
  let differentRecords = 0;
  let differentCalls = 0;
  let differentWinners = 0;
  for (const crash of [0, 1, 2, 3, 4, 5, 6]) {
    for (const approves of [false, true]) {
      const name = `a graph handoff after a crash in delivery ${crash}${approves ? " with approval" : ""}`;
      if (only && !new RegExp(only).test(name)) continue;
      const scene: Scene = {
        name,
        starts: one("news", { script: "uuuuuu", patience: 200 }),
        before: { [crash]: [{ dies: true }], [crash + 1]: approves ? [approve] : [] },
        ends: "completed",
      };
      const start = count;
      let typescript: { records: string; calls: string; winner: number } | undefined;
      async function run(first: Language, language: Plan["language"], description: string) {
        const history = new GraphHistory(crash, approves);
        try {
          const result = await play(scene, { first, language }, history);
          const decision = history.decision;
          if (!decision || decision.delivery >= result.deliveries) {
            throw new Error("The graph needs a delivery after the race decision");
          }
          // The first run stays in TypeScript. Count differences from its schedule
          // separately from violations of the history in the current execution.
          const records = JSON.stringify(result.lines.filter((line) => !line.startsWith("calls:")));
          typescript ??= { records, calls: decision.calls, winner: decision.index };
          if (records !== typescript.records) differentRecords++;
          if (decision.calls !== typescript.calls) differentCalls++;
          if (decision.index !== typescript.winner) differentWinners++;
          count++;
          return { records, calls: decision.calls, decidedAt: decision.delivery, deliveries: result.deliveries };
        } catch (error) {
          throw new Error(`${name}, ${description}: ${error}`, { cause: error });
        }
      }
      for (const first of ["ts", "blood"] as const) {
        const base = await run(first, () => first, first);
        await run(first, (i) => (i % 2 ? other(first) : first), `alternating from ${first}`);
        for (let n = 1; n < base.deliveries; n++) {
          const what = `${n} deliveries in ${first}`;
          const got = await run(first, (i) => (i < n ? first : other(first)), what);
          if (n >= base.decidedAt && (got.records !== base.records || got.calls !== base.calls)) {
            throw new Error(`${name}, ${what}: replay after the decision changed the records or calls`);
          }
        }
      }
      await finishScene?.();
      console.log(`ok ${name}: ${count - start} runs`);
    }
  }
  if (count) {
    console.log(`Checked ${count} graph runs against their saved history`);
    console.log(`Compared with TypeScript alone, ${differentRecords} runs had different rows, ${differentCalls} had different calls and ${differentWinners} had different winners`);
  }
  return count;
}

/** Makes all comparisons, and returns how many of them are different. */
export async function main(): Promise<number> {
  for (const scene of [...scenes, ...branchScenes(START)]) await compareAll(scene);
  if (binary) await shareFile(100);
  const handoffs = await checkGraphHandoffs();
  if (!runs && !handoffs) {
    throw new Error(`No comparisons matched "${only ?? ""}"`);
  }
  if (runs) console.log(`${runs} runs compared, ${failures} different`);
  return failures;
}

if (import.meta.main) process.exit((await main()) === 0 ? 0 : 1);
