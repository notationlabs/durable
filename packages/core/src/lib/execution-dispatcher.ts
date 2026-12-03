import type { Logger } from "pino";
import type { WorkflowInvoker } from "../base/invoker";
import type { Runtime, RuntimeWakes } from "../base/runtime";
import type { ExecutionClaimFilter, ExecutionLease } from "../base/execution";
import { DeliveryLimitError, isTerminalExecutionStatus } from "../base/execution";
import {
  ABANDONED,
  abandonAfterAbort,
  emitExecutionEnd,
  renewWhileRunning,
  settleDelivery,
  warnLeaseLost,
  type DeliveryReport,
} from "./delivery-lease";
import { DEFAULT_LEASE_DURATION } from "./execution-state";

export const DEFAULT_DISPATCHER_CONCURRENCY = 10;

export const DEFAULT_ABORT_GRACE_PERIOD = 1_000;

/** The default `pollInterval` of a dispatcher whose runtime has `wakes`. */
export const DEFAULT_WAKE_POLL_INTERVAL = 5_000;

// The longest delay that `setTimeout` accepts. A longer delay fires at once.
const MAX_TIMER_DELAY = 2_147_483_647;

export interface DispatcherOptions {
  invoker: WorkflowInvoker;
  logger: Logger;
  /** The maximum number of deliveries this dispatcher runs at once. @default 10 */
  concurrency?: number;
  /**
   * Milliseconds between claims when nothing is due. When the runtime has
   * `wakes`, this poll is only a fallback, for a lost wake or an expired lease.
   * @default 10, or 5_000 when the runtime has `wakes`
   */
  pollInterval?: number;
  /** Whether the dispatcher's timers keep the process alive. @default true */
  keepAlive?: boolean;
  /** How long each lease lasts unless renewed, in milliseconds. @default 30_000 */
  leaseDuration?: number;
  /**
   * Milliseconds between renewals of a delivery's lease, measured on the
   * process's timers. Must be shorter than `leaseDuration`.
   * @default leaseDuration / 3
   */
  renewInterval?: number;
  /**
   * Milliseconds to keep waiting for a delivery after its lease is lost and
   * its signal aborts. After that the dispatcher abandons the delivery and
   * frees its slot, even if the invoker cannot stop a step function that is
   * still running.
   * @default 1_000
   */
  abortGracePeriod?: number;
  /**
   * Delivers only the executions that match. It is passed to every `claimDue`,
   * so other executions are never claimed and gain no redelivery delay. An
   * empty `executionIds` list is rejected, since the dispatcher would never
   * deliver anything.
   * @default every execution whose due time has passed
   */
  filter?: ExecutionClaimFilter;
  /**
   * The number of consecutive deliveries of one execution that may end with
   * an expired lease. When a claim would reach it, the runtime records the
   * execution `failed` with a `DeliveryLimitError` instead of delivering it
   * again, and no workflow code runs. The dispatcher logs the failure at
   * error level. Released leases do not count. A new
   * done step record, an acknowledgement or a delivered cancellation resets
   * the count. It must be a positive integer.
   * @default no limit
   */
  maxExpiredDeliveries?: number;
}

/**
 * The only component that delivers executions. It leases due executions, reads
 * each event from its record, hands it to the invoker, and acknowledges the
 * outcome under the delivery's lease.
 *
 * - Up to `concurrency` deliveries run at once. The dispatcher claims new
 *   executions as slots free up, without waiting for earlier deliveries.
 * - It renews each lease every `renewInterval` while the delivery runs. If a
 *   renewal returns `lost`, another claim has taken over: the dispatcher stops
 *   renewing, aborts the delivery's signal so it runs no more workflow code,
 *   and neither acknowledges nor releases. If the delivery has not settled
 *   `abortGracePeriod` after the abort, the dispatcher abandons it and frees
 *   its slot. An abandoned delivery may keep running a step function, but its
 *   signal and lease token stop every write it attempts.
 * - A delivery that rejects is not acknowledged. If the worker exited before
 *   replying, the lease is left to expire; any other rejection is a retry
 *   reply, and the lease is released. Either way the wakes stay pending and the
 *   execution is delivered again after the redelivery delay.
 * - If reading the record, acknowledging or releasing throws, the lease is
 *   left to expire rather than released.
 * - When the runtime has `wakes`, the dispatcher claims on each wake, and at
 *   the `wakeAt` of each delivery that ends `suspended`. A wake during a claim
 *   makes it claim again when that claim ends. After a claim that leaves
 *   slots free, it waits for a wake, a wake time or the poll. Wakes for
 *   executions outside `filter.executionIds` are ignored.
 */
