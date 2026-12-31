import {
  RetryableError,
  WorkflowCancelledError,
  createWorkflow,
  defineStore,
  type StandardSchemaV1,
} from "@durable/sdk";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export class StepFailure extends Error {
  name = "StepFailure";
}

function schema<T>(): StandardSchemaV1<unknown, T> {
  return {
    "~standard": { version: 1, vendor: "destinations", validate: (value) => ({ value: value as T }) },
  };
}

const Gate = defineStore("gate", schema<{ open: boolean; by?: string }>(), {
  initial: () => ({ open: false }),
});

const steps = createWorkflow(async function* (step, event: { params: { n: number } }) {
  const a = yield* step.run("a", () => event.params.n + 1);
  const b = yield* step.run("b", () => a * 2);
  return b;
});

// One delivery records the value. After the delay, the next delivery reads
// the value back from the step records.
const values = createWorkflow(async function* (step) {
  const value = yield* step.run("value", () => ({
    at: new Date(0),
    tags: new Set(["a", "b"]),
    counts: new Map([["x", 1n]]),
  }));
  yield* step.delay("between", 20);
  return value;
});

const failing = createWorkflow(async function* (step) {
  yield* step.run("fail", () => {
    throw new StepFailure("the step failed");
  });
});

// The number of attempts of the step, keyed by execution ID. The map stays in
// memory between deliveries, so it also counts attempts that run in
// different deliveries.
const attempts = new Map<string, number>();

const retried = createWorkflow(async function* (step, event) {
  return yield* step.run("flaky", () => {
    const attempt = (attempts.get(event.executionId) ?? 0) + 1;
    attempts.set(event.executionId, attempt);
    if (attempt < 3) throw new RetryableError("not yet", { maxAttempts: 3, retryInterval: 20 });
    return attempt;
  });
});

const delayed = createWorkflow(async function* (step, event: { params: { ms: number } }) {
  const before = yield* step.run("before", () => Date.now());
  yield* step.delay("wait", event.params.ms);
  const after = yield* step.run("after", () => Date.now());
  return after - before;
});

const child = createWorkflow(async function* (step, event: { params: { n: number } }) {
  yield* step.delay("wait", 20);
  return event.params.n * 3;
});

const parent = createWorkflow(async function* (step) {
  const { executionId } = yield* step.start("start-child", {
    workflowId: "child",
    params: { n: 7 },
  });
  const joined = yield* step.join<number>("join-child", executionId);
  const called = yield* step.call<typeof child>("call-child", {
    workflowId: "child",
    params: { n: 2 },
  });
  return [joined, called];
});

const waiter = createWorkflow(async function* (step, event: { params: { gate: string } }) {
  const gate = step.store(Gate, { id: event.params.gate });
  return yield* gate.when("open", (state) => (state.open ? state.by : undefined));
});

const opener = createWorkflow(async function* (step, event: { params: { gate: string }; executionId: string }) {
  const gate = step.store(Gate, { id: event.params.gate });
  yield* gate.update("open", (draft) => {
    draft.open = true;
    draft.by = event.executionId;
  });
});

// All executions with the same `id` share one effect. The first execution
// that performs the effect settles it for the others.
const charge = createWorkflow(async function* (step, event: { params: { id: string }; executionId: string }) {
  return yield* step.effect("charge", {
    effectId: `charge:${event.params.id}`,
    operation: "charge-v1",
    input: { amount: 5 },
    retryIn: 50,
    lookup: async () => ({ status: "not-found" as const }),
    perform: async () => ({ amount: 5, performedBy: event.executionId }),
  });
});

const parallel = createWorkflow(async function* (step) {
  return yield* step.all("both", [
    step.run("x", async () => {
      await sleep(20);
      return "x";
    }),
    step.run("y", () => "y"),
  ]);
});

const cancellable = createWorkflow(async function* (step) {
  yield* step.run("started", () => true);
  try {
    yield* step.delay("long", 10 * 60_000);
  } catch (err) {
    if (!(err instanceof WorkflowCancelledError)) throw err;
    return yield* step.run("cleanup", () => "cleaned up");
  }
  return "not cancelled";
});

const hold = createWorkflow(async function* (step, event: { params: { ms: number } }) {
  return yield* step.run("hold", async () => {
    await sleep(event.params.ms);
    return "held";
  });
});

// Resolves with true if the same delivery ran both steps.
const twoSteps = createWorkflow(async function* (step) {
  const delivery = Math.random();
  const first = yield* step.run("first", async () => {
    await sleep(700);
    return delivery;
  });
  const second = yield* step.run("second", () => delivery);
  return first === second;
});

export const router = {
  steps,
  values,
  failing,
  retried,
  delayed,
  child,
  parent,
  waiter,
  opener,
  charge,
  parallel,
  cancellable,
  hold,
  twoSteps,
};
export type Router = typeof router;

export const CONCURRENCY = 3;
