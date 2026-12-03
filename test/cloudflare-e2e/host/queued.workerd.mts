import { env, evictDurableObject, runInDurableObject } from "cloudflare:test";
import { expect, test } from "vitest";
import { DELIVERY_PROTOCOL } from "@durable/cloudflare";
import type { ExecutionLease } from "@durable/core";
import type { DeliveryMessage } from "../../../packages/cloudflare/src/queue";
import { createHttpSdkFactory } from "@durable/sdk";
import {
  CONCURRENCY,
  SHORT_LEASE,
  attempts,
  captured,
  consume,
  held,
  type CapturedWorkflows,
  type Router,
} from "./worker";

type Stub = { fetch(request: Request): Promise<Response> };
type Namespace = { newUniqueId(): { toString(): string }; get(id: unknown): Stub };

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function createDispatcher(binding: "QUEUED" | "CAPTURED") {
  const namespace = (env as unknown as Record<string, Namespace>)[binding];
  const id = namespace.newUniqueId();
  const sdk = createHttpSdkFactory<Router>()({
    url: "http://object/durable",
    fetch: (input, init) => namespace.get(id).fetch(new Request(input, init)),
  });
  // Remove and return the messages that this dispatcher has sent and that no
  // test has taken yet.
  const take = () => {
    const mine = captured.filter((message) => message.dispatcherId === id.toString());
    for (const message of mine) captured.splice(captured.indexOf(message), 1);
    return mine;
  };
  const alarms = () =>
    runInDurableObject(namespace.get(id) as never, (instance: CapturedWorkflows) => instance.alarms);
  const evict = () => evictDurableObject(namespace.get(id) as never);
  const record = (executionId: string) =>
    runInDurableObject(namespace.get(id) as never, (instance: CapturedWorkflows) =>
      instance.durable.runtime.executions.get(executionId)
    );
  // Begin the delivery under `lease` with a different protocol version, like
  // a consumer from another release.
  const beginAsOtherVersion = (lease: ExecutionLease) =>
    runInDurableObject(namespace.get(id) as never, (instance: CapturedWorkflows) =>
      instance.durable.deliveries.durableBeginDelivery({ ...lease, protocol: DELIVERY_PROTOCOL + 1 })
    );
  return { sdk, take, alarms, evict, record, beginAsOtherVersion };
}

// Hand messages to the consumer as a queue does. Return what the consumer did
// with each message: "ack", "retry" or "pending".
async function deliver(messages: DeliveryMessage[]) {
  const results = messages.map(() => "pending");
  await consume("CAPTURED")(
    {
      messages: messages.map((body, i) => ({
        body,
        ack: () => (results[i] = "ack"),
        retry: () => (results[i] = "retry"),
      })),
    },
    env as never
  );
  return results;
}

test("the queue's consumer runs a workflow with a child and a delay", async () => {
  const { sdk } = createDispatcher("QUEUED");

  const parent = await sdk.trigger({ workflowId: "parent" });
  const delayed = await sdk.trigger({ workflowId: "delayed", params: { ms: 300 } });

  expect(await parent.waitForResult()).toBe(21);
  expect(await delayed.waitForResult()).toBeGreaterThanOrEqual(295);
});

test("the dispatcher sends one message for a claim, and the outcome reaches a waiting request", async () => {
  const { sdk, take } = createDispatcher("CAPTURED");

  const execution = await sdk.trigger({ workflowId: "double", params: { n: 4 } });
  await expect.poll(() => captured.length).toBeGreaterThan(0);
  const messages = take();
  expect(messages).toHaveLength(1);
  const result = execution.waitForResult();

  expect(await deliver(messages)).toEqual(["ack"]);
  expect(await result).toBe(9);
  expect(take()).toEqual([]);
});

test("a message that the queue delivers twice runs one delivery", async () => {
  const { sdk, take } = createDispatcher("CAPTURED");
  const key = crypto.randomUUID();

  const execution = await sdk.trigger({ workflowId: "hold", params: { key } });
  await expect.poll(() => captured.length).toBeGreaterThan(0);
  const [message] = take();

  expect(await deliver([message, message])).toEqual(["ack", "ack"]);
  expect(await deliver([message])).toEqual(["ack"]);

  expect(await execution.waitForResult()).toBe("held");
  expect(held.starts.get(key)).toBe(1);
});

