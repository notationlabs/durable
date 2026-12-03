import { env, runInDurableObject } from "cloudflare:test";
import { expect, test } from "vitest";
import { createSqliteDb, type DurableObjectStorageLike } from "@durable/cloudflare";
import { SqliteRuntime } from "@durable/sqlite-runtime";

type Namespace = { newUniqueId(): unknown; get(id: unknown): any };

// `toDurableObject` stores the slot of each lease on the execution's row. A
// new instance of the dispatcher reads the rows to find the busy slots. Each
// claim also stores the lease duration, and a renewal extends the lease by
// that duration. This test runs the statements on Durable Object storage,
// which binds parameters by position.
test("a claim stores the slot and the duration of each lease on its row, and liveLeases reads them", async () => {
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
      const without = await executions.claimDue({ limit: 1, duration: 30_000 });
      return {
        claimed: [...withSlots, ...without].map((lease) => lease.executionId),
        live: executions
          .liveLeases()
          .map(({ executionId, slot, duration }) => ({ executionId, slot, duration }))
          .sort((x, y) => x.executionId.localeCompare(y.executionId)),
        duration: executions.leaseDuration(without[0]),
      };
    }
  );

  expect(observed.claimed).toHaveLength(3);
  const slotOf = Object.fromEntries(observed.live.map(({ executionId, slot }) => [executionId, slot]));
  const [first, second, third] = observed.claimed;
  expect(slotOf).toEqual({ [first]: 3, [second]: 5, [third]: null });
  const durationOf = Object.fromEntries(
    observed.live.map(({ executionId, duration }) => [executionId, duration])
  );
  expect(durationOf).toEqual({ [first]: 60_000, [second]: 60_000, [third]: 30_000 });
  expect(observed.duration).toBe(30_000);
});
