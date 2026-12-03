import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { createHttpSdkFactory } from "@durable/sdk";
import { runLoad, type LoadRouter } from "@durable/load-test";
import { finish, loadOptions } from "./options";

// Usage: bun test/load/sqlite.ts bun|node
const runtime = process.argv[2];
if (runtime !== "bun" && runtime !== "node") {
  throw new Error("Usage: bun test/load/sqlite.ts bun|node");
}

const dir = mkdtempSync(join(tmpdir(), "durable-load-"));
const env: Record<string, string | undefined> = { ...process.env, LOAD_DB: join(dir, "load.sqlite") };
// The server and every worker run from a bundle, so that no process spends
// its start-up time loading TypeScript source. The bundle leaves out the
// SQLite driver of the other runtime, because the target runtime cannot load
// that driver.
const build = await Bun.build({
  entrypoints: ["sqlite-server.ts", "sqlite-worker.ts"].map((file) => join(import.meta.dirname, file)),
  outdir: join(dir, "build"),
  target: runtime,
  external: [runtime === "bun" ? "@durable/sqlite-runtime/node" : "@durable/sqlite-runtime/bun"],
});
if (!build.success) throw new AggregateError(build.logs, "Bundling the server failed");
env.LOAD_WORKER_PATH = join(dir, "build", "sqlite-worker.js");
const command = [runtime, join(dir, "build", "sqlite-server.js")];
const server = spawn(command[0], command.slice(1), { env, stdio: ["ignore", "pipe", "inherit"] });

try {
  const port = await new Promise<number>((resolve, reject) => {
    server.once("exit", (code) => reject(new Error(`Server exited with code ${code}`)));
    createInterface({ input: server.stdout! }).once("line", (line) => resolve(JSON.parse(line).port));
  });
  const base = `http://127.0.0.1:${port}`;
  const sdk = createHttpSdkFactory<LoadRouter>()({ url: base });
  const report = await runLoad(
    {
      sdk,
      probe: async () => (await fetch(`${base}/load/probe`)).json() as Promise<Record<string, number>>,
    },
    loadOptions()
  );
  finish(`sqlite-${runtime}`, report);
} finally {
  server.kill();
  rmSync(dir, { recursive: true, force: true });
}
