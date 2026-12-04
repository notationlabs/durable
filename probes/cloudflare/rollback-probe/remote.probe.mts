import { request } from "node:https";
import { expect, test, vi } from "vitest";
import { InfrastructureError, defineStore, type StandardSchemaV1 } from "../../../packages/core/src/index";
import { RUNTIME_PROTOCOL } from "../../../packages/cloudflare/src/runtime-protocol";
import { BASE, TOKEN, connect, control, direct, urlOf } from "./helpers.mts";

// test/cloudflare-e2e/remote/remote.workerd.mts against the deployed
// Worker. The process side runs in Node and opens real WebSockets to the
// Worker. Where the workerd test enters the object with
// `runInDurableObject`, this file uses the probe's control endpoint.

const schema: StandardSchemaV1<unknown, { text: string }> = {
  "~standard": { version: 1, vendor: "test", validate: (value) => ({ value: value as { text: string } }) },
};
const Text = defineStore("text", schema, { initial: () => ({ text: "" }) });

// `fetch` of Node does not send an `Upgrade` header, so this uses
// `node:https`. It resolves with the status of the response, or 101.
function status(url: string, headers: Record<string, string>) {
  return new Promise<number>((resolve, reject) => {
    const req = request(url, { headers: { Connection: "Upgrade", ...headers } });
    req.on("response", (response) => {
      response.resume();
      resolve(response.statusCode!);
    });
    req.on("upgrade", (_response, socket) => {
      socket.destroy();
      resolve(101);
    });
    req.on("error", reject);
    req.end();
  });
}

const upgrade = { Upgrade: "websocket", "Sec-WebSocket-Version": "13", "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==" };
const unique = (name: string) => `${name}-${crypto.randomUUID()}`;
const admit = (runtime: any, executionId: string) =>
  runtime.executions.admit({ executionId, workflowId: "workflow", params: {}, context: new Map() });

test("the Worker refuses a request without the token before it reaches an object", async () => {
  const url = `${urlOf(unique("app"))}?protocol=${RUNTIME_PROTOCOL}`;
  expect(await status(url, upgrade)).toBe(401);
  expect(await status(url, { ...upgrade, Authorization: "Bearer wrong" })).toBe(401);
  expect((await fetch(url, { headers: { Authorization: `Bearer ${TOKEN}` } })).status).toBe(426);
  expect(await status(`${BASE}/`, { ...upgrade, Authorization: `Bearer ${TOKEN}` })).toBe(404);
  // The control check of the right token: the same request upgrades.
  expect(await status(url, { ...upgrade, Authorization: `Bearer ${TOKEN}` })).toBe(101);
});

test("the Worker refuses a path with a slash after the leading one", async () => {
  const headers = { ...upgrade, Authorization: `Bearer ${TOKEN}` };
  for (const path of ["app:production/", "app/production", "/app"]) {
    expect(await status(`${BASE}/${path}`, headers)).toBe(400);
  }
});

test("the object refuses a process with another protocol version, and closes the socket", async () => {
  const socket = new (globalThis as any).WebSocket(`${urlOf(unique("app")).replace(/^http/, "ws")}?protocol=0`, {
    headers: { Authorization: `Bearer ${TOKEN}` },
  });
  const messages: unknown[] = [];
  const closed = new Promise<number>((resolve) => socket.addEventListener("close", (event: any) => resolve(event.code)));
  socket.addEventListener("message", (event: any) => messages.push(JSON.parse(event.data)));

  expect(await closed).toBe(4000);
  expect(messages).toEqual([
    {
      type: "refused",
      protocol: RUNTIME_PROTOCOL,
      message: expect.stringContaining("the process uses protocol 0"),
    },
  ]);
});

test("each deployment ID has its own object", async () => {
  const app = unique("app");
  const first = await connect(`${app}:production`);
  const second = await connect(`${app}:staging`);
  await admit(first, "order");

  expect(await first.executions.get("order")).toMatchObject({ status: "admitted" });
  expect(await second.executions.get("order")).toBeUndefined();
  await first.close();
  await second.close();
});

