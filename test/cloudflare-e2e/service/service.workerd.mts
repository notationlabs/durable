import { env } from "cloudflare:test";
import { expect, test } from "vitest";
import { createHttpSdkFactory } from "@durable/sdk";
import type { Router } from "./workflows";
import { alarmRuns } from "./worker";

type Stub = { fetch(request: Request): Promise<Response> };
type Namespace = {
  newUniqueId(): unknown;
  get(id: unknown): Stub;
};

// The dispatcher runs in the script under test. Each delivery runs in the
// second script, which calls the dispatcher back through the connection that
// comes with the delivery.
const namespace = (env as unknown as { DISPATCHER: Namespace }).DISPATCHER;

function createDispatcher(id = namespace.newUniqueId()) {
  return createHttpSdkFactory<Router>()({
    url: "http://dispatcher/durable",
    fetch: (input, init) => namespace.get(id).fetch(new Request(input, init)),
  });
}

test("a delivery runs in the service and reports its outcome", async () => {
  const sdk = createDispatcher();

  const execution = await sdk.trigger({ workflowId: "double", params: { n: 4 } });

  expect(await execution.waitForResult()).toBe(9);
});

test("a delay resumes in a new delivery when the alarm fires", async () => {
  const sdk = createDispatcher();

  const execution = await sdk.trigger({ workflowId: "delayed", params: { ms: 300 } });

  expect(await execution.waitForResult()).toBeGreaterThanOrEqual(295);
});

test("a child workflow starts and is joined across deliveries", async () => {
  const sdk = createDispatcher();

  const execution = await sdk.trigger({ workflowId: "parent" });

  expect(await execution.waitForResult()).toBe(21);
});

test("a step's error reaches the dispatcher as the execution's error", async () => {
  const sdk = createDispatcher();

  const { executionId } = await sdk.trigger({ workflowId: "failing" });

  expect(await sdk.wait(executionId, { timeout: 5_000 })).toMatchObject({
    status: "failed",
    error: { name: "StepFailure", message: "the step failed" },
  });
});

test("the deliveries of several dispatchers run in one service", async () => {
  const sdks = [createDispatcher(), createDispatcher(), createDispatcher()];

  const results = await Promise.all(
    sdks.map(async (sdk, n) => {
      const execution = await sdk.trigger({ workflowId: "double", params: { n } });
      return execution.waitForResult();
    })
  );

  expect(results).toEqual([1, 3, 5]);
});

test("deliveries that wait run at the same time, up to the concurrency", async () => {
  const sdk = createDispatcher();
  const started = Date.now();

  const executions = await Promise.all(
    Array.from({ length: 10 }, () => sdk.trigger({ workflowId: "hold", params: { ms: 500 } }))
  );
  const results = await Promise.all(executions.map((execution) => execution.waitForResult()));

  expect(results).toEqual(Array(10).fill("held"));
  // The default concurrency is 10, so the ten steps wait at the same time.
  expect(Date.now() - started).toBeLessThan(2_500);
});

test("a delivery hands over after handOverAfter, and the next delivery carries on", async () => {
  const id = namespace.newUniqueId();
  const sdk = createDispatcher(id);

  const execution = await sdk.trigger({ workflowId: "steps" });

  // handOverAfter is 1 s, so each delivery runs three steps of 400 ms.
  expect(await execution.waitForResult()).toBe(2);
  // Each of the two deliveries starts from an alarm. When a delivery reports
  // a hand-over, the dispatcher only sets the alarm. On Cloudflare, a
  // delivery started inside the report call would make the chain of calls
  // deeper.
  expect(alarmRuns.get(String(id))).toBeGreaterThanOrEqual(2);
});
