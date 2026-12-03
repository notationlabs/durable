import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
const file = (path: string) => fileURLToPath(new URL(path, import.meta.url));
export default defineConfig({
  resolve: { alias: { "cloudflare:workers": file("../../test/cloudflare-workers-stub.ts") } },
  test: { include: ["probes/remote-spike/*.spike.ts"], root: file("../..") },
});
