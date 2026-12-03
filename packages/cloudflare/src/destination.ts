import type { Logger } from "pino";
import {
  ABANDONED,
  DEFAULT_ABORT_GRACE_PERIOD,
  WorkflowRunner,
  abandonAfterAbort,
  renewWhileRunning,
  type DeliveryReport,
  type ExecutionCancellation,
  type ExecutionLease,
  type ExecutionRenewResult,
  type WorkflowEvent,
  type WorkflowRouter,
} from "@durable/core";
import type { SqliteRuntime } from "@durable/sqlite-runtime";
import type { DurableObjectStateLike } from "./storage";

/** One delivery of an execution, under a lease that the dispatcher holds. */
export type Delivery = {
  event: WorkflowEvent;
  lease: ExecutionLease;
  /** The cancellation request on the record when the dispatcher claimed the execution. */
  cancellation?: ExecutionCancellation;
  /** The delivery's slot, for a destination with `usesSlots`. */
  slot?: number;
};

export type { DeliveryReport };

/** What the dispatcher gives a destination when it connects it. */
export interface DispatcherContext {
  /** The dispatcher's Durable Object state: its ID, storage and `waitUntil`. */
  readonly ctx: DurableObjectStateLike;
  /** The `env` of the dispatcher's Durable Object, which holds the bindings. */
  readonly env: unknown;
  /** The dispatcher's runtime. A delivery in another isolate reaches it through calls. */
  readonly runtime: SqliteRuntime;
  readonly logger: Logger;
  /** How long a lease of this destination lasts unless renewed, in milliseconds. */
  readonly leaseDuration: number;
  /**
   * Extends a lease by `leaseDuration`. With `lost`, another claim holds the
   * execution: the dispatcher has freed the delivery's slot, and the delivery
   * must run no more workflow code.
   */
  renew(lease: ExecutionLease): Promise<ExecutionRenewResult>;
  /**
   * Reports how a delivery ended, under its lease, and frees its slot. Every
   * destination reports here, from the dispatcher's isolate or through a call
   * from the delivery.
   */
  settle(lease: ExecutionLease, report: DeliveryReport): Promise<void>;
}

/** Starts the deliveries of the workflows that run in one place. */
export interface Destination {
  /**
   * Whether a delivery runs outside the dispatcher's isolate, as a delivery
   * in another Worker does. Such a delivery keeps running after the instance
   * of the dispatcher that started it has stopped, so a new instance counts
   * its lease against `concurrency` until it settles or expires.
   *
   * Such a delivery also calls the dispatcher back. Cloudflare limits how
   * deep a chain of calls between Workers can go, so the dispatcher starts
   * these deliveries only from its alarm, never inside a call from another
   * delivery.
   * @default false
   */
  readonly outlivesDispatcher?: boolean;
  /**
   * Whether each delivery gets a slot number. The dispatcher gives a
   * delivery the lowest number that no other lease of a destination with
   * `usesSlots` holds, and that no `ended` call still holds. The claim
   * stores the number on the execution's row, so a new instance of the
   * dispatcher knows the slot of every lease that has not expired.
   * @default false
   */
  readonly usesSlots?: boolean;
  /**
   * Starts one delivery. The delivery reports through `settle`, or its lease
   * expires. The returned promise resolves when the dispatcher no longer has
   * to stay in memory for the delivery: at once for a delivery that runs in
   * another isolate, and when it settles for one that runs in the
   * dispatcher's own isolate.
   */
  start(delivery: Delivery): Promise<void>;
  /**
   * Called when the dispatcher stops counting a lease, so that the
   * destination can free what the delivery held. The lease may be one that
   * `start` was not given, such as one held by a delivery that an earlier
   * instance of the dispatcher started. It must not throw. When it returns a
   * promise, the lease's slot is not given to another delivery until the
   * promise settles.
   */
  ended?(lease: ExecutionLease, reason: LeaseEnd, slot?: number): void | Promise<unknown>;
}

/**
 * Why the dispatcher stopped counting a lease. `settled`: the delivery
 * reported. `lost`: the lease is no longer current, because another claim
 * took the execution or the execution was cancelled or finished. `expired`:
 * the lease ended without a report. After `lost` and `expired`, the delivery
 * may still be running.
 */
export type LeaseEnd = "settled" | "lost" | "expired";

