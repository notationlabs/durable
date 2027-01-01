import { writeFileSync } from "node:fs";
import type { Scenario, SystemName } from "./shared";

// Usage: BEFORE_URL=https://... AFTER_URL=https://... BENCH_SECRET=... tsx compare.ts [set count] [rounds]
// Compares the times of two deployed versions of the benchmark. It prints the
// results as Markdown on stdout.
//
// A set is one `Bench` object and one dispatcher for each system, in each
// version. Where Cloudflare places the objects of a set changes its times
// more than anything else does, so a set counts as one measurement: the
// median of its rounds. The intervals come from resampling the sets.
// `COMPARE_JSON=<path>` also writes the median of every set to a file.
const versions = { before: process.env.BEFORE_URL!, after: process.env.AFTER_URL! };
type Version = keyof typeof versions;
const secret = process.env.BENCH_SECRET!;
if (!versions.before || !versions.after || !secret) throw new Error("Set BEFORE_URL, AFTER_URL and BENCH_SECRET");
const setCount = Number(process.argv[2] ?? 24);
const rounds = Number(process.argv[3] ?? 5);
const SETS_AT_ONCE = 8;

const systems = ["inline", "object", "service"] as const satisfies SystemName[];
const rows: { scenario: Scenario; metric: string; title: string }[] = [
  { scenario: "start", metric: "firstStep", title: "One step: trigger to the step starting" },
  { scenario: "start", metric: "result", title: "One step: trigger to the result" },
  { scenario: "chain", metric: "perStep", title: "100 steps: time per step" },
  { scenario: "payload", metric: "perStep", title: "20 steps of 100 KB: time per step" },
];
const scenarios = [...new Set(rows.map((row) => row.scenario))];

const id = `compare-${Date.now()}`;
// The medians of each set, by `scenario/metric/system/version`.
const medians = new Map<string, number[]>();
const failures: string[] = [];

const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
};

async function measure(set: number, scenario: Scenario, system: SystemName, version: Version) {
  const url = new URL("/run", versions[version]);
  url.search = new URLSearchParams({ bench: `${id}-${set}`, scenario, system }).toString();
  for (let attempt = 1; ; attempt++) {
    const response = await fetch(url, { method: "POST", headers: { "x-bench-secret": secret } });
    const text = await response.text();
    if (response.ok) return (JSON.parse(text) as { metrics: Record<string, number> }).metrics;
    failures.push(`${scenario} on ${system}, ${version}: ${response.status} ${text.slice(0, 200)}`);
    if (attempt === 3) throw new Error(failures.at(-1));
  }
}

async function runSet(set: number) {
  const samples = new Map<string, number[]>();
  for (const scenario of scenarios) {
    for (let round = 0; round <= rounds; round++) {
      for (let i = 0; i < systems.length; i++) {
        const system = systems[(i + round) % systems.length]!;
        const order: Version[] = (round + set) % 2 ? ["before", "after"] : ["after", "before"];
        for (const version of order) {
          const metrics = await measure(set, scenario, system, version);
          // Round 0 loads the code and creates the tables, and is not counted.
          if (round === 0) continue;
          for (const [metric, value] of Object.entries(metrics)) {
            const key = `${scenario}/${metric}/${system}/${version}`;
            samples.set(key, [...(samples.get(key) ?? []), value]);
          }
        }
      }
    }
  }
  for (const [key, values] of samples) {
    if (!medians.has(key)) medians.set(key, []);
    medians.get(key)![set] = median(values);
  }
  console.error(`set ${set} done`);
}

let next = 0;
await Promise.all(
  Array.from({ length: SETS_AT_ONCE }, async () => {
    while (next < setCount) await runSet(next++);
  })
);

// The 95% interval of the median of `values`.
function interval(values: number[]) {
  const resampled = Array.from({ length: 10_000 }, () =>
    median(values.map(() => values[Math.floor(Math.random() * values.length)]!))
  ).sort((a, b) => a - b);
  return [resampled[250]!, resampled[9_749]!] as const;
}
const ms = (value: number) => `${value.toFixed(Math.abs(value) < 10 ? 2 : 1)}`;
const signed = (value: number) => (value > 0 ? "+" : "") + ms(value);
const quartiles = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  return `${ms(sorted[sorted.length >> 2]!)}–${ms(sorted[(3 * sorted.length) >> 2]!)}`;
};

console.log(`| Measured, ms | System | Before | Middle half of sets | After | Middle half of sets | Change | 95% interval of the change |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: |`);
for (const { scenario, metric, title } of rows) {
  for (const system of systems) {
    const [before, after] = (["before", "after"] as const).map(
      (version) => medians.get(`${scenario}/${metric}/${system}/${version}`)!
    );
    const change = after!.map((value, set) => value - before![set]!);
    const [low, high] = interval(change);
    console.log(
      `| ${title} | ${system} | ${ms(median(before!))} | ${quartiles(before!)} | ${ms(median(after!))} | ${quartiles(after!)} | ${signed(median(change))} | ${signed(low)} to ${signed(high)} |`
    );
  }
}
if (process.env.COMPARE_JSON) {
  writeFileSync(process.env.COMPARE_JSON, JSON.stringify(Object.fromEntries(medians)));
}
console.log(`\n${setCount} sets, ${rounds} rounds each. Failed requests that ran again: ${failures.length}.`);
for (const failure of failures) console.error(failure);
