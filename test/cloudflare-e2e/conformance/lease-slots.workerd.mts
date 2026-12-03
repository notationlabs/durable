import { env, runInDurableObject } from "cloudflare:test";
import { expect, test } from "vitest";
import { createSqliteDb, type DurableObjectStorageLike } from "@durable/cloudflare";
import { SqliteRuntime } from "@durable/sqlite-runtime";

type Namespace = { newUniqueId(): unknown; get(id: unknown): any };

// `toDurableObject` stores the slot of each lease on the execution's row, so
// that a new instance of the dispatcher knows which slots are busy. This runs
// the statements on Durable Object storage, which binds by position.
test("a claim stores the slot of each lease on its row, and liveLeases and leaseSlot read it", async () => {
  const namespace = (env as unknown as { CONFORMANCE: Namespace }).CONFORMANCE;
  const stub = namespace.get(namespace.newUniqueId());

  const observed = await runInDurableObject(
    stub as never,
    async (_instance: unknown, state: { storage: DurableObjectStorageLike }) => {
      const { executions } = new SqliteRuntime(createSqliteDb(state.storage));
      for (const executionId of ["a", "b", "c"]) {
        await executions.admit({ executionId, workflowId: "workflow", context: new Map() });
      }
      const withSlots = await executions.claimDue({ limit: 2, duration: 60_000, slots: [3, 5] });
      const without = await executions.claimDue({ limit: 1, duration: 60_000 });
      return {
        claimed: [...withSlots, ...without].map((lease) => lease.executionId),
        live: executions
          .liveLeases()
          .map(({ executionId, slot }) => ({ executionId, slot }))
          .sort((x, y) => x.executionId.localeCompare(y.executionId)),
        slots: withSlots.map((lease) => executions.leaseSlot(lease)),
        stale: executions.leaseSlot({ ...withSlots[0], token: withSlots[0].token + 1 }),
      };
    }
  );

  expect(observed.claimed).toHaveLength(3);
  const slotOf = Object.fromEntries(observed.live.map(({ executionId, slot }) => [executionId, slot]));
  const [first, second, third] = observed.claimed;
  expect(slotOf).toEqual({ [first]: 3, [second]: 5, [third]: null });
  expect(observed.slots).toEqual([3, 5]);
  expect(observed.stale).toBeNull();
});
