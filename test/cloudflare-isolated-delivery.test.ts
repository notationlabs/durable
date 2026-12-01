import pino from "pino";
import { afterEach, expect, test } from "vitest";
import {
  DispatcherObject,
  WorkflowObject,
  inDispatcher,
  toDurableObject,
  type DispatcherDeliveryMethods,
  type DurableObjectStateLike,
} from "@durable/cloudflare";
import { createHttpSdkFactory, createWorkflow, defineStore } from "@durable/sdk";
import type { ExecutionLease, WorkflowRouter } from "@durable/core";
import { testSchema } from "@durable/test-utils";
import { createFakeObject, createFakeStorage } from "./durable-object-storage";

const logger = pino({ level: "silent" });
const stops: (() => void)[] = [];

afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

const CPU_RESET = "Durable Object exceeded its CPU time limit and was reset.";
const DISPATCHER_ID = "dispatcher:coordinator";

type Runner = {
  name: string;
  /** The executions the instance started a delivery of, in order. */
  deliveries: string[];
  /** The number of statements the instance ran on its own storage. */
  statements: number;
  aborted?: string;
};

/**
 * A stand-in for the namespace of a `WorkflowObject` class. Each name gets
 * an instance of the class over its own storage, which lasts until it
 * aborts, as on Cloudflare. A request is cloned, as it is between isolates.
 * After `ctx.abort`, the instance's calls to the dispatcher reject: its
 * workflow code cannot be stopped in this process.
 */
class WorkflowNamespace {
  /** Every instance made, the aborted ones included. */
  readonly runners: Runner[] = [];
  /**
   * Returns an error to reject a start with, as a reset does. The workflow
   * code of the delivery then runs in this process, but its calls to the
   * dispatcher reject.
   */
  reset: (executionId: string, attempt: number) => Error | undefined = () => undefined;
  /** The calls that started a delivery and have returned. */
  returned = 0;
  private attempts = new Map<string, number>();
  private live = new Map<string, { instance: any; runner: Runner }>();

  constructor(
    private dispatcher: () => DispatcherDeliveryMethods,
    private create: (ctx: DurableObjectStateLike, env: unknown) => any
  ) {}

  deliveriesOf = (executionId: string) =>
    this.runners.flatMap((runner) => runner.deliveries).filter((id) => id === executionId).length;

  idFromString(id: string) {
    return { toString: () => id };
  }

  idFromName(name: string) {
    return { toString: () => `workflows:${name}` };
  }

  private instanceOf(id: { toString(): string }) {
    const name = id.toString();
    const existing = this.live.get(name);
    if (existing) return existing;
    const fake = createFakeStorage();
    stops.push(() => fake.close());
    const runner: Runner = { name, deliveries: [], statements: 0 };
    this.runners.push(runner);
    const { sql } = fake.storage;
    const ctx: DurableObjectStateLike = {
      id,
      storage: {
        ...fake.storage,
        sql: {
          exec: (query, ...bindings) => {
            runner.statements++;
            return sql.exec(query, ...bindings);
          },
        },
      },
      waitUntil() {},
      abort: (reason) => {
        runner.aborted = reason;
        this.live.delete(name);
        throw new Error(reason);
      },
    };
    const call =
      (method: keyof DispatcherDeliveryMethods) =>
      async (...args: unknown[]) => {
        if (runner.aborted) throw new Error(runner.aborted);
        const reply = await (this.dispatcher()[method] as Function)(...structuredClone(args));
        return structuredClone(reply);
      };
    const dispatcher = {
      idFromString: (id: string) => {
        if (id !== DISPATCHER_ID) throw new TypeError("Invalid Durable Object ID");
        return { toString: () => id };
      },
      idFromName: () => {
        throw new Error("A delivery reaches its dispatcher by ID");
      },
      get: () => ({
        durableBeginDelivery: call("durableBeginDelivery"),
        durableDeliveryCall: call("durableDeliveryCall"),
        durableRenewDelivery: call("durableRenewDelivery"),
        durableReportDelivery: call("durableReportDelivery"),
      }),
    };
    const made = { instance: this.create(ctx, { DISPATCHER_DO: dispatcher }), runner };
    this.live.set(name, made);
    return made;
  }

  get(id: { toString(): string }) {
    return {
      durableStartDelivery: async (request: any) => {
        const { instance, runner } = this.instanceOf(id);
        const { executionId } = request.event;
        const started = await instance.durableStartDelivery(structuredClone(request));
        this.returned++;
        if (!started) return false;
        runner.deliveries.push(executionId);
        const attempt = (this.attempts.get(executionId) ?? 0) + 1;
        this.attempts.set(executionId, attempt);
        const error = this.reset(executionId, attempt);
        if (error) {
          runner.aborted = error.message;
          this.live.delete(id.toString());
          throw error;
        }
        return true;
      },
      durableStopDelivery: async (lease: ExecutionLease) => {
        const { instance } = this.instanceOf(id);
        await instance.durableStopDelivery(structuredClone(lease));
      },
    };
  }
}