export class ExecutionDispatcher {
  private runtime: Runtime;
  private invoker: WorkflowInvoker;
  private logger: Logger;
  private pollInterval: number;
  private keepAlive: boolean;
  private concurrency: number;
  private leaseDuration: number;
  private renewInterval: number;
  private abortGracePeriod: number;
  private filter: ExecutionClaimFilter | undefined;
  private maxExpiredDeliveries: number | undefined;
  private running = false;
  private looping = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private inFlight = new Set<Promise<void>>();
  /** Slots reserved by claims that have not returned yet. */
  private claiming = 0;
  private wakes: RuntimeWakes | undefined;
  private unsubscribe: (() => void) | undefined;
  /** Set by a wake that arrives while a claim is in flight. */
  private wokenDuringClaim = false;
  /** The `wakeAt` times of suspended deliveries, in ascending order. */
  private wakeTimes: number[] = [];
  private wakeTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(runtime: Runtime, options: DispatcherOptions) {
    this.runtime = runtime;
    this.invoker = options.invoker;
    this.logger = options.logger;
    this.wakes = runtime.wakes;
    this.pollInterval =
      options.pollInterval ?? (this.wakes ? DEFAULT_WAKE_POLL_INTERVAL : 10);
    this.keepAlive = options.keepAlive ?? true;
    this.concurrency = options.concurrency ?? DEFAULT_DISPATCHER_CONCURRENCY;
    this.leaseDuration = options.leaseDuration ?? DEFAULT_LEASE_DURATION;
    this.renewInterval = options.renewInterval ?? this.leaseDuration / 3;
    this.abortGracePeriod = options.abortGracePeriod ?? DEFAULT_ABORT_GRACE_PERIOD;
    this.filter = options.filter;
    this.maxExpiredDeliveries = options.maxExpiredDeliveries;
    if (!Number.isInteger(this.concurrency) || this.concurrency < 1) {
      throw new RangeError("concurrency must be a positive integer");
    }
    if (!(this.leaseDuration > 0)) {
      throw new RangeError("leaseDuration must be positive");
    }
    if (!(this.renewInterval > 0 && this.renewInterval < this.leaseDuration)) {
      throw new RangeError("renewInterval must be positive and shorter than leaseDuration");
    }
    if (!(this.abortGracePeriod >= 0)) {
      throw new RangeError("abortGracePeriod must not be negative");
    }
    if (
      this.maxExpiredDeliveries !== undefined &&
      !(Number.isInteger(this.maxExpiredDeliveries) && this.maxExpiredDeliveries >= 1)
    ) {
      throw new RangeError("maxExpiredDeliveries must be a positive integer");
    }
    if (this.filter?.executionIds?.length === 0) {
      throw new RangeError("filter.executionIds must not be empty");
    }
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.unsubscribe = this.wakes?.subscribe((executionId) => this.onWake(executionId));
    void this.loop();
  }

  /** Stops claiming and waits for in-flight deliveries to settle. */
  async stop() {
    this.running = false;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    if (this.wakeTimer) clearTimeout(this.wakeTimer);
    this.wakeTimer = undefined;
    this.wakeTimes = [];
    await this.drain();
  }

  get activeDeliveries() {
    return this.inFlight.size;
  }

