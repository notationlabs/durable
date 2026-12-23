import { isLeaseLost } from "../base/execution";
import type { HeapClient, HeapRecord } from "../base/heap";
import type { StepRecordCopy } from "../base/runtime";

/**
 * Returns a heap client that answers `readStep` for `executionId` from
 * `records` and from its own writes, without a call to `heap`. It is correct
 * only for the delivery that holds the execution's lease: every write to the
 * execution's step records carries that lease, so no other writer can change
 * them during the delivery.
 */
export function cachedHeap(
  heap: HeapClient,
  executionId: string,
  records: StepRecordCopy
): HeapClient {
  const known = new Map<string, HeapRecord | null>(records);
  return {
    readHistory(params) {
      return heap.readHistory(params);
    },
    deleteSteps(params) {
      return heap.deleteSteps(params);
    },
    async readStep(params) {
      if (params.executionId !== executionId) return heap.readStep(params);
      const record = known.get(params.stepKey);
      if (record === undefined) return null;
      if (record !== null) return record;
      const read = await heap.readStep(params);
      if (read) known.set(params.stepKey, read);
      else known.delete(params.stepKey);
      return read;
    },
    async writeStep(params) {
      const written = await heap.writeStep(params);
      if (params.lease.executionId === executionId && !isLeaseLost(written)) {
        const latest = known.get(params.stepKey);
        // `readStep` must return the latest attempt. A `null` entry hides
        // which attempt is the latest, so it stays `null`.
        if (latest === undefined || (latest && latest.meta.attempt <= written.meta.attempt)) {
          known.set(params.stepKey, written);
        }
      }
      return written;
    },
    async recordCancellation(params) {
      const result = await heap.recordCancellation(params);
      // The call either wrote the records or found conflicting records. In
      // both cases, the next read of these steps must go to the runtime.
      if (params.lease.executionId === executionId) {
        for (const { stepKey } of params.steps) known.set(stepKey, null);
      }
      return result;
    },
  } as HeapClient;
}