function createObject<W extends WorkflowRouter>(
  workflows: W,
  options?: { leaseDuration?: number; maxExpiredDeliveries?: number }
) {
  const Workflows = WorkflowObject({
    router: workflows,
    dispatcher: (env) => env.DISPATCHER_DO,
    logger,
  });
  const Dispatcher = DispatcherObject({
    workflows: toDurableObject((env) => env.WORKFLOW_DO, options),
    logger,
    basePath: "/durable",
  });
  const namespace: WorkflowNamespace = new WorkflowNamespace(
    () => object.host as unknown as DispatcherDeliveryMethods,
    (ctx, env) => new Workflows(ctx, env)
  );
  const object = createFakeObject(
    (ctx) =>
      new Dispatcher({ ...ctx, id: { toString: () => DISPATCHER_ID } }, { WORKFLOW_DO: namespace })
  );
  stops.push(object.stop);
  const sdk = createHttpSdkFactory<W>()({
    url: "http://object/durable",
    fetch: (input, init) => object.host.fetch(new Request(input, init)),
  });
  return { object, namespace, sdk };
}

const Counter = defineStore("counter", testSchema<{ count: number; at: Date }>(), {
  initial: () => ({ count: 0, at: new Date(0) }),
});

test("each delivery runs in an instance of the WorkflowObject class, which writes only to the dispatcher", async () => {
  const child = createWorkflow(async function* (step, event: { params: { n: number } }) {
    yield* step.delay(20);
    return new Map([["tripled", event.params.n * 3]]);
  });
  const parent = createWorkflow(async function* (step) {
    const store = step.store(Counter, { id: "shared" });
    yield* store.update("count", (draft) => {
      draft.count += 2;
      draft.at = new Date(86_400_000);
    });
    const { executionId } = yield* step.start("start-child", {
      workflowId: "child",
      params: { n: 7 },
    });
    const joined = (yield* step.join("join-child", executionId)) as Map<string, number>;
    const state = yield* store.get("read");
    return { tripled: joined.get("tripled"), count: state.state.count, at: state.state.at };
  });
  const { object, namespace, sdk } = createObject({ parent, child });

  const execution = await sdk.trigger({ workflowId: "parent" });

  expect(await execution.waitForResult()).toEqual({
    tripled: 21,
    count: 2,
    at: new Date(86_400_000),
  });
  // The parent's two deliveries and the child's two ran in the pool, which
  // is as large as the most deliveries that ran at once.
  expect(namespace.deliveriesOf(execution.executionId)).toBe(2);
  expect(namespace.runners.map((runner) => runner.name)).toEqual(
    [`workflows:${DISPATCHER_ID}/delivery/0`, `workflows:${DISPATCHER_ID}/delivery/1`].slice(
      0,
      namespace.runners.length
    )
  );
  expect(namespace.runners.map((runner) => runner.statements)).toEqual(
    namespace.runners.map(() => 0)
  );
  expect(object.host.durable.runtime.executions.nextClaimAt()).toBeNull();
});

test("an instance that is reset fails only its own delivery, and the execution is delivered again", async () => {
  let slowRuns = 0;
  const workflow = createWorkflow(async function* (step, event: { params: { ms: number } }) {
    return yield* step.run(async () => {
      if (event.params.ms) slowRuns++;
      await new Promise((resolve) => setTimeout(resolve, event.params.ms));
      return "done";
    });
  });
  const { namespace, sdk } = createObject({ workflow }, { leaseDuration: 300 });
  namespace.reset = (executionId, attempt) =>
    executionId === "cpu-bound" && attempt === 1 ? new Error(CPU_RESET) : undefined;

  const slow = await sdk.trigger({ workflowId: "workflow", executionId: "slow", params: { ms: 150 } });
  const cpuBound = await sdk.trigger({
    workflowId: "workflow",
    executionId: "cpu-bound",
    params: { ms: 0 },
  });

  expect(await slow.waitForResult()).toBe("done");
  expect(await cpuBound.waitForResult()).toBe("done");
  expect(slowRuns).toBe(1);
  expect(namespace.deliveriesOf("cpu-bound")).toBe(2);
}, 10_000);

test("at the delivery limit, only the execution whose instances were reset fails", async () => {
  const workflow = createWorkflow(async function* (step, event: { params: { ms: number } }) {
    return yield* step.run(async () => {
      await new Promise((resolve) => setTimeout(resolve, event.params.ms));
      return "done";
    });
  });
  const { namespace, sdk } = createObject(
    { workflow },
    { leaseDuration: 200, maxExpiredDeliveries: 2 }
  );
  namespace.reset = (executionId) =>
    executionId === "cpu-bound" ? new Error(CPU_RESET) : undefined;

  await sdk.trigger({ workflowId: "workflow", executionId: "cpu-bound", params: { ms: 0 } });
  const slow = await sdk.trigger({ workflowId: "workflow", executionId: "slow", params: { ms: 2_500 } });

  expect(await sdk.wait("cpu-bound", { timeout: 8_000 })).toMatchObject({
    status: "failed",
    error: { name: "DeliveryLimitError", deliveries: 2 },
  });
  expect(await slow.waitForResult()).toBe("done");
  expect(namespace.deliveriesOf("slow")).toBe(1);
}, 15_000);

