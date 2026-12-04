import { afterEach, expect, test, vi } from "vitest";
import type { Logger } from "pino";
import {
  ExecutionDispatcher,
  InfrastructureError,
  WorkflowRunner,
  type Runtime,
} from "@durable/core";
import { createLocalSdk, workflow } from "@durable/sdk";
import { createWorkflowInvoker } from "@durable/test-invoker";
import { createSqliteDb } from "@durable/cloudflare";
import { SqliteRuntime } from "@durable/sqlite-runtime";
import { RemoteRuntime, serveRuntime } from "../packages/cloudflare/src/remote-runtime";
import type { RemoteSocket } from "../packages/cloudflare/src/remote";
import { createFakeStorage } from "./durable-object-storage";
import { createRemoteStore } from "./remote-store-harness";

const logger = { info() {}, error() {}, warn() {}, debug() {} } as unknown as Logger;

const stores: ReturnType<typeof createRemoteStore>[] = [];

function store() {
  const created = createRemoteStore();
  stores.push(created);
  return created;
}

afterEach(() => {
  for (const created of stores.splice(0)) created.dispose();
});

function admit(runtime: Runtime, executionId: string) {
  return runtime.executions.admit({
    executionId,
    workflowId: "workflow",
    params: undefined,
    context: new Map(),
  });
}

const claim = (runtime: Runtime) => runtime.executions.claimDue({ limit: 10, duration: 30_000 });

test("a call whose reply was lost is sent again and gets the stored reply, without running again", async () => {
  const remote = store();
  const runtime = await remote.connect();
  await admit(runtime, "order");

  remote.dropReplies = true;
  const claiming = claim(runtime);
  const leaseToken = () =>
    remote.fake.storage.sql.exec("SELECT lease_token FROM executions").toArray()[0].lease_token;
  await vi.waitFor(() => expect(leaseToken()).toBe(1));
  remote.dropReplies = false;
  remote.drop();

  const leases = await claiming;
  expect(leases).toMatchObject([{ executionId: "order" }]);
  expect(remote.connections).toBe(2);
  // A second claim of the same execution would have found it leased.
  expect(await claim(runtime)).toEqual([]);
  await runtime.close();
});

test("the object deletes a stored reply once the process confirms it, and does not store reads", async () => {
  const remote = store();
  const runtime = await remote.connect();

  await admit(runtime, "first");
  expect(remote.replyCount()).toBe(1);
  // The next call carries the confirmation of the first reply.
  await runtime.executions.get("first");
  expect(remote.replyCount()).toBe(0);
  await runtime.executions.list();
  expect(remote.replyCount()).toBe(0);

  await admit(runtime, "second");
  expect(remote.replyCount()).toBe(1);
  // Closing sends the confirmations that are left.
  await runtime.close();
  await vi.waitFor(() => expect(remote.replyCount()).toBe(0));
});

test("a process hears a wake for an execution that another process makes due", async () => {
  const remote = store();
  const listening = await remote.connect();
  const admitting = await remote.connect();
  const wakes: (string | undefined)[] = [];
  listening.wakes.subscribe((executionId) => wakes.push(executionId));

  await admit(admitting, "order");
  await vi.waitFor(() => expect(wakes).toEqual(["order"]));

  // A write that leaves the same execution due sends no second wake.
  await admit(admitting, "order");
  await claim(admitting);
  await admitting.executions.requestWake({ executionId: "order", wakeAt: 0 });
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(wakes).toEqual(["order"]);

  await listening.close();
  await admitting.close();
});

test("after a reconnect, the process hears one wake without an execution ID", async () => {
  const remote = store();
  const runtime = await remote.connect();
  const wakes: (string | undefined)[] = [];
  const unsubscribe = runtime.wakes.subscribe((executionId) => wakes.push(executionId));

  remote.drop();
  await vi.waitFor(() => expect(wakes).toEqual([undefined]));

  unsubscribe();
  remote.drop();
  await vi.waitFor(() => expect(remote.connections).toBe(3));
  expect(wakes).toEqual([undefined]);
  await runtime.close();
});

test("calls made while the socket is closed are sent when it opens again", async () => {
  const remote = store();
  const runtime = await remote.connect();
  remote.refuseConnections = true;
  remote.drop();

  const admitting = admit(runtime, "order");
  await new Promise((resolve) => setTimeout(resolve, 150));
  remote.refuseConnections = false;

  expect(await admitting).toEqual({ status: "accepted", executionId: "order" });
  await runtime.close();
});

