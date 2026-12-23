import { afterEach, expect, test, vi } from "vitest";
import type { Logger } from "pino";
import {
  ExecutionDispatcher,
  InfrastructureError,
  WorkflowRunner,
  defineStore,
  type Runtime,
  type StandardSchemaV1,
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

async function withFakeTimers(fn: () => Promise<void>) {
  vi.useFakeTimers();
  try {
    await fn();
  } finally {
    vi.useRealTimers();
    vi.restoreAllMocks();
  }
}

test("after 90 seconds without a connection, the client stops, and closed resolves with the error of the calls", async () => {
  const remote = store();
  const runtime = await remote.connect();
  await withFakeTimers(async () => {
    remote.refuseConnections = true;
    remote.drop();
    let settled = false;
    const admitting = admit(runtime, "order")
      .catch((err) => err)
      .finally(() => {
        settled = true;
      });

    await vi.advanceTimersByTimeAsync(89_000);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    const error = await admitting;
    expect(InfrastructureError.is(error)).toBe(true);
    expect(error.cause.message).toMatch(/could not connect again within 90 seconds/);
    expect(error.cause.cause.message).toBe("The network is down");
    expect(await runtime.closed).toBe(error);

    const attempts = remote.attempts.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(remote.attempts).toHaveLength(attempts);
    const later = await admit(runtime, "other").catch((err) => err);
    expect(InfrastructureError.is(later)).toBe(true);
  });
});

test("reconnectTimeout sets how long the client tries, and each connection starts the time again", async () => {
  const remote = store();
  const runtime = await remote.connect({ reconnectTimeout: 10_000 });
  await withFakeTimers(async () => {
    let closed: Error | undefined | "open" = "open";
    void runtime.closed.then((error) => {
      closed = error;
    });
    // The attempts are at 0.075, 0.225, 0.525, 1.125, 2.325 and 4.725 seconds.
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    remote.refuseConnections = true;
    remote.drop();
    await vi.advanceTimersByTimeAsync(4_000);
    remote.refuseConnections = false;
    await vi.advanceTimersByTimeAsync(3_000);
    expect(remote.connections).toBe(2);

    remote.refuseConnections = true;
    remote.drop();
    await vi.advanceTimersByTimeAsync(9_900);
    expect(closed).toBe("open");
    await vi.advanceTimersByTimeAsync(100);
    expect(InfrastructureError.is(closed)).toBe(true);
    expect((closed as unknown as Error).message).toMatch(/within 10 seconds/);
  });
});

test("the client waits 100 ms before it connects again, doubles the wait up to 10 seconds, and takes a random part of each wait", async () => {
  const remote = store();
  const runtime = await remote.connect();
  await withFakeTimers(async () => {
    // The wait is between half and all of the doubled delay. 0.5 gives 75%.
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    remote.refuseConnections = true;
    const start = Date.now();
    remote.drop();
    await vi.advanceTimersByTimeAsync(40_000);

    const times = [start, ...remote.attempts.slice(1)];
    const waits = times.slice(1).map((time, i) => time - times[i]);
    expect(waits).toEqual([75, 150, 300, 600, 1_200, 2_400, 4_800, 7_500, 7_500, 7_500, 7_500]);
    await runtime.close();
  });
});

test("closed resolves with undefined after close", async () => {
  const remote = store();
  const runtime = await remote.connect();

  runtime.close();

  expect(await runtime.closed).toBeUndefined();
});

test("closed resolves with an InfrastructureError when the object refuses a reconnect", async () => {
  const remote = store();
  const runtime = await remote.connect();
  remote.protocol = "0";
  remote.drop();

  const error = await runtime.closed;

  expect(InfrastructureError.is(error)).toBe(true);
  expect((error as Error).message).toMatch(/the process uses protocol 0/);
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

// 300,000 strings of 2 characters: 1.5 MB of JSON, in which 2 of every 5
// characters are quotes. Its value encoding escapes each quote, so a reply
// that held it would need about 2.1 MB, over the limit of a row.
const largeJson = JSON.stringify(Array.from({ length: 300_000 }, () => "ab"));

const Large = defineStore("large", passThrough<{ text: string }>(), {
  initial: () => ({ text: largeJson }),
});

function passThrough<T>(): StandardSchemaV1<unknown, T> {
  return { "~standard": { version: 1, vendor: "test", validate: (value) => ({ value: value as T }) } };
}

function replyRows(remote: ReturnType<typeof createRemoteStore>) {
  return remote.fake.storage.sql
    .exec("SELECT value, rebuilt FROM runtime_replies")
    .toArray() as { value: string; rebuilt: number }[];
}

test("a writeStep with a large result stores its reply without the result, and a repeated call gets the full record", async () => {
  const remote = store();
  const runtime = await remote.connect();
  await admit(runtime, "order");
  const [lease] = await claim(runtime);

  remote.dropReplies = true;
  const writing = runtime.heap.writeStep({
    lease,
    stepKey: "large",
    stepAttempt: 1,
    done: true,
    stepResponseJson: largeJson,
  });
  await vi.waitFor(() => expect(replyRows(remote).some((row) => row.rebuilt === 1)).toBe(true));
  expect(replyRows(remote).map((row) => row.value)).toContain("");
  remote.dropReplies = false;
  remote.drop();

  expect(await writing).toEqual({ stepResponseJson: largeJson, meta: { attempt: 1, done: true } });
  expect(remote.connections).toBe(2);
  await runtime.close();
});

test("an insertStore with a large initial state stores its reply without the state", async () => {
  const remote = store();
  const runtime = await remote.connect();

  const snapshot = await runtime.stores.getStore({ definition: Large, id: "a" });

  expect(snapshot.state.text).toBe(largeJson);
  expect(replyRows(remote)).toEqual([{ value: "", rebuilt: 1 }]);
  await runtime.close();
});

test("a writeStep that finds a different record stores the record in its reply", async () => {
  const remote = store();
  const runtime = await remote.connect();
  await admit(runtime, "order");
  const [lease] = await claim(runtime);
  const write = (stepResponseJson: string) =>
    runtime.heap.writeStep({ lease, stepKey: "a", stepAttempt: 1, done: true, stepResponseJson });
  await write('"first"');
  await runtime.executions.get("order");

  expect(await write('"second"')).toMatchObject({ stepResponseJson: '"first"' });
  expect(replyRows(remote)).toEqual([{ value: expect.stringContaining("first"), rebuilt: 0 }]);
  await runtime.close();
});

test("a store conflict whose reply is too large to store fails with an ordinary error, and its writes are undone", async () => {
  const remote = store();
  const runtime = await remote.connect();
  const Small = defineStore("small", passThrough<{ text: string }>(), {
    initial: () => ({ text: "" }),
  });
  const stale = await runtime.stores.getStore({ definition: Small, id: "a" });
  await runtime.stores.updateStore({
    definition: Small,
    id: "a",
    updater: () => ({ text: largeJson }),
  });
  remote.fake.storage.sql.exec("CREATE TABLE marker (id TEXT)");
  remote.host.hooks.beforeReplyWrite = () => {
    remote.fake.storage.sql.exec("INSERT INTO marker (id) VALUES ('written')");
  };

  const error = await (runtime.stores as any)
    .commitStoreMutation({
      definition: Small,
      id: "a",
      expected: { ...stale, created: false },
      nextState: { text: "next" },
      changedPaths: [["text"]],
      result: undefined,
    })
    .catch((err: unknown) => err);

  expect(error).toBeInstanceOf(Error);
  expect(InfrastructureError.is(error)).toBe(false);
  expect(error.message).toMatch(
    /The reply of stores.commitStoreMutation is too large to store in the runtime object/
  );
  expect(remote.fake.storage.sql.exec("SELECT * FROM marker").toArray()).toEqual([]);
  expect(replyRows(remote).filter((row) => row.value.length > 1_000)).toEqual([]);
  remote.host.hooks = {};
  expect((await runtime.stores.getStore({ definition: Small, id: "a" })).state.text).toBe(largeJson);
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
