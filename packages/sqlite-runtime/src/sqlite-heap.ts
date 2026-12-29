import {
  isLeaseCurrent,
  markCancellationDelivered,
  recordExecutionProgress,
  recordWorkflowVersion,
  type ExecutionLease,
  type HeapClient,
  type HeapRecord,
  type LeaseLost,
} from "@durable/core";
import { EffectWaitersDao } from "./dao/effect-waiters-dao";
import { ExecutionsDao } from "./dao/executions-dao";
import { JoinWaitersDao } from "./dao/join-waiters-dao";
import { StepResponsesDao } from "./dao/step-response-dao";
import { StoreWaitersDao } from "./dao/store-waiters-dao";
import type { SqliteDriver } from "./sqlite-driver";
import { runTransaction } from "./sqlite-transaction";

export class SqliteHeapClient implements HeapClient {
  private db: SqliteDriver;
  private executionsDao: ExecutionsDao;
  private stepResponsesDao: StepResponsesDao;
  private storeWaitersDao: StoreWaitersDao;
  private effectWaitersDao: EffectWaitersDao;
  private joinWaitersDao: JoinWaitersDao;
  private clock: () => number;

  constructor(db: SqliteDriver, options: { clock?: () => number } = {}) {
    this.db = db;
    // Read Date.now lazily so fake timers installed later still apply.
    this.clock = options.clock ?? (() => Date.now());
    this.executionsDao = new ExecutionsDao(db);
    this.stepResponsesDao = new StepResponsesDao(db);
    this.storeWaitersDao = new StoreWaitersDao(db);
    this.effectWaitersDao = new EffectWaitersDao(db);
    this.joinWaitersDao = new JoinWaitersDao(db);
  }

  async getAllSteps() {
    return this.stepResponsesDao.getAllSteps();
  }

  async deleteAll() {
    this.stepResponsesDao.deleteAll();
  }

  async deleteSteps(params: { executionId: string }): Promise<void> {
    this.stepResponsesDao.deleteExecutionSteps(params.executionId);
  }

  async readStep(params: { executionId: string; stepKey: string }) {
    const result = this.stepResponsesDao.getLatestStepResponse(
      params.executionId,
      params.stepKey
    );

    if (!result) {
      return null;
    }

    return toHeapRecord(result);
  }

  async readHistory(params: { executionId: string; lease?: ExecutionLease }) {
    const stepKeys = this.stepResponsesDao.listStepKeys(params.executionId);
    // Check the lease last. A concurrent prune could have deleted the keys.
    const workflowVersion = this.executionsDao.getWorkflowVersion(params.executionId, params.lease);
    return workflowVersion !== undefined ? { stepKeys, workflowVersion } : { stepKeys };
  }

  /**
   * Returns the latest record of each step of an execution, by step key.
   * These are the records that `readStep` returns. A host that runs a
   * delivery away from the database sends these records with the delivery.
   * The delivery can then read its steps without a call to the host.
   */
  readSteps(executionId: string): Map<string, HeapRecord> {
    return new Map(
      this.stepResponsesDao.getLatestStepResponses(executionId).map((row) => [
        row.step_key,
        {
          stepResponseJson: row.step_response,
          meta: {
            attempt: row.step_attempt,
            done: Boolean(row.step_done),
            ...(row.step_kind !== null ? { kind: row.step_kind } : {}),
          },
        },
      ])
    );
  }

  /**
   * Checks the lease against the `executions` row and writes the step record
   * in one IMMEDIATE transaction, so no claim can interleave between them. A
   * new record resets the execution's delivery counts in the same transaction.
   */
  async writeStep(params: {
    lease: ExecutionLease;
    stepKey: string;
    stepAttempt: number;
    done: boolean;
    stepResponseJson: string;
    stepKind?: string;
    workflowVersion?: number;
    deleteWaitersOf?: readonly string[];
  }): Promise<HeapRecord | LeaseLost> {
    const { lease, stepKey, stepAttempt, done, stepResponseJson } = params;
    const { executionId } = lease;
    return runTransaction(this.db, () => {
      const state = this.executionsDao.getState(executionId);
      if (!state || !isLeaseCurrent(state, lease)) {
        return { status: "lost" as const };
      }

      const versioned = recordWorkflowVersion(state, params.workflowVersion);
      const { storesVersion } = this.stepResponsesDao;
      // If the version is the only change to the execution's row, the new step
      // record is the only place that stores it. That saves a row written.
      const versionOnStep =
        storesVersion &&
        versioned !== state &&
        (!done || recordExecutionProgress(state) === state);
      const { record, inserted } = this.insert(
        executionId,
        stepKey,
        stepAttempt,
        done,
        stepResponseJson,
        params.stepKind,
        storesVersion ? (versioned.workflowVersion ?? undefined) : undefined
      );
      const withVersion = versionOnStep && inserted ? state : versioned;
      // Only a done record counts as progress, because every delivery that
      // reaches an unfinished wait writes a new not-done record. A waiter is
      // deleted with the write that records its step's result. Unfinished
      // attempts (e.g. a store wait, a suspended effect or a join) keep the
      // waiter they registered.
      if (inserted && done) {
        const next = recordExecutionProgress(withVersion);
        if (next !== state) this.executionsDao.updateState(state, next);
        this.deleteStepWaiters(executionId, stepKey);
        for (const other of params.deleteWaitersOf ?? []) {
          this.deleteStepWaiters(executionId, other);
        }
      } else if (withVersion !== state) {
        this.executionsDao.updateState(state, withVersion);
      }
      return record;
    });
  }

