import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { build } from "esbuild";
import { defineConfig } from "vitest/config";

const file = (path: string) => fileURLToPath(new URL(path, import.meta.url));

const NAME = "destinations";

export default defineConfig({
  plugins: [
    cloudflareTest(async () => {
      // The plugin does not bundle an auxiliary Worker, so bundle it here.
      const deliveries = file("./dist/deliveries.mjs");
      await build({
        entryPoints: [file("./deliveries.ts")],
        outfile: deliveries,
        bundle: true,
        format: "esm",
        // Do not bundle Node built-ins such as `crypto`. workerd provides them
        // with nodejs_compat.
        platform: "node",
        external: ["cloudflare:*"],
        logLevel: "warning",
      });
      return {
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          // `ToLoader` gives this code to its Worker Loader.
          bindings: { DELIVERIES_CODE: await readFile(deliveries, "utf8") },
          serviceBindings: {
            FORGER: { name: "durable-destinations-deliveries", entrypoint: "Forger" },
          },
          workers: [
            {
              name: "durable-destinations-deliveries",
              modules: true,
              scriptPath: deliveries,
              compatibilityDate: "2026-10-15",
              compatibilityFlags: ["nodejs_compat"],
            },
          ],
        },
      };
    }),
  ],
  test: {
    name: NAME,
    // These files do not end in .test.ts and are .mts files, so that the root
    // vitest run and `tsc -p test` do not pick them up.
    include: ["*.workerd.mts"],
    // The pool reports the error of `ctx.abort` a second time, after the test has caught it.
    onUnhandledError: (error) => error.message !== "reset by the test",
  },
});
