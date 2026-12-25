import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { bundle } from "./build.mjs";
const here = dirname(fileURLToPath(import.meta.url));
const mf = new Miniflare(convertV4MiniflareOptions({
  compatibilityDate: "2026-10-15",
  compatibilityFlags: ["nodejs_compat"],
  modulesRoot: "/", 
  modules: await bundle("worker.ts", { "probe.wasm": join(here, "probe.wasm") }),
  durableObjects: { COMPARE: { className: "Compare", useSQLite: true } },
}));
const [suite, only] = process.argv.slice(2);
try { const r = await mf.dispatchFetch(`http://x/?suite=${suite}${only ? `&only=${encodeURIComponent(only)}` : ""}`); console.log(await r.text()); } finally { await mf.dispose(); }
