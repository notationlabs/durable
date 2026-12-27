// Runs workflows in Blood in workerd, the runtime of Cloudflare Workers. It is a real build
// with the sources of the TypeScript packages. From this directory:
//
//   npm ci && npm test
//   npm test interop [WORKFLOW ID OR GROUP]
//   npm test state|dispatched [PATTERN OF A NAME]
//   npm test remote
//
// `interop` and `state` are the comparisons of ../interop with Blood as WebAssembly, on the
// SQLite of a Durable Object. `dispatched` uses the real `DispatcherObject`.
// `remote` connects the native program of ../remote to a `RuntimeObject`.
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bundle, here, start } from "./build.mjs";
import { run } from "./dispatched.mjs";

const [suite, only] = process.argv.slice(2);
if (suite && !["interop", "state", "dispatched", "remote"].includes(suite)) {
  throw new Error(`Unknown suite "${suite}"`);
}

function build(...args) {
  const { status } = spawnSync("blood", ["build", ...args], { cwd: join(here, "../.."), stdio: "inherit" });
  if (status !== 0) process.exit(1);
}

/** Runs without blocking, because the Worker runs in the meantime. */
async function connect() {
  const folder = await mkdtemp(join(tmpdir(), "durable-remote-"));
  const program = join(folder, "probe");
  build("remote_probe.main", "-o", program);
  const mf = start({
    workers: [
      {
        name: "state",
        modules: await bundle("remote.ts", {}),
        durableObjects: { STATE: { className: "State", useSQLite: true } },
        bindings: { TOKEN: "secret" },
      },
    ],
  });
  try {
    const { host } = await mf.ready;
    const { tsImport } = await import("tsx/esm/api");
    const { handoff } = await tsImport("./handoff.ts", import.meta.url);
    const url = `ws://${host}/shop`;
    await handoff(url, async () => {
      const child = spawn(program, [url, "secret"], { stdio: "inherit", timeout: 30_000 });
      const [status, signal] = await once(child, "exit");
      if (status !== 0) {
        throw new Error(`Native probe exited with ${signal ?? status}`);
      }
    });
    return 0;
  } finally {
    await rm(folder, { recursive: true });
    await mf.dispose();
  }
}

if (suite === "remote") {
  process.exit(await connect());
}

build("cloudflare_probe", "--target", "wasm32-unknown-unknown", "--emit", "cdylib", "-o", join(here, "probe.wasm"));

async function compare(name) {
  const mf = start({
    workers: [
      {
        name: "compare",
        modules: await bundle("compare.ts", { "probe.wasm": join(here, "probe.wasm") }),
        durableObjects: { COMPARE: { className: "Compare", useSQLite: true } },
      },
    ],
  });
  try {
    const query = only ? `?only=${encodeURIComponent(only)}` : "";
    const response = await mf.dispatchFetch(`http://compare/${name}${query}`);
    if (!response.ok) throw new Error(await response.text());
    return (await response.json()).failures;
  } finally {
    await mf.dispose();
  }
}

let failures = 0;
for (const name of ["interop", "state"]) {
  if (!suite || suite === name) failures += await compare(name);
}
if (!suite || suite === "dispatched") failures += await run(only);
if (!suite) {
  failures += await connect();
}
console.log(failures === 0 ? "everything is right" : `${failures} failures`);
process.exit(failures === 0 ? 0 : 1);
