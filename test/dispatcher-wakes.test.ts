import { EventEmitter } from "node:events";
import { afterEach, expect, test } from "vitest";
import type { Logger } from "pino";
import {
  DEFAULT_WAKE_POLL_INTERVAL,
  ExecutionDispatcher,
  InfrastructureError,
  WorkflowRunner,
  type DispatcherOptions,
  type ExecutionWakeListener,
  type HeapRecord,
  type RuntimeWakes,
  type StepRecordCopy,
  type WorkflowEvent,
  type WorkflowInvoker,
  type WorkflowRunOutcome,
} from "@durable/core";
import { cachedHeap } from "../packages/core/src/lib/cached-heap";
import { createWorkflowInvoker } from "@durable/test-invoker";
import { MemoryRuntime } from "@durable/test-runtime";
import { createLocalSdk, workflow } from "@durable/sdk";
import { ISOLATED_DELIVERIES } from "./isolated-test-invoker";

const logger = { info() {}, error() {}, warn() {}, debug() {} } as unknown as Logger;

const cleanups: (() => unknown)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

/** A memory runtime whose wakes the test sends, and which counts its claims. */
class WakingRuntime extends MemoryRuntime {
  private listeners = new Set<ExecutionWakeListener>();
  claims = 0;
  /** When set, each claim waits for this promise after it has read the records. */
  holdClaim: Promise<void> | undefined;
  readonly wakes: RuntimeWakes = {
    subscribe: (listener) => {
      this.listeners.add(listener);
      return () => this.listeners.delete(listener);
    },
  };

  constructor() {
    super();
    const claimDue = this.executions.claimDue.bind(this.executions);
    this.executions.claimDue = async (request) => {
      this.claims++;
      const leases = await claimDue(request);
      if (this.holdClaim) await this.holdClaim;
      return leases;
    };
  }

  wake(executionId?: string) {
    for (const listener of this.listeners) listener(executionId);
  }

  get subscribers() {
    return this.listeners.size;
  }
}

/** A waking runtime that also gives each delivery a copy of its step records. */
class CopyingRuntime extends WakingRuntime {
  copies = 0;
  stepReads = 0;
  failCopy: Error | undefined;

  constructor() {
    super();
    const readStep = this.heap.readStep.bind(this.heap);
    this.heap.readStep = async (params) => {
      this.stepReads++;
      return readStep(params);
    };
  }

  async readStepRecords(executionId: string): Promise<StepRecordCopy> {
    this.copies++;
    if (this.failCopy) throw this.failCopy;
    const records = new Map<string, HeapRecord>();
    const prefix = `${executionId}:`;
    for (const [key, attempts] of Object.entries(this.heap.cache)) {
      if (key.startsWith(prefix)) records.set(key.slice(prefix.length), attempts[0]);
    }
    return records;
  }
}

function stubInvoker(handle: (event: WorkflowEvent) => Promise<WorkflowRunOutcome>) {
  const delivered: string[] = [];
  const invoker: WorkflowInvoker = {
    workflowEndEmitter: new EventEmitter(),
    async deliver(event) {
      delivered.push(event.executionId);
      return handle(event);
    },
  };
  return { invoker, delivered };
}

function startDispatcher(
  runtime: MemoryRuntime,
  invoker: WorkflowInvoker,
  options: Partial<DispatcherOptions> = {}
) {
  const dispatcher = new ExecutionDispatcher(runtime, {
    invoker,
    logger,
    keepAlive: false,
    ...options,
  });
  dispatcher.start();
  cleanups.push(() => dispatcher.stop());
  return dispatcher;
}

async function admit(runtime: MemoryRuntime, executionId: string, workflowId = "workflow") {
  await runtime.executions.admit({
    executionId,
    workflowId,
    params: undefined,
    context: new Map(),
  });
}

async function until(check: () => boolean, timeout = 2_000) {
  const deadline = Date.now() + timeout;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for the condition");
    await sleep(5);
  }
}

test("with wakes, the dispatcher claims on a wake and not on a fast poll", async () => {
  const runtime = new WakingRuntime();
  const { invoker, delivered } = stubInvoker(async () => ({ status: "completed", result: 1 }));
  startDispatcher(runtime, invoker);
  await until(() => runtime.claims === 1);

  await admit(runtime, "a");
  await sleep(50);
  expect(delivered).toEqual([]);
  expect(runtime.claims).toBe(1);

  runtime.wake("a");
  await until(() => delivered.length === 1);
  expect(delivered).toEqual(["a"]);
});

