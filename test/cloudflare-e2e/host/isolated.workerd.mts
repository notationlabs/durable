import { env } from "cloudflare:test";
import { expect, test } from "vitest";
import { createHttpSdkFactory } from "@durable/sdk";
import { HOLD, held, isolated, type Router } from "./worker";

type Stub = {
  fetch(request: Request): Promise<Response>;
  double(n: number): Promise<string>;
  tables(): Promise<string[]>;
  deliveries(): Promise<number>;
};
type Namespace = {
  newUniqueId(): { toString(): string };
  idFromName(name: string): unknown;
  get(id: unknown): Stub;
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// The dispatcher starts each delivery in an instance of `IsolatedDeliveries`
// over workerd's RPC, and the delivery calls the dispatcher back. Local
// workerd runs every instance in one isolate. So these tests cover the calls,
// but not the CPU limit.
const { ISOLATED: namespace, ISOLATED_DELIVERIES: deliveries } = env as unknown as {
  ISOLATED: Namespace;
  ISOLATED_DELIVERIES: Namespace;
};

function createObject(id = namespace.newUniqueId()) {
  return createHttpSdkFactory<Router>()({
    url: "http://object/durable",
    fetch: (input, init) => namespace.get(id).fetch(new Request(input, init)),
  });
}

test("each delivery runs in an instance of the WorkflowObject class", async () => {
  const sdk = createObject();
  const before = isolated.constructed;

  const execution = await sdk.trigger({ workflowId: "parent" });

  expect(await execution.waitForResult()).toBe(21);
  expect(isolated.constructed - before).toBeGreaterThanOrEqual(1);
});

test("a delay resumes when the alarm fires", async () => {
  const sdk = createObject();

  const execution = await sdk.trigger({ workflowId: "delayed", params: { ms: 300 } });

  expect(await execution.waitForResult()).toBeGreaterThanOrEqual(295);
});

test("a forced cancellation stops a step that is waiting", async () => {
  const sdk = createObject();
  const key = crypto.randomUUID();

  const { executionId } = await sdk.trigger({ workflowId: "hold", params: { key } });
  await expect.poll(() => held.started.has(key)).toBe(true);
  await sdk.cancel(executionId, { force: true });

  expect(await sdk.wait(executionId, { timeout: 5_000 })).toMatchObject({ status: "cancelled" });
  await sleep(HOLD + 300);
  expect(held.finished.has(key)).toBe(false);
});

test("a step that is not cancelled runs to its end", async () => {
  const sdk = createObject();
  const key = crypto.randomUUID();

  const execution = await sdk.trigger({ workflowId: "hold", params: { key } });

  expect(await execution.waitForResult()).toBe("held");
  expect(held.finished.has(key)).toBe(true);
});

test("deliveries one after another run in one instance, named after the dispatcher and slot 0, which stores nothing", async () => {
  const id = namespace.newUniqueId();
  const sdk = createObject(id);

  for (const n of [4, 5]) {
    const execution = await sdk.trigger({ workflowId: "double", params: { n } });
    expect(await execution.waitForResult()).toBe(n * 2 + 1);
  }

  expect(await namespace.get(id).tables()).toContain("executions");
  const runner = deliveries.get(deliveries.idFromName(`${id.toString()}/0`));
  expect(await runner.deliveries()).toBe(2);
  expect(await runner.tables()).toEqual([]);
});

test("an RPC method of a subclass triggers through the local SDK", async () => {
  const id = namespace.newUniqueId();
  const sdk = createObject(id);

  const executionId = await namespace.get(id).double(20);

  expect(await sdk.wait(executionId, { timeout: 5_000 })).toMatchObject({
    status: "completed",
    result: 41,
  });
});
