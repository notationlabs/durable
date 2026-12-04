import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // These files do not end in .test.ts, so that the root vitest run does
    // not pick them up.
    include: ["*.probe.mts"],
    testTimeout: 60_000,
    hookTimeout: 60_000,
    // Each file opens its own sockets. One file at a time keeps the load on
    // the account small.
    fileParallelism: false,
  },
});