test("the default poll interval is slow when the runtime has wakes", async () => {
  expect(DEFAULT_WAKE_POLL_INTERVAL).toBe(5_000);
  const runtime = new WakingRuntime();
  const { invoker } = stubInvoker(async () => ({ status: "completed", result: 1 }));
  const dispatcher = startDispatcher(runtime, invoker);
  expect((dispatcher as unknown as { pollInterval: number }).pollInterval).toBe(
    DEFAULT_WAKE_POLL_INTERVAL
  );
});

test("the fallback poll still claims an execution whose wake was lost", async () => {
  const runtime = new WakingRuntime();
  const { invoker, delivered } = stubInvoker(async () => ({ status: "completed", result: 1 }));
  startDispatcher(runtime, invoker, { pollInterval: 30 });
  await admit(runtime, "lost");
  await until(() => delivered.length === 1);
});

test("a wake for an execution outside the filter is ignored, and a wake without an ID counts", async () => {
  const runtime = new WakingRuntime();
  const { invoker, delivered } = stubInvoker(async () => ({ status: "completed", result: 1 }));
  startDispatcher(runtime, invoker, {
    filter: { executionIds: ["mine"] },
    pollInterval: 60_000,
  });
  await until(() => runtime.claims === 1);
  await admit(runtime, "mine");

  runtime.wake("other");
  await sleep(30);
  expect(runtime.claims).toBe(1);
  expect(delivered).toEqual([]);

  runtime.wake();
  await until(() => delivered.length === 1);
  expect(delivered).toEqual(["mine"]);
});

test("a wake during a claim makes the dispatcher claim again when that claim ends", async () => {
  const runtime = new WakingRuntime();
  const running = deferred<WorkflowRunOutcome>();
  const { invoker, delivered } = stubInvoker(() => running.promise);
  const hold = deferred();
  runtime.holdClaim = hold.promise;
  startDispatcher(runtime, invoker, { pollInterval: 60_000 });
  cleanups.push(() => running.resolve({ status: "completed", result: 1 }));
  await until(() => runtime.claims === 1);

  // The claim in flight has already read the records, so it does not see "late".
  await admit(runtime, "late");
  runtime.wake("late");
  runtime.holdClaim = undefined;
  hold.resolve();

  await until(() => delivered.length === 1);
  expect(delivered).toEqual(["late"]);
  expect(runtime.claims).toBe(2);
});

test("a claim that leaves slots free is not followed by another claim at once", async () => {
  const runtime = new WakingRuntime();
  const running = deferred<WorkflowRunOutcome>();
  const { invoker, delivered } = stubInvoker(() => running.promise);
  await admit(runtime, "a");
  startDispatcher(runtime, invoker, { pollInterval: 60_000 });
  cleanups.push(() => running.resolve({ status: "completed", result: 1 }));

  await until(() => delivered.length === 1);
  await sleep(30);
  expect(runtime.claims).toBe(1);

  // The end of a delivery frees a slot, so the dispatcher claims again.
  running.resolve({ status: "completed", result: 1 });
  await until(() => runtime.claims === 2);
});

test("a claim that ends an execution at the delivery limit is followed by another claim at once", async () => {
  const runtime = new WakingRuntime();
  const claimDue = runtime.executions.claimDue;
  // The first claim takes no lease and ends one execution at the limit, as
  // a runtime does when that execution used the only slot of the claim.
  runtime.executions.claimDue = async (request) => {
    if (runtime.claims === 0) {
      runtime.claims++;
      request.onDeliveryLimit?.({ executionId: "limited", deliveries: 3 });
      return [];
    }
    return claimDue(request);
  };
  const { invoker, delivered } = stubInvoker(async () => ({ status: "completed", result: 1 }));
  await admit(runtime, "due");
  startDispatcher(runtime, invoker, { pollInterval: 60_000 });

  await until(() => delivered.length === 1);
  expect(delivered).toEqual(["due"]);
});

test("the dispatcher claims at the wake time of a suspended delivery", async () => {
  const runtime = new WakingRuntime();
  let deliveries = 0;
  const { invoker, delivered } = stubInvoker(async () =>
    ++deliveries === 1
      ? { status: "suspended", wakeAt: runtime.clock() + 100 }
      : { status: "completed", result: 1 }
  );
  await admit(runtime, "delayed");
  startDispatcher(runtime, invoker, { pollInterval: 60_000 });

  await until(() => delivered.length === 1);
  const suspendedAt = Date.now();
  await until(() => delivered.length === 2);
  expect(Date.now() - suspendedAt).toBeGreaterThanOrEqual(90);
  expect(await runtime.executions.get("delayed")).toMatchObject({ status: "completed" });
});

