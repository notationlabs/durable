import pino from "pino";
import { afterEach, expect, test } from "vitest";
import {
  DispatcherObject,
  inDispatcher,
  toDurableObject,
  toQueue,
  toService,
  workflowQueueConsumer,
  WorkflowObject,
  WorkflowService,
  type DestinationLimits,
  type WorkflowDestination,
  type WorkflowDestinations,
} from "@durable/cloudflare";
import type { Delivery, DispatcherContext } from "../packages/cloudflare/src/destination";
import type { WorkflowRouter } from "@durable/core";
import { createHttpSdkFactory, createWorkflow } from "@durable/sdk";
import { createFakeObject } from "./durable-object-storage";

const logger = pino({ level: "silent" });
const stops: (() => void)[] = [];

afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

const workflow = createWorkflow(async function* (step) {
  return yield* step.run(() => "never runs here");
});
type Router = { workflow: typeof workflow };

// A destination that starts each delivery and does not wait for it, as a
// destination outside the dispatcher does. The test settles the deliveries.
function createRemote<R extends WorkflowRouter = Router>(limits?: DestinationLimits) {
  const started: Delivery[] = [];
  let dispatcher!: DispatcherContext;
  const destination: WorkflowDestination<R> = {
    limits,
    connect(context) {
      dispatcher = context;
      return {
        outlivesDispatcher: true,
        async start(delivery) {
          started.push(delivery);
        },
      };
    },
  };
  return {
    destination,
    started,
    settle: (delivery: Delivery, result: unknown) =>
      dispatcher.settle(delivery.lease, {
        status: "outcome",
        outcome: { status: "completed", result },
      }),
  };
}

function createDispatcher<R extends WorkflowRouter = Router>(
  workflows: WorkflowDestinations<R>,
  limits?: DestinationLimits
) {
  const Dispatcher = DispatcherObject<R>({
    workflows: limits ? { ...(workflows as WorkflowDestination<R>), limits } : workflows,
    logger,
    basePath: "/durable",
  });
  const object = createFakeObject((ctx) => new Dispatcher(ctx, {}));
  stops.push(object.stop);
  const sdk = createHttpSdkFactory<R>()({
    url: "http://object/durable",
    fetch: (input, init) => object.host.fetch(new Request(input, init)),
  });
  return { object, sdk };
}

test("a destination that does not wait holds a slot until its delivery settles", async () => {
  const remote = createRemote();
  const { sdk } = createDispatcher(remote.destination, { concurrency: 2 });

  for (const executionId of ["a", "b", "c"]) {
    await sdk.trigger({ workflowId: "workflow", executionId });
  }
  await expect.poll(() => remote.started.length).toBe(2);
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(remote.started.map((d) => d.event.executionId)).toEqual(["a", "b"]);

  await remote.settle(remote.started[0], "settled a");
  expect(await sdk.wait("a", { timeout: 1_000 })).toMatchObject({
    status: "completed",
    result: "settled a",
  });
  await expect.poll(() => remote.started.map((d) => d.event.executionId)).toEqual(["a", "b", "c"]);
});

test("a delivery that never reports is started again after its lease expires", async () => {
  const remote = createRemote();
  const { sdk } = createDispatcher(remote.destination, { concurrency: 1, leaseDuration: 200 });

  await sdk.trigger({ workflowId: "workflow", executionId: "lost" });
  await expect.poll(() => remote.started.length, { timeout: 5_000 }).toBe(2);
  const [first, second] = remote.started;
  expect(second.event.executionId).toBe("lost");
  expect(second.lease.token).toBeGreaterThan(first.lease.token);

  // The first delivery's report comes too late and changes nothing.
  await remote.settle(first, "late");
  expect((await sdk.poll("lost"))?.status).toBe("running");
  await remote.settle(second, "on time");
  expect(await sdk.wait("lost", { timeout: 1_000 })).toMatchObject({
    status: "completed",
    result: "on time",
  });
}, 10_000);

