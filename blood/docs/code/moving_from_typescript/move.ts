/**
 * A cutover during a two-day wait, using the published TypeScript package.
 * From blood/, run (cd docs/code/moving_from_typescript && npm ci) first.
 *
 *   blood build moving_from_typescript.main -o /tmp/moving
 *   bun docs/code/moving_from_typescript/move.ts /tmp/moving
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLocalSdk, createWorkflowRouter } from "@notation/durable";
import { WorkflowRunner } from "@notation/durable/runtime";
import { createSqliteDb, SqliteRuntime } from "@notation/durable/sqlite/bun";
import { placeOrder } from "./place-order.ts";
import { calls } from "./services.ts";

const [binary] = process.argv.slice(2);
if (!binary) throw new Error("usage: move.ts BINARY");
const WAIT = 2 * 24 * 60 * 60 * 1000 + 60_000;
const IDS = ["order-42", "remote-7"];
const logger = { info() {}, warn() {}, debug() {}, error: console.error } as any;
const router = createWorkflowRouter({ "place-order": placeOrder });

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
      await createLocalSdk<typeof router>(runtime).trigger({ workflowId: "place-order", params, executionId });
    }
  });

const deliverInTypescript = (path: string, now: number) =>
  typescript(path, now, async (runtime) => {
    const runner = new WorkflowRunner(runtime, { router, logger });
    const leases = await runtime.executions.claimDue({ limit: 10, duration: 30_000 });
    assert.equal(leases.length, IDS.length);
    for (const lease of leases) {
      const execution = await runtime.executions.get(lease.executionId);
      assert.ok(execution && "params" in execution);
      const { workflowId, executionId, params, context } = execution;
      const outcome = await runner.run(
        { workflowId, executionId, params, context },
        { lease, signal: new AbortController().signal }
      );
      await runtime.executions.acknowledge({ lease, outcome });
    }
  });

const read = (path: string, now: number) =>
  typescript(path, now, (runtime) => Promise.all(IDS.map(async (id) => {
    const execution = await runtime.executions.get(id);
    assert.ok(execution && "params" in execution);
    return execution;
  })));

function reservations(path: string) {
  const db = createSqliteDb({ path });
  try {
    const rows = db.query<{ execution_id: string; step_response: string }>(
      "SELECT execution_id, step_response FROM step_responses WHERE step_key = 'reserve-stock' AND step_done = 1 ORDER BY execution_id"
    ).all();
    assert.deepEqual(rows.map((row) => row.execution_id), IDS);
    for (const row of rows) {
      const { result } = JSON.parse(row.step_response);
      assert.equal(result.holdId, "hold-" + row.execution_id);
      assert.ok(!Object.hasOwn(result, "shelf"));
    }
    return rows;
  } finally {
    db.close();
  }
}

async function workInBlood(path: string, phase: "wait" | "finish") {
  const worker = spawn(binary!, [path], { stdio: ["ignore", "ignore", "pipe"] });
  const ended = once(worker, "close");
  let log = "";
  worker.stderr.setEncoding("utf8");
  worker.stderr.on("data", (line) => { log += line; });
  const deadline = Date.now() + 30_000;
  try {
    for (;;) {
      if (worker.exitCode !== null || worker.signalCode || Date.now() >= deadline) {
        throw new Error(`Blood worker stopped making progress during ${phase}\n${log}`);
      }
      const rows = await read(path, Date.now());
      if (rows.every((row) => phase === "wait" ? row.status === "suspended" : row.outcome != null)) {
        break;
      }
      await Bun.sleep(50);
    }
    worker.kill("SIGTERM");
    const timeout = setTimeout(() => worker.kill("SIGKILL"), 15_000);
    try {
      const [code] = await ended;
      assert.equal(code, 0, log);
    } finally {
      clearTimeout(timeout);
    }
    calls.push(...log.split("\n").filter((line) => /^(reserve|book|release) /.test(line)));
  } finally {
    if (worker.exitCode === null && !worker.signalCode) worker.kill("SIGKILL");
    await ended;
  }
}

const dir = mkdtempSync(join(tmpdir(), "durable-moving-"));
try {
  const histories = [];
  for (const first of ["TypeScript", "Blood"]) {
    const path = join(dir, first + ".sqlite");
    const start = first === "TypeScript" ? Date.now() - WAIT : Date.now();
    calls.length = 0;
    await trigger(path, start);
    if (first === "TypeScript") {
      await deliverInTypescript(path, start);
    } else {
      await workInBlood(path, "wait");
    }
    assert.deepEqual((await read(path, start)).map((row) => row.status), ["suspended", "suspended"]);
    const holds = reservations(path);
    histories.push(holds);
    assert.deepEqual([...calls].sort(), ["reserve order-42", "reserve remote-7"]);
    if (first === "TypeScript") {
      await workInBlood(path, "finish");
    } else {
      await deliverInTypescript(path, Date.now() + WAIT);
    }
    const rows = await read(path, Date.now() + WAIT);
    assert.deepEqual(rows.map((row) => row.outcome), [
      { status: "completed", result: { status: "shipped" } },
      { status: "completed", result: { status: "cancelled" } },
    ]);
    assert.deepEqual(reservations(path), holds);
    assert.deepEqual(calls.sort(), [
      "book order-42", "book remote-7", "release hold-remote-7", "reserve order-42", "reserve remote-7",
    ]);
    console.log(`${first} first · 2 orders finished · 5 calls · both original reservations kept`);
  }
  assert.deepEqual(histories[0], histories[1]);
} finally {
  rmSync(dir, { recursive: true });
}
