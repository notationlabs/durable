/**
 * A test-only model of the Notation reconciler's deploy on `step.dag`. It
 * checks the consumer's assumptions, not the engine.
 *
 * The reconciler (`packages/reconciler/src/durable/` in the notation
 * repository) keeps an in-memory set of the resources that the deploy has
 * reconciled so far. When a consumer's operation needs a credential whose
 * value the process does not hold, `obtainCredentials` rotates the credential
 * on its producer, which revokes the old value, and then reconciles again
 * every sibling in that set that takes the credential. A redelivery finds the
 * rotated version in the journal without its value, and rotates again. Today
 * deploy reconciles one resource at a time, so every sibling that runs before
 * the rotation is in the set.
 *
 * The model keeps those parts: a producer with one credential (`key`), and
 * consumers that take it. The value of a version is "held" in process memory
 * only. A rotation revokes the version before it. The questions are whether
 * extra edges between the consumers of a credential keep this correct when
 * nodes run in parallel, and whether a replay makes the same choices.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { Logger } from "pino";
import {
  DEFAULT_LEASE_DURATION,
  WorkflowRunner,
  type ExecutionLease,
  type Runtime,
} from "@durable/core";
import { MemoryRuntime } from "@durable/test-runtime";
import { workflow, type DagNode, type StepRunner } from "@durable/sdk";

const logger = { info() {}, error() {}, warn() {}, debug() {} } as unknown as Logger;

const START = 1_000_000_000;
const MINUTE = 60_000;
const DEPLOY = "deploy-1";

type Consumer = {
  id: string;
  /** What the consumer's reconcile decides. A noop does not receive the credential. */
  action: "noop" | "create";
};

type DeployParams = {
  consumers: Consumer[];
  /** Adds an edge from each consumer of the key to the one declared before it. */
  chain: boolean;
  /** Delays of an unrelated slow node, so that the deploy spans deliveries. */
  cdnPolls?: number;
};

/** A choice that `obtainKey` made in one evaluation of the workflow. */
type Choice = { id: string; rotated: string | null; refreshed: string[] };

/** The cloud. It outlives deliveries and processes. */
const cloud = {
  key: "v0",
  rotations: 0,
  revoked: new Set<string>(),
  /** The version of the key that each consumer was configured with. */
  configured: new Map<string, string>(),
};

/** The values the process holds, as the reconciler's `held` map. A new process holds none. */
const held = new Set<string>();

/** Step functions that ran, in the order they started. */
let ran: string[] = [];
/** The choices of `obtainKey`, per evaluation. */
let choices: Choice[] = [];
const gates = new Map<string, { entered: Promise<void>; enter(): void; opened: Promise<void>; open(): void }>();

function closeGate(name: string) {
  let enter!: () => void;
  let open!: () => void;
  const gate = {
    entered: new Promise<void>((resolve) => (enter = resolve)),
    opened: new Promise<void>((resolve) => (open = resolve)),
    enter: () => enter(),
    open: () => open(),
  };
  gates.set(name, gate);
  return gate;
}

/** A step function body: records that it ran, waits at its gate if one is closed, and takes a few milliseconds. */
async function work<T>(name: string, fn: () => T): Promise<T> {
  ran.push(name);
  const gate = gates.get(name);
  if (gate) {
    gate.enter();
    await gate.opened;
  }
  await new Promise((resolve) => setTimeout(resolve, 5));
  return fn();
}

/** The producer's `rotate`: a new version, held by this process, that revokes the one before it. */
function rotate(): string {
  const version = `v${++cloud.rotations}`;
  cloud.revoked.add(cloud.key);
  cloud.key = version;
  held.add(version);
  return version;
}

/** An operation that reveals the credential. It fails if the process does not hold the value. */
function configure(id: string, version: string): string {
  if (!held.has(version)) throw new Error(`${id} receives ${version}, whose value is not held`);
  cloud.configured.set(id, version);
  return version;
}

/** The consumers whose configured key is not the producer's current key. */
function stale(): string[] {
  return [...cloud.configured].filter(([, version]) => version !== cloud.key).map(([id]) => id);
}

type Deploy = {
  /** The producer's output, as `resource.output`. Shared by every node. */
  producer: { output?: string };
  /** As `DeployContext.reconciled`. Shared by every node. */
  reconciled: Set<string>;
};

/** As `obtainCredentials` for one credential whose producer has `rotate`. */
async function* obtainKey(step: StepRunner, id: string, version: string, deploy: Deploy) {
  if (held.has(version)) {
    choices.push({ id, rotated: null, refreshed: [] });
    return version;
  }
  // A redelivery finds the version of an earlier attempt without its value,
  // so it rotates again.
  for (let attempt = 0; ; attempt++) {
    const next = yield* step.run(`${id}:rotate:${attempt}`, () =>
      work(`${id}:rotate:${attempt}`, rotate)
    );
    deploy.producer.output = next;
    if (!held.has(next)) continue;
    const refreshed: string[] = [];
    // Iterates the live set, as the reconciler does, so a sibling that is
    // added while this loop waits on a step is visited too.
    for (const sibling of deploy.reconciled) {
      if (sibling === id) continue;
      const key = `${id}:refresh:${sibling}:${next}`;
      yield* step.run(key, () => work(key, () => configure(sibling, next)));
      refreshed.push(sibling);
    }
    choices.push({ id, rotated: next, refreshed });
    return next;
  }
}

