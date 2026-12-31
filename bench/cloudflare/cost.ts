import { execFile, execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { promisify } from "node:util";
import {
  COST_SCENARIOS,
  IMPOSSIBLE,
  SYSTEMS,
  WAITS,
  systemTitles,
  workflowTitles,
  type CostScenario as Scenario,
  type SystemName,
  type Remote,
  type Usage,
} from "./shared";

// Usage: BENCH_URL=https://durable-bench.<subdomain>.workers.dev BENCH_SECRET=... tsx cost.ts [scenario ...]
// Runs each workflow on each system, and prints what Cloudflare bills for one
// execution as Markdown on stdout, with progress on stderr.
//
// A Durable object counts its own usage. The usage of Cloudflare Workflows is
// read from Cloudflare's API and analytics with the `cf` CLI, which must be
// signed in to the account of the Worker (`cf auth login`).
// `CLOUDFLARE_ACCOUNT_ID` picks the account when the login has several.
const base = process.env.BENCH_URL ?? "http://localhost:8798";
const secret = process.env.BENCH_SECRET ?? "local";
const bench = `cost-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
const WORKFLOW_NAME = "durable-bench-native";

// US dollars for one unit beyond the monthly allowances of the Workers Paid
// plan, read on 2026-11-25 from developers.cloudflare.com/workflows/reference/pricing
// and developers.cloudflare.com/durable-objects/platform/pricing.
const price = {
  workflowRequest: 0.3 / 1e6,
  workflowStep: 0.8 / 1e5,
  workflowCpuMs: 0.02 / 1e6,
  objectRequest: 0.15 / 1e6,
  objectGbSecond: 12.5 / 1e6,
  rowWritten: 1 / 1e6,
  rowRead: 0.001 / 1e6,
  storedGbMonth: 0.2,
  // developers.cloudflare.com/workers/platform/pricing and /queues/platform/pricing.
  workerRequest: 0.3 / 1e6,
  workerCpuMs: 0.02 / 1e6,
  queueOperation: 0.4 / 1e6,
};
// A Queue message under 64 KB is written, read and deleted: three operations.
const QUEUE_OPERATIONS_PER_MESSAGE = 3;
// The delivery Worker scripts, whose CPU time comes from Cloudflare's analytics.
const SCRIPTS: Partial<Record<SystemName, string>> = {
  service: "durable-bench-service",
  queue: "durable-bench-queue",
};
// The dispatchers' Worker script. A call from a `toDurableObject` or
// `toService` delivery to its dispatcher goes through a `DispatcherConnection`,
// which runs in this script and is billed for its CPU time.
const MAIN_SCRIPT = "durable-bench";
const CONNECTED: readonly SystemName[] = ["object", "service"];
// Cloudflare bills the duration of an object as 128 MB, whatever memory the
// object uses.
const OBJECT_GB = 0.128;

const repeats: Record<Scenario, number> = {
  start: 5,
  chain: 5,
  payload: 5,
  sleep: 5,
  fanout: 5,
  signal: 5,
  children: 5,
  burst: 2,
  wait: 5,
  longWait: 3,
  waits: 3,
  waitBurst: 2,
};

type NativeUsage = { instances: number; steps: number; cpuMs: number };
type ObjectUsage = {
  requests: number;
  rowsWritten: number;
  rowsRead: number;
  seconds: number;
  storedBytes: number;
  /** Calls from deliveries outside the dispatcher. `requests` includes these calls. */
  deliveryCalls: number;
  /** Leases that ended without a report, lost or expired. */
  unsettled: number;
  /** `toDurableObject`: requests to the `WorkflowObject` instances. `requests` includes these requests. */
  objectRequests: number;
  /** `toDurableObject`: the wall time of the `WorkflowObject` instances. `seconds` includes this time. */
  objectSeconds: number;
  /** Invocations of a stateless Worker that Cloudflare bills as a request. */
  workerRequests: number;
  workerCpuMs: number;
  /** The part of `workerCpuMs` that the `DispatcherConnection` calls used. */
  connectionCpuMs: number;
  queueMessages: number;
};

const failures: string[] = [];

// If a run fails, start it again with new executions. The counts then hold
// nothing from the failed run.
async function run(scenario: Scenario, system: SystemName, n: number) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await runOnce(scenario, system, n);
    } catch (err) {
      failures.push(String(err));
      console.error(`  failed: ${err}`);
      if (attempt === 3) throw err;
    }
  }
}

async function runOnce(scenario: Scenario, system: SystemName, n: number) {
  const url = new URL(`${base}/cost`);
  url.searchParams.set("bench", bench);
  url.searchParams.set("scenario", scenario);
  url.searchParams.set("system", system);
  url.searchParams.set("repeats", String(n));
  const res = await fetch(url, { method: "POST", headers: { "x-bench-secret": secret } });
  const text = await res.text();
  let body: { executions?: number; usage?: Usage; instances?: string[]; error?: string };
  try {
    body = JSON.parse(text);
  } catch {
    body = { error: `${res.status}: ${text.slice(0, 200)}` };
  }
  if (!body.executions) throw new Error(`${scenario} on ${system}: ${body.error}`);
  return body as { executions: number; usage?: Usage; instances?: string[] };
}

// What Cloudflare bills for one execution on a Durable system: the
// dispatcher, and the deliveries that run outside it.
//
// - Each call from a delivery to the dispatcher is a request to it.
// - `toDurableObject`: each delivery is a request to a `WorkflowObject`
//   instance, which is billed for the delivery's wall time.
// - `toService`: a call through a service binding is not billed as a request.
//   Only the Worker's CPU time is billed.
// - `toQueue`: each message is three Queue operations, and each consumer
//   invocation is counted as one Workers request.
function objectUsage(
  usage: Usage & { remote: Remote },
  executions: number,
  system: SystemName,
  cpuMs: number,
  connectionCpuMs: number
): ObjectUsage {
  const per = (value: number) => value / executions;
  const { remote } = usage;
  const object = system === "object";
  return {
    requests: per(
      usage.trigger +
        usage.alarm +
        usage.rpc +
        usage.deliveryCalls +
        (object ? remote.deliveries + usage.unsettled.lost + usage.unsettled.expired : 0)
    ),
    rowsWritten: per(usage.rowsWritten + usage.alarmWrites),
    rowsRead: per(usage.rowsRead),
    seconds: per(usage.activeMs + (object ? remote.deliveryMs : 0)) / 1000,
    storedBytes: per(usage.storedBytes),
    deliveryCalls: per(usage.deliveryCalls),
    objectRequests: object ? per(remote.deliveries + usage.unsettled.lost + usage.unsettled.expired) : 0,
    unsettled: per(usage.unsettled.lost + usage.unsettled.expired),
    objectSeconds: object ? per(remote.deliveryMs) / 1000 : 0,
    workerRequests: system === "queue" ? per(remote.invocations) : 0,
    workerCpuMs: per(cpuMs + connectionCpuMs),
    connectionCpuMs: per(connectionCpuMs),
    queueMessages: system === "queue" ? per(usage.started) : 0,
  };
}

const objectCost = (usage: ObjectUsage) =>
  usage.requests * price.objectRequest +
  usage.seconds * OBJECT_GB * price.objectGbSecond +
  usage.rowsWritten * price.rowWritten +
  usage.rowsRead * price.rowRead +
  usage.workerRequests * price.workerRequest +
  usage.workerCpuMs * price.workerCpuMs +
  usage.queueMessages * QUEUE_OPERATIONS_PER_MESSAGE * price.queueOperation;

const nativeCost = (usage: NativeUsage) =>
  usage.instances * price.workflowRequest +
  usage.steps * price.workflowStep +
  usage.cpuMs * price.workflowCpuMs;

let account: string | undefined;
function analytics(query: string): Record<string, any>[] {
  account ??=
    process.env.CLOUDFLARE_ACCOUNT_ID ??
    JSON.parse(execFileSync("cf", ["auth", "whoami"], { encoding: "utf8" })).accounts[0].id;
  for (let attempt = 1; ; attempt++) {
    try {
      const out = execFileSync(
        "cf",
        ["analytics", "sql", "post", "--query", query, "--scope-account-tag", account!],
        { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
      );
      return JSON.parse(out).data;
    } catch (err) {
      if (attempt === 4) throw err;
    }
  }
}

// The CPU time that Cloudflare recorded for the instances, in milliseconds.
// The dataset is sampled when an account sends many events, and each row
// counts for `sampleInterval` events, so the sum is an estimate.
function cpuTime(ids: string[]) {
  let total = 0;
  for (let i = 0; i < ids.length; i += 40) {
    const list = ids
      .slice(i, i + 40)
      .map((id) => `'${id}'`)
      .join(", ");
    const [row] = analytics(
      `SELECT sum(cpuTimeDiffMs * sampleInterval) AS cpuMs FROM events.workflows WHERE workflowName = '${WORKFLOW_NAME}' AND timestamp > now() - INTERVAL '6' HOUR AND instanceId IN (${list}) LIMIT 1`
    );
    total += Number(row?.cpuMs ?? 0);
  }
  return total;
}

const exec = promisify(execFile);

// The number of steps that Cloudflare counted for an instance. The API gives
// the exact count, and the analytics do not, because they are sampled.
async function stepCount(id: string) {
  for (let attempt = 1; ; attempt++) {
    try {
      const { stdout } = await exec("cf", [
        "workflows", "instances", "get", id, "--workflow-name", WORKFLOW_NAME, "--simple", "true",
      ]);
      const instance = JSON.parse(stdout);
      if (instance.status !== "complete") throw new Error(`instance ${id} is ${instance.status}`);
      return instance.step_count as number;
    } catch (err) {
      if (attempt === 4) throw err;
      await sleep(2_000 * attempt);
    }
  }
}

async function pooled<T, R>(items: T[], size: number, fn: (item: T) => Promise<R>) {
  const results: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: size }, worker));
  return results;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const requested = process.argv.slice(2) as Scenario[];
for (const name of requested) {
  if (!COST_SCENARIOS.includes(name)) throw new Error(`unknown scenario ${name}`);
}
const chosen = requested.length ? requested : [...COST_SCENARIOS];

// `COST_SYSTEMS=inline,queue` runs some systems only. `COST_JSON=<path>` also
// writes the unrounded figures to a file.
const systems = (process.env.COST_SYSTEMS?.split(",") ?? [...SYSTEMS]) as SystemName[];
const durables = systems.filter((system) => system !== "native");
const possible = (scenario: Scenario, system: SystemName) => !IMPOSSIBLE[system]?.includes(scenario);

// The analytics can record an invocation with the script name
// `__unknown__`, so a script is also found by the version IDs in
// `BENCH_VERSIONS`, such as `main:<version id>,service:<version id>`.
const versions = Object.fromEntries(
  (process.env.BENCH_VERSIONS?.split(",") ?? []).map((entry) => entry.split(":"))
) as Partial<Record<SystemName | "main", string>>;

// The mean CPU time of one call to a Worker script between two times, in
// milliseconds. The dataset is sampled, and over a short time its sum can be
// many times too high. The mean is stable, so the caller multiplies it by
// the number of calls that the bench counted. In the main script, only the
// calls to `DispatcherConnection` are RPC calls to a Worker. The dataset does
// not include calls to Durable Objects.
function cpuPerCall(script: SystemName | "main", from: number, to: number) {
  const iso = (t: number) => new Date(t).toISOString();
  const name = script === "main" ? MAIN_SCRIPT : SCRIPTS[script];
  const version = versions[script] ? ` OR scriptVersion = '${versions[script]}'` : "";
  const type = script === "main" ? " AND invocationType = 'rpc'" : "";
  const [row] = analytics(
    `SELECT sum(cpuTimeUs * sampleInterval) / sum(sampleInterval) AS cpuUs FROM events.workersInvocations WHERE (scriptName = '${name}'${version})${type} AND timestamp >= '${iso(from)}' AND timestamp <= '${iso(to)}' LIMIT 1`
  );
  return Number(row?.cpuUs ?? 0) / 1000;
}

// Run one execution on each system first. The first request to a Durable
// Object creates the runtime's tables, and this cost must not be measured.
for (const system of systems) await run("start", system, 1);

type Pass = { executions: number; usage: Usage & { remote: Remote }; from: number; to: number };
const passes: Record<string, Pass> = {};
const natives: Record<string, { executions: number; instances: string[] }> = {};
for (const scenario of chosen) {
  console.error(`${scenario}: ${repeats[scenario]} on each system`);
  for (const system of systems) {
    if (!possible(scenario, system)) continue;
    const from = Date.now();
    const { executions, usage, instances } = await run(scenario, system, repeats[scenario]);
    const to = Date.now();
    if (usage) passes[`${scenario}/${system}`] = { executions, usage: usage as Pass["usage"], from, to };
    else natives[scenario] = { executions, instances: instances! };
  }
}

const allInstances = Object.values(natives).flatMap((n) => n.instances);
console.error(`Reading ${allInstances.length} Cloudflare Workflows instances from Cloudflare`);
const steps = new Map<string, number>();
const counted = await pooled(allInstances, 8, stepCount);
allInstances.forEach((id, i) => steps.set(id, counted[i]));

// Events reach the analytics over many minutes, so the CPU time is read
// until two reads in a row agree.
const cpuMs: Record<string, number> = {};
const connectionCpuMs: Record<string, number> = {};
let previous = "";
const connected = systems.some((system) => CONNECTED.includes(system));
const firstPass = Math.min(...Object.values(passes).map((pass) => pass.from));
const needsAnalytics = allInstances.length > 0 || connected || durables.some((system) => SCRIPTS[system]);
for (let attempt = 0; needsAnalytics; attempt++) {
  await sleep(attempt ? 30_000 : 60_000);
  for (const [scenario, { instances }] of Object.entries(natives)) cpuMs[scenario] = cpuTime(instances);
  // Every call to `DispatcherConnection` does the same work, so its mean is
  // taken over all of the passes.
  const connectionCpu = connected ? cpuPerCall("main", firstPass, Date.now()) : 0;
  for (const [key, pass] of Object.entries(passes)) {
    const system = key.split("/")[1] as SystemName;
    const { remote, deliveryCalls } = pass.usage;
    if (SCRIPTS[system]) {
      const calls = system === "queue" ? remote.invocations : remote.deliveries;
      cpuMs[key] = calls * cpuPerCall(system, pass.from, pass.to + 10_000);
    }
    if (CONNECTED.includes(system)) connectionCpuMs[key] = deliveryCalls * connectionCpu;
  }
  const read = JSON.stringify([cpuMs, connectionCpuMs]);
  // The analytics of a Worker can lag by many minutes. A script that ran
  // always has some CPU time, so a value of 0 usually means that the events
  // have not arrived yet.
  const arrived = Object.entries(cpuMs).every(([key, ms]) => !key.includes("/") || ms > 0);
  if ((read === previous && arrived) || attempt === 10) break;
  previous = read;
}
// Sampling can also leave out every call of a pass with few calls.
const unrecorded = Object.entries(cpuMs).filter(([key, ms]) => key.includes("/") && !ms).map(([key]) => key);
if (unrecorded.length) console.error(`No CPU time was recorded for the Worker in: ${unrecorded.join(", ")}`);
const native: Record<string, NativeUsage> = {};
for (const [scenario, { executions, instances }] of Object.entries(natives)) {
  native[scenario] = {
    instances: instances.length / executions,
    steps: instances.reduce((total, id) => total + steps.get(id)!, 0) / executions,
    cpuMs: cpuMs[scenario] / executions,
  };
}
const objects: Record<string, ObjectUsage> = {};
for (const [key, pass] of Object.entries(passes)) {
  objects[key] = objectUsage(pass.usage, pass.executions, key.split("/")[1] as SystemName, cpuMs[key] ?? 0, connectionCpuMs[key] ?? 0);
}
if (process.env.COST_JSON) {
  const rows = Object.entries(objects).map(([key, usage]) => ({ key, cost: objectCost(usage) * 1e6, ...usage }));
  writeFileSync(process.env.COST_JSON, JSON.stringify(rows, null, 1));
}

const dollars = (value: number) =>
  value < 0.01
    ? `$${Number(value.toPrecision(2))}`
    : `$${value >= 100 ? Math.round(value).toLocaleString("en-US") : value >= 10 ? value.toFixed(1) : value.toFixed(2)}`;
const number = (value: number) => String(Number(value.toFixed(value >= 10 ? 0 : value >= 1 ? 1 : 2)));
const size = (bytes: number) => (bytes >= 1e6 ? `${(bytes / 1e6).toFixed(1)} MB` : `${(bytes / 1e3).toFixed(1)} KB`);
const duration = (seconds: number) => (seconds >= 1 ? `${seconds.toFixed(2)} s` : `${Math.round(seconds * 1000)} ms`);

function grid(header: string[], rows: string[][]) {
  return [
    `| ${header.join(" | ")} |`,
    `| :--- | ${header.slice(1).map(() => "---:").join(" | ")} |`,
    ...rows.map((row) => `| ${row.join(" | ")} |`),
  ].join("\n");
}

const million = 1e6;
const cellOf = (scenario: Scenario, system: SystemName) => {
  if (!possible(scenario, system)) return "not possible";
  if (system === "native") return native[scenario] ? dollars(nativeCost(native[scenario]) * million) : "–";
  const usage = objects[`${scenario}/${system}`];
  return usage ? dollars(objectCost(usage) * million) : "–";
};
const costs = grid(
  ["Workflow", ...systems.map((system) => systemTitles[system])],
  chosen.map((scenario) => [workflowTitles[scenario], ...systems.map((system) => cellOf(scenario, system))])
);
const nativeUnits = systems.includes("native")
  ? grid(
      ["Workflow", "Instances", "Steps", "CPU time"],
      chosen.map((scenario) => {
        const usage = native[scenario];
        return [workflowTitles[scenario], number(usage.instances), number(usage.steps), `${number(usage.cpuMs)} ms`];
      })
    )
  : "";
const objectUnits = (system: SystemName) =>
  grid(
    [
      "Workflow",
      "Requests to objects",
      "of them, calls from deliveries",
      "Rows written",
      "Rows read",
      "Duration of objects",
      "of it, `WorkflowObject` instances",
      "Worker requests",
      "Worker CPU",
      "of it, `DispatcherConnection`",
      "Queue messages",
      "Leases lost or expired",
    ],
    chosen
      .filter((scenario) => objects[`${scenario}/${system}`])
      .map((scenario) => {
        const usage = objects[`${scenario}/${system}`];
        return [
          workflowTitles[scenario],
          number(usage.requests),
          number(usage.deliveryCalls),
          number(usage.rowsWritten),
          number(usage.rowsRead),
          duration(usage.seconds),
          duration(usage.objectSeconds),
          number(usage.workerRequests),
          `${number(usage.workerCpuMs)} ms`,
          `${number(usage.connectionCpuMs)} ms`,
          number(usage.queueMessages),
          number(usage.unsettled),
        ];
      })
  );
const secondCost = dollars(OBJECT_GB * price.objectGbSecond * million);

// The smallest and largest percentage of a Durable cost that `part` makes
// up. `waiting` selects the workflows whose steps wait, or the other workflows.
const share = (waiting: boolean, part: (usage: ObjectUsage) => number) => {
  const shares = chosen
    .filter((scenario) => scenario in WAITS === waiting)
    .flatMap((s) => durables.map((system) => objects[`${s}/${system}`]))
    .filter(Boolean)
    .map((usage) => (100 * part(usage)) / objectCost(usage));
  if (!shares.length) return "–";
  return `${Math.round(Math.min(...shares))}% to ${Math.round(Math.max(...shares))}%`;
};
const rowsShare = (usage: ObjectUsage) => usage.rowsWritten * price.rowWritten;
const durationShare = (usage: ObjectUsage) => usage.seconds * OBJECT_GB * price.objectGbSecond;
const failureNote = failures.length
  ? ` ${failures.length} run${failures.length > 1 ? "s" : ""} failed and ran again: ${[...new Set(failures)].join("; ")}.`
  : "";

const notes = [
  `**The executions** – Each figure is the mean of 2 to ${repeats.start} runs of the workflow. A step function does nothing unless its row says that it waits, and a step that waits does so on a timer. A burst's figures are for one of its executions, and a parent's figures include its children.${failureNote}`,
  `**Cloudflare Workflows** – An instance costs ${dollars(price.workflowRequest * million)} per million, a step ${dollars(price.workflowStep * million)} per million, and a millisecond of CPU time ${dollars(price.workflowCpuMs * million)} per million. A sleep and a wait for an event each count as a step. The step count of each instance comes from Cloudflare's API, and the CPU time from Cloudflare's analytics, which sample their events.`,
  `**Durable Objects** – A request to an object costs ${dollars(price.objectRequest * million)} per million, a row written ${dollars(price.rowWritten * million)} per million, a row read ${dollars(price.rowRead * million)} per million, and a second of an object's duration ${secondCost} per million. The dispatcher counts them itself: its trigger requests, alarms, RPC calls, the calls from deliveries outside it, the rows that each SQL cursor reports, and the time it has a request, an alarm, a call or a \`waitUntil\` promise in progress. A call to \`setAlarm\` or \`deleteAlarm\` counts as a row written. Each call from a delivery to the dispatcher is a billed request, because each RPC call on a Durable Object stub is its own RPC session.`,
  `**\`toDurableObject\`** – Each delivery is one more request, to the \`WorkflowObject\` instance that runs it, and that instance is billed for the delivery's wall time. Each instance reports that time to a \`Ledger\` object after its delivery has ended. The bench adds this report; the design does not make it. A lease that ends without a report, lost or expired, is one more request: the dispatcher calls \`durableStopDelivery\` on its instance.`,
  `**\`toService\`** – Cloudflare does not bill a call through a service binding as a request ("Requests made from your Worker to another worker via a Service Binding do not incur additional request fees"). The delivery Worker's CPU time comes from Cloudflare's analytics for the script, at ${dollars(price.workerCpuMs * million)} per million milliseconds. If Cloudflare did bill each delivery as a Worker request, each figure would be ${dollars(price.workerRequest * million)} higher.`,
  `**\`DispatcherConnection\`** – With \`toDurableObject\` and \`toService\`, each call from a delivery to its dispatcher goes through this entrypoint in the dispatcher's Worker. Cloudflare does not bill the call as a Worker request, but it bills the CPU time, which comes from Cloudflare's analytics.`,
  `**\`toQueue\`** – Each message is ${QUEUE_OPERATIONS_PER_MESSAGE} operations at ${dollars(price.queueOperation * million)} per million. Cloudflare's pricing pages do not say whether a consumer's invocation is a billed Worker request, so each invocation is counted as one, at ${dollars(price.workerRequest * million)} per million. The consumer's CPU time comes from Cloudflare's analytics for the script.`,
  ...(unrecorded.length
    ? [`**Missing CPU time** – The analytics had no CPU time for the delivery Worker in ${unrecorded.map((key) => `\`${key}\``).join(", ")}. The figures leave it out.`]
    : []),
  `**Where Durable's cost comes from** – Where no step waits, rows written are ${share(false, rowsShare)} of a Durable figure and duration is ${share(false, durationShare)}. Where a step waits, duration is ${share(true, durationShare)}. Duration is an estimate: it leaves out the time a response waits for storage to confirm a write.`,
  `**Not counted** – A request that reads an execution's status or waits for its result is one more request to the dispatcher, and the dispatcher is billed for the time a wait stays open. Reading the status of a Cloudflare Workflows instance is not billed. Storage is not counted.`,
];

console.log(`## Cost

US dollars for one million executions, measured on ${new Date().toISOString().slice(0, 10)}. The prices are those beyond the monthly allowances of the Workers Paid plan. Storage is not in these figures.

${costs}
${nativeUnits ? `\n### What Cloudflare bills for one execution on Cloudflare Workflows\n\n${nativeUnits}\n` : ""}
${durables.map((system) => `### What Cloudflare bills for one execution with ${systemTitles[system]}\n\n${objectUnits(system)}\n`).join("\n")}
### How to read it

${notes.map((note) => `- ${note}`).join("\n")}`);
