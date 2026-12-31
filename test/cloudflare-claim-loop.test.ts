import pino from "pino";
import { afterEach, expect, test } from "vitest";
import {
  DELIVERY_PROTOCOL,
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
import type {
  Delivery,
  Destination,
  DispatcherContext,
} from "../packages/cloudflare/src/destination";
import {
  encodeWorkflowRunOutcome,
  type ExecutionLease,
  type WorkflowRouter,
} from "@durable/core";
import { createHttpSdkFactory, createWorkflow } from "@durable/sdk";
import { createFakeObject, createFakeStorage, type FakeStorage } from "./durable-object-storage";

const logger = pino({ level: "silent" });

// Adds the protocol version to a lease, as a delivery does when it sends a lease.
const sent = (lease: ExecutionLease) => ({ ...lease, protocol: DELIVERY_PROTOCOL });
const stops: (() => void)[] = [];

afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

const workflow = createWorkflow(async function* (step) {
  return yield* step.run(() => "never runs here");
});
type Router = { workflow: typeof workflow };

// A destination that starts each delivery and does not wait for it, like a
// destination outside the dispatcher. The test settles the deliveries itself.
// If `slots` is given, each delivery gets a slot, and `slots.ended` is called
// when a lease ends.
function createRemote<R extends WorkflowRouter = Router>(
  limits?: DestinationLimits,
  slots?: Pick<Destination, "ended">
) {
  const started: Delivery[] = [];
  // One entry for each start. An entry is true if the start was made in the
  // first turn of an alarm handler. Only the storage passed to `watch` is
  // checked.
  const inFirstTurn: boolean[] = [];
  let storage: FakeStorage | undefined;
  let dispatcher!: DispatcherContext;
  const destination: WorkflowDestination<R> = {
    limits,
    connect(context) {
      dispatcher = context;
      return {
        outlivesDispatcher: true,
        ...(slots ? { usesSlots: true, ended: slots.ended } : {}),
        async start(delivery) {
          started.push(delivery);
          inFirstTurn.push(storage?.inFirstTurn ?? false);
        },
      };
    },
  };
  return {
    destination,
    started,
    inFirstTurn,
    watch: (fake: FakeStorage) => {
      storage = fake;
    },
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
  const fake = createFakeStorage();
  const alarmWrites: number[] = [];
  const { setAlarm } = fake.storage;
  fake.storage.setAlarm = (at) => {
    alarmWrites.push(Number(at));
    return setAlarm(at);
  };
  const object = createFakeObject((ctx) => new Dispatcher(ctx, {}), fake);
  stops.push(object.stop);
  const sdk = createHttpSdkFactory<R>()({
    url: "http://object/durable",
    fetch: (input, init) => object.host.fetch(new Request(input, init)),
  });
  return { object, sdk, alarmWrites };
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

test("a report only sets the alarm, and the alarm starts the next delivery in its first turn", async () => {
  const remote = createRemote();
  const { object, sdk } = createDispatcher(remote.destination, { concurrency: 1 });
  remote.watch(object.fake);

  await sdk.trigger({ workflowId: "workflow", executionId: "first" });
  await expect.poll(() => startedIds(remote)).toEqual(["first"]);
  await sdk.trigger({ workflowId: "workflow", executionId: "second" });
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(startedIds(remote)).toEqual(["first"]);

  // The dispatcher must not start a delivery while it handles this report.
  // On Cloudflare, such a start would be part of the report's chain of
  // calls, and Cloudflare limits that chain to about 15 calls.
  await object.host.durable.deliveries.durableReportDelivery(sent(remote.started[0].lease), {
    status: "outcome",
    outcome: encodeWorkflowRunOutcome({ status: "completed", result: "done" }),
  });
  expect(object.fake.alarmAt).toBeLessThanOrEqual(Date.now() + 1);
  await expect.poll(() => startedIds(remote)).toEqual(["first", "second"]);
  expect(remote.inFirstTurn).toEqual([true, true]);
});

test("the claim in the alarm handler does not write the alarm, and the handler writes it once", async () => {
  const remote = createRemote();
  const { object, sdk, alarmWrites } = createDispatcher(remote.destination, { concurrency: 1 });

  await sdk.trigger({ workflowId: "workflow", executionId: "a" });
  await sdk.trigger({ workflowId: "workflow", executionId: "b" });
  expect(remote.started).toEqual([]);
  expect(alarmWrites).toHaveLength(1);
  await expect.poll(() => startedIds(remote)).toEqual(["a"]);
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(object.alarms).toHaveLength(1);
  // The two triggers write the alarm once. Then the handler writes the alarm
  // once, at the end of the lease.
  expect(alarmWrites).toEqual([expect.any(Number), remote.started[0].lease.expiresAt]);
});

test("a dispatcher with routes in and outside it starts the remote deliveries while the alarm handler waits for a local one", async () => {
  let release = () => {};
  const blocked = new Promise<void>((resolve) => (release = resolve));
  const slow = createWorkflow(async function* (step) {
    return yield* step.run(() => blocked.then(() => "released"));
  });
  const router = { slow, workflow };
  const remote = createRemote<typeof router>({ concurrency: 1 });
  const { object, sdk } = createDispatcher<typeof router>({
    slow: inDispatcher({ slow }),
    workflow: remote.destination,
  });
  remote.watch(object.fake);

  await sdk.trigger({ workflowId: "slow", executionId: "slow" });
  await sdk.trigger({ workflowId: "workflow", executionId: "a" });
  await expect.poll(() => startedIds(remote)).toEqual(["a"]);
  await sdk.trigger({ workflowId: "workflow", executionId: "b" });
  await remote.settle(remote.started[0], "done");

  // The alarm handler that started `a` is still waiting for `slow`. The
  // handler returns when `b` can be claimed, so that the next alarm claims `b`.
  await expect.poll(() => startedIds(remote)).toEqual(["a", "b"]);
  expect(remote.inFirstTurn).toEqual([true, true]);
  release();
  expect(await sdk.wait("slow", { timeout: 1_000 })).toMatchObject({ result: "released" });
});

test("an alarm handler that waits for a local delivery returns when a remote execution becomes due by the clock", async () => {
  let release = () => {};
  const blocked = new Promise<void>((resolve) => (release = resolve));
  const slow = createWorkflow(async function* (step) {
    return yield* step.run(() => blocked.then(() => "released"));
  });
  const router = { slow, workflow };
  const remote = createRemote<typeof router>({ concurrency: 1, leaseDuration: 200 });
  const { sdk } = createDispatcher<typeof router>({
    slow: inDispatcher({ slow }),
    workflow: remote.destination,
  });

  await sdk.trigger({ workflowId: "slow", executionId: "slow" });
  await sdk.trigger({ workflowId: "workflow", executionId: "lost" });
  await expect.poll(() => startedIds(remote)).toEqual(["lost"]);

  // Nothing is written while the lease of `lost` expires. So the pump that the
  // alarm handler waits in must wake by itself when the remote route can
  // claim again. Then the handler returns, and the next alarm claims `lost`.
  await expect.poll(() => startedIds(remote), { timeout: 5_000 }).toEqual(["lost", "lost"]);
  release();
  expect(await sdk.wait("slow", { timeout: 1_000 })).toMatchObject({ result: "released" });
}, 10_000);

test("each delivery gets the lowest free slot, and a new instance reads the slots of the leases on the rows", async () => {
  const remote = createRemote({ concurrency: 2 }, {});
  const { object, sdk } = createDispatcher(remote.destination);

  await sdk.trigger({ workflowId: "workflow", executionId: "a" });
  await sdk.trigger({ workflowId: "workflow", executionId: "b" });
  await expect.poll(() => startedIds(remote)).toEqual(["a", "b"]);
  expect(remote.started.map((delivery) => delivery.slot)).toEqual([0, 1]);

  object.restart();
  await remote.settle(remote.started[1], "done");
  await sdk.trigger({ workflowId: "workflow", executionId: "c" });
  await expect.poll(() => startedIds(remote)).toEqual(["a", "b", "c"]);
  // Slot 0 is still held by the lease that the earlier instance handed out.
  expect(remote.started[2].slot).toBe(1);
});

test("a slot whose lease expired is not given to a delivery that starts in the same tick, and later ticks reuse it", async () => {
  const ended: [string, string, number | undefined][] = [];
  const remote = createRemote(
    { concurrency: 1, leaseDuration: 200 },
    {
      ended(lease, reason, slot) {
        ended.push([lease.executionId, reason, slot]);
      },
    }
  );
  const { sdk } = createDispatcher(remote.destination);

  await sdk.trigger({ workflowId: "workflow", executionId: "expires" });
  await sdk.trigger({ workflowId: "workflow", executionId: "next" });
  await expect.poll(() => startedIds(remote), { timeout: 3_000 }).toEqual(["expires", "next"]);
  expect(ended).toEqual([["expires", "expired", 0]]);
  // The delivery in slot 0 may not have received its stop yet, so "next"
  // gets slot 1.
  expect(remote.started.map((delivery) => delivery.slot)).toEqual([0, 1]);

  await remote.settle(remote.started[1], "done");
  await sdk.trigger({ workflowId: "workflow", executionId: "last" });
  await expect.poll(() => startedIds(remote)).toEqual(["expires", "next", "last"]);
  expect(remote.started[2].slot).toBe(0);
}, 10_000);

test("a slot whose delivery the dispatcher refuses is not given to the next claim", async () => {
  const ended: [string, string, number | undefined][] = [];
  const remote = createRemote(
    { concurrency: 1 },
    {
      ended(lease, reason, slot) {
        ended.push([lease.executionId, reason, slot]);
      },
    }
  );
  const { object, sdk } = createDispatcher(remote.destination);

  await sdk.trigger({ workflowId: "workflow", executionId: "refused" });
  await expect.poll(() => startedIds(remote)).toEqual(["refused"]);
  await sdk.trigger({ workflowId: "workflow", executionId: "next" });
  const refused = object.host.durable.deliveries.durableRenewDelivery({
    ...remote.started[0].lease,
    protocol: DELIVERY_PROTOCOL + 1,
  });
  await expect(refused).rejects.toThrow("Delivery protocol mismatch");

  await expect.poll(() => startedIds(remote)).toEqual(["refused", "next"]);
  expect(ended).toEqual([["refused", "lost", 0]]);
  // The delivery in slot 0 may not have received its stop yet, so "next"
  // gets slot 1.
  expect(remote.started[1].slot).toBe(1);
});

test("a slot whose lease a renewal finds lost is not given to the next claim", async () => {
  const ended: [string, string, number | undefined][] = [];
  const remote = createRemote(
    { concurrency: 1 },
    {
      ended(lease, reason, slot) {
        ended.push([lease.executionId, reason, slot]);
      },
    }
  );
  const { object, sdk } = createDispatcher(remote.destination);

  await sdk.trigger({ workflowId: "workflow", executionId: "cancelled" });
  await expect.poll(() => startedIds(remote)).toEqual(["cancelled"]);
  await sdk.cancel("cancelled", { force: true });
  await sdk.trigger({ workflowId: "workflow", executionId: "next" });
  const { deliveries } = object.host.durable;
  expect(await deliveries.durableRenewDelivery(sent(remote.started[0].lease))).not.toBe("current");

  await expect.poll(() => startedIds(remote)).toEqual(["cancelled", "next"]);
  expect(ended).toEqual([["cancelled", "lost", 0]]);
  expect(remote.started[1].slot).toBe(1);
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

  // The rejected start must release the lease. If the lease were left to
  // expire, the execution would start again only after 10 s, and the claim
  // would fail it with a `DeliveryLimitError`.
  await expect.poll(() => started.length, { timeout: 3_000 }).toBe(2);
  expect(started[1].lease.token).toBeGreaterThan(started[0].lease.token);
  expect((await sdk.poll("retried"))?.status).toBe("running");
}, 10_000);

test("a lease that is renewed after it expired counts against concurrency again", async () => {
  const remote = createRemote();
  const { object, sdk } = createDispatcher(remote.destination, { concurrency: 1, leaseDuration: 200 });

  await sdk.trigger({ workflowId: "workflow", executionId: "late" });
  await expect.poll(() => remote.started.length).toBe(1);
  // The lease has expired. But the execution can be claimed again only after
  // the redelivery delay, so the renewal finds the lease still current.
  await new Promise((resolve) => setTimeout(resolve, 300));
  const { deliveries } = object.host.durable;
  expect(await deliveries.durableRenewDelivery(sent(remote.started[0].lease))).toBe("current");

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

  expect(await object.host.durable.deliveries.durableBeginDelivery(sent(remote.started[0].lease))).toBeNull();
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
  // `second` and `third` use the same destination, so they share its two slots.
  await expect.poll(() => startedIds(fast)).toEqual(["f1", "f2"]);

  await slow.settle(slow.started[0], "done");
  await expect.poll(() => startedIds(slow)).toEqual(["s1", "s2"]);
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(startedIds(fast)).toEqual(["f1", "f2"]);

  await fast.settle(fast.started[1], "done");
  await expect.poll(() => startedIds(fast)).toEqual(["f1", "f2", "f3"]);
});

// Creates a dispatcher whose class changes when `redeploy` is called, like a
// deploy that changes the `workflows` option. The new instance reads the same
// storage.
function createRedeployed(before: WorkflowDestinations<Mapped>) {
  const classOf = (workflows: WorkflowDestinations<Mapped>) =>
    DispatcherObject<Mapped>({ workflows, logger, basePath: "/durable" });
  let Current = classOf(before);
  const object = createFakeObject((ctx) => new Current(ctx, {}));
  stops.push(object.stop);
  const sdk = createHttpSdkFactory<Mapped>()({
    url: "http://object/durable",
    fetch: (input, init) => object.host.fetch(new Request(input, init)),
  });
  const redeploy = (after: WorkflowDestinations<Mapped>) => {
    Current = classOf(after);
    object.restart();
  };
  return { object, sdk, redeploy };
}

test("after a workflow moves from toDurableObject to a destination without slots, its live lease keeps its slot, counts against the new destination, and its report lands", async () => {
  const pool = createRemote<Mapped>({ concurrency: 2 }, {});
  const service = createRemote<Mapped>({ concurrency: 1 });
  const { object, sdk, redeploy } = createRedeployed({
    first: pool.destination,
    second: pool.destination,
    third: pool.destination,
  });

  await sdk.trigger({ workflowId: "first", executionId: "moved" });
  await expect.poll(() => startedIds(pool)).toEqual(["moved"]);
  expect(pool.started[0].slot).toBe(0);

  // The instance in slot 0 still runs "moved" after the deploy.
  redeploy({ first: service.destination, second: pool.destination, third: pool.destination });
  await sdk.trigger({ workflowId: "second", executionId: "stays" });
  await sdk.trigger({ workflowId: "first", executionId: "waits" });
  await expect.poll(() => startedIds(pool)).toEqual(["moved", "stays"]);
  // The lease of "moved" is still current. A start in slot 0 would abort
  // that delivery, so "stays" gets slot 1.
  expect(pool.started[1].slot).toBe(1);
  await new Promise((resolve) => setTimeout(resolve, 50));
  // The lease of "moved" holds the only slot of the new destination.
  expect(startedIds(service)).toEqual([]);

  await object.host.durable.deliveries.durableReportDelivery(sent(pool.started[0].lease), {
    status: "outcome",
    outcome: encodeWorkflowRunOutcome({ status: "completed", result: "reported" }),
  });
  expect(await sdk.wait("moved", { timeout: 1_000 })).toMatchObject({ result: "reported" });
  await expect.poll(() => startedIds(service)).toEqual(["waits"]);
});

test("after a workflow moves between two toDurableObject destinations, its live lease keeps its slot, and the stop for it goes to the new destination", async () => {
  const ended: [string, string, number | undefined][] = [];
  const before = createRemote<Mapped>({ concurrency: 2, leaseDuration: 500 }, {});
  const after = createRemote<Mapped>(
    { concurrency: 2, leaseDuration: 200 },
    { ended: (lease, reason, slot) => void ended.push([lease.executionId, reason, slot]) }
  );
  const { sdk, redeploy } = createRedeployed({
    first: before.destination,
    second: before.destination,
    third: before.destination,
  });

  await sdk.trigger({ workflowId: "first", executionId: "moved" });
  await expect.poll(() => startedIds(before)).toEqual(["moved"]);

  redeploy({ first: after.destination, second: after.destination, third: after.destination });
  await sdk.trigger({ workflowId: "second", executionId: "new" });
  await expect.poll(() => startedIds(after)).toEqual(["new"]);
  expect(after.started[0].slot).toBe(1);

  // The lease of "moved" expires without a report. The delivery runs in an
  // instance of the earlier destination, but the dispatcher calls `ended` on
  // the new destination, with the slot.
  await expect.poll(() => ended, { timeout: 3_000 }).toContainEqual(["moved", "expired", 0]);
}, 10_000);

test("after a workflow moves from toDurableObject into the dispatcher, the slot of its live lease stays busy, and the lease does not count against the dispatcher's route", async () => {
  const pool = createRemote<Mapped>({ concurrency: 2 }, {});
  const local = inDispatcher<Mapped>(
    { first: workflow, second: workflow, third: workflow },
    { concurrency: 1 }
  );
  const { object, sdk, redeploy } = createRedeployed({
    first: pool.destination,
    second: pool.destination,
    third: pool.destination,
  });

  await sdk.trigger({ workflowId: "first", executionId: "moved" });
  await expect.poll(() => startedIds(pool)).toEqual(["moved"]);
  expect(pool.started[0].slot).toBe(0);

  // The instance in slot 0 still runs "moved" after the deploy.
  redeploy({ first: local, second: pool.destination, third: pool.destination });
  await sdk.trigger({ workflowId: "second", executionId: "stays" });
  await expect.poll(() => startedIds(pool)).toEqual(["moved", "stays"]);
  // The lease of "moved" is still current. A start in slot 0 would abort
  // that delivery, so "stays" gets slot 1.
  expect(pool.started[1].slot).toBe(1);

  // A renewal does not make the lease count against the dispatcher's route.
  const { deliveries } = object.host.durable;
  expect(await deliveries.durableRenewDelivery(sent(pool.started[0].lease))).toBe("current");
  await sdk.trigger({ workflowId: "first", executionId: "runs" });
  expect(await sdk.wait("runs", { timeout: 1_000 })).toMatchObject({
    status: "completed",
    result: "never runs here",
  });

  await deliveries.durableReportDelivery(sent(pool.started[0].lease), {
    status: "outcome",
    outcome: encodeWorkflowRunOutcome({ status: "completed", result: "reported" }),
  });
  expect(await sdk.wait("moved", { timeout: 1_000 })).toMatchObject({ result: "reported" });
  await pool.settle(pool.started[1], "done");
  await sdk.trigger({ workflowId: "second", executionId: "reuses" });
  await expect.poll(() => startedIds(pool)).toEqual(["moved", "stays", "reuses"]);
  expect(pool.started[2].slot).toBe(0);
});

test("after a workflow moves from a destination without slots into the dispatcher, a renewal of its live lease does not count against the dispatcher's route", async () => {
  const queue = createRemote<Mapped>({ concurrency: 1 });
  const local = inDispatcher<Mapped>(
    { first: workflow, second: workflow, third: workflow },
    { concurrency: 1 }
  );
  const { object, sdk, redeploy } = createRedeployed({
    first: queue.destination,
    second: queue.destination,
    third: queue.destination,
  });

  await sdk.trigger({ workflowId: "first", executionId: "moved" });
  await expect.poll(() => startedIds(queue)).toEqual(["moved"]);

  redeploy({ first: local, second: local, third: local });
  const { deliveries } = object.host.durable;
  expect(await deliveries.durableRenewDelivery(sent(queue.started[0].lease))).toBe("current");
  await sdk.trigger({ workflowId: "second", executionId: "runs" });
  expect(await sdk.wait("runs", { timeout: 1_000 })).toMatchObject({ status: "completed" });
});

test("after a workflow moves to a destination with a shorter lease, a renewal extends its live lease by the duration of its claim", async () => {
  const before = createRemote<Mapped>({ concurrency: 1, leaseDuration: 5_000 }, {});
  const after = createRemote<Mapped>({ concurrency: 1, leaseDuration: 200 });
  const { object, sdk, redeploy } = createRedeployed({
    first: before.destination,
    second: before.destination,
    third: before.destination,
  });

  await sdk.trigger({ workflowId: "first", executionId: "moved" });
  await expect.poll(() => startedIds(before)).toEqual(["moved"]);
  const { lease } = before.started[0];

  redeploy({ first: after.destination, second: after.destination, third: after.destination });
  const { deliveries, runtime } = object.host.durable;
  expect(await deliveries.durableRenewDelivery(sent(lease))).toBe("current");
  const [live] = runtime.executions.liveLeases();
  expect(live.executionId).toBe("moved");
  // The delivery renews every third of 5 s. A lease of 200 ms would expire
  // between two renewals, and the execution would be delivered again.
  expect(live.expiresAt - Date.now()).toBeGreaterThan(4_000);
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
  await expect.poll(() => startedIds(busy)).toEqual(["held"]);
  await sdk.trigger({ workflowId: "first", executionId: "due" });
  await new Promise((resolve) => setTimeout(resolve, 50));
  // "due" cannot be claimed before the lease of "held" ends, so an alarm at
  // the current time would fire again and again. The alarm handler that
  // started "held" set the alarm to the end of its lease. The trigger of
  // "due" does not move the alarm.
  expect(object.fake.alarmAt).toBe(busy.started[0].lease.expiresAt);
  expect(object.alarms).toHaveLength(1);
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
  const options = { router: { workflow } };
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

test("a destination throws a TypeError when its binding is missing or has no method", async () => {
  const context = {
    ctx: {
      id: { toString: () => "dispatcher" },
      exports: { DispatcherConnection: () => ({}) },
    },
    env: { WRONG: {} },
  } as unknown as DispatcherContext;
  const missing = (env: any) => env.MISSING;
  const wrong = (env: any) => env.WRONG;
  for (const destination of [toQueue, toDurableObject]) {
    expect(() => destination(missing).connect(context)).toThrow(TypeError);
    expect(() => destination(wrong).connect(context)).toThrow(TypeError);
  }
  expect(() => toQueue(wrong).connect(context)).toThrow(
    "The Queue binding of toQueue is missing or has no send method"
  );
  // `toService` reads its binding for each delivery, so `start` rejects instead of `connect`.
  const delivery = { event: { workflowId: "workflow", executionId: "execution" } } as never;
  for (const binding of [missing, wrong]) {
    await expect(toService(binding).connect(context).start(delivery)).rejects.toThrow(
      "The service binding of toService is missing or has no durableStartDelivery method"
    );
  }
});

test("a destination that needs DispatcherConnection throws when the Worker does not export it", () => {
  const namespace = { idFromName: (name: string) => name, idFromString: (id: string) => id, get() {} };
  const destinations = [
    toService(() => ({ durableStartDelivery: async () => {} })),
    toDurableObject(() => namespace),
  ];
  for (const exports of [undefined, {}]) {
    const context = {
      ctx: { id: { toString: () => "dispatcher" }, exports },
    } as unknown as DispatcherContext;
    for (const destination of destinations) {
      expect(() => destination.connect(context)).toThrow(
        "The dispatcher's Worker does not export DispatcherConnection"
      );
    }
  }
});

test("workflowQueueConsumer throws a TypeError when the dispatcher namespace is missing", async () => {
  const consume = workflowQueueConsumer({
    router: { workflow },
    dispatcher: (env: any) => env.MISSING,
  });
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

test("an alarm that fails because the Worker lacks a binding is set again", async () => {
  const fake = createFakeStorage();
  const id = { toString: () => "dispatcher" };
  const Dispatcher = DispatcherObject({ workflows: toQueue((env) => env.QUEUE) });
  const broken = new Dispatcher({ id, storage: fake.storage, waitUntil() {} }, {});

  const before = Date.now();
  await expect(broken.alarm()).rejects.toThrow("The Queue binding of toQueue is missing");

  expect(fake.alarmAt).toBeGreaterThan(before);
  fake.close();
});