/** As `reconcileResource` for a consumer of the key. */
async function* reconcileConsumer(step: StepRunner, consumer: Consumer, deploy: Deploy) {
  const { id } = consumer;
  // As the `params` step: pins the version that the consumer's params name.
  let version = yield* step.run(`${id}:params`, () =>
    work(`${id}:params`, () => deploy.producer.output!)
  );
  // As the drift read. A test can hold a consumer here with a gate.
  yield* step.run(`${id}:read`, () => work(`${id}:read`, () => null));
  if (consumer.action !== "noop") {
    version = yield* obtainKey(step, id, version, deploy);
    const v = version;
    yield* step.run(`${id}:apply`, () => work(`${id}:apply`, () => configure(id, v)));
  }
  deploy.reconciled.add(id);
  return version;
}

const router = {
  deploy: workflow(async function* (step, event) {
    const { consumers, chain, cdnPolls = 0 } = event.params as DeployParams;
    const deploy: Deploy = { producer: {}, reconciled: new Set() };
    return yield* step.dag("deploy", (node) => {
      const key = node("key", () =>
        (async function* () {
          // The key was made in an earlier deploy. Its value is not held.
          const output = yield* step.run("key", () => work("key", () => cloud.key));
          deploy.producer.output = output;
          return output;
        })()
      );
      const cdn = node("cdn", () =>
        (async function* () {
          for (let poll = 0; poll < cdnPolls; poll++) {
            yield* step.delay(`cdn-poll-${poll}`, MINUTE);
          }
          return yield* step.run("cdn", () => work("cdn", () => "cdn"));
        })()
      );
      let previous: DagNode<string> | undefined;
      const nodes = consumers.map((consumer) => {
        const deps = chain && previous ? [key, previous] : [key];
        previous = node(consumer.id, deps, () => reconcileConsumer(step, consumer, deploy));
        return previous;
      });
      return [cdn, ...nodes];
    });
  }),
};

let runtime: Runtime;
let runner: WorkflowRunner<typeof router>;

beforeEach(() => {
  cloud.key = "v0";
  cloud.rotations = 0;
  cloud.revoked.clear();
  cloud.configured.clear();
  held.clear();
  ran = [];
  choices = [];
  gates.clear();
  vi.useFakeTimers({ toFake: ["Date"], now: START });
  runtime = new MemoryRuntime();
  runner = new WorkflowRunner(runtime, { router, logger });
});

afterEach(() => {
  vi.useRealTimers();
});

/** Consumers that exist from an earlier deploy hold the key it made. */
function existing(...ids: string[]) {
  for (const id of ids) cloud.configured.set(id, "v0");
}

async function admit(params: DeployParams) {
  await runtime.executions.admit({
    executionId: DEPLOY,
    workflowId: "deploy",
    params,
    context: new Map(),
  });
}

async function claim(): Promise<ExecutionLease> {
  const [lease] = await runtime.executions.claimDue({
    limit: 1,
    duration: DEFAULT_LEASE_DURATION,
    filter: { executionIds: [DEPLOY] },
  });
  return lease!;
}

function run(lease: ExecutionLease) {
  return runtime.executions.get(DEPLOY).then((record) =>
    runner.run(
      { workflowId: "deploy", executionId: DEPLOY, params: record!.params, context: new Map() },
      { lease, signal: new AbortController().signal }
    )
  );
}

async function deliver() {
  const lease = await claim();
  const outcome = await run(lease);
  await runtime.executions.acknowledge({ lease, outcome });
  return outcome;
}

/** Runs a delivery, and returns the choices that its evaluation made. */
async function deliverChoices() {
  choices = [];
  const outcome = await deliver();
  return { outcome, choices };
}

async function recorded(stepKey: string) {
  return (await runtime.heap.readStep({ executionId: DEPLOY, stepKey })) !== null;
}

