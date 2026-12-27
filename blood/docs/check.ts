// Checks that the pages show the code that is compiled and tested.
//
//     bun docs/check.ts              the pages only, in a moment
//     bun docs/check.ts refused      also that the wrong examples don't compile
//     bun docs/check.ts quickstart   also that the quickstart prints what its page says
//
// `blood test` compiles and tests the code itself. Blocks in TypeScript and JSON with comments
// are checked if a file with the name in their title exists.
//
// The title of a code block is the name of a file. A block has to be in that file, with
// any indentation. A line with only `// ...` stands for lines that are left out. The file
// is in `code/<page>`, or in a directory that the page names at its top:
//
//     <!-- code: ../examples/deploy -->
//
// Output is checked in the same way. Its title is the test that expects it, or the .txt
// file with a message of the compiler.

import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { spawnSync } from "node:child_process";

const docs = import.meta.dirname;
const workspace = dirname(docs);
const problems: string[] = [];

function trimmedLines(text: string): string[] {
  return text
    .split("\n")
    .map((line) => line.replace(/\s*\/\/ \[!code [a-z+-]+\]/, "").trim())
    .filter((line) => line !== "");
}

function findLines(lines: string[], wanted: string[], from: number): number {
  for (let at = from; at + wanted.length <= lines.length; at++) {
    if (wanted.every((line, i) => lines[at + i] === line)) return at + wanted.length;
  }
  return -1;
}

/// The texts between `"""` in a test, which are the reports that it expects.
function expectedTexts(source: string): string[] {
  return source.split('"""').filter((_, i) => i % 2 === 1);
}

function isExcerpt(source: string, code: string): boolean {
  const lines = trimmedLines(source);
  let at = 0;
  let part: string[] = [];
  for (const line of [...trimmedLines(code), "// ..."]) {
    if (line !== "// ...") {
      part.push(line);
      continue;
    }
    at = findLines(lines, part, at);
    if (at < 0) return false;
    part = [];
  }
  return true;
}

function sources(file: string, language: string): string[] {
  const source = readFileSync(file, "utf8");
  return language === "text" && file.endsWith(".blood") ? expectedTexts(source) : [source];
}

function checkPage(page: string) {
  const text = readFileSync(page, "utf8");
  const name = relative(docs, page);
  const dirs = [join(docs, "code", basename(page, ".md").replaceAll("-", "_")), docs];
  for (const match of text.matchAll(/<!-- code: (.+?) -->/g)) dirs.push(join(docs, match[1]!));

  let blocks = 0;
  for (const match of text.matchAll(/^[ \t]*```(\w+)(?: \[(.+?)\])?[^\n]*\n([\s\S]*?)^[ \t]*```$/gm)) {
    const [, language, label, code] = match;
    // Two tabs with the same file have titles such as `account.blood (types)`.
    const title = label?.replace(/ \(.+\)$/, "");
    const isOfWorker = (language === "ts" || language === "jsonc") && title && dirs.some((dir) => existsSync(join(dir, title)));
    if (language !== "blood" && !isOfWorker && !(language === "text" && /\.(blood|txt)$/.test(title ?? ""))) continue;
    blocks++;
    const line = text.slice(0, match.index).split("\n").length;
    const file = title && dirs.map((dir) => join(dir, title)).find((path) => existsSync(path));
    if (!file) problems.push(`${name}:${line} has code without a file: ${label ?? "no title"}`);
    else if (!sources(file, language!).some((source) => isExcerpt(source, code!))) problems.push(`${name}:${line} differs from ${file.slice(workspace.length + 1)}`);
  }

  for (const [, target] of text.matchAll(/\]\((\.[^)#]*)(?:#[^)]*)?\)/g)) {
    if (!existsSync(resolve(dirname(page), target!))) problems.push(`${name} links to a missing page: ${target}`);
  }
  return blocks;
}

function run(command: string, args: string[], cwd: string) {
  const done = spawnSync(command, args, { cwd, encoding: "utf8", maxBuffer: 1 << 28 });
  if (done.error) throw done.error;
  return { status: done.status, output: done.stdout + done.stderr };
}

/// Each file in `refused` has the message that it expects in a .txt file next to it.
function checkRefused() {
  const copy = mkdtempSync(join(tmpdir(), "durable-docs-"));
  cpSync(join(workspace, "packages"), join(copy, "packages"), { recursive: true });
  // The same grants for Blood's own packages.
  const manifest = readFileSync(join(workspace, "..", "workspace.blood"), "utf8");
  writeFileSync(join(copy, "workspace.blood"), manifest.replace(/members: \[.*\]/, 'members: ["packages/*", "refused"]'));
  mkdirSync(join(copy, "refused"));
  const cases = readdirSync(join(docs, "refused")).filter((file) => file.endsWith(".blood"));
  for (const file of cases) cpSync(join(docs, "refused", file), join(copy, "refused", file));
  const locked = run("blood", ["pkg", "lock"], copy);
  if (locked.status !== 0) throw new Error(`blood pkg lock failed: ${locked.output}`);
  const { status, output } = run("blood", ["check", "refused", "--all-errors"], copy);
  if (process.argv.includes("--verbose")) console.log(output);
  if (status === 0) problems.push("the wrong examples compile");
  for (const file of cases) {
    if (file === "package.blood") continue;
    const expected = readFileSync(join(docs, "refused", file.replace(".blood", ".txt")), "utf8").trim();
    for (const line of expected.split("\n")) {
      if (!output.includes(line.trim())) problems.push(`refused/${file} isn't refused with: ${line.trim()}`);
    }
  }
  rmSync(copy, { recursive: true });
}

/// Builds the quickstart, and compares what it prints with the page.
function checkQuickstart() {
  const page = readFileSync(join(docs, "core", "quickstart.md"), "utf8");
  const expected = page.match(/```text \[output\]\n([\s\S]*?)```/)?.[1];
  const dir = mkdtempSync(join(tmpdir(), "durable-quickstart-"));
  const program = join(dir, "quickstart");
  const built = run("blood", ["build", "quickstart.main", "-o", program], workspace);
  if (built.status !== 0) {
    problems.push(`the quickstart doesn't build: ${built.output}`);
    return;
  }
  const { status, output } = run(program, [], dir);
  if (status !== 0 || output !== expected) problems.push(`the quickstart ended with ${status} and printed:\n${output}`);
  rmSync(dir, { recursive: true });
}

let pages = 0;
let blocks = 0;
for (const entry of readdirSync(docs, { recursive: true, encoding: "utf8" })) {
  if (!entry.endsWith(".md") || entry.startsWith("code")) continue;
  pages++;
  blocks += checkPage(join(docs, entry));
}
const cutover = join(workspace, "..", "docs", "core", "moving-to-blood.md");
const checked = checkPage(cutover);
if (!checked) problems.push("Moving to Blood must include the tested TypeScript workflow");
blocks += checked;
pages++;
if (process.argv.includes("refused")) checkRefused();
if (process.argv.includes("quickstart")) checkQuickstart();

for (const problem of problems) console.error(problem);
console.log(`${pages} pages, ${blocks} code blocks, ${problems.length} problems`);
process.exit(problems.length === 0 ? 0 : 1);
