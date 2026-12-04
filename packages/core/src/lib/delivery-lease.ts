import type { EventEmitter } from "node:events";
import type { Logger } from "pino";
import { WorkerExitedError } from "../base/invoker";
import type {
  ExecutionAcknowledgeResult,
  ExecutionClient,
  ExecutionLease,
  ExecutionRenewResult,
  WorkflowRunOutcome,
} from "../base/execution";
import { LeaseLostError, WorkflowCancelledError } from "../base/execution";

/** What `abandonAfterAbort` resolves with when it abandons a delivery. */
export const ABANDONED = Symbol("abandoned");

/**
 * How a delivery ended. `settleDelivery` acknowledges an `outcome`. An
 * `error` means that the delivery produced no outcome. After a
 * `WorkerExitedError`, the lease is left to expire. After any other error,
 * the lease is released. In both cases, the execution is delivered again
 * after the redelivery delay.
 */
export type DeliveryReport =
  | { status: "outcome"; outcome: WorkflowRunOutcome }
  | { status: "error"; error: unknown };

/**
 * Settles with `delivery`, or with `ABANDONED` once `gracePeriod` has passed
 * since `signal` aborted. An abandoned delivery's late outcome or rejection
 * is logged, and never surfaces as an unhandled rejection.
 */
export function abandonAfterAbort<T>(
  delivery: Promise<T>,
  lease: ExecutionLease,
  signal: AbortSignal,
  options: {
    logger: Logger;
    gracePeriod: number;
    /** Whether the timer keeps the process alive. @default true */
    keepAlive?: boolean;
  }
): Promise<T | typeof ABANDONED> {
  const { logger } = options;
  return new Promise((resolve, reject) => {
    let abandoned = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const context = { executionId: lease.executionId, token: lease.token };
    const onAbort = () => {
      timer = setTimeout(() => {
        abandoned = true;
        logger.warn(
          context,
          "Delivery did not stop within the abort grace period after its lease was lost; abandoning it"
        );
        resolve(ABANDONED);
      }, options.gracePeriod);
      if (options.keepAlive === false) timer.unref?.();
    };
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });

    delivery.then(
      (value) => {
        done();
        if (abandoned) logger.warn(context, "Abandoned delivery settled late; its outcome is ignored");
        else resolve(value);
      },
      (err) => {
        done();
        if (abandoned) logger.warn({ ...context, err }, "Abandoned delivery rejected late; ignored");
        else reject(err);
      }
    );
  });
}

/**
 * Renews `lease` with `renew` every `interval` until stopped. `signal` aborts
 * with a `LeaseLostError` once a renewal returns `lost`. `stop` waits for a
 * renewal in flight and resolves with the latest lease, or with undefined
 * once a renewal has returned `lost`.
 */
export function renewWhileRunning(
  lease: ExecutionLease,
  options: {
    renew(lease: ExecutionLease): Promise<ExecutionRenewResult>;
    interval: number;
    logger: Logger;
    /** Whether the timer keeps the process alive. @default true */
    keepAlive?: boolean;
  }
) {
  const controller = new AbortController();
  let current: ExecutionLease | undefined = lease;
  let pending: Promise<void> | undefined;
  let stopped = false;

  const timer = setInterval(() => {
    if (stopped || pending || !current) return;
    pending = options
      .renew(current)
      .then(
        (result) => {
          if (result.status === "lost") {
            current = undefined;
            clearInterval(timer);
            controller.abort(new LeaseLostError(lease.executionId));
          } else if (current) {
            current = result.lease;
          }
        },
        (err) => {
          // Keep renewing after an error. An expired lease stays current
          // until another claim issues a higher token.
          options.logger.error({ executionId: lease.executionId, err }, "Failed to renew lease");
        }
      )
      .finally(() => {
        pending = undefined;
      });
  }, options.interval);
  if (options.keepAlive === false) timer.unref?.();

  return {
    signal: controller.signal,
    async stop() {
      stopped = true;
      clearInterval(timer);
      await pending;
      return current;
    },
  };
}

export function warnLeaseLost(logger: Logger, lease: ExecutionLease) {
  logger.warn(
    { executionId: lease.executionId, token: lease.token },
    "Lease was lost to another claim; this delivery stops without an outcome"
  );
}

/** Emits the end of an execution on `emitter`, as `workflowEndEmitter` expects. */
export function emitExecutionEnd(
  emitter: EventEmitter,
  executionId: string,
  result: ExecutionAcknowledgeResult
) {
  if (result.status === "completed") emitter.emit(executionId, result.result);
  else if (result.status === "failed") emitter.emit(executionId, result.error);
  else if (result.status === "cancelled") {
    emitter.emit(
      executionId,
      new WorkflowCancelledError({ reason: result.reason, source: result.source })
    );
  }
}

/**
 * Ends the delivery under `lease` as `report` says: acknowledges an outcome
 * and emits it, releases the lease after an error, or leaves the lease to
 * expire after a `WorkerExitedError`. Resolves with true when it released
 * the lease. Rejects when the write fails.
 */
export async function settleDelivery(
  lease: ExecutionLease,
  report: DeliveryReport,
  options: { executions: ExecutionClient; logger: Logger; emitter: EventEmitter }
): Promise<boolean> {
  const { executions, logger } = options;
  const { executionId } = lease;
  if (report.status === "error") {
    if (WorkerExitedError.is(report.error)) {
      // Do not release the lease. The worker may have exited in the middle
      // of a write, and that write may still land. If the lease expires
      // instead, the write has more time to land before a new delivery
      // claims the execution.
      logger.error(
        { executionId, err: report.error },
        "Worker exited without replying; the lease will expire and the execution will be redelivered"
      );
      return false;
    }
    logger.error(
      { executionId, err: report.error },
      "Delivery failed without an outcome; releasing its lease for redelivery"
    );
    const released = await executions.release({ lease });
    if (released.status === "lost") {
      warnLeaseLost(logger, lease);
      return false;
    }
    return true;
  }
  const result = await executions.acknowledge({ lease, outcome: report.outcome });
  if (result.status === "lost") {
    warnLeaseLost(logger, lease);
    return false;
  }
  emitExecutionEnd(options.emitter, executionId, result);
  return false;
}
