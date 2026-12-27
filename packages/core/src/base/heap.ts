import type { ExecutionLease, LeaseLost } from "./execution";

export type HeapRecord = {
  stepResponseJson: string;
  meta: {
    attempt: number;
    done: boolean;
    /** The kind of step that wrote the record, such as `run` or `delay`. Absent on older records. */
    kind?: string;
  };
};

export abstract class HeapClient {
  abstract readStep(params: {
    executionId: string;
    stepKey: string;
  }): Promise<HeapRecord | null>;

  /**
   * Reads what a delivery needs before replay: every step key the execution
   * has a record for, once each, in no particular order, and the workflow
   * version recorded on the execution, if any. A delivery supplies its lease
   * so a stale worker cannot mistake pruned history for a new execution.
   */
  abstract readHistory(params: { executionId: string; lease?: ExecutionLease }): Promise<{
    stepKeys: string[];
    workflowVersion?: number;
  }>;

  /**
   * Deletes every attempt of every step record of a pruned execution,
   * whatever its kind. Not fenced: a pruned execution has no lease. Safe to
   * repeat and to run concurrently.
   */
  abstract deleteSteps(params: { executionId: string }): Promise<void>;

  /**
   * Records one attempt of a step, fenced by `lease`. The token check and the
   * write are atomic: if the lease is not current, nothing changes and the
   * write returns `lost`. A `done` record also deletes the step's store,
   * effect and join waiters in the same write, and so do the steps named in
   * `deleteWaitersOf`.
   *
   * When `workflowVersion` is given and the execution has no version
   * recorded, the same write records it on the execution.
   *
   * Records are keyed by execution, step key and attempt, and never change
   * once written. Rewriting an existing record succeeds without changing it,
   * and resolves with the record as stored, which may hold a different value
   * from the one written: callers compare it to detect a conflicting write.
   */
  abstract writeStep(params: {
    lease: ExecutionLease;
    stepKey: string;
    stepAttempt: number;
    done: boolean;
    stepResponseJson: string;
    /** Stored with the record as `meta.kind`. */
    stepKind?: string;
    workflowVersion?: number;
    /**
     * Other steps whose waiters a `done` record deletes in the same write,
     * such as the steps of branches that a `step.race` abandons. Ignored when
     * the record is not done or already exists.
     */
    deleteWaitersOf?: readonly string[];
  }): Promise<HeapRecord | LeaseLost>;

  /**
   * Records a cancellation's delivery in one fenced write: each step's `done`
   * record, the deletion of those steps' waiters, and `deliveredAt`. If an
   * existing record conflicts, it writes nothing and returns the existing records.
   * `workflowVersion` is recorded as in `writeStep`, in the same write.
   */
  abstract recordCancellation(params: {
    lease: ExecutionLease;
    steps: readonly {
      stepKey: string;
      stepAttempt: number;
      stepResponseJson: string;
      stepKind?: string;
    }[];
    workflowVersion?: number;
  }): Promise<(HeapRecord | null)[] | LeaseLost>;
}
