import { DurableObject } from "cloudflare:workers";
import { createHttpSdkFactory } from "../../packages/durable/dist/client.js";
import {
  DispatcherObject,
  WorkflowObject,
  inDispatcher,
  toDurableObject,
  toQueue,
  toService,
} from "../../packages/durable/dist/cloudflare.js";
import { Gate, router, type Router } from "./durable";
import { NativeWorkflow, type NativeBinding, type NativeInstance } from "./native";
import { recording } from "./remote";
import {
  COST_SCENARIOS,
  SCENARIOS,
  SYSTEMS,
  WAITS,
  range,
  sizes,
  sleep,
  type CostScenario,
  type Ledger as LedgerStub,
  type Namespace,
  type Remote,
  type Run,
  type Scenario,
  type WaitScenario,
  type SystemName,
  type Usage,
} from "./shared";

export { NativeWorkflow };
export { DispatcherConnection } from "../../packages/durable/dist/cloudflare.js";

type DispatcherStub = {
  fetch(input: string, init?: RequestInit): Promise<Response>;
  openGate(id: string): Promise<void>;
  usage(): Promise<Usage>;
};
type BenchStub = { fetch(request: Request): Promise<Response> };
type Env = {
  BENCH: Namespace<BenchStub>;
  LEDGER: Namespace<LedgerStub>;
  INLINE: Namespace<DispatcherStub>;
  OBJECT: Namespace<DispatcherStub>;
  SERVICE: Namespace<DispatcherStub>;
  QUEUE: Namespace<DispatcherStub>;
  NATIVE: NativeBinding;
  BENCH_SECRET?: string;
};

type Storage = {
  sql: {
    exec(
      query: string,
      ...bindings: unknown[]
    ): { toArray(): unknown[]; rowsRead: number; rowsWritten: number };
    databaseSize: number;
  };
  transactionSync<R>(closure: () => R): R;
  getAlarm(): Promise<number | null>;
  setAlarm(at: number | Date): Promise<void>;
  deleteAlarm(): Promise<void>;
  sync(): Promise<void>;
};
type State = {
  storage: Storage;
  waitUntil(promise: Promise<unknown>): void;
  abort(reason?: string): void;
  id: { toString(): string; jurisdiction?: string };
  exports?: object;
};

// Wrap `ctx` so that it counts the rows that the runtime reads and writes,
// the alarm writes, and the time during which a `waitUntil` promise is in
// progress. The runtime's driver always reads a cursor to the end with
// `toArray`. After `toArray`, the row counts of the cursor are final.
function counted(ctx: State, usage: Usage, begin: () => () => void) {
  const { storage } = ctx;
  return {
    id: ctx.id,
    exports: ctx.exports,
    abort: (reason?: string) => ctx.abort(reason),
    waitUntil(promise: Promise<unknown>) {
      const end = begin();
      ctx.waitUntil(promise.finally(end));
    },
    storage: {
      sql: {
        exec(query: string, ...bindings: unknown[]) {
          const cursor = storage.sql.exec(query, ...bindings);
          return {
            toArray() {
              const rows = cursor.toArray();
              usage.rowsRead += cursor.rowsRead;
              usage.rowsWritten += cursor.rowsWritten;
              return rows;
            },
          };
        },
      },
      transactionSync: <R>(closure: () => R) => storage.transactionSync(closure),
      getAlarm: () => storage.getAlarm(),
      setAlarm(at: number | Date) {
        usage.alarmWrites++;
        return storage.setAlarm(at);
      },
      deleteAlarm() {
        usage.alarmWrites++;
        return storage.deleteAlarm();
      },
      sync: () => storage.sync(),
    },
  };
}

type DispatcherClass = ReturnType<typeof DispatcherObject<Router>>;