  /**
   * Leases due executions, up to the free delivery slots, and starts
   * delivering them. Resolves with the number of deliveries claimed; it does
   * not wait for them to finish.
   */
  async tick(): Promise<number> {
    return (await this.claim()).claimed;
  }

  private async claim(): Promise<{ claimed: number; slots: number }> {
    const slots = this.concurrency - this.inFlight.size - this.claiming;
    if (slots <= 0) return { claimed: 0, slots: 0 };
    this.claiming += slots;
    let leases: ExecutionLease[];
    try {
      leases = await this.runtime.executions.claimDue({
        limit: slots,
        duration: this.leaseDuration,
        filter: this.filter,
        maxExpiredDeliveries: this.maxExpiredDeliveries,
        onDeliveryLimit: (event) => this.onDeliveryLimit(event),
      });
    } finally {
      this.claiming -= slots;
      // `loop` handles this flag itself. A claim from `tick` does not.
      if (this.wokenDuringClaim && !this.looping && this.claiming === 0) {
        this.wokenDuringClaim = false;
        if (this.running) this.schedule(0);
      }
    }
    for (const lease of leases) {
      const task: Promise<void> = this.dispatch(lease).finally(() => {
        this.inFlight.delete(task);
        if (!this.running) return;
        // A slot is free: claim again now rather than at the next poll.
        if (this.wakes) this.wake();
        else if (!this.looping) this.schedule(0);
      });
      this.inFlight.add(task);
    }
    return { claimed: leases.length, slots };
  }

  /** Waits for every delivery started so far to settle. */
  async drain() {
    while (this.inFlight.size > 0) {
      await Promise.allSettled([...this.inFlight]);
    }
  }

  /**
   * Waits for one in-flight delivery to settle and for its outcome to be
   * acknowledged. Resolves at once when no delivery is in flight.
   */
  async settled() {
    if (this.inFlight.size > 0) await Promise.race([...this.inFlight]);
  }

