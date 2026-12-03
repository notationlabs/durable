import {
  SCENARIOS,
  SYSTEMS,
  sizes,
  systemTitles as columns,
  workflowTitles,
  type Scenario,
  type SystemName,
} from "./shared";

// Usage: BENCH_URL=https://durable-bench.<subdomain>.workers.dev BENCH_SECRET=... tsx run.ts [scenario ...]
// Prints the results as Markdown on stdout and progress on stderr.
// `BENCH_REPEAT` multiplies the number of measurements of every scenario.
const base = process.env.BENCH_URL ?? "http://localhost:8798";
const secret = process.env.BENCH_SECRET ?? "local";
const repeat = Number(process.env.BENCH_REPEAT ?? 1);
// A `Bench` object drives the measurements. Each Durable class keeps the
// executions in one object with the same name as the `Bench` object.
// Cloudflare decides where each object runs, and the time of a call between
// two objects depends on their locations. So the measurements are spread
// over `BENCH_OBJECTS` sets of objects.
const id = `bench-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
const benches = Array.from({ length: Number(process.env.BENCH_OBJECTS ?? 3) }, (_, i) => `${id}-${i}`);

const iterations: Record<Scenario, number> = {
  start: 21,
  chain: 12,
  payload: 12,
  sleep: 6,
  fanout: 15,
  signal: 15,
  children: 15,
  burst: 9,
};

const rows: { scenario: Scenario; metric: string; workflow: string; measured: string }[] = [
  { scenario: "start", metric: "accepted", workflow: workflowTitles.start, measured: "Trigger call returns" },
  { scenario: "start", metric: "firstStep", workflow: "", measured: "Trigger to the step function starting" },
  { scenario: "start", metric: "result", workflow: "", measured: "Trigger to the caller holding the result" },
  { scenario: "chain", metric: "perStep", workflow: workflowTitles.chain, measured: "Time per step" },
  { scenario: "payload", metric: "perStep", workflow: workflowTitles.payload, measured: "Time per step" },
  {
    scenario: "sleep",
    metric: "late",
    workflow: workflowTitles.sleep,
    measured: `Time beyond ${sizes.sleepMs / 1000} s until the next step starts`,
  },
  {
    scenario: "fanout",
    metric: "over",
    workflow: workflowTitles.fanout,
    measured: `Time beyond ${sizes.fanOutMs} ms until the next step starts`,
  },
  {
    scenario: "signal",
    metric: "wake",
    workflow: workflowTitles.signal,
    measured: "Signal sent to the next step starting",
  },
  {
    scenario: "children",
    metric: "total",
    workflow: workflowTitles.children,
    measured: "Children started to all results joined",
  },
  { scenario: "burst", metric: "accepted", workflow: workflowTitles.burst, measured: "Trigger calls return" },
  { scenario: "burst", metric: "median", workflow: "", measured: "Trigger to the median execution's last step" },
  { scenario: "burst", metric: "last", workflow: "", measured: "Trigger to the last execution's last step" },
];

type Samples = Record<string, number[]>;
const samples = new Map<string, Samples>();
// The measurements grouped by set of objects, to show how much the sets differ.
const samplesByBench = new Map<string, Samples>();
// The round trips of the calls from step functions to the clock, by system.
const roundTrips: Record<string, number[]> = {};
const failures: string[] = [];
const cell = (scenario: Scenario, system: SystemName) => `${scenario}/${system}`;

// The start calls of the `toDurableObject` dispatchers, keyed by dispatcher
// instance. When Cloudflare evicts an idle dispatcher, the dispatcher loses
// its counts. So the script reads the counts after each measurement. The last
// read of each instance holds all the start calls of that instance.
const startsByInstance = new Map<string, { fresh: number[]; reused: number[] }>();

async function readStarts(bench: string) {
  const url = new URL(`${base}/usage`);
  url.searchParams.set("bench", bench);
  url.searchParams.set("system", "object");
  try {
    const usage: any = await (await fetch(url, { method: "POST", headers: { "x-bench-secret": secret } })).json();
    if (usage.startMs) startsByInstance.set(usage.instance, usage.startMs);
  } catch {
    // A failed read loses the start calls since the last read.
  }
}

async function measure(scenario: Scenario, system: SystemName, bench: string, keep: boolean) {
  const url = new URL(`${base}/run`);
  url.searchParams.set("bench", bench);
  url.searchParams.set("scenario", scenario);
  url.searchParams.set("system", system);
  let body: { metrics?: Record<string, number | number[]>; roundTrips?: number[]; error?: string };
  try {
    const res = await fetch(url, { method: "POST", headers: { "x-bench-secret": secret } });
    const text = await res.text();
    try {
      body = JSON.parse(text);
    } catch {
      body = { error: `${res.status}: ${text.slice(0, 200)}` };
    }
  } catch (err) {
    body = { error: String(err) };
  }
  if (!body.metrics) {
    failures.push(`${scenario} on ${system}: ${body.error}`);
    console.error(`  failed: ${scenario} on ${system}: ${body.error}`);
    return;
  }
  if (!keep) return;
  if (system === "object") await readStarts(bench);
  (roundTrips[system] ??= []).push(...(body.roundTrips ?? []));
  let into = samples.get(cell(scenario, system));
  if (!into) samples.set(cell(scenario, system), (into = {}));
  let intoBench = samplesByBench.get(`${cell(scenario, system)}/${bench}`);
  if (!intoBench) samplesByBench.set(`${cell(scenario, system)}/${bench}`, (intoBench = {}));
  for (const [metric, value] of Object.entries(body.metrics)) {
    const values = Array.isArray(value) ? value : [value];
    (into[metric] ??= []).push(...values);
    (intoBench[metric] ??= []).push(...values);
  }
}

function percentile(values: number[], p: number) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}

function format(ms: number | undefined) {
  if (ms === undefined) return "–";
  if (Math.abs(ms) >= 1000) return `${(ms / 1000).toFixed(2)} s`;
  if (Math.abs(ms) >= 10) return `${Math.round(ms)} ms`;
  if (Math.abs(ms) >= 1) return `${ms.toFixed(1)} ms`;
  return `${ms.toFixed(2)} ms`;
}

function table(p: number, shown: typeof rows) {
  const lines = [
    `| Workflow | Measured | ${SYSTEMS.map((s) => columns[s]).join(" | ")} |`,
    `| :--- | :--- | ${SYSTEMS.map(() => "---:").join(" | ")} |`,
  ];
  for (const row of shown) {
    const cells = SYSTEMS.map((system) => {
      const values = samples.get(cell(row.scenario, system))?.[row.metric];
      return format(values?.length ? percentile(values, p) : undefined);
    });
    lines.push(`| ${row.workflow} | ${row.measured} | ${cells.join(" | ")} |`);
  }
  return lines.join("\n");
}

const requested = process.argv.slice(2) as Scenario[];
for (const name of requested) {
  if (!SCENARIOS.includes(name)) throw new Error(`unknown scenario ${name}`);
}
const chosen = requested.length ? requested : [...SCENARIOS];

for (const scenario of chosen) {
  const n = Math.ceil(iterations[scenario] * repeat);
  console.error(`${scenario}: ${n} measured on each system`);
  // Run each system once and discard the result. The first execution of a
  // workflow in a new isolate also loads the workflow's code.
  for (const bench of benches) {
    for (const system of SYSTEMS) await measure(scenario, system, bench, false);
  }
  for (let i = 0; i < n; i++) {
    const bench = benches[i % benches.length];
    // The systems take turns, and the order rotates on each round. This way
    // a slow minute on Cloudflare's side is shared between the systems.
    const first = Math.floor(i / benches.length);
    for (let j = 0; j < SYSTEMS.length; j++) {
      await measure(scenario, SYSTEMS[(first + j) % SYSTEMS.length], bench, true);
    }
  }
}

// Compare the time of a call to a new Durable Object with the time of a call
// to an existing one.
const objectsUrl = new URL(`${base}/objects`);
objectsUrl.searchParams.set("n", "30");
objectsUrl.searchParams.set("bench", benches[0]);
const objects = (await (
  await fetch(objectsUrl, { method: "POST", headers: { "x-bench-secret": secret } })
).json()) as { fresh: number[]; existing: number[] };

const starts = { reused: [] as number[] };
for (const { reused } of startsByInstance.values()) starts.reused.push(...reused);
const startNote = (values: number[]) =>
  values.length
    ? `${format(percentile(values, 50))} (90th percentile ${format(percentile(values, 90))}, ${values.length} calls)`
    : "not measured";

const shown = rows.filter((row) => chosen.includes(row.scenario));
console.error("Medians in each set of objects:");
for (const row of shown) {
  const sets = SYSTEMS.map((system) => {
    const medians = benches.map((bench) => {
      const values = samplesByBench.get(`${cell(row.scenario, system)}/${bench}`)?.[row.metric];
      return format(values?.length ? percentile(values, 50) : undefined);
    });
    return `${system} ${medians.join(", ")}`;
  });
  console.error(`  ${row.scenario} ${row.metric}: ${sets.join("; ")}`);
}
const counts = shown
  .filter((row) => row.workflow)
  .map((row) => {
    const n = SYSTEMS.map((s) => samples.get(cell(row.scenario, s))?.[row.metric]?.length ?? 0);
    return `${row.workflow}: ${Math.min(...n)}`;
  });
const roundTripMedians = SYSTEMS.map((system) => {
  const values = roundTrips[system];
  return `${columns[system]} ${format(values?.length ? percentile(values, 50) : undefined)}`;
});

console.log(`# Cloudflare Workflows and the four Durable destinations on deployed Workers