test("a message delivered again after the dispatcher is evicted does not begin a second delivery", async () => {
  const { sdk, take, evict } = createDispatcher("CAPTURED");
  const key = crypto.randomUUID();

  const execution = await sdk.trigger({ workflowId: "hold", params: { key } });
  await expect.poll(() => captured.length).toBeGreaterThan(0);
  const [message] = take();

  const first = deliver([message]);
  await expect.poll(() => held.started.has(key)).toBe(true);
  await evict();
  expect(await deliver([message])).toEqual(["ack"]);
  expect(await first).toEqual(["ack"]);

  expect(await execution.waitForResult()).toBe("held");
  expect(held.starts.get(key)).toBe(1);
});

test("a begin with another protocol version is refused, and the execution is sent again without counting an expired delivery", async () => {
  const { sdk, take, record, beginAsOtherVersion } = createDispatcher("CAPTURED");

  const execution = await sdk.trigger({ workflowId: "double", params: { n: 4 } });
  await expect.poll(() => captured.length).toBeGreaterThan(0);
  const [message] = take();

  await expect(beginAsOtherVersion(message.lease)).rejects.toThrow("Delivery protocol mismatch");
  await expect.poll(() => captured.length, { timeout: 5_000 }).toBeGreaterThan(0);
  const messages = take();
  expect(messages.map((next) => next.lease.token)).toEqual([message.lease.token + 1]);
  // The refusal released the lease, so the count of expired deliveries is
  // still 0.
  expect(await record(execution.executionId)).toMatchObject({ expiredDeliveryCount: 0 });

  expect(await deliver(messages)).toEqual(["ack"]);
  expect(await execution.waitForResult()).toBe(9);
});

test("a begin with another protocol version leaves the lease to a delivery that began from another copy of the message", async () => {
  const { sdk, take, beginAsOtherVersion } = createDispatcher("CAPTURED");
  const key = crypto.randomUUID();

  const execution = await sdk.trigger({ workflowId: "hold", params: { key } });
  await expect.poll(() => captured.length).toBeGreaterThan(0);
  const [message] = take();

  const first = deliver([message]);
  await expect.poll(() => held.started.has(key)).toBe(true);
  await expect(beginAsOtherVersion(message.lease)).rejects.toThrow("Delivery protocol mismatch");
  expect(await first).toEqual(["ack"]);

  expect(await execution.waitForResult()).toBe("held");
  expect(held.starts.get(key)).toBe(1);
  expect(take()).toEqual([]);
});

test("a delivery whose message is lost runs again after its lease expires", async () => {
  const { sdk, take, alarms } = createDispatcher("CAPTURED");
  const key = crypto.randomUUID();

  const execution = await sdk.trigger({ workflowId: "stuckOnce", params: { key } });
  await expect.poll(() => captured.length).toBeGreaterThan(0);
  expect(take()).toHaveLength(1);

  // The alarm claims the execution again and sends a message with a new lease.
  await expect.poll(() => captured.length, { timeout: SHORT_LEASE + 5_000 }).toBeGreaterThan(0);
  const messages = take();
  expect(messages).toHaveLength(1);
  expect(await alarms()).toBeGreaterThan(0);
  attempts.set(key, 1);

  expect(await deliver(messages)).toEqual(["ack"]);
  expect(await execution.waitForResult()).toBe(2);
});

test("the leases that deliveries hold stay within the concurrency", async () => {
  const { sdk, take } = createDispatcher("CAPTURED");

  const executions = await Promise.all(
    [1, 2, 3, 4, 5].map((n) => sdk.trigger({ workflowId: "slow", params: { n } }))
  );
  const results = Promise.all(executions.map((execution) => execution.waitForResult()));

  let rounds = 0;
  for (let done = 0; done < executions.length; rounds++) {
    await expect.poll(() => captured.length, { timeout: 5_000 }).toBeGreaterThan(0);
    // Wait for the other messages of the same claim.
    await sleep(50);
    const messages = take();
    expect(messages.length).toBeLessThanOrEqual(CONCURRENCY);
    await deliver(messages);
    done += messages.length;
  }

  expect((await results).sort()).toEqual([1, 2, 3, 4, 5]);
  expect(rounds).toBeGreaterThanOrEqual(Math.ceil(executions.length / CONCURRENCY));
});