test("a new wake time of an execution replaces the timer of its earlier wake time", async () => {
  const runtime = new WakingRuntime();
  let deliveries = 0;
  const { invoker, delivered } = stubInvoker(async () => ({
    status: "suspended",
    wakeAt: runtime.clock() + (++deliveries === 1 ? 200 : 60_000),
  }));
  await admit(runtime, "early");
  startDispatcher(runtime, invoker, { pollInterval: 60_000 });
  // The end of the first delivery frees a slot, which makes the second claim.
  await until(() => runtime.claims === 2);

  await runtime.executions.requestWake({ executionId: "early", wakeAt: runtime.clock() });
  runtime.wake("early");
  await until(() => delivered.length === 2);
  await sleep(50);
  const claims = runtime.claims;
  await sleep(250);
  expect(runtime.claims).toBe(claims);
});

test("the dispatcher claims at the end of the redelivery delay of a lease it releases", async () => {
  const runtime = new WakingRuntime();
  let deliveries = 0;
  const { invoker, delivered } = stubInvoker(async () => {
    if (++deliveries === 1) throw new Error("retry");
    return { status: "completed", result: 1 };
  });
  await admit(runtime, "retried");
  startDispatcher(runtime, invoker, { pollInterval: 60_000 });

  await until(() => delivered.length === 1);
  const releasedAt = Date.now();
  await until(() => delivered.length === 2, 3_000);
  expect(Date.now() - releasedAt).toBeGreaterThanOrEqual(900);
  await until(() => runtime.claims >= 3);
  expect(await runtime.executions.get("retried")).toMatchObject({ status: "completed" });
});

test("a step.delay ends with a claim at its wake time", async () => {
  const runtime = new WakingRuntime();
  const router = {
    delays: workflow(async function* (step) {
      yield* step.delay("pause", 100);
      return yield* step.run("after", () => "done");
    }),
  };
  const invoker = createWorkflowInvoker({
    logger,
    runner: new WorkflowRunner(runtime, { router, logger }),
  });
  startDispatcher(runtime, invoker, { pollInterval: 60_000 });
  const sdk = createLocalSdk<typeof router>(runtime, { invoker, pollInterval: 60_000 });

  const { executionId } = await sdk.trigger({ workflowId: "delays", params: undefined });
  runtime.wake(executionId);
  const started = Date.now();
  const result = await sdk.wait(executionId, { timeout: 2_000 });
  expect(result).toMatchObject({ status: "completed", result: "done" });
  expect(Date.now() - started).toBeLessThan(1_000);
});

test("an observer with a slow poll interval ends its wait when the dispatcher records the end", async () => {
  const runtime = new WakingRuntime();
  const router = {
    quick: workflow(async function* (step) {
      return yield* step.run("one", () => 1);
    }),
  };
  const invoker = createWorkflowInvoker({
    logger,
    runner: new WorkflowRunner(runtime, { router, logger }),
  });
  startDispatcher(runtime, invoker);
  const sdk = createLocalSdk<typeof router>(runtime, { invoker, pollInterval: 60_000 });

  const { executionId } = await sdk.trigger({ workflowId: "quick", params: undefined });
  const waiting = sdk.wait(executionId);
  await sleep(10);
  runtime.wake(executionId);
  const started = Date.now();
  expect(await waiting).toMatchObject({ status: "completed", result: 1 });
  expect(Date.now() - started).toBeLessThan(1_000);
});

test("stop removes the wake listener", async () => {
  const runtime = new WakingRuntime();
  const { invoker } = stubInvoker(async () => ({ status: "completed", result: 1 }));
  const dispatcher = startDispatcher(runtime, invoker);
  expect(runtime.subscribers).toBe(1);
  await dispatcher.stop();
  expect(runtime.subscribers).toBe(0);
});

test("stop waits for a claim in flight, and no claim fails after the runtime closes", async () => {
  const runtime = new WakingRuntime();
  const { invoker, delivered } = stubInvoker(async () => ({ status: "completed", result: 1 }));
  const errors: string[] = [];
  const recording = { ...logger, error: (_: unknown, message: string) => errors.push(message) };
  const hold = deferred();
  runtime.holdClaim = hold.promise;
  await admit(runtime, "a");
  const dispatcher = startDispatcher(runtime, invoker, {
    logger: recording as unknown as Logger,
    pollInterval: 10,
  });
  await until(() => runtime.claims === 1);

  let stopped = false;
  const stopping = dispatcher.stop().then(() => (stopped = true));
  await sleep(30);
  expect(stopped).toBe(false);

  hold.resolve();
  await stopping;
  expect(delivered).toEqual(["a"]);

  // Closing the runtime makes every later claim throw.
  runtime.executions.claimDue = async () => {
    throw new InfrastructureError(new Error("The remote runtime was closed"));
  };
  runtime.wake();
  await sleep(50);
  expect(runtime.claims).toBe(1);
  expect(errors).toEqual([]);
});

