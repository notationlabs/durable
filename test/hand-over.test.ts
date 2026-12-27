import { beforeEach, expect, test } from "vitest";
import type { Logger } from "pino";
import { DEFAULT_LEASE_DURATION, WorkflowRunner, type WorkflowRouter } from "@durable/core";
import { liveRecord } from "@durable/runtime-conformance";
import { MemoryRuntime } from "@durable/test-runtime";
import { defineStore, workflow } from "@durable/sdk";
import { testSchema } from "@durable/test-utils";

const logger = { info() {}, error() {}, warn() {}, debug() {} } as unknown as Logger;

const START = 1_000_000_000;
const SECOND = 1_000;

let now = START;
let ran: string[] = [];

// A step function that records its name and moves the clock on by `ms`.
const work = (name: string, ms: number) => () => {
  ran.push(name);
  now += ms;
  return name;
};

const Approval = defineStore("approval", testSchema<{ granted: boolean }>(), {
  initial: () => ({ granted: false }),
});

const router = {
  waits: workflow(async function* (step) {
    const approval = step.store(Approval, { id: "request" });
    return yield* step.all(
      "both",
      [
        approval.when("first", (state) => state.granted, { deadline: START + SECOND }),
        approval.when("second", (state) => state.granted, { deadline: START + SECOND }),
      ],
      { concurrency: 1 }
    );
  }),
  steps: workflow(async function* (step) {
    const a = yield* step.run("a", work("a", 10 * SECOND));
    const b = yield* step.run("b", work("b", 10 * SECOND));
    const c = yield* step.run("c", work("c", 10 * SECOND));
    return [a, b, c].join("");
  }),
  all: workflow(async function* (step) {
    return yield* step.all(
      "both",
      [
        (async function* () {
          const a1 = yield* step.run("a1", work("a1", 10 * SECOND));
          const a2 = yield* step.run("a2", work("a2", 10 * SECOND));
          return a1 + a2;
        })(),
        (async function* () {
          const b1 = yield* step.run("b1", work("b1", 10 * SECOND));
          const b2 = yield* step.run("b2", work("b2", 10 * SECOND));
          return b1 + b2;
        })(),
      ],
      { concurrency: 1 }
    );
  }),
  race: workflow(async function* (step) {
    const winner = yield* step.race("first", [
      (async function* () {
        return yield* step.run("fast", work("fast", 20 * SECOND));
      })(),
      (async function* () {
        yield* step.run("slow1", work("slow1", 0));
        return yield* step.run("slow2", work("slow2", 0));
      })(),
    ]);
    yield* step.run("after", work("after", 0));
    return winner;
  }),
} satisfies WorkflowRouter;

beforeEach(() => {
  now = START;
  ran = [];
});

function setup() {
  const runtime = new MemoryRuntime({ clock: () => now });
  const runner = new WorkflowRunner(runtime, { router, logger });

  // Claims the execution, runs one delivery that hands over `handOverAfter`
  // after it starts, and acknowledges its outcome.
  async function deliver(executionId: string, handOverAfter: number) {
    const [lease] = await runtime.executions.claimDue({
      limit: 1,
      duration: DEFAULT_LEASE_DURATION,
      filter: { executionIds: [executionId] },
    });
    if (!lease) throw new Error(`could not claim "${executionId}"`);
    const record = await liveRecord(runtime.executions, executionId);
    const outcome = await runner.run(
      { workflowId: record.workflowId, executionId, params: record.params, context: record.context },
      { lease, signal: new AbortController().signal, deadline: now + handOverAfter }
    );
    await runtime.executions.acknowledge({ lease, outcome });
    return outcome;
  }

  async function admit(workflowId: keyof typeof router) {
    await runtime.executions.admit({
      workflowId,
      executionId: workflowId,
      params: undefined,
      context: new Map(),
    });
    return workflowId;
  }

  return { runtime, deliver, admit };
}

test("a delivery past its deadline ends suspended until now before its next step", async () => {
  const { runtime, deliver, admit } = setup();
  const id = await admit("steps");

  expect(await deliver(id, 15 * SECOND)).toEqual({ status: "suspended", wakeAt: START + 20 * SECOND });
  expect(ran).toEqual(["a", "b"]);
  expect((await runtime.executions.get(id))!.status).toBe("suspended");

  expect(await deliver(id, 15 * SECOND)).toEqual({ status: "completed", result: "abc" });
  expect(ran).toEqual(["a", "b", "c"]);
});

test("a delivery whose deadline has passed when it starts still runs one step", async () => {
  const { deliver, admit } = setup();
  const id = await admit("steps");

  expect(await deliver(id, 0)).toMatchObject({ status: "suspended" });
  expect(ran).toEqual(["a"]);
  expect(await deliver(id, 0)).toMatchObject({ status: "suspended" });
  expect(ran).toEqual(["a", "b"]);
  expect(await deliver(id, 0)).toEqual({ status: "completed", result: "abc" });
  expect(ran).toEqual(["a", "b", "c"]);
});

test("a delivery past its deadline still reaches a second waiting branch", async () => {
  const { deliver, admit } = setup();
  const id = await admit("waits");

  expect(await deliver(id, 0)).toEqual({ status: "suspended", wakeAt: START });
  expect(await deliver(id, 0)).toEqual({ status: "suspended", wakeAt: START + SECOND });
  now += SECOND;
  expect(await deliver(id, 0)).toMatchObject({ status: "completed" });
});

test("a delivery without a deadline does not hand over", async () => {
  const { runtime, admit } = setup();
  const id = await admit("steps");
  const runner = new WorkflowRunner(runtime, { router, logger });
  const [lease] = await runtime.executions.claimDue({ limit: 1, duration: DEFAULT_LEASE_DURATION });

  const outcome = await runner.run(
    { workflowId: "steps", executionId: id, params: undefined, context: new Map() },
    { lease: lease!, signal: new AbortController().signal }
  );

  expect(outcome).toEqual({ status: "completed", result: "abc" });
});

test("the branches of step.all hand over, and the next delivery finishes them", async () => {
  const { deliver, admit } = setup();
  const id = await admit("all");

  // With a concurrency of 1, b1 starts when a1 ends, before the deadline.
  expect(await deliver(id, 15 * SECOND)).toMatchObject({ status: "suspended" });
  expect(ran).toEqual(["a1", "b1"]);

  expect(await deliver(id, 15 * SECOND)).toEqual({ status: "completed", result: ["a1a2", "b1b2"] });
  expect(ran).toEqual(["a1", "b1", "a2", "b2"]);
});

test("a race won while another branch has handed over replays to the same winner", async () => {
  const { deliver, admit } = setup();
  const id = await admit("race");

  // "fast" moves the clock past the deadline. So the other branch hands over
  // before "slow1", and "fast" wins the race because it returned. Then the
  // delivery hands over before "after".
  expect(await deliver(id, 10 * SECOND)).toMatchObject({ status: "suspended" });
  expect(ran).toEqual(["fast"]);

  // The replay stops the other branch where it handed over.
  expect(await deliver(id, 10 * SECOND)).toEqual({
    status: "completed",
    result: { index: 0, value: "fast" },
  });
  expect(ran).toEqual(["fast", "after"]);
});
