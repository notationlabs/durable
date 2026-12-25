// Runs workflows in Blood in workerd, the runtime of Cloudflare Workers. It is a real build
// with the sources of the TypeScript packages. From this directory:
//
//   npm ci && npm test
//   npm test interop|state|dispatched [PATTERN OF A NAME]
//
// `interop` and `state` are the comparisons of ../interop with Blood as WebAssembly, on the
// SQLite of a Durable Object. `dispatched` uses the real `DispatcherObject`.
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { bundle, here, start } from "./build.mjs";
import { run } from "./dispatched.mjs";

const [suite, only] = process.argv.slice(2);

const built = spawnSync(
  "blood",
  ["build", "cloudflare_probe", "--target", "wasm32-unknown-unknown", "--emit", "cdylib", "-o", join(here, "probe.wasm")],
  { cwd: join(here, "../.."), stdio: "inherit" }
);
if (built.status !== 0) process.exit(1);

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
console.log(failures === 0 ? "everything is right" : `${failures} failures`);
process.exit(failures === 0 ? 0 : 1);
