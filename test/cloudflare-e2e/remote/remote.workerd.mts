import { expect, test, vi } from "vitest";
import { InfrastructureError, defineStore, type StandardSchemaV1 } from "@durable/core";
import { RUNTIME_PROTOCOL } from "@durable/cloudflare";
import {
  RUNTIME_METHODS,
  RemoteRuntime,
  type RuntimeCall,
} from "../../../packages/cloudflare/src/remote-runtime";
import type { CallMessage } from "../../../packages/cloudflare/src/runtime-protocol";
import { TOKEN, connect, fetchWorker, inObject, urlOf } from "./helpers.mts";

const upgrade = { Upgrade: "websocket" };

const schema: StandardSchemaV1<unknown, { text: string }> = {
  "~standard": { version: 1, vendor: "test", validate: (value) => ({ value: value as { text: string } }) },
};
const Text = defineStore("text", schema, { initial: () => ({ text: "" }) });

test("the Worker refuses a request without the token before it reaches an object", async () => {
  const url = `${urlOf("app")}?protocol=${RUNTIME_PROTOCOL}`;
  expect((await fetchWorker(url, { headers: upgrade })).status).toBe(401);
  expect(
    (await fetchWorker(url, { headers: { ...upgrade, Authorization: "Bearer wrong" } })).status
  ).toBe(401);
  expect((await fetchWorker(url, { headers: { Authorization: `Bearer ${TOKEN}` } })).status).toBe(
    426
  );
  expect(
    (
      await fetchWorker("https://runtime.test/", {
        headers: { ...upgrade, Authorization: `Bearer ${TOKEN}` },
      })
    ).status
  ).toBe(404);
});

test("the Worker refuses a path with a slash after the leading one", async () => {
  const headers = { ...upgrade, Authorization: `Bearer ${TOKEN}` };
  for (const path of ["app:production/", "app/production", "/app"]) {
    const response = await fetchWorker(`https://runtime.test/${path}`, { headers });
    expect(response.status).toBe(400);
  }
});

test("the object refuses a process with another protocol version, and closes the socket", async () => {
  const response = await fetchWorker(`${urlOf("app")}?protocol=0`, {
    headers: { ...upgrade, Authorization: `Bearer ${TOKEN}` },
  });
  const socket = (response as Response & { webSocket: WebSocket & { accept(): void } }).webSocket;
  const messages: unknown[] = [];
  const closed = new Promise<number>((resolve) =>
    socket.addEventListener("close", (event) => resolve(event.code))
  );
  socket.addEventListener("message", (event) => messages.push(JSON.parse(event.data as string)));
  socket.accept();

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
  const first = await connect("app:production");
  const second = await connect("app:staging");
  await first.executions.admit({
    executionId: "order",
    workflowId: "workflow",
    params: {},
    context: new Map(),
  });

  expect(await first.executions.get("order")).toMatchObject({ status: "admitted" });
  expect(await second.executions.get("order")).toBeUndefined();
  await first.close();
  await second.close();
});

test("a process hears a wake over its socket when another process admits an execution", async () => {
  const deploymentId = crypto.randomUUID();
  const listening = await connect(deploymentId);
  const admitting = await connect(deploymentId);
  const wakes: (string | undefined)[] = [];
  listening.wakes.subscribe((executionId) => wakes.push(executionId));

  await admitting.executions.admit({
    executionId: "order",
    workflowId: "workflow",
    params: {},
    context: new Map(),
  });

  await vi.waitFor(() => expect(wakes).toEqual(["order"]));
  await listening.close();
  await admitting.close();
});

test("a call that writes stores its reply until the process confirms it", async () => {
  const deploymentId = crypto.randomUUID();
  const runtime = await connect(deploymentId);
  const replies = () =>
    inObject(deploymentId, (_host, storage) =>
      storage.sql.exec("SELECT COUNT(*) AS count FROM runtime_replies").toArray()[0].count
    );

  await runtime.executions.admit({
    executionId: "order",
    workflowId: "workflow",
    params: {},
    context: new Map(),
  });
  expect(await replies()).toBe(1);
  await runtime.executions.get("order");
  expect(await replies()).toBe(0);
  await runtime.close();
});

test("the clock of the process follows the object's clock", async () => {
  const deploymentId = crypto.randomUUID();
  await inObject(deploymentId, (host) => {
    host.clock = () => Date.now() + 3_600_000;
  });
  const runtime = await connect(deploymentId);

  expect(runtime.clock() - Date.now()).toBeGreaterThan(3_500_000);
  await runtime.close();
});

// 300,000 strings of 2 characters: 1.5 MB of JSON, in which 2 of every 5
// characters are quotes. Its value encoding escapes each quote, so a reply
// that held it would need about 2.1 MB, over the 2 MB that a row can hold on
// Cloudflare. Local workerd does not enforce that limit, so the object
// checks the size itself.
const largeJson = JSON.stringify(Array.from({ length: 300_000 }, () => "ab"));

// A runtime that sends each call to the object's host twice with the same
// ID, as a process does after it lost the reply, and returns the second
// reply.
function resending(deploymentId: string) {
  let sequence = 0;
  const call: RuntimeCall = async (client, method, args) => {
    const message: CallMessage = { type: "call", id: `call-${++sequence}`, client, method, args };
    const send = () => inObject(deploymentId, (host) => host.receive(JSON.stringify(message)));
    const first = JSON.parse((await send())!).reply;
    const second = JSON.parse((await send())!).reply;
    expect(second).toEqual(first);
    return second;
  };
  return new RemoteRuntime(call, { methods: RUNTIME_METHODS });
}

test("a writeStep with a large result, sent again after a lost reply, gets the full record", async () => {
  const deploymentId = crypto.randomUUID();
  const runtime = resending(deploymentId);
  await runtime.executions.admit({
    executionId: "order",
    workflowId: "workflow",
    params: {},
    context: new Map(),
  });
  const [lease] = await runtime.executions.claimDue({ limit: 1, duration: 30_000 });

  const written = await runtime.heap.writeStep({
    lease,
    stepKey: "large",
    stepAttempt: 0,
    done: true,
    stepResponseJson: largeJson,
  });

  expect(written).toEqual({ stepResponseJson: largeJson, meta: { attempt: 0, done: true } });
  const length = await inObject(deploymentId, (_host, storage) =>
    Number(storage.sql.exec("SELECT max(length(value)) AS length FROM runtime_replies").one().length)
  );
  expect(length).toBeLessThan(1_000);
});

test("a store conflict whose reply is too large to store fails with an ordinary error, and its writes are undone", async () => {
  const deploymentId = crypto.randomUUID();
  const runtime = resending(deploymentId);
  const stale = await runtime.stores.getStore({ definition: Text, id: "a" });
  await runtime.stores.updateStore({ definition: Text, id: "a", updater: () => ({ text: largeJson }) });
  await inObject(deploymentId, (host, storage) => {
    storage.sql.exec("CREATE TABLE marker (id TEXT)");
    host.hooks = {
      beforeReplyWrite: () => storage.sql.exec("INSERT INTO marker (id) VALUES ('written')"),
    };
  });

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
  const rows = await inObject(deploymentId, (host, storage) => {
    host.hooks = {};
    return {
      markers: storage.sql.exec("SELECT * FROM marker").toArray().length,
      replies: storage.sql.exec("SELECT * FROM runtime_replies WHERE length(value) > 1000").toArray().length,
    };
  });
  expect(rows).toEqual({ markers: 0, replies: 0 });
});