  /**
   * Checks the lease, writes the step records, deletes those steps' waiters
   * and sets `deliveredAt` in one IMMEDIATE transaction. `deliveredAt` is set
   * last, so a failure there rolls back the records and the deletions.
   */
  async recordCancellation(params: {
    lease: ExecutionLease;
    steps: readonly {
      stepKey: string;
      stepAttempt: number;
      stepResponseJson: string;
      stepKind?: string;
    }[];
    workflowVersion?: number;
  }): Promise<(HeapRecord | null)[] | LeaseLost> {
    const { lease, steps } = params;
    const { executionId } = lease;
    return runTransaction(this.db, () => {
      const state = this.executionsDao.getState(executionId);
      if (!state || !isLeaseCurrent(state, lease)) {
        return { status: "lost" as const };
      }
      const stored = steps.map(({ stepKey, stepAttempt }) =>
        this.read(executionId, stepKey, stepAttempt)
      );
      const conflicting = stored.some(
        (record, i) =>
          record !== null &&
          (record.stepResponseJson !== steps[i].stepResponseJson || !record.meta.done)
      );
      if (conflicting) return stored;
      const records = steps.map(({ stepKey, stepAttempt, stepResponseJson, stepKind }) => {
        const { record } = this.insert(
          executionId,
          stepKey,
          stepAttempt,
          true,
          stepResponseJson,
          stepKind
        );
        this.deleteStepWaiters(executionId, stepKey);
        return record;
      });
      // Throws, and so rolls back, when no request is recorded.
      this.executionsDao.updateState(
        state,
        recordWorkflowVersion(markCancellationDelivered(state, this.clock()), params.workflowVersion)
      );
      return records;
    });
  }

  private read(executionId: string, stepKey: string, stepAttempt: number): HeapRecord | null {
    const existing = this.stepResponsesDao.getStepResponse(executionId, stepKey, stepAttempt);
    return existing ? toHeapRecord(existing) : null;
  }

  /** A record never changes once written: an existing one is returned as stored. */
  private insert(
    executionId: string,
    stepKey: string,
    stepAttempt: number,
    done: boolean,
    stepResponseJson: string,
    stepKind: string | undefined,
    workflowVersion?: number
  ): { record: HeapRecord; inserted: boolean } {
    const existing = this.read(executionId, stepKey, stepAttempt);
    if (existing) return { record: existing, inserted: false };
    this.stepResponsesDao.insertStepResponse(
      executionId,
      stepKey,
      stepAttempt,
      done,
      stepResponseJson,
      stepKind ?? null,
      workflowVersion
    );
    return {
      record: {
        stepResponseJson,
        meta: { attempt: stepAttempt, done, ...(stepKind !== undefined ? { kind: stepKind } : {}) },
      },
      inserted: true,
    };
  }

  private deleteStepWaiters(executionId: string, stepKey: string) {
    this.storeWaitersDao.deleteStepWaiters(executionId, stepKey);
    this.effectWaitersDao.deleteStepWaiters(executionId, stepKey);
    this.joinWaitersDao.deleteStepWaiters(executionId, stepKey);
  }
}

function toHeapRecord(row: {
  step_response: string;
  step_attempt: number;
  step_done: 0 | 1;
  step_kind: string | null;
}): HeapRecord {
  return {
    stepResponseJson: row.step_response,
    meta: {
      attempt: row.step_attempt,
      done: Boolean(row.step_done),
      ...(row.step_kind !== null ? { kind: row.step_kind } : {}),
    },
  };
}