test("a process hears a wake over its socket when another process admits an execution", async () => {
  const deploymentId = unique("wake");
  const listening = await connect(deploymentId);
  const admitting = await connect(deploymentId);
  const wakes: (string | undefined)[] = [];
  listening.wakes.subscribe((executionId) => wakes.push(executionId));

  await admit(admitting, "order");

  await vi.waitFor(() => expect(wakes).toEqual(["order"]), { timeout: 10_000 });
  await listening.close();
  await admitting.close();
});

test("a process hears a wake after the object hibernated", async () => {
  const deploymentId = unique("hibernate");
  const listening = await connect(deploymentId, { heartbeat: 60_000 });
  const admitting = await connect(deploymentId, { heartbeat: 60_000 });
  const wakes: (string | undefined)[] = [];
  listening.wakes.subscribe((executionId) => wakes.push(executionId));
  // Cloudflare hibernates an object about 10 seconds after its last event.
  await new Promise((resolve) => setTimeout(resolve, 20_000));

  await admit(admitting, "order");

  await vi.waitFor(() => expect(wakes).toEqual(["order"]), { timeout: 10_000 });
  await listening.close();
  await admitting.close();
});

test("a call that writes stores its reply until the process confirms it", async () => {
  const deploymentId = unique("confirm");
  const runtime = await connect(deploymentId);
  const replies = async () =>
    (await control(deploymentId, { op: "sql", query: "SELECT COUNT(*) AS count FROM runtime_replies" }))[0].count;

  await admit(runtime, "order");
  expect(await replies()).toBe(1);
  await runtime.executions.get("order");
  expect(await replies()).toBe(0);
  await runtime.close();
});

test("the clock of the process follows the object's clock", async () => {
  const deploymentId = unique("clock");
  const runtime = await connect(deploymentId, { objectClock: () => Date.now() + 3_600_000 });

  expect(runtime.clock() - Date.now()).toBeGreaterThan(3_500_000);
  await runtime.close();
});

// See remote.workerd.mts: a reply that held this value would need about
// 2.1 MB, over the 2 MB that a row can hold on Cloudflare.
const largeJson = JSON.stringify(Array.from({ length: 300_000 }, () => "ab"));

test("a writeStep with a large result, sent again after a lost reply, gets the full record", async () => {
  const deploymentId = unique("large");
  const runtime = direct(deploymentId, { times: 2 });
  await admit(runtime, "order");
  const [lease] = await runtime.executions.claimDue({ limit: 1, duration: 30_000 });

  const written = await runtime.heap.writeStep({
    lease,
    stepKey: "large",
    stepAttempt: 0,
    done: true,
    stepResponseJson: largeJson,
  });

  expect(written).toEqual({ stepResponseJson: largeJson, meta: { attempt: 0, done: true } });
  const [{ length }] = await control(deploymentId, {
    op: "sql",
    query: "SELECT max(length(value)) AS length FROM runtime_replies",
  });
  expect(Number(length)).toBeLessThan(1_000);
});

test("a store conflict whose reply is too large to store fails with an ordinary error, and its writes are undone", async () => {
  const deploymentId = unique("conflict");
  const runtime = direct(deploymentId, { times: 2 });
  const stale = await runtime.stores.getStore({ definition: Text, id: "a" });
  await runtime.stores.updateStore({ definition: Text, id: "a", updater: () => ({ text: largeJson }) });
  await control(deploymentId, { op: "sql", query: "CREATE TABLE marker (id TEXT)" });
  runtime.fault = "marker";
  runtime.method = "stores.commitStoreMutation";

  const error = await (runtime.stores as any)
    .commitStoreMutation({
      definition: Text,
      id: "a",
      expected: { ...stale, created: false },
      nextState: { text: "next" },
      changedPaths: [["text"]],
      result: undefined,
    })
    .catch((err: unknown) => err);

  expect(error).toBeInstanceOf(Error);
  expect(InfrastructureError.is(error)).toBe(false);
  expect(error.message).toMatch(/The reply of stores.commitStoreMutation is too large to store/);
  console.log(`[too large] ${error.message}`);
  const markers = await control(deploymentId, { op: "sql", query: "SELECT * FROM marker" });
  const replies = await control(deploymentId, {
    op: "sql",
    query: "SELECT call_id FROM runtime_replies WHERE length(value) > 1000",
  });
  expect({ markers: markers.length, replies: replies.length }).toEqual({ markers: 0, replies: 0 });
});
