// Run each implementation in its own process, on the same filesystem.
// Keep individual samples on stderr and the comparison table on stdout.
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const [binary, ...args] = process.argv.slice(2);
if (!binary) throw new Error("Usage: node measure.mjs BLOOD_BINARY [--rounds=N] [options and scenarios]");
const rounds = Number(args.find((arg) => arg.startsWith("--rounds="))?.slice(9) ?? 5);
if (!Number.isInteger(rounds) || rounds < 1) throw new Error("--rounds must be a positive integer");
const options = args.filter((arg) => !arg.startsWith("--rounds="));
for (const arg of options) {
  if (!/^(?:chain|burst|commit|effects|stores|graph|long|--(?:long|nodes|old)=\d+)$/.test(arg)) {
    throw new Error(`Unknown option or scenario: ${arg}`);
  }
  const [name, raw] = arg.split("=");
  if (raw !== undefined) {
    const value = Number(raw);
    if (!Number.isSafeInteger(value) || (name === "--long" && value < 1) ||
        (name === "--nodes" && (value < 40 || value % 5 !== 0))) {
      throw new Error(`Invalid size: ${arg}. Use a positive replay length and at least 40 nodes in multiples of 5.`);
    }
  }
}
const programs = {
  Blood: [resolve(binary), ...options],
  TypeScript: ["bun", fileURLToPath(new URL("./compare.ts", import.meta.url)), ...options],
};
const results = new Map();
for (let i = 0; i < rounds; i++) {
  const order = i % 2 ? ["TypeScript", "Blood"] : ["Blood", "TypeScript"];
  for (const language of order) {
    console.error(`Round ${i + 1}/${rounds} · ${language}`);
    const [program, ...argv] = programs[language];
    const output = execFileSync(program, argv, { encoding: "utf8", timeout: 600_000 });
    process.stderr.write(output);
    for (const line of output.trimEnd().split("\n")) {
      if (line.startsWith("bun ") || line.startsWith("open: ") || line.includes(", 4 connections,")) {
        continue;
      }
      const match = /^(.+?)\s+(\d+(?:\.\d+)?)\s+(\S+)$/.exec(line);
      if (!match) throw new Error(`Unexpected output: ${line}`);
      const [, name, number, unit] = match;
      const row = results.get(name) ?? { unit, Blood: [], TypeScript: [] };
      if (row.unit !== unit || row[language].length !== i || Number(number) <= 0) {
        throw new Error(`Invalid or duplicate measurement: ${line}`);
      }
      row[language].push(Number(number));
      results.set(name, row);
    }
  }
}

function median(samples) {
  if (samples.length !== rounds) throw new Error("Incomplete pair of benchmarks");
  const sorted = samples.toSorted((a, b) => a - b);
  return (sorted[Math.floor((rounds - 1) / 2)] + sorted[Math.floor(rounds / 2)]) / 2;
}

if (!results.size) throw new Error("No matching measurements");
console.log("| Workload | Unit | Blood | TypeScript | Blood speed relative to TypeScript |");
console.log("| --- | --- | ---: | ---: | ---: |");
for (const [name, { unit, Blood, TypeScript }] of results) {
  const b = median(Blood);
  const t = median(TypeScript);
  const speed = unit === "ms" || unit === "µs" ? t / b : b / t;
  console.log(`| ${name} | ${unit} | ${b.toFixed(1)} | ${t.toFixed(1)} | ${speed.toFixed(2)}× |`);
}
