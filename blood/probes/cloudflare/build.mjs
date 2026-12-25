import { fileURLToPath } from "node:url";
import { basename, dirname, join } from "node:path";
import { readFileSync } from "node:fs";
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";

export const here = dirname(fileURLToPath(import.meta.url));
const packages = join(here, "../../../packages");

const aliases = {
  "@notation/durable": join(packages, "sdk/src/index.ts"),
  "@notation/durable/client": join(packages, "sdk/src/client.ts"),
  "@notation/durable/runtime": join(packages, "core/src/index.ts"),
  "@notation/durable/cloudflare": join(packages, "cloudflare/src/index.ts"),
  "@notation/durable-blood-cloudflare": join(here, "../../packages/cloudflare/worker/index.ts"),
};

/** Files that are different in a Worker. */
const replacements = {
  [join(here, "../interop/side")]: join(here, "side.ts"),
  [join(packages, "sqlite-runtime/src/bun")]: join(here, "sqlite.ts"),
};

const resolver = {
  name: "durable",
  setup(build) {
    build.onResolve({ filter: /^@notation\/durable/ }, ({ path }) => ({ path: aliases[path] }));
    build.onResolve({ filter: /^\.\.?\// }, ({ path, resolveDir }) => {
      const replacement = replacements[join(resolveDir, path)];
      return replacement && { path: replacement };
    });
    build.onResolve({ filter: /\.wasm$/ }, ({ path }) => ({ path: `./${basename(path)}`, external: true }));
  },
};

/** Bundles a Worker from the sources of Durable, and returns its modules for Miniflare. */
export async function bundle(entry, wasm) {
  const { outputFiles } = await build({
    entryPoints: [join(here, entry)],
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
    target: "es2022",
    external: ["cloudflare:*"],
    plugins: [resolver],
    logLevel: "warning",
  });
  return [
    { type: "ESModule", path: "worker.js", contents: outputFiles[0].text },
    ...Object.entries(wasm).map(([name, path]) => ({ type: "CompiledWasm", path: name, contents: readFileSync(path) })),
  ];
}

/** Starts `workers` in workerd. */
export function start({ workers }) {
  const options = workers.map((worker) => ({
    compatibilityDate: "2026-10-15",
    compatibilityFlags: ["nodejs_compat"],
    ...worker,
  }));
  return new Miniflare(convertV4MiniflareOptions({ workers: options }));
}