test("a delivery whose start rejects releases its lease, and the execution is started again", async () => {
  const started: Delivery[] = [];
  const destination: WorkflowDestination<Router> = {
    limits: { leaseDuration: 10_000, maxExpiredDeliveries: 1 },
    connect: () => ({
      outlivesDispatcher: true,
      async start(delivery) {
        started.push(delivery);
        if (started.length === 1) throw new Error("The binding is unreachable");
      },
    }),
  };
  const { sdk } = createDispatcher(destination);

  await sdk.trigger({ workflowId: "workflow", executionId: "retried" });

  // A lease left to expire would start the execution again only after
  // 10 s, and would fail it with a `DeliveryLimitError`.
  await expect.poll(() => started.length, { timeout: 3_000 }).toBe(2);
  expect(started[1].lease.token).toBeGreaterThan(started[0].lease.token);
  expect((await sdk.poll("retried"))?.status).toBe("running");
}, 10_000);

test("a lease that is renewed after it expired counts against concurrency again", async () => {
  const remote = createRemote();
  const { object, sdk } = createDispatcher(remote.destination, { concurrency: 1, leaseDuration: 200 });

  await sdk.trigger({ workflowId: "workflow", executionId: "late" });
  await expect.poll(() => remote.started.length).toBe(1);
  // The lease has expired. The execution can be claimed again only after the
  // redelivery delay, so the renewal finds the lease still current.
  await new Promise((resolve) => setTimeout(resolve, 300));
  const { deliveries } = object.host.durable;
  expect(await deliveries.durableRenewDelivery(remote.started[0].lease)).toBe("current");

  await sdk.trigger({ workflowId: "workflow", executionId: "next" });
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(startedIds(remote)).toEqual(["late"]);

  await remote.settle(remote.started[0], "settled");
  await expect.poll(() => startedIds(remote)).toEqual(["late", "next"]);
});

test("a new instance counts the leases that an earlier instance handed out", async () => {
  const remote = createRemote();
  const { object, sdk } = createDispatcher(remote.destination, { concurrency: 1 });

  await sdk.trigger({ workflowId: "workflow", executionId: "before" });
  await expect.poll(() => remote.started.length).toBe(1);
  object.restart();
  await sdk.trigger({ workflowId: "workflow", executionId: "after" });
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(remote.started.map((d) => d.event.executionId)).toEqual(["before"]);

  // The delivery reports to the new instance, which frees the slot.
  await remote.settle(remote.started[0], "settled");
  await expect.poll(() => remote.started.map((d) => d.event.executionId)).toEqual([
    "before",
    "after",
  ]);
});

test("a delivery that begins after its execution has finished frees its slot", async () => {
  const remote = createRemote();
  const { object, sdk } = createDispatcher(remote.destination, { concurrency: 1 });

  await sdk.trigger({ workflowId: "workflow", executionId: "cancelled" });
  await expect.poll(() => remote.started.length).toBe(1);
  await sdk.cancel("cancelled", { force: true });
  await sdk.trigger({ workflowId: "workflow", executionId: "next" });

  expect(await object.host.durable.deliveries.durableBeginDelivery(remote.started[0].lease)).toBeNull();
  await expect.poll(() => remote.started.map((d) => d.event.executionId)).toEqual([
    "cancelled",
    "next",
  ]);
});

type Mapped = { first: typeof workflow; second: typeof workflow; third: typeof workflow };

const startedIds = (remote: { started: Delivery[] }) =>
  remote.started.map((delivery) => delivery.event.executionId);

