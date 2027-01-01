import { defineConfig } from "@pokit/core";
import { release, update } from "pok-plugins";
import { releaseOptions } from "./release.config";

export default defineConfig({
  commandsDir: "./commands",
  appName: "durable",
  // `commands/version.ts` replaces the plugin's `version` command.
  plugins: [release(releaseOptions), update({ check: "pnpm exec pok typecheck" })],
});
