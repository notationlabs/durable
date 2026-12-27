import { randomUUID } from "node:crypto";
import { sizes } from "./shared";

const workloads = [
  ["start", "firstStep", 7],
  ["chain", "perStep", 4],
  ["payload", "perStep", 4],
  ["fanout", "over", 5],
  ["children", "total", 5],
  ["sleep", "late", 2],
] as const;

const base = process.env.BENCH_URL;
const secret = process.env.BENCH_SECRET;
if (!base || !secret) {
  throw new Error("Set BENCH_URL and BENCH_SECRET");
}

const id = randomUUID();
const headers = { "x-bench-secret": secret };
const systems = ["blood", "native"] as const;
type System = (typeof systems)[number];

async function measure(bench: string, system: System, scenario: string, metric: string) {
  const url = new URL("/run", base);
  url.search = new URLSearchParams({ bench, system: system === "blood" ? "inline" : system, scenario }).toString();
  const response = await fetch(url, {
    method: "POST",
    headers,
    redirect: "error",
    signal: AbortSignal.timeout(130_000),
  });
  if (!response.ok) {
    throw new Error(`${scenario} ${system} ${response.status} ${(await response.text()).slice(0, 400)}`);
  }
  const { metrics, roundTrips } = (await response.json()) as {
    metrics: Record<string, number | number[]>;
    roundTrips: number[];
  };
  const result = metrics[metric];
  const values = Array.isArray(result) ? result : [result];
  if (values.length !== (scenario === "sleep" ? sizes.sleeps : 1) || !values.every(Number.isFinite)) {
    throw new Error(`Unexpected measurement for ${scenario}/${system}: ${JSON.stringify(metrics)}`);
  }
  return { values, roundTrips };
}

function percentile(samples: number[], p: number) {
  return samples.toSorted((a, b) => a - b)[Math.floor(samples.length * p)];
}

for (const [scenario, metric, rounds] of workloads) {
  const samples: Record<System, number[]> = { blood: [], native: [] };
  const pairs = await Promise.all([0, 1, 2].map(async (shard) => {
    const bench = `${id}-${shard}`;
    const rows = [];
    // Warm up both systems in round zero, then alternate which runs first on each clock.
    for (let round = 0; round <= rounds; round++) {
      const order = (round + shard) % 2 ? systems : [...systems].reverse();
      for (const system of order) {
        const result = await measure(bench, system, scenario, metric);
        if (round > 0) {
          samples[system].push(...result.values);
          rows.push({ shard, round, system, ...result });
        }
      }
    }
    return rows;
  }));
  const summary = Object.fromEntries(systems.map((system) => [system, {
    n: samples[system].length,
    p50: percentile(samples[system], 0.5),
    p90: percentile(samples[system], 0.9),
  }]));
  console.error(scenario, summary);
  console.log(JSON.stringify({ scenario, metric, summary, samples: pairs.flat() }));
}