async function until(condition: () => Promise<boolean> | boolean) {
  for (let attempt = 0; attempt < 500; attempt++) {
    if (await condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  throw new Error("condition not met");
}

const sequential = [
  { id: "c1", action: "noop" },
  { id: "c2", action: "create" },
  { id: "c3", action: "create" },
] satisfies Consumer[];

describe("a deploy-shaped model of the reconciler on step.dag", () => {
  describe("without extra edges between the consumers of a credential", () => {
    test("a consumer still in flight when a sibling rotates the key is not refreshed, and keeps the revoked key", async () => {
      existing("c1");
      const c1 = closeGate("c1:read");
      await admit({
        consumers: [
          { id: "c1", action: "noop" },
          { id: "c2", action: "create" },
        ],
        chain: false,
      });
      const lease = await claim();
      const delivery = run(lease);
      await c1.entered;
      await until(() => recorded("c2:apply"));
      c1.open();
      expect(await delivery).toMatchObject({ status: "completed" });

      // c2 rotated while c1 was not yet in the reconciled set.
      expect(choices).toEqual([{ id: "c2", rotated: "v1", refreshed: [] }]);
      expect(cloud.revoked).toContain("v0");
      expect(stale()).toEqual(["c1"]);
    });

    test("two consumers created at once both rotate, and one is left with the key the other revoked", async () => {
      await admit({
        consumers: [
          { id: "c1", action: "create" },
          { id: "c2", action: "create" },
        ],
        chain: false,
      });
      expect(await deliver()).toMatchObject({ status: "completed" });

      // Both pinned v0 in their params before either rotated. In the
      // sequential deploy, c2 would pin c1's version, hold it, and not rotate.
      expect(cloud.rotations).toBe(2);
      expect(choices.map((choice) => choice.rotated).sort()).toEqual(["v1", "v2"]);
      expect(stale()).toHaveLength(1);
    });

    test("a replay builds the reconciled set again from the replay's own timing, and refreshes a sibling that the first delivery did not", async () => {
      existing("c1");
      const c1 = closeGate("c1:read");
      await admit({
        consumers: [
          { id: "c1", action: "noop" },
          { id: "c2", action: "create" },
        ],
        chain: false,
        cdnPolls: 1,
      });
      const lease = await claim();
      choices = [];
      const delivery = run(lease);
      await c1.entered;
      await until(() => recorded("c2:apply"));
      c1.open();
      const first = await delivery;
      await runtime.executions.acknowledge({ lease, outcome: first });
      expect(first).toEqual({ status: "suspended", wakeAt: START + MINUTE });
      expect(choices).toEqual([{ id: "c2", rotated: "v1", refreshed: [] }]);
      expect(stale()).toEqual(["c1"]);

      // On replay, c1's recorded steps return at once, so c1 enters the set
      // before c2 reaches its refresh loop. The replay chooses to refresh
      // c1, which runs a step that the first delivery never recorded.
      vi.setSystemTime(Date.now() + MINUTE);
      const replay = await deliverChoices();
      expect(replay.outcome).toMatchObject({ status: "completed" });
      expect(replay.choices).toEqual([{ id: "c2", rotated: "v1", refreshed: ["c1"] }]);
      expect(ran).toContain("c2:refresh:c1:v1");
      // Here the different choice happens to repair c1. A replay whose
      // timing differs the other way would skip a recorded refresh instead.
      expect(stale()).toEqual([]);
    });
  });

  describe("with an edge from each consumer of the credential to the one before it", () => {
    test("each rotation refreshes every sibling before it, a later consumer reuses the held key, and an unrelated node does not wait", async () => {
      existing("c1");
      await admit({ consumers: sequential, chain: true, cdnPolls: 2 });
      const first = await deliverChoices();
      // Every consumer finished in the first delivery while cdn polls.
      expect(first.outcome).toEqual({ status: "suspended", wakeAt: START + MINUTE });
      expect(await recorded("c3:apply")).toBe(true);
      expect(first.choices).toEqual([
        { id: "c2", rotated: "v1", refreshed: ["c1"] },
        { id: "c3", rotated: null, refreshed: [] },
      ]);
      expect(cloud.rotations).toBe(1);
      expect(stale()).toEqual([]);
      const ranFirst = [...ran];

      // Replays in the same process make the same choices and run no step
      // function again.
      for (const wake of [2, 3]) {
        vi.setSystemTime(START + (wake - 1) * MINUTE);
        const replay = await deliverChoices();
        expect(replay.choices).toEqual(first.choices);
        expect(replay.outcome).toMatchObject(
          wake === 3 ? { status: "completed" } : { status: "suspended" }
        );
      }
      expect(ran).toEqual([...ranFirst, "cdn"]);
      expect(stale()).toEqual([]);
    });

    test("after a new process, the replay rotates again as the sequential deploy does, and the last consumer that rotated keeps a revoked key", async () => {
      existing("c1");
      await admit({ consumers: sequential, chain: true, cdnPolls: 1 });
      const first = await deliverChoices();
      expect(first.outcome).toEqual({ status: "suspended", wakeAt: START + MINUTE });
      expect(stale()).toEqual([]);

      // The next delivery runs in a new process, which holds no values.
      held.clear();
      vi.setSystemTime(START + MINUTE);
      const replay = await deliverChoices();
      expect(replay.outcome).toMatchObject({ status: "completed" });
      // c2's recorded rotation (v1) is not held, so it rotates again. c3's
      // params name v1 too, so c3 rotates as well. The chain keeps the
      // refreshed siblings the same as in the first delivery.
      expect(replay.choices).toEqual([
        { id: "c2", rotated: "v2", refreshed: ["c1"] },
        { id: "c3", rotated: "v3", refreshed: ["c1", "c2"] },
      ]);
      // c3's apply step replays its recorded result, so c3 is never
      // configured with the version that its own rotation made. The same follows from the
      // reconciler's step keys when it deploys one resource at a time.
      expect(ran.filter((name) => name.endsWith(":apply"))).toEqual(["c2:apply", "c3:apply"]);
      expect(stale()).toEqual(["c3"]);
    });
  });
});
