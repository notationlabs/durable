import { readFileSync } from "node:fs";
import { join } from "node:path";
import { defineCommand } from "@pokit/core";
import { changesetsVersionCommand } from "pok-plugins";
import { releaseOptions } from "../release.config";
import { setBloodVersion } from "../scripts/blood-version";

const packages = changesetsVersionCommand(releaseOptions);

export const command = defineCommand({
  label: packages.label,
  context: packages.context,
  run: async (r, ctx) => {
    // The plugin commits and tags the npm manifests. It must not push yet, because the
    // Blood files belong to the same commit.
    await packages.run!(r, { ...ctx, context: { ...ctx.context, skipPush: true } });

    const manifest = readFileSync(join(r.cwd, "packages/durable/package.json"), "utf8");
    const { version } = JSON.parse(manifest) as { version: string };
    const files = setBloodVersion(r.cwd, version);
    await r.exec(`git add ${files.join(" ")}`);
    await r.exec("git commit --amend --no-edit");
    await r.exec(`git tag --force v${version}`);

    if (!ctx.context.skipPush) await r.exec(`git push origin HEAD v${version}`);
  },
});
