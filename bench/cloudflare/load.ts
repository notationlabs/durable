import { SYSTEMS, type SystemName } from "./shared";

// Usage: BENCH_URL=... BENCH_SECRET=... tsx load.ts <system> <executions> [timeout seconds]
// Triggers a burst of `burst` executions through the `Bench` object, which is
// one hop in front of the dispatcher, and waits until every execution has
// run its last step. Prints one JSON line with the times in milliseconds, the
// dispatcher's leases that ended without a report, and the dispatcher's
// instance, which changes if Cloudflare restarted it during the burst.
const base = process.env.BENCH_URL ?? "http://localhost:8798";
const secret = process.env.BENCH_SECRET ?? "local";
const [system, n = "300", timeout = "300"] = process.argv.slice(2) as [SystemName, string?, string?];
if (!SYSTEMS.includes(system) || system === "native") throw new Error(`unknown system ${system}`);
const bench = `load-${system}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;

async function call(params: Record<string, string>) {
  const url = new URL(`${base}/load`);
  for (const [key, value] of Object.entries({ bench, system, ...params })) url.searchParams.set(key, value);
  const res = await fetch(url, { method: "POST", headers: { "x-bench-secret": secret } });
  return (await res.json()) as any;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const started = Date.now();
const { run } = await call({ n });
let read: any;
for (;;) {
  await sleep(2_000);
  read = await call({ run });
  if (read.done === Number(n) || Date.now() - started > Number(timeout) * 1000) break;
}
const percentile = (values: number[], p: number) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
};
console.log(
  JSON.stringify({
    system,
    executions: Number(n),
    bench,
    from: started,
    to: Date.now(),
    done: read.done,
    accepted: read.accepted,
    median: read.median,
    last: read.last,
    error: read.error,
    started: read.usage.started,
    unsettled: read.usage.unsettled,
    alarms: read.usage.alarm,
    instance: read.usage.instance,
    startFresh: read.starts.fresh.length ? percentile(read.starts.fresh, 50) : undefined,
    startReused: read.starts.reused.length ? percentile(read.starts.reused, 50) : undefined,
  })
);
