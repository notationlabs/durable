import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const MANIFEST = /^blood\/packages\/[^/]+\/package\.blood$/;
const MANIFEST_VERSION = /^( {4}version: ")[^"]*(?=")/m;
const DOCS_TAG = /(url: "https:\/\/github\.com\/notationlabs\/durable\.git", tag: "v)[^"]*(?=")/g;

/**
 * Sets the version of the Blood packages, and the release tag that the Blood docs tell users to
 * install. Returns the paths of the files that contain either, relative to `root`.
 */
export function setBloodVersion(root: string, version: string): string[] {
  const tracked = execFileSync("git", ["ls-files", "-z", "blood/packages", "blood/docs"], { cwd: root, encoding: "utf8" })
    .split("\0")
    .filter((file) => MANIFEST.test(file) || /^blood\/docs\/.*\.(md|blood)$/.test(file));

  const files: string[] = [];
  let tags = 0;
  for (const file of tracked) {
    const path = join(root, file);
    const source = readFileSync(path, "utf8");
    const isManifest = MANIFEST.test(file);
    const pattern = isManifest ? MANIFEST_VERSION : DOCS_TAG;
    if (source.search(pattern) < 0) {
      if (isManifest) throw new Error(`${file} has no version`);
      continue;
    }
    if (!isManifest) tags++;
    writeFileSync(path, source.replace(pattern, (_, prefix: string) => prefix + version));
    files.push(file);
  }
  if (tags === 0) throw new Error("No page in blood/docs installs Durable from a release tag");
  return files;
}
