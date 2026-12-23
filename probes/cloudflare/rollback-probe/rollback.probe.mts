import { describe, expect, test } from "vitest";
import { defineStore, type ExecutionLease, type StandardSchemaV1, type StoreSnapshot } from "../../../packages/core/src/index";
import { SERVED_METHODS } from "../../../packages/cloudflare/src/remote-runtime";
import { isRead } from "../../../packages/cloudflare/src/runtime-protocol";
import { control, direct } from "./helpers.mts";

// test/cloudflare-e2e/remote/rollback.workerd.mts against the deployed
// object. The cases are copied from that file. Each call goes to the
// object's host through the probe's control endpoint, and the endpoint sets
// the fault's hook for that one call.

type Runtime = ReturnType<typeof direct>;

type State = { count: number };
const schema: StandardSchemaV1<unknown, State> = {
  "~standard": { version: 1, vendor: "rollback", validate: (value) => ({ value: value as State }) },
};
const Counter = defineStore("rollback-counter", schema, { initial: () => ({ count: 0 }) });

type Context = { lease?: ExecutionLease; snapshot?: StoreSnapshot<unknown> };

const admit = (runtime: Runtime, executionId: string) =>
  runtime.executions.admit({ executionId, workflowId: "workflow", params: {}, context: new Map() });

async function claim(runtime: Runtime) {
  const [lease] = await runtime.executions.claimDue({ limit: 1, duration: 60_000 });
  return lease;
}

async function claimed(runtime: Runtime): Promise<Context> {
  await admit(runtime, "order");
  return { lease: await claim(runtime) };
}

const cases: {
  method: string;
  setup?(runtime: Runtime): Promise<Context>;
  act(runtime: Runtime, context: Context): Promise<unknown>;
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
];

const snapshot = (deploymentId: string) => control(deploymentId, { op: "snapshot" });
const replyRows = (deploymentId: string, callId: string) =>
  control(deploymentId, { op: "sql", query: "SELECT call_id FROM runtime_replies WHERE call_id = ?", bindings: [callId] });

const FAULTS = { "the reply row write throws": "replyRowThrows", "the commit fails": "commitFails" } as const;

test("the cases cover every served method that writes", () => {
  const writes = Object.entries(SERVED_METHODS).flatMap(([client, methods]) =>
    methods.filter((method) => !isRead(client, method)).map((method) => `${client}.${method}`)
  );
  expect(cases.map((c) => c.method).sort()).toEqual(writes.sort());
});

describe.each(Object.keys(FAULTS))("when %s", (fault) => {
  test.each(cases)("$method leaves none of its writes", async ({ method, setup, act }) => {
    const deploymentId = `rollback-${crypto.randomUUID()}`;
    const runtime = direct(deploymentId);
    await control(deploymentId, { op: "breaker" });
    const context = (await setup?.(runtime)) ?? {};
    const before = await snapshot(deploymentId);

    runtime.fault = FAULTS[fault as keyof typeof FAULTS];
    runtime.method = method;
    const error = await act(runtime, context).then(
      () => undefined,
      (err: unknown) => err
    );
    runtime.fault = undefined;
    expect(error).toBeInstanceOf(Error);
    console.log(`[${fault}] ${method}: ${(error as Error).message.slice(0, 400)}`);
    // A failed commit resets the object, so its hook cannot report the call.
    // Cloudflare then gives the caller only "internal error; reference = ...".
    // The hook's log and the SQLite error are in `wrangler tail`.
    if (runtime.failed.length === 0) {
      expect(fault).toBe("the commit fails");
      expect((error as Error).message).toMatch(/FOREIGN KEY|internal error/i);
    } else {
      expect(runtime.failed).toHaveLength(1);
      expect(await replyRows(deploymentId, runtime.failed[0])).toEqual([]);
    }
    expect(await snapshot(deploymentId)).toEqual(before);

    // The same call without the fault writes, so the check above is not empty.
    await act(runtime, context);
    expect(await snapshot(deploymentId)).not.toEqual(before);
  });
});
