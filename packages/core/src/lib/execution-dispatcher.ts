import type { Logger } from "pino";
import type { WorkflowInvoker } from "../base/invoker";
import type { Runtime, RuntimeWakes } from "../base/runtime";
import type { ExecutionClaimFilter, ExecutionLease } from "../base/execution";
import { DeliveryLimitError, isTerminalExecutionStatus } from "../base/execution";
import { isPrunedExecution } from "../base/retention";
import { DEFAULT_PRUNE_BATCH_SIZE } from "../base/retention";
import {
  ABANDONED,
  abandonAfterAbort,
  emitExecutionEnd,
  renewWhileRunning,
  settleDelivery,
  warnLeaseLost,
  type DeliveryReport,
} from "./delivery-lease";
import { DEFAULT_LEASE_DURATION, redeliveryDelay } from "./execution-state";
import { DEFAULT_PRUNE_INTERVAL } from "./retention";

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
  /**
   * Milliseconds between pruning runs when the runtime has a `retain`
   * policy. Each run repeats `Runtime.prune` while passes find a full batch.
   * The first run starts with the dispatcher. Without `retain`, the
   * dispatcher does not prune.
   * @default 60_000
   */
  pruneInterval?: number;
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
 * - When the runtime has `wakes`, the dispatcher claims on each wake, at the
 *   `wakeAt` of each delivery that ends `suspended`, and at the end of the
 *   redelivery delay of each lease it releases. Each execution has at most
 *   one timer for these times. A new wake time replaces the timer, and a new
 *   delivery of the execution removes it. A wake during a claim makes it
 *   claim again when that claim ends, and so does a claim that ends an
 *   execution at the delivery limit. After a claim that leaves slots free,
 *   it waits for a wake, a wake time or the poll. Wakes for
 *   executions outside `filter.executionIds` are ignored.
 * - When the runtime has a `retain` policy, it runs a pruning pass every
 *   `pruneInterval`. A pass that throws is logged, and the next one finishes
 *   its work.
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
  private pruneInterval: number;
  private pruneTimer: ReturnType<typeof setTimeout> | undefined;
  private pruning: Promise<void> | undefined;
  private running = false;
  private looping = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private inFlight = new Set<Promise<void>>();
  /** Slots reserved by claims that have not returned yet. */
  private claiming = 0;
  private claims = new Set<Promise<number>>();
  private wakes: RuntimeWakes | undefined;
  private unsubscribe: (() => void) | undefined;
  /** Set by a wake that arrives while a claim is in flight. */
  private wokenDuringClaim = false;
  private wakeTimers = new Map<string, ReturnType<typeof setTimeout>>();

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
    this.pruneInterval = options.pruneInterval ?? DEFAULT_PRUNE_INTERVAL;
    if (!(this.pruneInterval > 0 && Number.isFinite(this.pruneInterval))) {
      throw new RangeError("pruneInterval must be a positive finite number");
    }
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
    if (this.runtime.retain && !this.pruneTimer && !this.pruning) this.schedulePrune(0);
  }

  /**
   * Stops claiming and pruning, and waits for the claims and deliveries in
   * flight to settle. The executions that an in-flight claim leases are
   * delivered.
   */
  async stop() {
    this.running = false;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    if (this.pruneTimer) clearTimeout(this.pruneTimer);
    this.pruneTimer = undefined;
    for (const timer of this.wakeTimers.values()) clearTimeout(timer);
    this.wakeTimers.clear();
    // A claim in flight may still lease executions and start deliveries, and
    // the caller may close the runtime as soon as `stop` resolves.
    while (this.claims.size > 0) {
      await Promise.allSettled([...this.claims]);
    }
    await this.pruning;
    await this.drain();
  }

  private schedulePrune(delay: number) {
    this.pruneTimer = setTimeout(() => {
      this.pruneTimer = undefined;
      this.pruning = this.prune().finally(() => {
        this.pruning = undefined;
        if (this.running && !this.pruneTimer) this.schedulePrune(this.pruneInterval);
      });
    }, delay);
    if (!this.keepAlive) this.pruneTimer.unref?.();
  }

  /** Runs pruning passes until one finds less than a full batch of work. */
  private async prune() {
    try {
      while (this.running) {
        const { pruned, cleaned, errors } = await this.runtime.prune({
          limit: DEFAULT_PRUNE_BATCH_SIZE,
        });
        for (const { executionId, error } of errors) {
          this.logger.error({ err: error, executionId }, "Failed to clean up a pruned execution");
        }
        if (pruned < DEFAULT_PRUNE_BATCH_SIZE && cleaned < DEFAULT_PRUNE_BATCH_SIZE) return;
      }
    } catch (err) {
      this.logger.error({ err }, "Failed to prune executions");
    }
  }

  get activeDeliveries() {
    return this.inFlight.size;
  }

  /**
   * Leases due executions, up to the free delivery slots, and starts
   * delivering them. Resolves with the number of deliveries claimed; it does
   * not wait for them to finish.
   */
  tick(): Promise<number> {
    const claim = this.claimAndDispatch();
    this.claims.add(claim);
    const remove = () => this.claims.delete(claim);
    claim.then(remove, remove);
    return claim;
  }

  private async claimAndDispatch(): Promise<number> {
    const slots = this.concurrency - this.inFlight.size - this.claiming;
    if (slots <= 0) return 0;
    this.claiming += slots;
    let leases: ExecutionLease[];
    let limited = 0;
    try {
      leases = await this.runtime.executions.claimDue({
        limit: slots,
        duration: this.leaseDuration,
        filter: this.filter,
        maxExpiredDeliveries: this.maxExpiredDeliveries,
        onDeliveryLimit: (event) => {
          limited++;
          this.onDeliveryLimit(event);
        },
      });
    } finally {
      this.claiming -= slots;
      // `loop` handles this flag itself. A direct call to `tick` does not.
      if (this.wokenDuringClaim && !this.looping && this.claiming === 0) {
        this.wokenDuringClaim = false;
        if (this.running) this.schedule(0);
      }
    }
    // An execution that reached the delivery limit used a slot of the claim
    // without a lease, so other executions may still be due.
    if (limited > 0 && this.running) this.wake();
    for (const lease of leases) {
      const task: Promise<void> = this.dispatch(lease).finally(() => {
        this.inFlight.delete(task);
        if (!this.running) return;
        // A slot is free: claim again now rather than at the next poll. With
        // wakes this is needed: `loop` drops a wake that arrives while every
        // slot is busy, so an execution that became due then has no other
        // claim until the poll.
        if (this.wakes) this.wake();
        else if (!this.looping) this.schedule(0);
      });
      this.inFlight.add(task);
    }
    return leases.length;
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

  /**
   * Claims at `time`, a time on the runtime's clock, for `executionId`. It
   * replaces the execution's earlier timer, whose wake time is out of date.
   */
  private wakeAt(executionId: string, time: number) {
    this.clearWakeTimer(executionId);
    if (!this.running) return;
    const delay = time - this.runtime.clock();
    if (delay <= 0) return this.wake();
    // The timer can fire before the runtime's clock reaches `time`, for
    // example after a delay longer than `MAX_TIMER_DELAY`. It then sets a
    // new timer for the rest of the delay.
    const timer = setTimeout(() => {
      this.wakeTimers.delete(executionId);
      this.wakeAt(executionId, time);
    }, Math.min(delay, MAX_TIMER_DELAY));
    if (!this.keepAlive) timer.unref?.();
    this.wakeTimers.set(executionId, timer);
  }

  private clearWakeTimer(executionId: string) {
    clearTimeout(this.wakeTimers.get(executionId));
    this.wakeTimers.delete(executionId);
  }

  /**
   * Claims when the execution's redelivery delay after a released lease
   * ends. The release sets that delay from the execution's count of
   * unacknowledged deliveries. A done step record during the delivery may
   * have reset the count, so the count is read again after the release.
   */
  private async wakeAfterRelease(executionId: string) {
    // The release read the clock before this, so the timer does not fire
    // before the execution is due.
    const releasedAt = this.runtime.clock();
    try {
      const record = await this.runtime.executions.get(executionId);
      if (!record || isPrunedExecution(record) || isTerminalExecutionStatus(record.status)) return;
      this.wakeAt(executionId, releasedAt + redeliveryDelay(record.unacknowledgedDeliveryCount));
    } catch (err) {
      this.logger.warn(
        { executionId, err },
        "Failed to read the execution after its release; the poll will claim it"
      );
    }
  }

  private async loop() {
    if (!this.running || this.looping) return;
    this.looping = true;
    let claimed = 0;
    try {
      claimed = await this.tick();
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
    // This delivery covers the wake that the timer was for.
    this.clearWakeTimer(executionId);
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
      // A tombstone is never due; a pruned record has no outcome to return.
      if (isPrunedExecution(record)) return;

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
      const released = await settleDelivery(current, report, {
        executions,
        logger,
        emitter: this.invoker.workflowEndEmitter,
      });
      if (!this.wakes) return;
      if (released) {
        await this.wakeAfterRelease(executionId);
      } else if (
        report.status === "outcome" &&
        report.outcome.status === "suspended" &&
        report.outcome.wakeAt !== undefined
      ) {
        this.wakeAt(executionId, report.outcome.wakeAt);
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
