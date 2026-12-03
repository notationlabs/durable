import { fileURLToPath } from "node:url";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { build } from "esbuild";
import { defineConfig } from "vitest/config";

const file = (path: string) => fileURLToPath(new URL(path, import.meta.url));

// The plugin names the script under test after the project. A binding in
// the second script uses this name to reach the script under test.
const NAME = "destinations";
const SCRIPT_UNDER_TEST = `vitest-plugin-runner-${NAME}`;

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
    // These files do not end in .test.ts and are .mts files, so that the root
    // vitest run and `tsc -p test` do not pick them up.
    include: ["*.workerd.mts"],
  },
});
