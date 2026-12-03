import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [cloudflareTest({ wrangler: { configPath: "./wrangler.jsonc" } })],
  test: {
    // These files do not end in .test.ts and are .mts files, so that the root
    // vitest run and `tsc -p test` do not pick them up.
    include: ["*.workerd.mts"],
  },
});