test("a closed socket does not release the leases of its process", async () => {
  const remote = store();
  const holder = await remote.connect();
  const other = await remote.connect();
  await admit(holder, "order");
  expect(await claim(holder)).toHaveLength(1);

  await holder.close();
  remote.restart();

  expect(await claim(other)).toEqual([]);
  await other.close();
});

test("the object refuses a process with another protocol version", async () => {
  const remote = store();
  remote.protocol = "0";

  await expect(remote.connect()).rejects.toThrow(/protocol 1, and the process uses protocol 0/);
});

test("connecting rejects when the first connection fails", async () => {
  const remote = store();
  remote.refuseConnections = true;

  await expect(remote.connect()).rejects.toThrow(/Could not connect to the runtime object/);
});

test("a refusal on a reconnect rejects the calls without a reply with an InfrastructureError", async () => {
  const remote = store();
  const runtime = await remote.connect();
  remote.protocol = "0";
  remote.drop();

  const error = await admit(runtime, "order").catch((err) => err);

  expect(InfrastructureError.is(error)).toBe(true);
  expect(error.cause.message).toMatch(/the process uses protocol 0/);
});

test("after 10 failed reconnects in a row, the calls without a reply reject with an InfrastructureError", async () => {
  const remote = store();
  const runtime = await remote.connect();
  vi.useFakeTimers();
  try {
    remote.refuseConnections = true;
    remote.drop();
    let settled = false;
    const admitting = admit(runtime, "order")
      .catch((err) => err)
      .finally(() => {
        settled = true;
      });

    await vi.advanceTimersByTimeAsync(30_000);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(30_000);
    const error = await admitting;
    expect(InfrastructureError.is(error)).toBe(true);
    expect(error.cause.message).toMatch(/10 attempts to connect again failed/);

    const later = await admit(runtime, "other").catch((err) => err);
    expect(InfrastructureError.is(later)).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});

test("a repeated call that writes gets the stored error reply", async () => {
  const remote = store();
  const call = JSON.stringify({ type: "call", id: "call", client: "heap", method: "missing", args: "[]" });

  const first = JSON.parse((await remote.host.receive(call))!);

  expect(first.reply).toEqual({ ok: false, error: expect.any(String), infrastructure: false });
  expect(remote.replyCount()).toBe(1);
  expect(JSON.parse((await remote.host.receive(call))!)).toEqual(first);
});

test("a call whose reply cannot be stored rejects, and its writes are undone", async () => {
  const remote = store();
  const runtime = await remote.connect();
  remote.host.hooks.beforeReplyWrite = (call) => {
    remote.fake.storage.sql.exec(
      "INSERT INTO runtime_replies (call_id, ok, value, infrastructure, stored_at) VALUES (?, 1, '', 0, 0)",
      call.id
    );
  };

  const error = await admit(runtime, "order").catch((err) => err);
  expect(InfrastructureError.is(error)).toBe(true);
  remote.host.hooks = {};
  expect(await runtime.executions.get("order")).toBeUndefined();
  await runtime.close();
});

test("readStepRecords reads every step record of an execution in one call", async () => {
  const remote = store();
  const runtime = await remote.connect();
  await admit(runtime, "order");
  const [lease] = await claim(runtime);
  for (const stepKey of ["a", "b"]) {
    await runtime.heap.writeStep({
      lease,
      stepKey,
      stepAttempt: 1,
      done: true,
      stepResponseJson: JSON.stringify(stepKey),
    });
  }

  const records = await runtime.readStepRecords("order");
  expect([...records.keys()].sort()).toEqual(["a", "b"]);
  expect(records.get("a")).toMatchObject({ stepResponseJson: '"a"', meta: { attempt: 1 } });
  await runtime.close();
});

test("closing the runtime rejects calls that have no reply", async () => {
  const remote = store();
  const runtime = await remote.connect();
  remote.dropReplies = true;

  const admitting = admit(runtime, "order");
  await runtime.close();

  const error = await admitting.catch((err) => err);
  expect(InfrastructureError.is(error)).toBe(true);
});

test("a workflow runs to the end through the dispatcher, which claims on pushed wakes", async () => {
  const remote = store();
  const runtime = await remote.connect();
  const log: string[] = [];
  const router = {
    steps: workflow(async function* (step) {
      const a = yield* step.run("a", () => {
        log.push("a");
        return 1;
      });
      yield* step.delay("pause", 20);
      const b = yield* step.run("b", () => {
        log.push("b");
        return 2;
      });
      return a + b;
    }),
  };
  const invoker = createWorkflowInvoker({
    logger,
    runner: new WorkflowRunner(runtime, { router, logger }),
  });
  // With a poll this slow, only the wakes and the delay's timer can claim in time.
  const dispatcher = new ExecutionDispatcher(runtime, {
    invoker,
    logger,
    keepAlive: false,
    pollInterval: 60_000,
  });
  dispatcher.start();
  const sdk = createLocalSdk<typeof router>(runtime, { invoker, pollInterval: 60_000 });

  const { executionId } = await sdk.trigger({ workflowId: "steps", params: undefined });
  expect(await sdk.wait(executionId, { timeout: 3_000 })).toMatchObject({
    status: "completed",
    result: 3,
  });
  expect(log).toEqual(["a", "b"]);

  await dispatcher.stop();
  await runtime.close();
});

test("a call that the object fails to handle gets an InfrastructureError reply", async () => {
  const remote = store();
  const runtime = await remote.connect();
  remote.fake.storage.sql.exec("DROP TABLE runtime_replies");

  const error = await admit(runtime, "order").catch((err) => err);

  expect(InfrastructureError.is(error)).toBe(true);
  await runtime.close();
});

test("a failed wake does not change the reply of a call that committed", async () => {
  const remote = store();
  const runtime = await remote.connect();
  vi.spyOn(remote.host.runtime.executions, "claimableIds").mockImplementation(() => {
    throw new Error("The read failed");
  });

  expect(await admit(runtime, "order")).toEqual({ status: "accepted", executionId: "order" });
  expect(await runtime.executions.get("order")).toMatchObject({ executionId: "order" });
  await runtime.close();
});

test("the object ignores a message that is not an object", async () => {
  const remote = store();

  for (const text of ["null", "1", '"call"', "[]"]) {
    expect(await remote.host.receive(text)).toBeUndefined();
  }
});

test("a new execution is announced after 100 executions that nobody claims", async () => {
  let now = 1_000;
  const remote = createRemoteStore({ clock: () => now });
  stores.push(remote);
  const listening = await remote.connect();
  const admitting = await remote.connect();
  const wakes: (string | undefined)[] = [];
  listening.wakes.subscribe((executionId) => wakes.push(executionId));
  await Promise.all(Array.from({ length: 100 }, (_, i) => admit(admitting, `abandoned-${i}`)));
  await vi.waitFor(() => expect(wakes).toHaveLength(100));

  now = 2_000;
  await admit(admitting, "new");

  await vi.waitFor(() => expect(wakes.at(-1)).toBe("new"));
  await listening.close();
  await admitting.close();
});

test("connecting rejects when the object does not send its first message within one heartbeat", async () => {
  const remote = store();
  const silent: RemoteSocket = { send() {}, close() {}, addEventListener() {} };

  await expect(remote.connect({ connect: () => silent, heartbeat: 20 })).rejects.toThrow(
    /Could not connect to the runtime object/
  );
});

test("a delivery runtime rejects a method that it may not call, and defines only the methods it may call", async () => {
  const fake = createFakeStorage();
  const runtime = new RemoteRuntime(serveRuntime(new SqliteRuntime(createSqliteDb(fake.storage))));

  await expect(runtime.executions.claimDue({ limit: 1, duration: 1_000 })).rejects.toThrow(
    'Cannot call "executions.claimDue" on this runtime'
  );
  await expect(runtime.executions.renew({} as never)).rejects.toThrow(
    'Cannot call "executions.renew" on this runtime'
  );
  for (const method of ["admit", "get", "list", "acknowledge", "claimDue"]) {
    expect(Object.hasOwn(runtime.executions, method)).toBe(false);
  }
  expect((runtime.heap as { then?: unknown }).then).toBeUndefined();
  expect("writeStep" in runtime.heap).toBe(true);
  expect("readSteps" in runtime.heap).toBe(false);
  expect(await runtime.heap.readStep({ executionId: "order", stepKey: "a" })).toBeNull();
  fake.close();
});