Measured on ${new Date().toISOString().slice(0, 10)}. In every table a lower figure is better.

## Time: median

${table(50, shown)}

## Time: 90th percentile

${table(90, shown)}

## How to read the times

- **The systems** – Cloudflare Workflows and four Durable dispatchers, one for each value of \`workflows\`, each with its defaults. The dispatchers, the \`WorkflowObject\` class and Cloudflare Workflows run in one Worker. The \`WorkflowService\` entrypoint and the Queue consumer each run in a Worker of their own. The Queue was created with \`--jurisdiction eu\`.
- **The pool of \`toDurableObject\`** – Each dispatcher runs its deliveries in reused \`WorkflowObject\` instances named \`<dispatcher ID>/<slot>\`. The dispatcher timed each call that starts a delivery in an instance that had run a delivery before: ${startNote(starts.reused)}. A dispatcher that Cloudflare evicted and started again does not know which instances ran a delivery, so its other start calls are not shown. From the \`Bench\` object, a call to an object that did not exist took ${format(percentile(objects.fresh, 50))} (median, 90th percentile ${format(percentile(objects.fresh, 90))}), and a second call on a new stub to the same object took ${format(percentile(objects.existing, 50))} (90th percentile ${format(percentile(objects.existing, 90))}), over ${objects.fresh.length} objects.
- **The objects** – One dispatcher holds every execution it is given. The measurements are spread evenly over ${benches.length} dispatchers for each Durable column, because the time of a call between two objects depends on where Cloudflare runs them.
- **The workflows** – Each workflow is written once for Cloudflare Workflows (\`native.ts\`) and once for Durable (\`durable.ts\`), with the same steps. Cloudflare Workflows has no step that waits for another instance, so its parent waits for an event that each child sends from a second step.
- **The clock** – Every time is read in one Durable Object. The driver runs in it, and a step function reports that it started by calling it three times in a row on one stub. The first call on a new stub takes longer than the next, so the first call only warms the stub, and the step function times it with its own clock. The time between the arrivals of the other two is one round trip of that call. The warm-up and half a round trip are taken off each figure that starts at a step, and half a round trip off each figure that ends at a step. The median round trip was: ${roundTripMedians.join(", ")}.
- **The caller holding the result** – The Durable caller uses \`sdk.wait\`. The Cloudflare Workflows caller reads \`instance.status()\` every 10 ms.
- **The burst** – Cloudflare Workflows runs each instance on its own. One dispatcher runs 10 deliveries at once by default (\`concurrency\`).
- **Measurements for each figure** – ${counts.join("; ")}. One execution of each workflow ran unmeasured first in each object.${
  failures.length ? `\n- **Failed measurements** – ${failures.length}: ${[...new Set(failures)].slice(0, 5).join("; ")}` : ""
}`);
process.exitCode = failures.length ? 1 : 0;
