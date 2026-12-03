import pino from "pino";
import { afterEach, expect, test } from "vitest";
import {
  DELIVERY_PROTOCOL,
  DispatcherObject,
  toService,
  type DestinationLimits,
  type WorkflowDestination,
} from "@durable/cloudflare";
import { durableValueCodec, type ExecutionLease, type WorkflowRouter } from "@durable/core";
import { createHttpSdkFactory, createWorkflow } from "@durable/sdk";
import type { Delivery } from "../packages/cloudflare/src/destination";
import {
  createStartRequest,
  runRemoteDelivery,
  type DispatcherDeliveryMethods,
} from "../packages/cloudflare/src/remote-delivery";
import { createFakeObject } from "./durable-object-storage";

const logger = pino({ level: "silent" });

// The lease as a delivery sends it, with its protocol version.
const sent = (lease: ExecutionLease) => ({ ...lease, protocol: DELIVERY_PROTOCOL });
const stops: (() => void)[] = [];

afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// The hand-over test lets two steps start before `HAND_OVER_AFTER` and not a
// third. The margins are half a step on each side, so a slow machine does
// not hand over one step early or late.
const STEP_MS = 300;
const HAND_OVER_AFTER = 450;

/** The step functions that ran, by name. */
let ran: string[] = [];
let openGate = () => {};
let gate = Promise.resolve();
let entered = Promise.resolve();
let enter = () => {};

function closeGate() {
  gate = new Promise((resolve) => (openGate = resolve));
  entered = new Promise((resolve) => (enter = resolve));
}

const router = {
  // Each step returns a value drawn when the delivery replays the workflow,
  // so the steps that ran in one delivery return the same value.
  steps: createWorkflow(async function* (step) {
    const delivery = Math.random();
    const marks: number[] = [];
    for (const name of ["a", "b", "c", "d"]) {
      marks.push(
        yield* step.run(name, async () => {
          ran.push(name);
          await sleep(STEP_MS);
          return delivery;
        })
      );
    }
    return new Set(marks).size;
  }),
  gated: createWorkflow(async function* (step) {
    yield* step.run("wait", async () => {
      ran.push("wait");
      enter();
      await gate;
    });
    yield* step.run("after", () => {
      ran.push("after");
    });
  }),
} satisfies WorkflowRouter;
type Router = typeof router;

afterEach(() => {
  ran = [];
  openGate();
});

/**
 * A destination that runs each delivery with `runRemoteDelivery` in this
 * process and does not wait for it, as `WorkflowService` does in another
 * Worker. `reports` holds the leases of the deliveries that reported.
 */
function inProcessService(
  options: {
    handOverAfter?: number;
    limits?: DestinationLimits;
    renewEvery?: number;
    // Called before each renewal reaches the dispatcher. The renewal waits for it.
    beforeRenew?: () => Promise<void>;
  } = {}
) {
  const started: Delivery[] = [];
  const reports: ExecutionLease[] = [];
  let stopped = 0;
  let methods!: () => DispatcherDeliveryMethods;
  const destination: WorkflowDestination<Router> = {
    limits: options.limits,
    connect(dispatcher) {
      return {
        outlivesDispatcher: true,
        async start(delivery) {
          started.push(delivery);
          const request = {
            ...createStartRequest(dispatcher.runtime, dispatcher.ctx.id.toString(), delivery),
            renewEvery: options.renewEvery,
          };
          const stub = (): DispatcherDeliveryMethods => ({
            ...methods(),
            async durableRenewDelivery(lease) {
              await options.beforeRenew?.();
              return methods().durableRenewDelivery(lease);
            },
            async durableReportDelivery(lease, reply) {
              reports.push(lease);
              return methods().durableReportDelivery(lease, reply);
            },
          });
          void runRemoteDelivery(request, {
            router,
            logger,
            handOverAfter: options.handOverAfter,
            namespace: { idFromString: (id) => id, idFromName: (name) => name, get: stub },
            onStopped: () => stopped++,
          });
        },
      };
    },
  };
  return {
    destination,
    started,
    reports,
    get stopped() {
      return stopped;
    },
    connect: (get: () => DispatcherDeliveryMethods) => (methods = get),
  };
}

function createDispatcher(destination: WorkflowDestination<Router>) {
  const Dispatcher = DispatcherObject<Router>({ workflows: destination, logger, basePath: "/durable" });
  const object = createFakeObject((ctx) => new Dispatcher(ctx, {}));
  stops.push(object.stop);
  const sdk = createHttpSdkFactory<Router>()({
    url: "http://object/durable",
    fetch: (input, init) => object.host.fetch(new Request(input, init)),
  });
  return { object, sdk };
}

function readStepArgs(executionId: string) {
  const encoding = durableValueCodec.encode([{ executionId, stepKey: "wait" }]);
  if (encoding.status === "invalid") throw new Error(encoding.message);
  return encoding.canonical;
}

