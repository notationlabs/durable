import { expect, test, vi } from "vitest";
import { RUNTIME_PROTOCOL } from "@durable/cloudflare";
import { TOKEN, connect, fetchWorker, inObject, urlOf } from "./helpers.mts";

const upgrade = { Upgrade: "websocket" };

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
