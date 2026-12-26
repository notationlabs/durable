// Test the same package boundary that a Git consumer uses. Only the child
// compiler processes may follow a local Git URL through sibling dependencies.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const root = execFileSync("git", ["rev-parse", "--show-toplevel"], {
  cwd: import.meta.dirname,
  encoding: "utf8",
}).trim();
const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trimEnd();
const rev = git("rev-parse", "HEAD");
const source = (file) => git("show", rev + ":blood/" + file);
const local = 'url: ' + JSON.stringify(pathToFileURL(root).href) + ', rev: "' + rev + '"';
const published = 'url: "https://github.com/notationlabs/durable.git", branch: "main"';
function localManifest(path) {
  const manifest = source(path).replaceAll(published, local);
  assert.equal(manifest.split(local).length - 1, 3);
  return manifest;
}

const manifest = localManifest("docs/standalone/package.blood");
const temp = mkdtempSync(join(tmpdir(), "durable-git-"));
const dir = join(temp, "local");
const options = {
  cwd: dir,
  env: { ...process.env, BLOOD_PKG_ALLOW_LOCAL: "1" },
  stdio: "inherit",
};

function install(contents, names, cwd = dir) {
  writeFileSync(join(cwd, "package.blood"), contents);
  execFileSync("blood", ["pkg", "lock"], { ...options, cwd });
  const lock = readFileSync(join(cwd, "package.lock"), "utf8");
  for (const name of names) {
    const entry = lock.split("LockedDep {").find((dep) => dep.includes('name: "' + name + '"'));
    assert.ok(entry?.includes('commit: "' + rev + '"'), name + " did not resolve at " + rev);
  }
}

const native = ["durable", "durable_db", "durable_host", "durable_sqlite"];
try {
  mkdirSync(dir);
  console.log("Installing Durable from local Git revision", rev);
  for (const file of ["email.blood", "main.blood", "onboarding.blood"]) {
    writeFileSync(join(dir, file), source("docs/code/quickstart/" + file) + "\n");
  }
  install(manifest, native);
  const program = join(dir, "quickstart");
  execFileSync("blood", ["build", "quickstart.main", "-o", program], options);
  const result = spawnSync(program, [], { cwd: dir, timeout: 60_000, killSignal: "SIGKILL", encoding: "utf8" });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr);
  const expected = source("docs/core/quickstart.md").match(/```text \[output\]\n([\s\S]*?)```/)?.[1];
  assert.equal(result.stdout + result.stderr, expected);
  console.log("Standalone quickstart matched the documented output");

  const extra = ["http", "remote", "cloudflare", "conformance"];
  const deps = extra.map((name) => {
    const caps = {
      cloudflare: ".Clock, .Random, .Scheduler",
      conformance: ".Clock, .Random, .Scheduler, .Stdio",
      http: ".Clock, .Fs, .Net, .Process, .Random, .Scheduler",
      remote: ".Clock, .Fs, .Net, .Process, .Random, .Scheduler",
    }[name];
    const ffi = name === "cloudflare" ? ", allow_ffi: true" : "";
    return `        Dep { name: "durable_${name}", source: .Git { ${local}, path: "blood/packages/${name}" }, caps: [${caps}]${ffi} }`;
  });
  deps.push('        Dep { name: "http", source: .Blood, caps: [.Clock, .Fs, .Net, .Process, .Random, .Scheduler] }');
  const grants = git("show", rev + ":workspace.blood").match(/^\s*Grant \{[^\n]*\}/gm);
  assert.ok(grants?.length);
  const all = manifest
    .replace("deps: [", "deps: [\n" + deps.join("\n"))
    .replace("grants: [", "grants: [\n" + grants.join("\n"));
  install(all, [...native, ...extra.map((name) => "durable_" + name)]);
  execFileSync("blood", ["check", "--all-errors"], options);
  console.log("Verified all eight Durable packages outside the workspace");

  const worker = join(temp, "worker");
  mkdirSync(worker);
  writeFileSync(join(worker, "main.blood"), source("examples/coordinated/main.blood") + "\n");
  const remote = localManifest("docs/standalone/coordinated/package.blood");
  install(remote, ["durable", "durable_db", "durable_host", "durable_remote"], worker);
  execFileSync("blood", ["build", "coordinated.main", "-o", join(worker, "coordinated")], { ...options, cwd: worker });
  console.log("Built the standalone remote worker without a SQLite adapter");
} finally {
  rmSync(temp, { recursive: true, force: true });
}
