import { describe, expect, test } from "vitest";
import { defineStore, type ExecutionLease, type StandardSchemaV1, type StoreSnapshot } from "@durable/core";
import {
  RUNTIME_METHODS,
  RemoteRuntime,
  SERVED_METHODS,
  type RuntimeCall,
} from "../../../packages/cloudflare/src/remote-runtime";
import type { RuntimeHostHooks } from "../../../packages/cloudflare/src/runtime-object";
import { isRead, type CallMessage } from "../../../packages/cloudflare/src/runtime-protocol";
import { inObject } from "./helpers.mts";

// For each runtime method that writes, these tests make the call fail after
// its writes, in two ways, and check that the call's writes are gone:
//
// - The write of the reply row throws, because a row with the call's ID
//   already exists. Without a transaction around the call and its reply,
//   Cloudflare would commit the call's writes without the reply.
// - The commit fails, because the transaction leaves a row that breaks a
//   deferred foreign key. workerd then resets the object.
//
// `storage.transaction` around the call rolls the writes back even if the
// method waits for I/O. So these tests check the rollback. They do not check
// that a method does no I/O.

type State = { count: number };
const schema: StandardSchemaV1<unknown, State> = {
  "~standard": { version: 1, vendor: "rollback", validate: (value) => ({ value: value as State }) },
};
const Counter = defineStore("rollback-counter", schema, { initial: () => ({ count: 0 }) });

type Context = { lease?: ExecutionLease; snapshot?: StoreSnapshot<unknown> };

const admit = (runtime: RemoteRuntime, executionId: string) =>
  runtime.executions.admit({ executionId, workflowId: "workflow", params: {}, context: new Map() });

async function claim(runtime: RemoteRuntime) {
  const [lease] = await runtime.executions.claimDue({ limit: 1, duration: 60_000 });
  return lease;
}

async function claimed(runtime: RemoteRuntime): Promise<Context> {
  await admit(runtime, "order");
  return { lease: await claim(runtime) };
}