test("each destination of a map claims only its own workflows, within its own concurrency", async () => {
  const slow = createRemote<Mapped>({ concurrency: 1 });
  const fast = createRemote<Mapped>({ concurrency: 2 });
  const { sdk } = createDispatcher<Mapped>({
    first: slow.destination,
    second: fast.destination,
    third: fast.destination,
  });

  await sdk.trigger({ workflowId: "first", executionId: "s1" });
  await sdk.trigger({ workflowId: "first", executionId: "s2" });
  await sdk.trigger({ workflowId: "second", executionId: "f1" });
  await sdk.trigger({ workflowId: "third", executionId: "f2" });
  await sdk.trigger({ workflowId: "second", executionId: "f3" });
  await expect.poll(() => startedIds(slow)).toEqual(["s1"]);
  // The entries that hold the same destination share its two slots.
  await expect.poll(() => startedIds(fast)).toEqual(["f1", "f2"]);

  await slow.settle(slow.started[0], "done");
  await expect.poll(() => startedIds(slow)).toEqual(["s1", "s2"]);
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(startedIds(fast)).toEqual(["f1", "f2"]);

  await fast.settle(fast.started[1], "done");
  await expect.poll(() => startedIds(fast)).toEqual(["f1", "f2", "f3"]);
});

test("a trigger of a workflow that has no entry in the map is rejected", async () => {
  const remote = createRemote<Mapped>();
  const { sdk } = createDispatcher<Mapped>({
    first: remote.destination,
    second: remote.destination,
    third: remote.destination,
  });

  await expect(
    sdk.trigger({ workflowId: "missing" as "first", executionId: "missing" })
  ).rejects.toThrow(/has no destination/);
  expect(await sdk.poll("missing")).toBeUndefined();
});

test("step.start of a workflow that has no entry in the map throws to the parent", async () => {
  const child = createWorkflow(async function* (step) {
    return yield* step.run(() => "never runs");
  });
  const parent = createWorkflow(async function* (step) {
    try {
      yield* step.start("child", { workflowId: "child" });
      return "started";
    } catch (err) {
      return `${(err as Error).name}: ${(err as Error).message}`;
    }
  });
  const router = { parent, child };
  const { sdk } = createDispatcher<typeof router>({
    parent: inDispatcher({ parent }),
  } as WorkflowDestinations<typeof router>);

  await sdk.trigger({ workflowId: "parent", executionId: "parent" });
  expect(await sdk.wait("parent", { timeout: 2_000 })).toMatchObject({
    status: "completed",
    result: expect.stringMatching(/^WorkflowStartError: Workflow "child" has no destination/),
  });
  expect((await sdk.list({ workflowId: "child" })).executions).toHaveLength(0);
});

test("a destination outside the dispatcher with every slot held sets the alarm to the end of its earliest lease", async () => {
  const busy = createRemote<Mapped>({ concurrency: 1, leaseDuration: 10_000 });
  const idle = createRemote<Mapped>();
  const { object, sdk } = createDispatcher<Mapped>({
    first: busy.destination,
    second: idle.destination,
    third: idle.destination,
  });

  await sdk.trigger({ workflowId: "first", executionId: "held" });
  await sdk.trigger({ workflowId: "first", executionId: "due" });
  await expect.poll(() => startedIds(busy)).toEqual(["held"]);
  await new Promise((resolve) => setTimeout(resolve, 50));
  // The due execution cannot be claimed before the lease ends, so an alarm
  // at the clock would fire again and again. The alarm that the admission
  // set one lease ahead covers the lease, and it is a millisecond early when
  // the clock moved between the admission and the claim.
  expect(object.fake.alarmAt).toBeLessThanOrEqual(busy.started[0].lease.expiresAt);
  expect(object.fake.alarmAt).toBeGreaterThanOrEqual(busy.started[0].lease.expiresAt - 5);
  expect(object.alarms).toEqual([]);
  expect(startedIds(busy)).toEqual(["held"]);
});

test("a limit out of range throws where the class is defined", () => {
  const queue = () => ({ send: async () => {} });
  expect(() => DispatcherObject({ workflows: toQueue(queue, { concurrency: 0 }) })).toThrow(
    RangeError
  );
  expect(() =>
    DispatcherObject<Mapped>({
      workflows: {
        first: toQueue(queue),
        second: toQueue(queue, { leaseDuration: -1 }),
        third: toQueue(queue),
      },
    })
  ).toThrow(RangeError);
});