// Add counters for what Cloudflare bills to a dispatcher class. The counters
// do not make any calls or writes themselves.
function counting(Base: DispatcherClass) {
  return class extends (Base as any) {
    private storage: Storage;
    private counts: Usage = {
      instance: crypto.randomUUID(),
      trigger: 0,
      observe: 0,
      alarm: 0,
      rpc: 0,
      deliveryCalls: 0,
      started: 0,
      unsettled: { lost: 0, expired: 0 },
      activeMs: 0,
      rowsRead: 0,
      rowsWritten: 0,
      alarmWrites: 0,
      storedBytes: 0,
      startMs: { fresh: [], reused: [] },
    };
    private inProgress = 0;
    private activeSince = 0;

    constructor(ctx: State, env: unknown) {
      super(ctx, env);
      this.storage = ctx.storage;
      const state = counted(ctx, this.counts, () => this.begin());
      // `countStarts` reads `usage` to count the deliveries that a destination starts.
      (state as { usage?: Usage }).usage = this.counts;
      this.ctx = state;
    }

    // Mark a request, an alarm, a call or a promise as in progress. Call the
    // returned function when it ends. Cloudflare bills the duration of an
    // object only once when several of these are in progress at the same time.
    begin() {
      if (this.inProgress++ === 0) this.activeSince = Date.now();
      return () => {
        if (--this.inProgress === 0) this.counts.activeMs += Date.now() - this.activeSince;
      };
    }

    private async during<T>(work: () => Promise<T>): Promise<T> {
      const end = this.begin();
      try {
        return await work();
      } finally {
        end();
      }
    }

    async fetch(request: Request) {
      if (!new URL(request.url).pathname.endsWith("/trigger")) {
        this.counts.observe++;
        return super.fetch(request);
      }
      this.counts.trigger++;
      return this.during(() => super.fetch(request));
    }

    async alarm() {
      this.counts.alarm++;
      return this.during(() => super.alarm());
    }

    async openGate(id: string) {
      this.counts.rpc++;
      return this.during(() =>
        this.durable.runtime.stores.store(Gate, id).update((draft: { open: boolean }) => {
          draft.open = true;
        })
      );
    }

    durableBeginDelivery(...args: unknown[]) {
      this.counts.deliveryCalls++;
      return this.during(() => super.durableBeginDelivery(...args));
    }

    durableDeliveryCall(...args: unknown[]) {
      this.counts.deliveryCalls++;
      return this.during(() => super.durableDeliveryCall(...args));
    }

    durableRenewDelivery(...args: unknown[]) {
      this.counts.deliveryCalls++;
      return this.during(() => super.durableRenewDelivery(...args));
    }

    durableReportDelivery(...args: unknown[]) {
      this.counts.deliveryCalls++;
      return this.during(() => super.durableReportDelivery(...args));
    }

    usage(): Usage {
      return { ...this.counts, storedBytes: this.storage.sql.databaseSize };
    }
  } as unknown as DispatcherClass;
}

const MAX_START_TIMES = 2_000;

// Wrap a destination so that it counts each delivery in the dispatcher's
// usage and times each start call. Each bench creates a new dispatcher. So
// when this dispatcher instance starts a delivery in a slot for the first
// time, the start call goes to a new `WorkflowObject` instance.
function countStarts<D extends { connect(dispatcher: any): any }>(destination: D): D {
  return {
    ...destination,
    connect(dispatcher: { ctx: { usage?: Usage } }) {
      const connected = destination.connect(dispatcher);
      const usedSlots = new Set<number>();
      return {
        ...connected,
        outlivesDispatcher: connected.outlivesDispatcher,
        usesSlots: connected.usesSlots,
        ended(lease: unknown, reason: "lost" | "expired" | "settled", slot?: number) {
          if (reason !== "settled" && dispatcher.ctx.usage) dispatcher.ctx.usage.unsettled[reason]++;
          connected.ended?.(lease, reason, slot);
        },
        async start(delivery: { slot?: number }) {
          const usage = dispatcher.ctx.usage;
          if (usage) usage.started++;
          const fresh = delivery.slot === undefined || !usedSlots.has(delivery.slot);
          if (delivery.slot !== undefined) usedSlots.add(delivery.slot);
          const t0 = Date.now();
          const result = await connected.start(delivery);
          const times = fresh ? usage?.startMs.fresh : usage?.startMs.reused;
          if (times && times.length < MAX_START_TIMES) times.push(Date.now() - t0);
          return result;
        },
      };
    },
  };
}