/**
 * The limits of the deliveries of one destination. Each destination takes
 * them as its last argument, such as `toQueue(binding, { concurrency: 50 })`.
 */
export type DestinationLimits = {
  /**
   * The most deliveries of this destination that hold a lease at once.
   * @default 10
   */
  concurrency?: number;
  /**
   * How long a lease lasts unless renewed, in milliseconds.
   * @default 60_000
   */
  leaseDuration?: number;
  /**
   * The number of consecutive deliveries of one execution that may end with
   * an expired lease, such as after an eviction or a CPU limit reset. The
   * claim that would reach it records the execution `failed` with a
   * `DeliveryLimitError` instead of delivering it again.
   * @default no limit
   */
  maxExpiredDeliveries?: number;
};

/** Where the deliveries of some workflows run, and the limits of those deliveries. */
export interface WorkflowDestination<Router extends WorkflowRouter = WorkflowRouter> {
  /**
   * The workflows that run in the dispatcher's script, when they run there.
   * The type checks of the `workflows` map read it: without it, a map entry
   * could hold a router that does not have the entry's workflow.
   */
  readonly router?: Router;
  /**
   * The limits that the user passed, with this destination's own defaults
   * applied. The dispatcher applies the common defaults to the rest.
   */
  readonly limits?: DestinationLimits;
  /**
   * Added to the message of the `DeliveryLimitError` of an execution that
   * reaches `maxExpiredDeliveries`, such as why this destination's deliveries
   * end and what to change.
   */
  readonly deliveryLimitHint?: string;
  /** Called once for each instance of the dispatcher, before its first claim. */
  connect(dispatcher: DispatcherContext): Destination;
}

/**
 * The value of the `workflows` option: one destination for every workflow,
 * or a map with one destination for each workflow of `Router`. Entries that
 * hold the same destination object share its limits.
 */
export type WorkflowDestinations<Router extends WorkflowRouter = WorkflowRouter> =
  | WorkflowDestination<Router>
  | { [K in keyof Router & string]: WorkflowDestination<Pick<Router, K>> };

/**
 * Runs every delivery in the dispatcher's own isolate. One step that exceeds
 * the CPU limit resets the dispatcher and every delivery in it.
 *
 * The dispatcher stays in memory until each delivery settles, and renews
 * the delivery's lease every third of the lease duration. When a renewal
 * returns `lost`, the delivery's signal aborts. A delivery that has not
 * settled `DEFAULT_ABORT_GRACE_PERIOD` after that is abandoned: its late
 * outcome is logged and not reported.
 *
 * ```ts
 * export class Dispatcher extends DispatcherObject({ workflows: inDispatcher(router) }) {}
 * ```
 */
export function inDispatcher<Router extends WorkflowRouter>(
  router: Router,
  limits?: DestinationLimits
): WorkflowDestination<Router> {
  return {
    router,
    limits,
    connect(dispatcher) {
      const { logger } = dispatcher;
      const { storage } = dispatcher.ctx;
      const runner = new WorkflowRunner(dispatcher.runtime, { router, logger });
      return {
        async start({ event, lease, cancellation }) {
          const renewal = renewWhileRunning(lease, {
            renew: dispatcher.renew,
            interval: dispatcher.leaseDuration / 3,
            logger,
          });
          let report: DeliveryReport;
          try {
            // A step that computes without awaiting can run until Cloudflare
            // resets the object, and a reset discards the writes that are not
            // yet flushed. The claim must not be one of them: without it the
            // reset would not count as an expired delivery, and the execution
            // would be delivered again whatever `maxExpiredDeliveries` is.
            await storage.sync?.();
            const outcome = await abandonAfterAbort(
              runner.run(event, {
                lease,
                signal: renewal.signal,
                ...(cancellation ? { cancellation } : {}),
              }),
              lease,
              renewal.signal,
              { logger, gracePeriod: DEFAULT_ABORT_GRACE_PERIOD }
            );
            if (outcome === ABANDONED) return;
            report = { status: "outcome", outcome };
          } catch (error) {
            report = { status: "error", error };
          }
          // A lost lease has freed the slot already, and there is nothing to report.
          const current = await renewal.stop();
          if (current) await dispatcher.settle(current, report);
        },
      };
    },
  };
}