test("toService has a lease of 35 s and three expired deliveries by default", () => {
  const service = () => ({ durableStartDelivery: async () => {} });
  expect(toService(service).limits).toEqual({ maxExpiredDeliveries: 3, leaseDuration: 35_000 });
  expect(toService(service, { concurrency: 50, maxExpiredDeliveries: 5 }).limits).toEqual({
    concurrency: 50,
    maxExpiredDeliveries: 5,
    leaseDuration: 35_000,
  });
  expect(toService(service, { maxExpiredDeliveries: undefined }).limits).toEqual({
    maxExpiredDeliveries: 3,
    leaseDuration: 35_000,
  });
});

test("WorkflowService rejects a handOverAfter of 30 s or more", () => {
  const options = { router: { workflow }, dispatcher: () => ({}) as never };
  expect(() => WorkflowService({ ...options, handOverAfter: 29_999 })).not.toThrow();
  expect(() => WorkflowService({ ...options, handOverAfter: 30_000 })).toThrow(RangeError);
  expect(() => WorkflowService({ ...options, handOverAfter: -1 })).toThrow(RangeError);
});

test("workflowQueueConsumer rejects a handOverAfter of 15 minutes or more", () => {
  const options = { router: { workflow }, dispatcher: () => ({}) as never };
  expect(() => workflowQueueConsumer({ ...options, handOverAfter: 15 * 60_000 - 1 })).not.toThrow();
  expect(() => workflowQueueConsumer({ ...options, handOverAfter: 15 * 60_000 })).toThrow(RangeError);
  expect(() => workflowQueueConsumer({ ...options, handOverAfter: -1 })).toThrow(RangeError);
});

test("a destination throws a TypeError when its binding is missing or has no method", () => {
  const context = {
    ctx: { id: { toString: () => "dispatcher" } },
    env: { WRONG: {} },
  } as unknown as DispatcherContext;
  const missing = (env: any) => env.MISSING;
  const wrong = (env: any) => env.WRONG;
  for (const destination of [toService, toQueue, toDurableObject]) {
    expect(() => destination(missing).connect(context)).toThrow(TypeError);
    expect(() => destination(wrong).connect(context)).toThrow(TypeError);
  }
  expect(() => toQueue(wrong).connect(context)).toThrow(
    "The Queue binding of toQueue is missing or has no send method"
  );
});

test("a delivery class throws a TypeError when the dispatcher namespace is missing", async () => {
  const request = {} as never;
  const ctx = { waitUntil() {} };
  const options = { router: { workflow }, dispatcher: (env: any) => env.MISSING };
  const Service = WorkflowService(options);
  await expect(new Service(ctx, {}).durableStartDelivery(request)).rejects.toThrow(TypeError);
  const Workflows = WorkflowObject(options);
  await expect(new Workflows(ctx, {}).durableStartDelivery(request)).rejects.toThrow(TypeError);
  const consume = workflowQueueConsumer(options);
  await expect(consume({ messages: [] }, {})).rejects.toThrow(
    "The dispatcher namespace of workflowQueueConsumer is missing or has no idFromString method"
  );
});

test("the map needs an entry for every workflow of the router, of that workflow", () => {
  const queue = () => ({ send: async () => {} });
  const options = (workflows: WorkflowDestinations<Mapped>) => workflows;
  options({ first: inDispatcher({ first: workflow }), second: toQueue(queue), third: toQueue(queue) });
  // @ts-expect-error `third` has no entry.
  options({ first: toQueue(queue), second: toQueue(queue) });
  // @ts-expect-error The router of `first` does not hold `first`.
  options({ first: inDispatcher({ second: workflow }), second: toQueue(queue), third: toQueue(queue) });
  // @ts-expect-error `toService` takes no `leaseDuration`.
  toService(() => ({ durableStartDelivery: async () => {} }), { leaseDuration: 1 });
});