const basePath = "/durable";

export class InlineDispatcher extends counting(
  DispatcherObject<Router>({ workflows: countStarts(inDispatcher(router)), basePath })
) {}

export class ObjectDispatcher extends counting(
  DispatcherObject<Router>({
    workflows: countStarts(toDurableObject<Router>((env) => env.WORKFLOW_DO)),
    basePath,
  })
) {}

export class ServiceDispatcher extends counting(
  DispatcherObject<Router>({
    // Adds the dispatcher's ID to the start request, so that the service knows
    // which `Ledger` to report to.
    workflows: countStarts(
      toService<Router>((env, { ctx }) => ({
        durableStartDelivery: (request, dispatcher) =>
          env.WORKFLOW_SERVICE.durableStartDelivery({ ...request, ledger: ctx.id.toString() }, dispatcher),
      }))
    ),
    basePath,
  })
) {}

export class QueueDispatcher extends counting(
  DispatcherObject<Router>({
    workflows: countStarts(toQueue<Router>((env) => env.WORKFLOW_QUEUE)),
    basePath,
  })
) {}

// Report the wall time of each delivery to the dispatcher's `Ledger`.
export class Workflows extends WorkflowObject({ router }) {
  async durableStartDelivery(...args: Parameters<InstanceType<ReturnType<typeof WorkflowObject>>["durableStartDelivery"]>) {
    const ctx = this.ctx;
    // The instance is named `<dispatcher ID>/<slot>`.
    const [dispatcherId] = (ctx.id as { name?: string }).name!.split("/");
    this.ctx = recording(ctx, (this.env as Env).LEDGER, dispatcherId!);
    try {
      return await super.durableStartDelivery(...args);
    } finally {
      this.ctx = ctx;
    }
  }
}

// Holds the counts that the remote deliveries of one dispatcher report. Each
// dispatcher has its own `Ledger`, named after the dispatcher's ID.
export class Ledger extends DurableObject {
  // The Cloudflare package's type of `ctx.storage` does not include the key-value API.
  private get kv() {
    return this.ctx.storage as unknown as {
      put(key: string, value: unknown): Promise<void>;
      get<T>(key: string): Promise<T | undefined>;
    };
  }

  async add(remote: Partial<Remote>) {
    const current = await this.read();
    for (const [key, value] of Object.entries(remote)) {
      current[key as keyof Remote] += value ?? 0;
    }
    await this.kv.put("remote", current);
  }

  async read(): Promise<Remote> {
    return (
      (await this.kv.get<Remote>("remote")) ?? {
        deliveries: 0,
        deliveryMs: 0,
        messages: 0,
        invocations: 0,
      }
    );
  }

  ping() {}
}

// The operations that the driver runs on one system. `Execution` is the
// value that the system returns when it starts an execution.
type System<Execution = any> = {
  start(scenario: Scenario, run: Run): Promise<Execution>;
  startBurst(run: Run, count: number): Promise<Execution[]>;
  // Starts `count` executions of the workflow whose steps wait.
  startWaits(run: Run, wait: { steps: number; ms: number }, count: number): Promise<Execution[]>;
  // Resolves when the execution has completed. It waits in the same way as a
  // caller in a Worker. If the system has no call that waits for the result,
  // it reads the status every `pollMs` milliseconds.
  completed(execution: Execution, pollMs?: number): Promise<void>;
  signal(execution: Execution, run: Run): Promise<void>;
  // The cost pass reads the usage of a Durable system from the dispatcher
  // with `usage`. For Cloudflare Workflows, it reads the usage later from
  // Cloudflare's analytics, with the IDs from `instanceIds`.
  usage?(): Promise<Usage & { remote: Remote }>;
  instanceIds?(execution: Execution, scenario: CostScenario): string[];
};

// A burst sends at most this many trigger calls at once.
const TRIGGER_BATCH = 100;

