// Run with node examples/isolated/check.mjs /tmp/isolated.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";

const program = process.argv[2];
const dir = mkdtempSync(join(tmpdir(), "isolated-"));

function run(job) {
  const child = spawnSync(program, [join(dir, "jobs.db"), job], {
    timeout: 10_000,
    killSignal: "SIGKILL",
    encoding: "utf8",
  });
  assert.equal(child.status, 0, child.stderr);
  return { outcome: JSON.parse(child.stdout), log: child.stderr };
}

async function orphan() {
  const parent = spawn(program, [join(dir, "orphan.db"), "slow"], { timeout: 10_000, killSignal: "SIGKILL" });
  const ended = once(parent, "exit");
  const [line] = await once(parent.stderr, "data");
  const pid = Number(/started slow in pid (\d+)/.exec(line.toString())?.[1]);
  assert.ok(Number.isInteger(pid) && pid !== parent.pid, line.toString());
  parent.kill("SIGKILL");
  await ended;
  for (let i = 0; i < 100; i++) {
    try {
      process.kill(pid, 0);
    } catch (err) {
      if (err.code === "ESRCH") return;
      throw err;
    }
    await pause(20);
  }
  assert.fail("orphaned worker still running");
}

try {
  const first = run("sample");
  assert.deepEqual(first.outcome, { status: "completed", result: "done sample" });
  assert.equal(first.log.match(/started sample/g)?.length, 1);
  assert.equal(run("sample").log, "");
  const crash = run("crash");
  assert.equal(crash.outcome.error.code, "DELIVERY_LIMIT_REACHED");
  assert.match(crash.log, /exited without a reply/);
  const timeout = run("slow");
  assert.equal(timeout.outcome.error.code, "DELIVERY_LIMIT_REACHED");
  assert.match(timeout.log, /delivery timed out/);
  await orphan();
  console.log("ok replay, crash, timeout and parent disconnect");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