const cases: {
  method: string;
  setup?(runtime: RemoteRuntime): Promise<Context>;
  act(runtime: RemoteRuntime, context: Context): Promise<unknown>;
}[] = [
  { method: "executions.admit", act: (runtime) => admit(runtime, "order") },
  {
    method: "executions.start",
    setup: claimed,
    act: (runtime) =>
      runtime.executions.start({
        requestId: { executionId: "order", stepKey: "child" },
        workflowId: "child-workflow",
        params: { n: 1 },
      }),
  },
  {
    method: "executions.cancel",
    setup: claimed,
    act: (runtime) => runtime.executions.cancel({ executionId: "order" }),
  },
  {
    method: "executions.clearDivergence",
    async setup(runtime) {
      const { lease } = await claimed(runtime);
      await runtime.executions.acknowledge({
        lease: lease!,
        outcome: {
          status: "diverged",
          code: "NONDETERMINISTIC_REPLAY",
          message: "Replay diverged",
        },
      });
      return {};
    },
    act: (runtime) => runtime.executions.clearDivergence("order"),
  },
  {
    method: "executions.prune",
    async setup(runtime) {
      const { lease } = await claimed(runtime);
      await runtime.executions.acknowledge({
        lease: lease!,
        outcome: { status: "completed", result: 1 },
      });
      return {};
    },
    act: (runtime) =>
      runtime.executions.prune({ retain: { default: { completed: 0 } }, limit: 1 }),
  },
  {
    method: "executions.finishPrune",
    async setup(runtime) {
      const { lease } = await claimed(runtime);
      await runtime.executions.acknowledge({
        lease: lease!,
        outcome: { status: "completed", result: 1 },
      });
      await runtime.executions.prune({ retain: { default: { completed: 0 } }, limit: 1 });
      return {};
    },
    act: (runtime) => runtime.executions.finishPrune("order"),
  },
  {
    method: "executions.requestWake",
    async setup(runtime) {
      const { lease } = await claimed(runtime);
      await runtime.executions.acknowledge({ lease: lease!, outcome: { status: "suspended" } });
      return {};
    },
    act: (runtime) => runtime.executions.requestWake({ executionId: "order", wakeAt: 0 }),
  },
  {
    method: "executions.claimDue",
    setup: async (runtime) => (await admit(runtime, "order"), {}),
    act: (runtime) => claim(runtime),
  },
  {
    method: "executions.renew",
    setup: claimed,
    act: (runtime, { lease }) => runtime.executions.renew({ lease: lease!, duration: 120_000 }),
  },
  {
    method: "executions.release",
    setup: claimed,
    act: (runtime, { lease }) => runtime.executions.release({ lease: lease! }),
  },
  {
    method: "executions.acknowledge",
    setup: claimed,
    act: (runtime, { lease }) =>
      runtime.executions.acknowledge({ lease: lease!, outcome: { status: "completed", result: 1 } }),
  },
  {
    method: "effects.begin",
    act: (runtime) =>
      runtime.effects.begin({
        effectId: "charge",
        operation: "charge-card",
        input: { amount: 1 },
        executionId: "order",
        stepKey: "charge",
      }),
  },
  {
    method: "effects.settle",
    async setup(runtime) {
      await runtime.effects.begin({
        effectId: "charge",
        operation: "charge-card",
        input: { amount: 1 },
        executionId: "order",
        stepKey: "charge",
      });
      return {};
    },
    act: (runtime) =>
      runtime.effects.settle({
        effectId: "charge",
        operation: "charge-card",
        status: "settled",
        result: { id: 1 },
      }),
  },
  {
    method: "effects.watch",
    async setup(runtime) {
      await admit(runtime, "order");
      await runtime.effects.begin({
        effectId: "charge",
        operation: "charge-card",
        input: { amount: 1 },
        executionId: "other",
        stepKey: "charge",
      });
      return {};
    },
    act: (runtime) =>
      runtime.effects.watch({ effectId: "charge", executionId: "order", stepKey: "wait" }),
  },
  {
    method: "effects.deleteWaitersForExecution",
    async setup(runtime) {
      await admit(runtime, "order");
      await runtime.effects.begin({
        effectId: "charge",
        operation: "charge-card",
        input: { amount: 1 },
        executionId: "other",
        stepKey: "charge",
      });
      await runtime.effects.watch({ effectId: "charge", executionId: "order", stepKey: "wait" });
      return {};
    },
    act: (runtime) => runtime.effects.deleteWaitersForExecution("order"),
  },
  {
    method: "heap.writeStep",
    setup: claimed,
    act: (runtime, { lease }) =>
      runtime.heap.writeStep({
        lease: lease!,
        stepKey: "step",
        stepAttempt: 1,
        done: true,
        stepResponseJson: "1",
      }),
  },
  {
    method: "heap.recordCancellation",
    async setup(runtime) {
      await admit(runtime, "order");
      await runtime.executions.cancel({ executionId: "order" });
      return { lease: await claim(runtime) };
    },
    act: (runtime, { lease }) =>
      runtime.heap.recordCancellation({
        lease: lease!,
        steps: [{ stepKey: "step", stepAttempt: 1, stepResponseJson: "{}" }],
      }),
  },
  {
    method: "heap.deleteSteps",
    async setup(runtime) {
      const { lease } = await claimed(runtime);
      await runtime.heap.writeStep({
        lease: lease!,
        stepKey: "step",
        stepAttempt: 1,
        done: true,
        stepResponseJson: "1",
      });
      return {};
    },
    act: (runtime) => runtime.heap.deleteSteps({ executionId: "order" }),
  },
  {
    method: "joins.join",
    async setup(runtime) {
      await admit(runtime, "target");
      await admit(runtime, "order");
      return {};
    },
    act: (runtime) =>
      runtime.joins.join({ targetExecutionId: "target", executionId: "order", stepKey: "join" }),
  },
  {
    method: "joins.deleteWaitersForExecution",
    async setup(runtime) {
      await admit(runtime, "target");
      await admit(runtime, "order");
      await runtime.joins.join({
        targetExecutionId: "target",
        executionId: "order",
        stepKey: "join",
      });
      return {};
    },
    act: (runtime) => runtime.joins.deleteWaitersForExecution("order"),
  },
  {
    method: "stores.insertStore",
    act: (runtime) => runtime.stores.getStore({ definition: Counter, id: "a" }),
  },
  {
    method: "stores.commitStoreMutation",
    setup: async (runtime) => (await runtime.stores.getStore({ definition: Counter, id: "a" }), {}),
    act: (runtime) =>
      runtime.stores.updateStore({
        definition: Counter,
        id: "a",
        updater: (draft) => {
          draft.count++;
        },
      }),
  },
  {
    method: "stores.commitStoreDeletion",
    setup: async (runtime) => ({
      snapshot: await runtime.stores.getStore({ definition: Counter, id: "a" }),
    }),
    act: (runtime, { snapshot }) =>
      runtime.stores.deleteStoreFrom({ definition: Counter, id: "a", snapshot: snapshot! }),
  },
  {
    method: "stores.registerWaiter",
    async setup(runtime) {
      await admit(runtime, "order");
      return { snapshot: await runtime.stores.getStore({ definition: Counter, id: "a" }) };
    },
    act: (runtime, { snapshot }) =>
      runtime.stores.registerWaiter({
        workflowId: "workflow",
        executionId: "order",
        stepKey: "wait",
        storeName: Counter.name,
        storeId: "a",
        instanceId: snapshot!.instanceId,
        sinceVersion: snapshot!.version,
        readPaths: [["count"]],
      }),
  },
  {
    method: "stores.deleteStore",
    setup: async (runtime) => (await runtime.stores.getStore({ definition: Counter, id: "a" }), {}),
    act: (runtime) => runtime.stores.deleteStore({ definition: Counter, id: "a" }),
  },
  {
    method: "stores.deleteExecutionData",
    async setup(runtime) {
      await admit(runtime, "order");
      const snapshot = await runtime.stores.getStore({ definition: Counter, id: "order" });
      await runtime.stores.registerWaiter({
        workflowId: "workflow",
        executionId: "order",
        stepKey: "wait",
        storeName: Counter.name,
        storeId: "order",
        instanceId: snapshot.instanceId,
        sinceVersion: snapshot.version,
        readPaths: [["count"]],
      });
      return {};
    },
    act: (runtime) =>
      runtime.stores.deleteExecutionData({ executionId: "order", deleteExecutionStore: true }),
  },
];

