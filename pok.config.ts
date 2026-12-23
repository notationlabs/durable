import { defineConfig } from "@pokit/core";
import { release } from "pok-plugins";

/** Builds both published packages and checks the examples; identical across packages, so it runs once. */
const BUILD = "pnpm exec pok build";

const published = (dir: string) => ({ file: `packages/${dir}/package.json`, build: BUILD });
const versionOnly = (file: string) => ({ file, publish: false as const });

export default defineConfig({
  commandsDir: "./commands",
  appName: "durable",
  plugins: [
    release({
      // `pok changeset` records changes and `pok version` consumes them.
      // Lockstep comes from the `fixed` group in .changeset/config.json.
      // `pok version` gives the version-only manifests the same version.
      changesets: true,
      packages: [
        versionOnly("package.json"),
        published("durable"),
        published("durable-conformance"),
        versionOnly("packages/cloudflare/package.json"),
        versionOnly("packages/core/package.json"),
        versionOnly("packages/http-server/package.json"),
        versionOnly("packages/runtime-conformance/package.json"),
        versionOnly("packages/load-test/package.json"),
        versionOnly("packages/sdk/package.json"),
        versionOnly("packages/sqlite-runtime/package.json"),
        versionOnly("packages/worker-invoker/package.json"),
        versionOnly("packages/test-invoker/package.json"),
        versionOnly("packages/test-runtime/package.json"),
        versionOnly("packages/test-utils/package.json"),
        versionOnly("examples/package.json"),
        versionOnly("test/package.json"),
      ],
    }),
  ],
});
