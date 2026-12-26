import { afterEach, describe, expect, test, vi } from "vitest";
import { InfrastructureError, WorkflowRunner, type Runtime, type WorkflowRouter } from "@durable/core";
import { defineStore, workflow } from "@durable/sdk";
import { testSchema } from "@durable/test-utils";
import { backendKinds, cleanup, LEASE, logger, openBackend } from "./observation-harness";

afterEach(cleanup);

async function claim(runtime: Runtime, router: WorkflowRouter) {
  const runner = new WorkflowRunner(runtime, { router, logger });
  const event = { executionId: "order-42", workflowId: "order", params: undefined, context: new Map() };
  await runtime.executions.admit(event);
  const [lease] = await runtime.executions.claimDue({ limit: 1, duration: LEASE });
  if (!lease) throw new Error("expected the order to be due");
  return {
    lease,
    run: () => runner.run(event, { lease, signal: new AbortController().signal }),
  };
}

describe.each(backendKinds)("late deliveries on %s", (kind) => {
  test("a detached child cannot start after its parent was force cancelled", async () => {
    const { runtime, peer } = openBackend(kind);
    const { run, lease } = await claim(runtime, {
      order: workflow(async function* (step) {
        return yield* step.start("ship", { workflowId: "shipment" }, { detached: true });
      }),
    });
    const start = runtime.executions.start.bind(runtime.executions);
    vi.spyOn(runtime.executions, "start").mockImplementationOnce(async (request) => {
      await peer.executions.cancel({ executionId: lease.executionId, force: true });
      return start(request);
    });

    await expect(run()).rejects.toBeInstanceOf(InfrastructureError);
    expect((await peer.executions.list({ workflowId: "shipment" })).executions).toEqual([]);
  });

  test("a store mutation cannot land after the execution is force cancelled", async () => {
    const { runtime, peer } = openBackend(kind);
    const Counter = defineStore("counter", testSchema<{ n: number }>(), {
      initial: () => ({ n: 0 }),
    });
    const { run, lease } = await claim(runtime, {
      order: workflow(async function* (step) {
        return yield* step.store(Counter, { id: "total" }).update("charge", (state) => {
          state.n++;
        });
      }),
    });
    const update = runtime.stores.updateStore.bind(runtime.stores);
    vi.spyOn(runtime.stores, "updateStore").mockImplementationOnce(async (request) => {
      await peer.executions.cancel({ executionId: lease.executionId, force: true });
      return update(request);
    });

    await expect(run()).rejects.toBeInstanceOf(InfrastructureError);
    expect(await peer.stores.listStores(Counter)).toEqual([]);
  });

  for (const when of ["before replay", "between history and step reads"]) {
    test(`pruning ${when} cannot make a late worker repeat an activity`, async () => {
      const { runtime, peer } = openBackend(kind, { workflows: { order: { completed: 0 } } });
      const charge = vi.fn(() => "receipt");
      const { run, lease } = await claim(runtime, {
        order: workflow(async function* (step) {
          return yield* step.run("charge", charge);
        }),
      });
      const outcome = await run();
      expect(outcome).toEqual({ status: "completed", result: "receipt" });
      let pruned = 0;
      async function prune() {
        await peer.executions.acknowledge({ lease, outcome });
        pruned = (await peer.prune()).pruned;
      }

      if (when === "before replay") {
        await prune();
      } else {
        const read = runtime.heap.readHistory.bind(runtime.heap);
        vi.spyOn(runtime.heap, "readHistory").mockImplementationOnce(async (request) => {
          const history = await read(request);
          await prune();
          return history;
        });
      }

      await expect(run()).rejects.toBeInstanceOf(InfrastructureError);
      expect(pruned).toBe(1);
      expect(charge).toHaveBeenCalledTimes(1);
    });
  }
});