const IGNORED_TABLES = ["runtime_replies", "commit_breaker", "commit_parent"];

// Every row of every table of the runtime, without the reply rows.
function snapshot(deploymentId: string) {
  return inObject(deploymentId, (_host, storage) => {
    const tables = storage.sql
      .exec(
        `SELECT name FROM sqlite_master WHERE type = 'table'
         AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'
         ORDER BY name`
      )
      .toArray()
      .map((row: { name: string }) => row.name)
      .filter((name: string) => !IGNORED_TABLES.includes(name));
    return Object.fromEntries(
      tables.map((name: string) => [name, storage.sql.exec(`SELECT * FROM "${name}"`).toArray()])
    );
  });
}

function replyRows(deploymentId: string, callId: string) {
  return inObject(deploymentId, (_host, storage) =>
    storage.sql.exec("SELECT call_id FROM runtime_replies WHERE call_id = ?", callId).toArray()
  );
}

// A runtime that sends each call to the object's host in its own entry into
// the object, so that a call that breaks the object rejects alone.
function remote(deploymentId: string) {
  let sequence = 0;
  const call: RuntimeCall = async (client, method, args) => {
    const message: CallMessage = { type: "call", id: `call-${++sequence}`, client, method, args };
    const text = await inObject(deploymentId, (host) => host.receive(JSON.stringify(message)));
    return JSON.parse(text!).reply;
  };
  return new RemoteRuntime(call, { methods: RUNTIME_METHODS });
}

const faults: Record<string, { hook: keyof RuntimeHostHooks; fail(storage: any, call: CallMessage): void }> = {
  "the reply row write throws": {
    hook: "beforeReplyWrite",
    fail(storage, call) {
      storage.sql.exec(
        "INSERT INTO runtime_replies (call_id, ok, value, infrastructure, stored_at) VALUES (?, 1, '', 0, 0)",
        call.id
      );
    },
  },
  "the commit fails": {
    hook: "afterReplyWrite",
    fail(storage) {
      storage.sql.exec("INSERT INTO commit_breaker (parent) VALUES ('missing')");
    },
  },
};

test("the cases cover every served method that writes", () => {
  const writes = Object.entries(SERVED_METHODS).flatMap(([client, methods]) =>
    methods.filter((method) => !isRead(client, method)).map((method) => `${client}.${method}`)
  );
  expect(cases.map((c) => c.method).sort()).toEqual(writes.sort());
});

describe.each(Object.keys(faults))("when %s", (fault) => {
  test.each(cases)("$method leaves none of its writes", async ({ method, setup, act }) => {
    const deploymentId = crypto.randomUUID();
    const runtime = remote(deploymentId);
    await inObject(deploymentId, (_host, storage) => {
      storage.sql.exec("CREATE TABLE commit_parent (id TEXT PRIMARY KEY)");
      storage.sql.exec(
        `CREATE TABLE commit_breaker (
          parent TEXT REFERENCES commit_parent (id) DEFERRABLE INITIALLY DEFERRED
        )`
      );
    });
    const context = (await setup?.(runtime)) ?? {};
    const before = await snapshot(deploymentId);

    const failed: string[] = [];
    await inObject(deploymentId, (host, storage) => {
      const { hook, fail } = faults[fault];
      host.hooks = {
        [hook](call: CallMessage) {
          if (`${call.client}.${call.method}` !== method) return;
          failed.push(call.id);
          fail(storage, call);
        },
      };
    });
    await expect(act(runtime, context)).rejects.toThrow();
    expect(failed).toHaveLength(1);
    expect(await snapshot(deploymentId)).toEqual(before);
    expect(await replyRows(deploymentId, failed[0])).toEqual([]);

    // The same call without the fault writes, so the check above is not empty.
    await inObject(deploymentId, (host) => {
      host.hooks = {};
    });
    await act(runtime, context);
    expect(await snapshot(deploymentId)).not.toEqual(before);
  });
});
