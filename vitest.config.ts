import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const file = (path: string) => fileURLToPath(new URL(path, import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      // Only workerd provides cloudflare:workers, so the tests in Node use a
      // stub. The suites in test/cloudflare-e2e run in workerd with their own
      // configs, and they load the real module.
      "cloudflare:workers": file("./test/cloudflare-workers-stub.ts"),
      // In isolated mode, the test invoker sends every delivery through the
      // remote runtime. This is the path that the Cloudflare dispatcher uses
      // for a delivery that runs outside its isolate.
      ...(process.env.DURABLE_TEST_DELIVERIES === "isolated" && {
        "@durable/test-invoker": file("./test/isolated-test-invoker.ts"),
      }),
    },
  },
});
