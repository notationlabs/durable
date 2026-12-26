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

async function interrupt(job) {
  const parent = spawn(program, [join(dir, "jobs.db"), job], { timeout: 10_000, killSignal: "SIGKILL" });
  const ended = once(parent, "exit");
  let log = "";
  let output = "";
  parent.stdout.on("data", chunk => { output += chunk; });
  parent.stderr.on("data", chunk => { log += chunk; });
  const closed = once(parent, "close");
  const [line] = await once(parent.stderr, "data");
  const pid = Number(/started \w+ in pid (\d+)/.exec(line.toString())?.[1]);
  assert.ok(Number.isInteger(pid) && pid !== parent.pid, line.toString());
  if (job === "orphan") {
    parent.kill("SIGKILL");
    await ended;
  } else {
    const cancel = spawnSync(program, [join(dir, "jobs.db"), "--cancel=" + job], {
      timeout: 5_000,
      killSignal: "SIGKILL",
      encoding: "utf8",
    });
    assert.equal(cancel.status, 0, cancel.stderr);
    const [status] = await closed;
    assert.equal(status, 0, log);
    assert.equal(JSON.parse(output).status, "cancelled");
    assert.match(log, /Lease was lost/);
    if (job === "stop") {
      assert.match(log, /received shutdown/);
    }
  }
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
  assert.deepEqual(run("large").outcome, { status: "completed", result: "line\n".repeat(50_000) });
  await interrupt("orphan");
  await interrupt("stuck");
  await interrupt("stop");
  console.log("ok replay, crash, timeout, large messages, parent disconnect and forced cancellations");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
