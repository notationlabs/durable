import {
  isTerminalExecutionStatus,
  readJoinTarget,
  type JoinClient,
  type JoinResult,
  type JoinWaiter,
} from "@durable/core";
import type { MemoryExecutionClient } from "./memory-execution";

/**
 * In-memory join waiters. `join` reads the target and registers in one
 * synchronous step, and the execution client calls `wakeWaiters` synchronously
 * inside a terminal acknowledgement, so neither can interleave with the other.
 */
export class MemoryJoinClient implements JoinClient {
  /** Keyed by target execution ID, joining execution ID and step key. */
  private waiters = new Map<string, JoinWaiter>();
  private executions: Pick<MemoryExecutionClient, "getState" | "wakeNow">;

  constructor(params: {
    executions: Pick<MemoryExecutionClient, "getState" | "wakeNow">;
  }) {
    this.executions = params.executions;
  }

  async join(waiter: JoinWaiter): Promise<JoinResult> {
    const result = readJoinTarget(this.executions.getState(waiter.targetExecutionId));
    if (result.status === "waiting") this.waiters.set(waiterKey(waiter), waiter);
    return result;
  }

  /** The waiters registered on the target, for operators and tests. */
  async getWaiters(targetExecutionId: string): Promise<JoinWaiter[]> {
    return [...this.waiters.values()].filter(
      (waiter) => waiter.targetExecutionId === targetExecutionId
    );
  }

  /**
   * Requests a wake for every waiter on the target and keeps the waiters.
   * Called synchronously by a terminal acknowledgement of the target.
   */
  wakeWaiters(targetExecutionId: string) {
    for (const waiter of this.waiters.values()) {
      if (waiter.targetExecutionId === targetExecutionId) {
        this.executions.wakeNow(waiter.executionId);
      }
    }
  }

  /**
   * Deletes the waiters a step registered. Called synchronously when the heap
   * records the step's result, so the waiter goes with that write.
   */
  deleteWaitersForStep(step: { executionId: string; stepKey: string }) {
    for (const [key, waiter] of this.waiters) {
      if (waiter.executionId === step.executionId && waiter.stepKey === step.stepKey) {
        this.waiters.delete(key);
      }
    }
  }

  /**
   * Deletes every waiter an execution registered. Called synchronously by a
   * forced cancel, so the waiters go with that write, and by the cleanup of
   * a pruned execution. The deletion runs before the promise is returned.
   */
  async deleteWaitersForExecution(executionId: string): Promise<void> {
    for (const [key, waiter] of this.waiters) {
      if (waiter.executionId === executionId) this.waiters.delete(key);
    }
  }

  /**
   * Whether a waiter whose joiner exists and is not terminal is registered on
   * the target. Read synchronously by the tombstone write.
   */
  isTargetHeld(targetExecutionId: string): boolean {
    for (const waiter of this.waiters.values()) {
      if (waiter.targetExecutionId !== targetExecutionId) continue;
      const joiner = this.executions.getState(waiter.executionId);
      if (joiner && !isTerminalExecutionStatus(joiner.status)) return true;
    }
    return false;
  }

  /** Called synchronously by the target's tombstone write. */
  deleteTargetWaiters(targetExecutionId: string) {
    for (const [key, waiter] of this.waiters) {
      if (waiter.targetExecutionId === targetExecutionId) this.waiters.delete(key);
    }
  }
}

function waiterKey(waiter: JoinWaiter) {
  return JSON.stringify([waiter.targetExecutionId, waiter.executionId, waiter.stepKey]);
}
