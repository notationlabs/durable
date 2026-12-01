import { fileURLToPath } from "node:url";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { build } from "esbuild";
import { defineConfig } from "vitest/config";

const file = (path: string) => fileURLToPath(new URL(path, import.meta.url));

// The plugin names the script under test after the project, and a binding in
// another script reaches it by that name.
const NAME = "destinations";
const SCRIPT_UNDER_TEST = `vitest-plugin-runner-${NAME}`;

export default defineConfig({
  plugins: [
    cloudflareTest(async () => {
      // The plugin runs an auxiliary Worker as it is, so it is bundled first.
      const deliveries = file("./dist/deliveries.mjs");
      await build({
        entryPoints: [file("./deliveries.ts")],
        outfile: deliveries,
        bundle: true,
        format: "esm",
        // Leaves the Node built-ins, such as `crypto`, to workerd's nodejs_compat.
        platform: "node",
        external: ["cloudflare:*"],
        logLevel: "warning",
      });
      return {
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          workers: [
            {
              name: "durable-destinations-deliveries",
              modules: true,
              scriptPath: deliveries,
              compatibilityDate: "2026-10-15",
              compatibilityFlags: ["nodejs_compat"],
              durableObjects: {
                DISPATCHER: { className: "ToService", scriptName: SCRIPT_UNDER_TEST },
              },
            },
          ],
        },
      };
    }),
  ],
  test: {
    name: NAME,
    // Not *.test.ts, and .mts so that neither the root vitest run nor `tsc -p test` picks it up.
    include: ["*.workerd.mts"],
  },
});