function durable(
  namespace: Namespace<DispatcherStub>,
  ledgers: Namespace<LedgerStub>,
  object: string
): System<string> {
  const id = namespace.idFromName(object);
  const stub = namespace.get(id);
  const ledger = ledgers.get(ledgers.idFromName(String(id)));
  const sdk = createHttpSdkFactory<Router>()({
    url: "http://workflows/durable",
    fetch: (input, init) => stub.fetch(input, init),
  });
  const trigger = async (workflowId: string, params: unknown) =>
    (await sdk.trigger({ workflowId, params } as never)).executionId;
  return {
    start: (scenario, run) => trigger(scenario, run),
    async startBurst(run, count) {
      const ids: string[] = [];
      for (let from = 0; from < count; from += TRIGGER_BATCH) {
        const batch = range(Math.min(TRIGGER_BATCH, count - from)).map((i) => from + i);
        ids.push(...(await Promise.all(batch.map((index) => trigger("burst", { ...run, index })))));
      }
      return ids;
    },
    startWaits: (run, wait, count) =>
      Promise.all(range(count).map(() => trigger("wait", { ...run, ...wait }))),
    async completed(executionId) {
      const view = await sdk.wait(executionId, { timeout: 120_000 });
      if (view?.status !== "completed") throw new Error(`execution ${JSON.stringify(view)}`);
    },
    signal: (_, run) => stub.openGate(run.run),
    usage: async () => ({ ...(await stub.usage()), remote: await ledger.read() }),
  };
}

const NATIVE_POLL_MS = 10;

function native(binding: NativeBinding): System<NativeInstance> {
  return {
    start: (scenario, run) => binding.create({ params: { scenario, ...run } }),
    async startBurst(run, count) {
      const { created, errors } = await binding.createBatch({
        instances: range(count).map((index) => ({ params: { scenario: "burst", ...run, index } })),
      });
      if (errors.length) throw new Error(`createBatch: ${JSON.stringify(errors.slice(0, 3))}`);
      return created;
    },
    async startWaits(run, wait, count) {
      const { created, errors } = await binding.createBatch({
        instances: range(count).map(() => ({ params: { scenario: "wait", ...run, ...wait } })),
      });
      if (errors.length) throw new Error(`createBatch: ${JSON.stringify(errors.slice(0, 3))}`);
      return created;
    },
    async completed(instance, pollMs = NATIVE_POLL_MS) {
      const deadline = Date.now() + 120_000;
      for (;;) {
        const { status, error } = await instance.status();
        if (status === "complete") return;
        if (status === "errored" || status === "terminated" || Date.now() > deadline) {
          throw new Error(`instance ${status}: ${JSON.stringify(error)}`);
        }
        await sleep(pollMs);
      }
    },
    signal: (instance) => instance.sendEvent({ type: "go", payload: {} }),
    instanceIds: (instance, scenario) => [
      instance.id,
      ...(scenario === "children" ? range(sizes.children).map((i) => `${instance.id}-c${i}`) : []),
    ],
  };
}

// For each label: the arrival times of the two `mark` calls that `mark` in
// `shared.ts` makes, and the time of its warm-up call.
type Marks = Map<string, [number?, number?, number?]>;
type Metrics = Record<string, number | number[]>;
type Context = {
  system: System;
  run: Run;
  // Resolves once both calls of every label have arrived.
  marked(...labels: string[]): Promise<Record<string, Marked>>;
};
type Marked = {
  // When the step function started, and when it continued after it called the clock.
  started: number;
  reported: number;
  roundTrip: number;
};

function read(marks: Marks, label: string): Marked {
  const [first, second, warmMs] = marks.get(label) as [number, number, number];
  const roundTrip = second - first;
  return { started: first - warmMs - roundTrip / 2, reported: second + roundTrip / 2, roundTrip };
}