test("a forced cancellation stops the instance that runs the delivery, and the slot runs the next one", async () => {
  let finished = false;
  const workflow = createWorkflow(async function* (step, event: { params: { ms: number } }) {
    return yield* step.run(async () => {
      await new Promise((resolve) => setTimeout(resolve, event.params.ms));
      finished = true;
      return "done";
    });
  });
  // The dispatcher learns that the lease is lost when the delivery next renews it.
  const { namespace, sdk } = createObject({ workflow }, { leaseDuration: 600 });

  const { executionId } = await sdk.trigger({ workflowId: "workflow", params: { ms: 60_000 } });
  await expect.poll(() => namespace.runners.length).toBe(1);
  await sdk.cancel(executionId, { force: true });

  expect(await sdk.wait(executionId, { timeout: 5_000 })).toMatchObject({ status: "cancelled" });
  await expect
    .poll(() => namespace.runners[0].aborted, { timeout: 3_000 })
    .toBe("The delivery was stopped");
  expect(finished).toBe(false);

  const next = await sdk.trigger({ workflowId: "workflow", params: { ms: 0 } });
  expect(await next.waitForResult()).toBe("done");
  expect(namespace.runners.map((runner) => runner.name)).toEqual([
    `workflows:${DISPATCHER_ID}/delivery/0`,
    `workflows:${DISPATCHER_ID}/delivery/0`,
  ]);
}, 10_000);

test("after the dispatcher restarts, it starts no delivery in a busy instance, and a cancelled delivery stops its own instance", async () => {
  let finished = false;
  const workflow = createWorkflow(async function* (step, event: { params: { ms: number } }) {
    return yield* step.run(async () => {
      await new Promise((resolve) => setTimeout(resolve, event.params.ms));
      if (event.params.ms) finished = true;
      return "done";
    });
  });
  const { object, namespace, sdk } = createObject({ workflow }, { leaseDuration: 300 });

  const held = await sdk.trigger({ workflowId: "workflow", params: { ms: 60_000 } });
  await expect.poll(() => namespace.deliveriesOf(held.executionId)).toBe(1);
  // The new instance of the dispatcher does not know which slot runs `held`.
  object.restart();
  const next = await sdk.trigger({ workflowId: "workflow", params: { ms: 0 } });
  expect(await next.waitForResult()).toBe("done");
  expect(namespace.runners.map((runner) => runner.deliveries)).toEqual([
    [held.executionId],
    [next.executionId],
  ]);

  await sdk.cancel(held.executionId, { force: true });
  expect(await sdk.wait(held.executionId, { timeout: 5_000 })).toMatchObject({ status: "cancelled" });
  await expect.poll(() => namespace.runners[0].aborted).toBe("The delivery was stopped");
  expect(finished).toBe(false);
}, 10_000);

test("with inDispatcher, deliveries run in the object and need no namespace", async () => {
  const workflow = createWorkflow(async function* (step) {
    yield* step.delay(60);
    return yield* step.run(() => "done");
  });
  const Workflows = DispatcherObject({
    workflows: inDispatcher({ workflow }),
    logger,
    basePath: "/durable",
  });
  const object = createFakeObject((ctx) => new Workflows(ctx, {}));
  stops.push(object.stop);
  const sdk = createHttpSdkFactory<{ workflow: typeof workflow }>()({
    url: "http://object/durable",
    fetch: (input, init) => object.host.fetch(new Request(input, init)),
  });

  const execution = await sdk.trigger({ workflowId: "workflow" });
  expect(await execution.waitForResult()).toBe("done");
  expect(object.alarms.length).toBeGreaterThanOrEqual(1);
  expect(object.host.durable.runtime.executions.nextClaimAt()).toBeNull();
});

test("the dispatcher does not wait for a delivery, and the delivery renews its lease", async () => {
  let release = () => {};
  const workflow = createWorkflow(async function* (step) {
    return yield* step.run(async () => {
      await new Promise<void>((resolve) => (release = resolve));
      return "done";
    });
  });
  const { object, namespace, sdk } = createObject({ workflow }, { leaseDuration: 150 });
  const host = object.host as unknown as DispatcherDeliveryMethods;
  const renew = host.durableRenewDelivery.bind(host);
  let renewals = 0;
  host.durableRenewDelivery = (lease) => {
    renewals++;
    return renew(lease);
  };

  const execution = await sdk.trigger({ workflowId: "workflow" });
  await expect.poll(() => namespace.returned).toBe(1);
  await expect.poll(() => renewals).toBeGreaterThanOrEqual(3);
  release();

  expect(await execution.waitForResult()).toBe("done");
  expect(namespace.deliveriesOf(execution.executionId)).toBe(1);
});