test("a delivery hands over after handOverAfter, and the next delivery carries on", async () => {
  const service = inProcessService({ handOverAfter: HAND_OVER_AFTER });
  const { object, sdk } = createDispatcher(service.destination);
  service.connect(() => object.host.durable.deliveries);

  const execution = await sdk.trigger({ workflowId: "steps" });

  // Each delivery runs two steps, and hands over before the third.
  expect(await execution.waitForResult()).toBe(2);
  expect(ran).toEqual(["a", "b", "c", "d"]);
  expect(service.started).toHaveLength(2);
  expect(service.reports).toHaveLength(2);
});

test("a delivery that does not hand over runs every step", async () => {
  const service = inProcessService();
  const { object, sdk } = createDispatcher(service.destination);
  service.connect(() => object.host.durable.deliveries);

  const execution = await sdk.trigger({ workflowId: "steps" });

  expect(await execution.waitForResult()).toBe(1);
  expect(service.started).toHaveLength(1);
});

test("the reply to a call after a forced cancel says cancelled, and the delivery stops", async () => {
  closeGate();
  const service = inProcessService();
  const { object, sdk } = createDispatcher(service.destination);
  const { deliveries } = object.host.durable;
  service.connect(() => deliveries);

  const { executionId } = await sdk.trigger({ workflowId: "gated" });
  await entered;
  await sdk.cancel(executionId, { force: true });
  const [{ lease }] = service.started;

  expect(await deliveries.durableRenewDelivery(sent(lease))).toBe("cancelled");
  expect(await deliveries.durableDeliveryCall(sent(lease), "heap", "readStep", readStepArgs(executionId))).toMatchObject({
    ok: false,
    infrastructure: true,
    lease: "cancelled",
  });

  openGate();
  await sleep(50);
  // The write of the first step was refused, and the delivery reported nothing.
  expect(ran).toEqual(["wait"]);
  expect(service.reports).toEqual([]);
  expect(await sdk.poll(executionId)).toMatchObject({ status: "cancelled" });
});

test("the replies to a delivery whose lease another claim took say lost", async () => {
  closeGate();
  const service = inProcessService({ limits: { leaseDuration: 200 } });
  const { object, sdk } = createDispatcher(service.destination);
  const { deliveries } = object.host.durable;
  service.connect(() => deliveries);

  const { executionId } = await sdk.trigger({ workflowId: "gated" });
  await expect.poll(() => service.started.length, { timeout: 5_000 }).toBe(2);
  const [first, second] = service.started;

  expect(await deliveries.durableRenewDelivery(sent(first.lease))).toBe("lost");
  expect(await deliveries.durableDeliveryCall(sent(first.lease), "heap", "readStep", readStepArgs(executionId))).toMatchObject({
    ok: false,
    lease: "lost",
  });
  expect(await deliveries.durableDeliveryCall(sent(second.lease), "heap", "readStep", readStepArgs(executionId))).toMatchObject({
    ok: true,
    lease: "current",
  });

  openGate();
  await sdk.wait(executionId, { timeout: 2_000 });
  // Only the second delivery wrote its steps and reported.
  expect(service.reports.map((lease) => lease.token)).toEqual([second.lease.token]);
  expect(ran).toEqual(["wait", "wait", "after"]);
}, 10_000);

test("a delivery reports after its renewal in flight has replied, so the renewal does not stop it", async () => {
  closeGate();
  let renewing = false;
  let releaseRenewal = () => {};
  const renewal = new Promise<void>((resolve) => (releaseRenewal = resolve));
  const service = inProcessService({
    renewEvery: 20,
    beforeRenew: () => {
      renewing = true;
      return renewal;
    },
  });
  const { object, sdk } = createDispatcher(service.destination);
  service.connect(() => object.host.durable.deliveries);

  const { executionId } = await sdk.trigger({ workflowId: "gated" });
  await entered;
  await expect.poll(() => renewing).toBe(true);
  openGate();
  await expect.poll(() => ran).toEqual(["wait", "after"]);
  await sleep(50);
  expect(service.reports).toEqual([]);

  releaseRenewal();
  expect(await sdk.wait(executionId, { timeout: 2_000 })).toMatchObject({ status: "completed" });
  expect(service.reports).toHaveLength(1);
  expect(service.stopped).toBe(0);
});

test("the DeliveryLimitError of a destination names what its hint says", async () => {
  const started: Delivery[] = [];
  const { sdk } = createDispatcher({
    limits: { leaseDuration: 100, maxExpiredDeliveries: 2 },
    deliveryLimitHint: "Deliveries here end after 100 ms",
    connect: () => ({
      outlivesDispatcher: true,
      async start(delivery) {
        started.push(delivery);
      },
    }),
  });

  const { executionId } = await sdk.trigger({ workflowId: "steps" });

  expect(await sdk.wait(executionId, { timeout: 5_000 })).toMatchObject({
    status: "failed",
    error: {
      name: "DeliveryLimitError",
      message:
        "Execution failed after 2 consecutive deliveries ended with an expired lease. " +
        "Deliveries here end after 100 ms",
    },
  });
}, 10_000);

test("the DeliveryLimitError of a service delivery names the 30 s limit", () => {
  const { deliveryLimitHint } = toService(() => ({ durableStartDelivery: async () => {} }));
  expect(deliveryLimitHint).toMatch(/after 30 s/);
  expect(deliveryLimitHint).toMatch(/another destination/);
});