// Each function runs one execution, or one burst, and returns its
// measurements in milliseconds. Every `Date.now()` here comes after an
// awaited call, so the clock of this object is current.
const measures: Record<Scenario, (context: Context) => Promise<Metrics>> = {
  async start({ system, run, marked }) {
    const t0 = Date.now();
    const execution = await system.start("start", run);
    const accepted = Date.now();
    await system.completed(execution);
    const result = Date.now();
    const { start } = await marked("start");
    return {
      accepted: accepted - t0,
      firstStep: start.started - t0,
      // Subtract the time that the step function spent calling the clock.
      result: result - t0 - (start.reported - start.started),
    };
  },

  async chain({ system, run, marked }) {
    const execution = await system.start("chain", run);
    const { a, b } = await marked("a", "b");
    await system.completed(execution);
    return { perStep: (b.started - a.reported) / sizes.chainSteps };
  },

  async payload({ system, run, marked }) {
    const execution = await system.start("payload", run);
    const { a, b } = await marked("a", "b");
    await system.completed(execution);
    return { perStep: (b.started - a.reported) / sizes.payloadSteps };
  },

  async sleep({ system, run, marked }) {
    const execution = await system.start("sleep", run);
    const labels = range(sizes.sleeps + 1).map((i) => `t${i}`);
    const marks = await marked(...labels);
    await system.completed(execution);
    return {
      late: labels
        .slice(1)
        .map((label, i) => marks[label].started - marks[labels[i]].reported - sizes.sleepMs),
    };
  },

  async fanout({ system, run, marked }) {
    const execution = await system.start("fanout", run);
    const { a, b } = await marked("a", "b");
    await system.completed(execution);
    return { over: b.started - a.reported - sizes.fanOutMs };
  },

  async signal({ system, run, marked }) {
    const execution = await system.start("signal", run);
    // The wait is the first step of the workflow, so it has begun after this
    // sleep. In real use, a signal usually arrives long after the wait
    // begins, with no other call to the execution in between. So the driver
    // makes no other call either.
    await sleep(SIGNAL_AFTER_MS);
    const sent = Date.now();
    await system.signal(execution, run);
    const { woke } = await marked("woke");
    await system.completed(execution);
    return { wake: woke.started - sent };
  },

  async children({ system, run, marked }) {
    const execution = await system.start("children", run);
    const { a, b } = await marked("a", "b");
    await system.completed(execution);
    return { total: b.started - a.reported };
  },

  async burst({ system, run, marked }) {
    const t0 = Date.now();
    await system.startBurst(run, sizes.burst);
    const accepted = Date.now();
    const marks = await marked(...range(sizes.burst).map((i) => `done${i}`));
    const times = Object.values(marks)
      .map((done) => done.started - t0)
      .sort((x, y) => x - y);
    return {
      accepted: accepted - t0,
      median: times[Math.floor(times.length / 2)],
      last: times[times.length - 1],
    };
  },
};

const MARK_TIMEOUT_MS = 120_000;
const SIGNAL_AFTER_MS = 3_000;
// A Durable dispatcher settles its last delivery just after the caller sees
// the result. A remote delivery reports to the `Ledger` after that.
const COST_SETTLE_MS = 3_000;
const COST_POLL_MS = 250;

// Runs a scenario with step functions that do not call the clock. Returns
// the billed usage of a Durable system, or the IDs of the Cloudflare
// Workflows instances.
async function cost(system: System, scenario: CostScenario, bench: string, repeats: number) {
  const before = await system.usage?.();
  const instances: string[] = [];
  let executions = 0;
  for (let i = 0; i < repeats; i++) {
    const run = { bench, run: crypto.randomUUID(), quiet: true };
    let started: unknown[];
    if (scenario in WAITS) {
      const { steps, ms, burst } = WAITS[scenario as WaitScenario];
      started = await system.startWaits(run, { steps, ms }, burst);
    } else if (scenario === "burst") {
      started = await system.startBurst(run, sizes.burst);
    } else {
      started = [await system.start(scenario as Scenario, run)];
      if (scenario === "signal") {
        await sleep(SIGNAL_AFTER_MS);
        await system.signal(started[0], run);
      }
    }
    await Promise.all(started.map((execution) => system.completed(execution, COST_POLL_MS)));
    executions += started.length;
    instances.push(...started.flatMap((e) => system.instanceIds?.(e, scenario) ?? []));
  }
  if (!before) return { executions, instances };
  await sleep(COST_SETTLE_MS);
  const after = await system.usage!();
  if (after.instance !== before.instance) throw new Error("the object restarted during the pass");
  const difference = <T extends object>(later: T, earlier: T) =>
    Object.fromEntries(
      Object.entries(later).map(([key, value]) => [
        key,
        typeof value === "number" ? value - (earlier as Record<string, any>)[key] : value,
      ])
    );
  const usage = { ...difference(after, before), remote: difference(after.remote, before.remote) };
  return { executions, usage };
}

