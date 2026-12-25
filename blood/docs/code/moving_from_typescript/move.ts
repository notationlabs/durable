/**
 * Moves the executions of place-order.ts to the worker in main.blood while they wait, and
 * then the other way round, and compares the ends. From the folder `blood`:
 *
 *   blood build moving_from_typescript.main -o /tmp/moving
 *   bun docs/code/moving_from_typescript/move.ts /tmp/moving
 */
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock } from "bun:test";
import { WorkflowRunner, type Runtime } from "../../../../packages/core/src/index";
import * as sdk from "../../../../packages/sdk/src/index";
import { createSqliteDb } from "../../../../packages/sqlite-runtime/src/bun";
import { SqliteRuntime } from "../../../../packages/sqlite-runtime/src/index";

// The packages of the repository aren't built, so the import in place-order.ts gets their source.
mock.module("@notation/durable", () => sdk);
const { placeOrder } = await import("./place-order.ts");

const [binary] = process.argv.slice(2);
if (!binary) throw new Error("usage: move.ts BINARY");
const WAIT = 2 * 24 * 60 * 60 * 1000 + 60_000;
const IDS = ["order-42", "remote-7"];
const logger = { info() {}, warn() {}, debug() {}, error: console.error } as any;
const router = sdk.createWorkflowRouter({ "place-order": placeOrder });

async function typescript<T>(path: string, now: number, body: (runtime: SqliteRuntime) => Promise<T>) {
  const db = createSqliteDb({ path });
  try {
    return await body(new SqliteRuntime(db, { clock: () => now }));
  } finally {
    db.close();
  }
}

const trigger = (path: string, now: number) =>
  typescript(path, now, async (runtime) => {
    for (const executionId of IDS) {
      const params = { orderId: executionId, quantity: 2 };
      await sdk.createLocalSdk<any>(runtime as unknown as Runtime).trigger({ workflowId: "place-order", params, executionId } as any);
    }
  });

/** Runs what is due in TypeScript. */
const deliverInTypescript = (path: string, now: number) =>
  typescript(path, now, async (runtime) => {
    const runner = new WorkflowRunner(runtime as unknown as Runtime, { router: router as any, logger });
    for (const lease of await runtime.executions.claimDue({ limit: 10, duration: 30_000 })) {
      const { workflowId, executionId, params, context } = (await runtime.executions.get(lease.executionId)) as any;
      const outcome = await runner.run({ workflowId, executionId, params, context }, { lease, signal: new AbortController().signal } as any);
      await runtime.executions.acknowledge({ lease, outcome });
    }
  });

const read = (path: string, now: number) =>
  typescript(path, now, async (runtime) => Promise.all(IDS.map((id) => runtime.executions.get(id) as Promise<any>)));

/** Runs the Blood worker until no execution is ready to run, and stops it with SIGTERM. */
async function workInBlood(path: string, isReady: (execution: any) => boolean) {
  const worker = spawn(binary!, [path], { stdio: "inherit" });
  const ended = new Promise<number | null>((resolve) => worker.on("exit", resolve));
  const giveUpAt = Date.now() + 20_000;
  while (!(await read(path, Date.now())).every(isReady)) {
    if (Date.now() > giveUpAt) {
      worker.kill("SIGKILL");
      throw new Error("the Blood worker didn't get on");
    }
    await Bun.sleep(50);
  }
  worker.kill("SIGTERM");
  if ((await ended) !== 0) throw new Error("the Blood worker didn't stop well");
}

const dir = mkdtempSync(join(tmpdir(), "durable-moving-"));
try {
  const ends: string[] = [];
  const show = async (title: string, path: string, now: number) => {
    const outcomes = (await read(path, now)).map((e) => `${e.executionId} ${e.divergence ? "DIVERGED " : ""}${JSON.stringify(e.outcome)}`);
    console.log(`${title}\n  ${outcomes.join("\n  ")}`);
    ends.push(outcomes.join("\n"));
  };

  const forth = join(dir, "forth.sqlite");
  const past = Date.now() - WAIT;
  await trigger(forth, past);
  await deliverInTypescript(forth, past);
  await workInBlood(forth, (e) => e.outcome != null || e.divergence != null);
  await show("From TypeScript to Blood", forth, Date.now());

  const back = join(dir, "back.sqlite");
  await trigger(back, Date.now());
  await workInBlood(back, (e) => e.status === "suspended");
  await deliverInTypescript(back, Date.now() + WAIT);
  await show("From Blood to TypeScript", back, Date.now() + WAIT);

  if (ends[0] !== ends[1] || !ends[0]!.includes('"shipped"') || !ends[0]!.includes('"cancelled"')) throw new Error("the ends differ");
} finally {
  rmSync(dir, { recursive: true });
}
