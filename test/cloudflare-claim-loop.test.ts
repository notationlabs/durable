import pino from "pino";
import { afterEach, expect, test } from "vitest";
import {
  DispatcherObject,
  type Delivery,
  type DispatcherContext,
  type WorkflowDestination,
} from "@durable/cloudflare";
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
function createRemote() {
  const started: Delivery[] = [];
  let dispatcher!: DispatcherContext;
  const destination: WorkflowDestination<Router> = {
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

function createDispatcher(
  destination: WorkflowDestination<Router>,
  options: { concurrency?: number; leaseDuration?: number }
) {
  const Dispatcher = DispatcherObject({
    workflows: destination,
    logger,
    basePath: "/durable",
    ...options,
  });
  const object = createFakeObject((ctx) => new Dispatcher(ctx, {}));
  stops.push(object.stop);
  const sdk = createHttpSdkFactory<Router>()({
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