const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

// Drives one measurement per request. It is also the clock of every
// measurement: the step functions of every system call `mark` on it, and the
// driver reads its own times here too. So no figure compares the clocks of
// two machines.
export class Bench extends DurableObject<Env> {
  private runs = new Map<string, Marks>();
  private pending: { run: string; labels: string[]; resolve(): void }[] = [];

  warm() {}

  mark(run: string, label: string, call: 0 | 1, warmMs = 0) {
    const now = Date.now();
    const marks = this.marksOf(run);
    let times = marks.get(label);
    if (!times) marks.set(label, (times = []));
    // If a step function runs twice, keep the times of the first run.
    if (times[call] === undefined) {
      times[call] = now;
      if (call === 0) times[2] = warmMs;
    }
    this.pending = this.pending.filter((waiter) => {
      if (waiter.run !== run || !this.complete(marks, waiter.labels)) return true;
      waiter.resolve();
      return false;
    });
  }

  private marksOf(run: string) {
    let marks = this.runs.get(run);
    if (!marks) this.runs.set(run, (marks = new Map()));
    return marks;
  }

  private complete(marks: Marks, labels: string[]) {
    return labels.every((label) => marks.get(label)?.[1] !== undefined);
  }

  private async marked(run: string, labels: string[]) {
    const marks = this.marksOf(run);
    if (!this.complete(marks, labels)) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await new Promise<void>((resolve, reject) => {
          this.pending.push({ run, labels, resolve });
          timer = setTimeout(() => {
            const missing = labels.filter((label) => !this.complete(marks, [label]));
            reject(new Error(`no mark after ${MARK_TIMEOUT_MS} ms for: ${missing.slice(0, 5)}`));
          }, MARK_TIMEOUT_MS);
        });
      } finally {
        clearTimeout(timer);
      }
    }
    return Object.fromEntries(labels.map((label) => [label, read(marks, label)]));
  }

  // Compare two times. The first time is a call to a new Durable Object,
  // like the call that starts a `toDurableObject` delivery. The second time
  // is a call on a new stub to the same object, which now exists.
  private async objects(n: number) {
    const fresh: number[] = [];
    const existing: number[] = [];
    const ledgers = this.env.LEDGER;
    for (let i = 0; i < n; i++) {
      const name = `probe-${crypto.randomUUID()}`;
      let t0 = Date.now();
      await ledgers.get(ledgers.idFromName(name)).ping();
      fresh.push(Date.now() - t0);
      t0 = Date.now();
      await ledgers.get(ledgers.idFromName(name)).ping();
      existing.push(Date.now() - t0);
    }
    return { fresh, existing };
  }

  // The bursts of the load test, keyed by run. This object sends the trigger
  // calls of a burst to the dispatcher. So the calls take one extra hop, like
  // calls from a caller in another Durable Object.
  private bursts = new Map<string, { t0: number; count: number; accepted?: number; error?: string }>();

  private startLoad(name: SystemName, bench: string, count: number) {
    const system = durable(this.env[DISPATCHERS[name as keyof typeof DISPATCHERS]], this.env.LEDGER, bench);
    const run = { bench, run: crypto.randomUUID() };
    const burst: { t0: number; count: number; accepted?: number; error?: string } = { t0: Date.now(), count };
    this.bursts.set(run.run, burst);
    this.ctx.waitUntil(
      system.startBurst(run, count).then(
        () => void (burst.accepted = Date.now() - burst.t0),
        (err) => void (burst.error = String(err))
      )
    );
    return { run: run.run };
  }

  private async readLoad(name: SystemName, bench: string, run: string) {
    const burst = this.bursts.get(run);
    if (!burst) return { error: "unknown run" };
    const marks = this.marksOf(run);
    const done = range(burst.count).filter((i) => marks.get(`done${i}`)?.[1] !== undefined);
    const times = done.map((i) => marks.get(`done${i}`)![1]! - burst.t0).sort((a, b) => a - b);
    const namespace = this.env[DISPATCHERS[name as keyof typeof DISPATCHERS]];
    const usage = await namespace.get(namespace.idFromName(bench)).usage();
    return {
      count: burst.count,
      done: done.length,
      accepted: burst.accepted,
      error: burst.error,
      median: times[Math.floor(times.length / 2)],
      last: times[times.length - 1],
      elapsed: Date.now() - burst.t0,
      usage: { ...usage, startMs: undefined },
      starts: usage.startMs,
    };
  }

  async fetch(request: Request) {
    const { searchParams, pathname } = new URL(request.url);
    if (pathname === "/objects") return json(await this.objects(Number(searchParams.get("n") ?? 20)));
    const bench = searchParams.get("bench")!;
    if (pathname === "/load") {
      const system = searchParams.get("system") as SystemName;
      if (system === "native" || !SYSTEMS.includes(system)) return json({ error: "unknown system" }, 400);
      const run = searchParams.get("run");
      return json(
        run
          ? await this.readLoad(system, bench, run)
          : this.startLoad(system, bench, Number(searchParams.get("n") ?? 300))
      );
    }
    if (pathname === "/usage") {
      const system = searchParams.get("system") as SystemName;
      if (system === "native" || !SYSTEMS.includes(system)) return json({ error: "unknown system" }, 400);
      const namespace = this.env[DISPATCHERS[system]];
      return json(await namespace.get(namespace.idFromName(bench)).usage());
    }
    const scenario = searchParams.get("scenario") as CostScenario;
    const name = searchParams.get("system") as SystemName;
    const known: readonly string[] = pathname === "/cost" ? COST_SCENARIOS : SCENARIOS;
    if (!known.includes(scenario) || !SYSTEMS.includes(name)) {
      return json({ error: "unknown scenario or system" }, 400);
    }
    const system =
      name === "native"
        ? native(this.env.NATIVE)
        : durable(this.env[DISPATCHERS[name]], this.env.LEDGER, bench);
    if (pathname === "/cost") {
      try {
        return json(await cost(system, scenario, bench, Number(searchParams.get("repeats") ?? 1)));
      } catch (err) {
        return json({ error: String(err) }, 500);
      }
    }
    const run = { bench, run: crypto.randomUUID() };
    try {
      const metrics = await measures[scenario as Scenario]({
        system,
        run,
        marked: (...labels) => this.marked(run.run, labels),
      });
      const roundTrips = [...this.marksOf(run.run).keys()].map(
        (label) => read(this.marksOf(run.run), label).roundTrip
      );
      return json({ metrics, roundTrips });
    } catch (err) {
      return json({ error: String(err) }, 500);
    } finally {
      this.runs.delete(run.run);
      this.pending = this.pending.filter((waiter) => waiter.run !== run.run);
    }
  }
}

const DISPATCHERS = {
  inline: "INLINE",
  object: "OBJECT",
  service: "SERVICE",
  queue: "QUEUE",
} as const satisfies Record<Exclude<SystemName, "native">, keyof Env>;

export default {
  async fetch(request: Request, env: Env) {
    // If no secret is configured, refuse every request.
    if (!env.BENCH_SECRET || request.headers.get("x-bench-secret") !== env.BENCH_SECRET) {
      return new Response("Forbidden", { status: 403 });
    }
    const bench = new URL(request.url).searchParams.get("bench");
    if (!bench) return new Response("Missing bench", { status: 400 });
    return env.BENCH.get(env.BENCH.idFromName(bench)).fetch(request);
  },
};
