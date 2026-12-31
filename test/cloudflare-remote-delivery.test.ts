import pino from "pino";
import { afterEach, expect, test } from "vitest";
import {
  DELIVERY_PROTOCOL,
  DeliveryProtocolError,
  DispatcherObject,
  WorkflowObject,
  WorkflowService,
  toQueue,
  toService,
  workflowQueueConsumer,
  type DeliveryMessage,
  type DestinationLimits,
  type WorkflowDestination,
} from "@durable/cloudflare";
import {
  durableValueCodec,
  encodeWorkflowRunOutcome,
  type ExecutionLease,
  type WorkflowRouter,
} from "@durable/core";
import { createHttpSdkFactory, createWorkflow } from "@durable/sdk";
import type { Delivery } from "../packages/cloudflare/src/destination";
import {
  createStartRequest,
  runRemoteDelivery,
  type DispatcherDeliveryMethods,
  type StartDeliveryRequest,
} from "../packages/cloudflare/src/remote-delivery";
import { createFakeObject } from "./durable-object-storage";

const logger = pino({ level: "silent" });

// Adds the protocol version to a lease, as a delivery does when it sends a lease.
const sent = (lease: ExecutionLease) => ({ ...lease, protocol: DELIVERY_PROTOCOL });
const stops: (() => void)[] = [];

afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// In the hand-over test, two steps start before `HAND_OVER_AFTER`, and the
// third step does not. `HAND_OVER_AFTER` is half a step away from both step
// boundaries, so a slow machine does not hand over one step early or late.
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
  // Each delivery draws one random value when it replays the workflow, and
  // each step returns that value. So the steps that ran in the same delivery
  // return the same value.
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
    // Returns the protocol version that the delivery at `index` sends. A test
    // uses it to simulate a delivery from another release.
    // @default DELIVERY_PROTOCOL
    protocolOf?: (index: number) => number;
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
          const protocol = options.protocolOf?.(started.length - 1) ?? DELIVERY_PROTOCOL;
          const as = (lease: ExecutionLease) => ({ ...lease, protocol });
          const stub = (): DispatcherDeliveryMethods => ({
            durableBeginDelivery: (lease) => methods().durableBeginDelivery(as(lease)),
            durableDeliveryCall: (lease, ...args) => methods().durableDeliveryCall(as(lease), ...args),
            async durableRenewDelivery(lease) {
              await options.beforeRenew?.();
              return methods().durableRenewDelivery(as(lease));
            },
            async durableReportDelivery(lease, reply) {
              reports.push(lease);
              return methods().durableReportDelivery(as(lease), reply);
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

function createDispatcher(destination: WorkflowDestination<Router>, log = logger) {
  const Dispatcher = DispatcherObject<Router>({ workflows: destination, logger: log, basePath: "/durable" });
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

test("a delivery cannot read or write the steps of another execution", async () => {
  const started: Delivery[] = [];
  const { object, sdk } = createDispatcher({
    connect: () => ({
      outlivesDispatcher: true,
      async start(delivery) {
        started.push(delivery);
      },
    }),
  });
  const { deliveries, runtime } = object.host.durable;
  await sdk.trigger({ workflowId: "gated" });
  await sdk.trigger({ workflowId: "gated" });
  await expect.poll(() => started.length).toBe(2);
  const [{ lease: own }, { lease: other }] = started;
  const call = (client: "heap" | "joins", method: string, request: object) => {
    const encoding = durableValueCodec.encode([request]);
    if (encoding.status === "invalid") throw new Error(encoding.message);
    return deliveries.durableDeliveryCall(sent(own), client, method, encoding.canonical);
  };
  const record = { stepKey: "wait", stepAttempt: 0, stepResponseJson: '"written"' };
  await runtime.heap.writeStep({ ...record, lease: other, stepAttempt: 1, done: false });
  const before = new Map(runtime.heap.readSteps(other.executionId));

  const { executionId } = other;
  for (const [method, request] of [
    ["readStep", { executionId, stepKey: "wait" }],
    ["readHistory", { executionId }],
    ["readHistory", { executionId, lease: own }],
    ["writeStep", { ...record, lease: other, done: true }],
    ["writeStep", { ...record, lease: other, executionId: own.executionId, done: true }],
    ["recordCancellation", { lease: other, steps: [record] }],
    ["readStep", { stepKey: "wait" }],
  ] as const) {
    const reply = await call("heap", method, request);
    expect(reply, method).toMatchObject({ ok: false, infrastructure: false, lease: "current" });
    expect(reply.ok || reply.error).toContain(`cannot call \\"heap.${method}\\" for the steps of another execution`);
  }
  expect(new Map(runtime.heap.readSteps(executionId))).toEqual(before);

  // Its own steps, and waiting for the other execution, still work.
  expect(await call("heap", "writeStep", { ...record, lease: own, done: true })).toMatchObject({ ok: true });
  expect(await call("heap", "readStep", { executionId: own.executionId, stepKey: "wait" })).toMatchObject({ ok: true });
  expect(
    await call("joins", "join", { targetExecutionId: executionId, executionId: own.executionId, stepKey: "join" })
  ).toMatchObject({ ok: true });
});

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

// The protocol version of a delivery from another release.
const OTHER_PROTOCOL = DELIVERY_PROTOCOL + 1;

// With these limits, one expired lease fails the execution. A test that uses
// them shows that a refused call did not count as an expired delivery.
const ONE_EXPIRY = { leaseDuration: 10_000, maxExpiredDeliveries: 1 };

// A logger that keeps the records it writes at error level.
function errorLog() {
  const lines: { level: number; msg: string }[] = [];
  const log = pino({ level: "error" }, { write: (line: string) => void lines.push(JSON.parse(line)) });
  return { log, lines };
}

const completed = (result: unknown) => ({
  status: "outcome" as const,
  outcome: encodeWorkflowRunOutcome({ status: "completed", result }),
});

test("the dispatcher refuses a call with another protocol version, writes nothing for it, and delivers the execution again", async () => {
  const started: Delivery[] = [];
  const { log, lines } = errorLog();
  const { object, sdk } = createDispatcher(
    {
      limits: ONE_EXPIRY,
      connect: () => ({
        outlivesDispatcher: true,
        async start(delivery) {
          started.push(delivery);
        },
      }),
    },
    log
  );
  const { deliveries, runtime } = object.host.durable;

  const { executionId } = await sdk.trigger({ workflowId: "gated" });
  await expect.poll(() => started.length).toBe(1);
  const [first] = started;
  const refused = deliveries.durableReportDelivery(
    { ...first.lease, protocol: OTHER_PROTOCOL },
    completed("from another release")
  );
  await expect(refused).rejects.toThrow(DeliveryProtocolError);
  await expect(refused).rejects.toThrow(
    `the dispatcher uses version ${DELIVERY_PROTOCOL}, and the delivery uses version ${OTHER_PROTOCOL}`
  );
  expect(lines).toContainEqual(
    expect.objectContaining({ level: 50, msg: expect.stringMatching(/^Delivery protocol mismatch/) })
  );

  // The report was not recorded, and the lease was released.
  expect(await deliveries.durableRenewDelivery(sent(first.lease))).toBe("lost");
  // If the lease were left to expire instead, the execution would start again
  // only after 10 s, and the claim would fail it with a `DeliveryLimitError`.
  await expect.poll(() => started.length, { timeout: 3_000 }).toBe(2);
  expect(await runtime.executions.get(executionId)).toMatchObject({ expiredDeliveryCount: 0 });

  await deliveries.durableReportDelivery(sent(started[1].lease), completed("done"));
  expect(await sdk.wait(executionId, { timeout: 1_000 })).toMatchObject({
    status: "completed",
    result: "done",
  });
}, 10_000);

test("a delivery whose calls the dispatcher refuses stops without a report, and the next delivery carries on", async () => {
  const service = inProcessService({
    limits: ONE_EXPIRY,
    protocolOf: (index) => (index === 0 ? OTHER_PROTOCOL : DELIVERY_PROTOCOL),
  });
  const { object, sdk } = createDispatcher(service.destination);
  service.connect(() => object.host.durable.deliveries);

  const execution = await sdk.trigger({ workflowId: "steps" });

  // Every recorded step ran in the second delivery.
  expect(await execution.waitForResult()).toBe(1);
  expect(service.started).toHaveLength(2);
  expect(service.stopped).toBe(1);
  expect(service.reports.map((lease) => lease.token)).toEqual([service.started[1].lease.token]);
  expect(await object.host.durable.runtime.executions.get(execution.executionId)).toMatchObject({
    expiredDeliveryCount: 0,
  });
}, 10_000);

test("WorkflowService and WorkflowObject refuse a start with another protocol version and run nothing", async () => {
  const { log, lines } = errorLog();
  let waited = 0;
  const aborts: unknown[] = [];
  const ctx = { waitUntil: () => void waited++, abort: (reason: unknown) => void aborts.push(reason) };
  const env = {
    DISPATCHER_DO: {
      idFromString: (id: string) => id,
      idFromName: (name: string) => name,
      get: () => {
        throw new Error("A refused start calls nothing");
      },
    },
  };
  const options = { router, dispatcher: (env: any) => env.DISPATCHER_DO, logger: log };
  const request: StartDeliveryRequest = {
    protocol: OTHER_PROTOCOL,
    dispatcherId: "dispatcher",
    event: { workflowId: "gated", executionId: "refused", params: "[]", context: "{}" },
    lease: { executionId: "refused", token: 1, expiresAt: Date.now() + 10_000 },
  };
  const message = `the dispatcher uses version ${OTHER_PROTOCOL}, and the delivery uses version ${DELIVERY_PROTOCOL}`;

  const Service = WorkflowService(options);
  await expect(new Service(ctx, env).durableStartDelivery(request)).rejects.toThrow(message);
  const Workflows = WorkflowObject(options);
  await expect(new Workflows(ctx, env).durableStartDelivery(request)).rejects.toThrow(message);

  expect(waited).toBe(0);
  expect(aborts).toEqual([]);
  expect(lines.map((line) => line.level)).toEqual([50, 50]);
});

// Creates a dispatcher with `toQueue`, a list of the Queue's messages, and a
// consumer for those messages. While `refuse` is true, the consumer calls the
// dispatcher with another protocol version, so the dispatcher refuses the
// calls.
function createQueued() {
  const messages: DeliveryMessage[] = [];
  const { object, sdk } = createDispatcher(
    toQueue(
      () => ({
        async send(message) {
          messages.push(structuredClone(message));
        },
      }),
      ONE_EXPIRY
    )
  );
  let refuse = false;
  const deliveries = (): DispatcherDeliveryMethods => {
    const methods = object.host.durable.deliveries;
    if (!refuse) return methods;
    const as = (lease: ExecutionLease) => ({ ...lease, protocol: OTHER_PROTOCOL });
    return {
      durableBeginDelivery: (lease) => methods.durableBeginDelivery(as(lease)),
      durableDeliveryCall: (lease, ...args) => methods.durableDeliveryCall(as(lease), ...args),
      durableRenewDelivery: (lease) => methods.durableRenewDelivery(as(lease)),
      durableReportDelivery: (lease, reply) => methods.durableReportDelivery(as(lease), reply),
    };
  };
  const consume = workflowQueueConsumer({
    router,
    logger,
    dispatcher: () => ({ idFromString: (id) => id, idFromName: (name) => name, get: deliveries }),
  });
  // Hands one message to the consumer, and returns what the consumer did with it.
  const deliver = async (body: DeliveryMessage) => {
    let result = "pending";
    await consume(
      { messages: [{ body, ack: () => (result = "ack"), retry: () => (result = "retry") }] },
      {}
    );
    return result;
  };
  return {
    object,
    sdk,
    messages,
    deliver,
    set refuse(value: boolean) {
      refuse = value;
    },
  };
}

test("a refused begin from a second copy of a Queue message leaves the lease to the delivery that began from the first copy", async () => {
  const queued = createQueued();
  closeGate();

  const { executionId } = await queued.sdk.trigger({ workflowId: "gated" });
  await expect.poll(() => queued.messages.length).toBe(1);
  const [message] = queued.messages;
  const first = queued.deliver(message);
  await entered;

  queued.refuse = true;
  expect(await queued.deliver(message)).toBe("ack");
  queued.refuse = false;
  openGate();

  expect(await first).toBe("ack");
  expect(await queued.sdk.wait(executionId, { timeout: 1_000 })).toMatchObject({ status: "completed" });
  expect(ran).toEqual(["wait", "after"]);
  expect(queued.messages).toHaveLength(1);
}, 10_000);

test("the Queue's consumer acknowledges a message whose begin the dispatcher refuses, and the dispatcher sends the execution again", async () => {
  const queued = createQueued();

  const { executionId } = await queued.sdk.trigger({ workflowId: "gated" });
  await expect.poll(() => queued.messages.length).toBe(1);

  queued.refuse = true;
  expect(await queued.deliver(queued.messages[0])).toBe("ack");
  expect(ran).toEqual([]);
  await expect.poll(() => queued.messages.length, { timeout: 3_000 }).toBe(2);

  queued.refuse = false;
  expect(await queued.deliver(queued.messages[1])).toBe("ack");
  expect(await queued.sdk.wait(executionId, { timeout: 1_000 })).toMatchObject({ status: "completed" });
  expect(await queued.object.host.durable.runtime.executions.get(executionId)).toMatchObject({
    expiredDeliveryCount: 0,
  });
}, 10_000);