// The step records

function stepsRouter(log: string[]) {
  return {
    steps: workflow(async function* (step) {
      const a = yield* step.run("a", () => {
        log.push("a");
        return 1;
      });
      yield* step.delay("pause", 1);
      const b = yield* step.run("b", () => {
        log.push("b");
        return 2;
      });
      return a + b;
    }),
  };
}

// An isolated delivery reaches the runtime through the Cloudflare remote
// runtime, which takes its step records from the start request instead.
test.skipIf(ISOLATED_DELIVERIES)("each delivery reads its step records in one call and reads no step from the runtime", async () => {
  const runtime = new CopyingRuntime();
  const log: string[] = [];
  const router = stepsRouter(log);
  const invoker = createWorkflowInvoker({
    logger,
    runner: new WorkflowRunner(runtime, { router, logger }),
  });
  startDispatcher(runtime, invoker, { pollInterval: 60_000 });
  const sdk = createLocalSdk<typeof router>(runtime, { invoker, pollInterval: 60_000 });

  const { executionId } = await sdk.trigger({ workflowId: "steps", params: undefined });
  runtime.wake(executionId);
  expect(await sdk.wait(executionId, { timeout: 2_000 })).toMatchObject({
    status: "completed",
    result: 3,
  });
  expect(log).toEqual(["a", "b"]);
  expect(runtime.copies).toBe(2);
  expect(runtime.stepReads).toBe(0);
});

test("a delivery whose copy of the step records fails rejects with an infrastructure error", async () => {
  const runtime = new CopyingRuntime();
  runtime.failCopy = new Error("connection closed");
  const runner = new WorkflowRunner(runtime, { router: stepsRouter([]), logger });
  await admit(runtime, "copy-fails", "steps");
  const [lease] = await runtime.executions.claimDue({ limit: 1, duration: 30_000 });

  const run = runner.run(
    { workflowId: "steps", executionId: "copy-fails", params: undefined, context: new Map() },
    { lease, signal: new AbortController().signal }
  );
  await expect(run).rejects.toSatisfy(
    (err) => InfrastructureError.is(err) && (err as Error).message === "connection closed"
  );
});

test("a runtime without readStepRecords reads each step from the runtime", async () => {
  const runtime = new WakingRuntime();
  let stepReads = 0;
  const readStep = runtime.heap.readStep.bind(runtime.heap);
  runtime.heap.readStep = async (params) => {
    stepReads++;
    return readStep(params);
  };
  const runner = new WorkflowRunner(runtime, { router: stepsRouter([]), logger });
  await admit(runtime, "plain", "steps");
  const [lease] = await runtime.executions.claimDue({ limit: 1, duration: 30_000 });
  await runner.run(
    { workflowId: "steps", executionId: "plain", params: undefined, context: new Map() },
    { lease, signal: new AbortController().signal }
  );
  expect(stepReads).toBeGreaterThan(0);
});

test("the cached heap reads a left-out record from the runtime once, and keeps its own writes", async () => {
  const runtime = new CopyingRuntime();
  await admit(runtime, "cached");
  const [lease] = await runtime.executions.claimDue({ limit: 1, duration: 30_000 });
  const write = (stepKey: string, stepAttempt: number, done: boolean) =>
    runtime.heap.writeStep({ lease, stepKey, stepAttempt, done, stepResponseJson: `"${stepKey}"` });
  await write("large", 0, true);
  const heap = cachedHeap(runtime.heap, "cached", new Map([["large", null]]));
  const read = (stepKey: string) => heap.readStep({ executionId: "cached", stepKey });

  expect(await read("large")).toMatchObject({ meta: { attempt: 0, done: true } });
  expect(await read("large")).toMatchObject({ meta: { attempt: 0, done: true } });
  expect(runtime.stepReads).toBe(1);

  expect(await read("next")).toBeNull();
  await heap.writeStep({ lease, stepKey: "next", stepAttempt: 0, done: false, stepResponseJson: "1" });
  await heap.writeStep({ lease, stepKey: "next", stepAttempt: 1, done: true, stepResponseJson: "2" });
  expect(await read("next")).toEqual({ stepResponseJson: "2", meta: { attempt: 1, done: true } });
  expect(runtime.stepReads).toBe(1);

  await runtime.executions.cancel({ executionId: "cached" });
  await heap.recordCancellation({
    lease,
    steps: [{ stepKey: "next", stepAttempt: 2, stepResponseJson: "3" }],
  });
  await read("next");
  expect(runtime.stepReads).toBe(2);
});
