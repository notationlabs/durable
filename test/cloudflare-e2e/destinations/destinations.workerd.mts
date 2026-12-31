import { env } from "cloudflare:test";
import { describe, expect, test } from "vitest";
import { createHttpSdkFactory } from "@durable/sdk";
import { CONCURRENCY, type Router } from "./workflows";
import { alarmRuns } from "./worker";

type Stub = { fetch(request: Request): Promise<Response>; reset(): Promise<void> };
type Namespace = { newUniqueId(): unknown; get(id: unknown): Stub };

// Run the same tests against a dispatcher of each destination. Together, the
// tests make every kind of call that workflow code makes to the runtime:
// steps, retries, delays, children and joins, stores, effects, branches and
// cancellation. For the destinations that run deliveries outside the
// dispatcher, each call goes over workerd's RPC, and the delivery receives
// the step records when it starts.
const destinations = [
  ["inDispatcher", "IN_DISPATCHER"],
  ["toDurableObject", "TO_DURABLE_OBJECT"],
  ["toService", "TO_SERVICE"],
  ["toService with a Worker Loader", "TO_LOADER"],
  ["toQueue", "TO_QUEUE"],
] as const;

describe.each(destinations)("%s", (name, binding) => {
  const namespace = (env as unknown as Record<string, Namespace>)[binding];
  let id: { toString(): string };

  function createDispatcher() {
    const dispatcherId = namespace.newUniqueId() as { toString(): string };
    id = dispatcherId;
    return createHttpSdkFactory<Router>()({
      url: "http://dispatcher/durable",
      fetch: (input, init) => namespace.get(dispatcherId).fetch(new Request(input, init)),
    });
  }

  async function statusOf(sdk: ReturnType<typeof createDispatcher>, executionId: string) {
    return (await sdk.poll(executionId))?.status;
  }

  test("steps run and the result is recorded", async () => {
    const sdk = createDispatcher();

    const execution = await sdk.trigger({ workflowId: "steps", params: { n: 4 } });

    expect(await execution.waitForResult()).toBe(10);
  });

  test("a step's Date, Set, Map and bigint survive the next delivery", async () => {
    const sdk = createDispatcher();

    const execution = await sdk.trigger({ workflowId: "values" });

    expect(await execution.waitForResult()).toEqual({
      at: new Date(0),
      tags: new Set(["a", "b"]),
      counts: new Map([["x", 1n]]),
    });
  });

  test("a step's error fails the execution with its name and message", async () => {
    const sdk = createDispatcher();

    const { executionId } = await sdk.trigger({ workflowId: "failing" });

    expect(await sdk.wait(executionId, { timeout: 5_000 })).toMatchObject({
      status: "failed",
      error: { name: "StepFailure", message: "the step failed" },
    });
  });

  // The workflow counts its attempts in memory. With a Worker Loader, each
  // delivery has a new isolate, so the count would start again.
  test.skipIf(binding === "TO_LOADER")("a step that throws RetryableError runs again until it succeeds", async () => {
    const sdk = createDispatcher();

    const execution = await sdk.trigger({ workflowId: "retried" });

    expect(await execution.waitForResult()).toBe(3);
  });

  test("a delay resumes when the alarm fires", async () => {
    const sdk = createDispatcher();

    const execution = await sdk.trigger({ workflowId: "delayed", params: { ms: 300 } });

    expect(await execution.waitForResult()).toBeGreaterThanOrEqual(295);
  });

  test("a parent starts, joins and calls children", async () => {
    const sdk = createDispatcher();

    const execution = await sdk.trigger({ workflowId: "parent" });

    expect(await execution.waitForResult()).toEqual([21, 6]);
  });

  test("a store update by one execution wakes another that waits on it", async () => {
    const sdk = createDispatcher();
    const gate = crypto.randomUUID();

    const waiter = await sdk.trigger({ workflowId: "waiter", params: { gate } });
    await expect.poll(() => statusOf(sdk, waiter.executionId)).toBe("suspended");
    const opener = await sdk.trigger({ workflowId: "opener", params: { gate } });

    expect(await waiter.waitForResult()).toBe(opener.executionId);
  });

  test("an effect is performed once for every execution that shares it", async () => {
    const sdk = createDispatcher();
    const id = crypto.randomUUID();

    const first = await sdk.trigger({ workflowId: "charge", params: { id } });
    const charged = await first.waitForResult();
    const second = await sdk.trigger({ workflowId: "charge", params: { id } });

    expect(charged).toEqual({ amount: 5, performedBy: first.executionId });
    expect(await second.waitForResult()).toEqual(charged);
  });

  test("step.all runs its branches and returns their results in order", async () => {
    const sdk = createDispatcher();

    const execution = await sdk.trigger({ workflowId: "parallel" });

    expect(await execution.waitForResult()).toEqual(["x", "y"]);
  });

  test("a cancellation is thrown into a workflow that waits on a delay", async () => {
    const sdk = createDispatcher();

    const execution = await sdk.trigger({ workflowId: "cancellable" });
    await expect.poll(() => statusOf(sdk, execution.executionId)).toBe("suspended");
    await sdk.cancel(execution.executionId);

    expect(await execution.waitForResult()).toBe("cleaned up");
  });

  test("a forced cancellation ends an execution whose step is running", async () => {
    const sdk = createDispatcher();

    const { executionId } = await sdk.trigger({ workflowId: "hold", params: { ms: 2_000 } });
    await expect.poll(() => statusOf(sdk, executionId)).toBe("running");
    await sdk.cancel(executionId, { force: true });

    expect(await sdk.wait(executionId, { timeout: 5_000 })).toMatchObject({ status: "cancelled" });
  });

  // A delivery outside the dispatcher calls the dispatcher back. On
  // Cloudflare, a delivery started inside such a call would make the chain of
  // calls deeper. So the dispatcher starts these deliveries only from the
  // alarm. An `inDispatcher` delivery does not call back, so a write can
  // start it directly.
  test.skipIf(name === "inDispatcher")("a delivery starts from the alarm, also after a report frees a slot", async () => {
    const sdk = createDispatcher();

    const executions = await Promise.all(
      Array.from({ length: CONCURRENCY + 1 }, () =>
        sdk.trigger({ workflowId: "hold", params: { ms: 100 } })
      )
    );
    await Promise.all(executions.map((execution) => execution.waitForResult()));

    expect(alarmRuns.get(id.toString())).toBeGreaterThanOrEqual(2);
  });

  test.skipIf(name === "inDispatcher")("a delivery saves its results after its dispatcher is reset", async () => {
    const sdk = createDispatcher();

    const execution = await sdk.trigger({ workflowId: "twoSteps" });
    await expect.poll(() => statusOf(sdk, execution.executionId)).toBe("running");
    // The delivery needs a moment to begin. Its first step then waits for 700 ms.
    await new Promise((resolve) => setTimeout(resolve, 200));
    await expect(namespace.get(id).reset()).rejects.toThrow("reset by the test");

    expect(await execution.waitForResult()).toBe(true);
  });

  test("more executions than the concurrency all finish", async () => {
    const sdk = createDispatcher();

    const executions = await Promise.all(
      Array.from({ length: 8 }, () => sdk.trigger({ workflowId: "hold", params: { ms: 100 } }))
    );

    expect(await Promise.all(executions.map((execution) => execution.waitForResult()))).toEqual(
      Array(8).fill("held")
    );
  });
});

test("a delivery cannot use its connection for anything but its own delivery", async () => {
  const namespace = (env as unknown as Record<string, Namespace>).TO_FORGER;
  const id = namespace.newUniqueId();
  const sdk = createHttpSdkFactory<Router>()({
    url: "http://dispatcher/durable",
    fetch: (input, init) => namespace.get(id).fetch(new Request(input, init)),
  });

  const victim = await sdk.trigger({ workflowId: "hold", executionId: "victim", params: { ms: 500 } });
  const forger = await sdk.trigger({ workflowId: "steps", params: { n: 4 } });

  // The forger sent its report with the lease of `victim`. The connection
  // replaced it with the forger's own lease, so the forger gets the result.
  expect(await forger.waitForResult()).toEqual({
    secret: "refused",
    reset: "refused",
    alarm: "refused",
    fetch: "refused",
    begin: "refused",
    env: "refused",
    props: "refused",
    otherProps: "refused",
  });
  expect(await victim.waitForResult()).toBe("held");
});