  private schedule(delay: number) {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.loop();
    }, delay);
    if (!this.keepAlive) this.timer.unref?.();
  }

  private onWake(executionId?: string) {
    if (!this.running) return;
    const ids = this.filter?.executionIds;
    if (executionId !== undefined && ids && !ids.includes(executionId)) return;
    this.wake();
  }

  private wake() {
    if (this.looping || this.claiming > 0) this.wokenDuringClaim = true;
    else this.schedule(0);
  }

  /** Claims at `wakeAt`, a time on the runtime's clock. */
  private wakeAt(wakeAt: number) {
    if (!this.running) return;
    if (wakeAt <= this.runtime.clock()) {
      this.wake();
      return;
    }
    const index = this.wakeTimes.findIndex((time) => time >= wakeAt);
    if (this.wakeTimes[index] === wakeAt) return;
    if (index === -1) this.wakeTimes.push(wakeAt);
    else this.wakeTimes.splice(index, 0, wakeAt);
    if (index === 0 || this.wakeTimes.length === 1) this.armWakeTimer();
  }

  private armWakeTimer() {
    if (this.wakeTimer) clearTimeout(this.wakeTimer);
    this.wakeTimer = undefined;
    const next = this.wakeTimes[0];
    if (next === undefined || !this.running) return;
    const delay = Math.min(Math.max(next - this.runtime.clock(), 0), MAX_TIMER_DELAY);
    this.wakeTimer = setTimeout(() => {
      this.wakeTimer = undefined;
      const now = this.runtime.clock();
      let due = 0;
      while (due < this.wakeTimes.length && this.wakeTimes[due] <= now) due++;
      this.wakeTimes.splice(0, due);
      if (due > 0) this.wake();
      // A timer can fire before the runtime's clock reaches the time, for
      // example after a delay longer than `MAX_TIMER_DELAY`.
      this.armWakeTimer();
    }, delay);
    if (!this.keepAlive) this.wakeTimer.unref?.();
  }

  private async loop() {
    if (!this.running || this.looping) return;
    this.looping = true;
    let claimed = 0;
    try {
      ({ claimed } = await this.claim());
    } catch (err) {
      this.logger.error({ err }, "Failed to claim due executions");
    } finally {
      this.looping = false;
    }
    const woken = this.wokenDuringClaim;
    this.wokenDuringClaim = false;
    if (!this.running) return;
    // When every slot is busy, the next delivery to finish schedules a claim.
    if (this.inFlight.size + this.claiming >= this.concurrency) return;
    // With wakes, a claim that left slots free found nothing else due, and a
    // later change brings a wake. Without wakes, only the poll finds it.
    const again = woken || (!this.wakes && claimed > 0);
    this.schedule(again ? 0 : this.pollInterval);
  }

  private async dispatch(lease: ExecutionLease) {
    const { executionId } = lease;
    const { executions } = this.runtime;
    const { logger, keepAlive } = this;
    const renewal = renewWhileRunning(lease, {
      renew: async (current) => {
        const result = await executions.renew({ lease: current, duration: this.leaseDuration });
        if (result.status === "lost") warnLeaseLost(logger, lease);
        return result;
      },
      interval: this.renewInterval,
      logger,
      keepAlive,
    });

    try {
      const record = await executions.get(executionId);
      if (!record) {
        logger.error({ executionId }, "Claimed execution has no record");
        return;
      }

      // A finished execution never runs again: return its recorded outcome.
      // Reaching a terminal status ends the lease, so no lease is current
      // here and there is nothing to acknowledge.
      if (isTerminalExecutionStatus(record.status)) {
        emitExecutionEnd(this.invoker.workflowEndEmitter, executionId, record.outcome!);
        return;
      }

      let report: DeliveryReport;
      try {
        const outcome = await abandonAfterAbort(
          this.invoker.deliver(
            {
              workflowId: record.workflowId,
              executionId,
              params: record.params,
              context: record.context,
            },
            {
              lease,
              signal: renewal.signal,
              ...(record.cancellation ? { cancellation: record.cancellation } : {}),
            }
          ),
          lease,
          renewal.signal,
          { logger, gracePeriod: this.abortGracePeriod, keepAlive }
        );
        // An abandoned delivery's lease was lost: there is nothing to end.
        if (outcome === ABANDONED) return;
        report = { status: "outcome", outcome };
      } catch (error) {
        report = { status: "error", error };
      }
      const current = await renewal.stop();
      if (!current) return;
      await settleDelivery(current, report, {
        executions,
        logger,
        emitter: this.invoker.workflowEndEmitter,
      });
      if (
        this.wakes &&
        report.status === "outcome" &&
        report.outcome.status === "suspended" &&
        report.outcome.wakeAt !== undefined
      ) {
        this.wakeAt(report.outcome.wakeAt);
      }
    } catch (err) {
      // Reading the record, acknowledging or releasing threw. Leave the lease
      // to expire rather than trying to release it: expiry is safe, it counts
      // as an unacknowledged delivery so the execution is delivered again
      // after the redelivery delay, and the backend that just threw may be
      // unreachable anyway.
      logger.error(
        { executionId, err },
        "Failed to dispatch execution; the lease will expire and the execution will be redelivered"
      );
    } finally {
      await renewal.stop();
    }
  }

  private onDeliveryLimit(event: { executionId: string; deliveries: number }) {
    this.logger.error(
      event,
      "Execution failed: its deliveries reached the limit of expired leases"
    );
    // The claim has committed, so a throw here would lose the other leases
    // it took, and those executions would each count an expired delivery.
    try {
      this.invoker.workflowEndEmitter.emit(
        event.executionId,
        new DeliveryLimitError(event.deliveries)
      );
    } catch (err) {
      this.logger.error(
        { err, executionId: event.executionId },
        "A workflowEndEmitter listener threw"
      );
    }
  }
}
