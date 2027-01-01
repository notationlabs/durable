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
  type DeliveryEvent,
  type WorkflowRouter,
} from "@durable/core";
import type { SqliteRuntime } from "@durable/sqlite-runtime";
import type { DurableObjectStateLike } from "./storage";

export type Delivery = {
  event: DeliveryEvent;
  lease: ExecutionLease;
  /** Set when the execution already had a cancellation request at the time of the claim. */
  cancellation?: ExecutionCancellation;
  /** Set only for a destination with `usesSlots`. */
  slot?: number;
};

export type { DeliveryReport };

/** Passed to `WorkflowDestination.connect`. */
export interface DispatcherContext {
  /** The dispatcher's Durable Object state, such as its ID, storage and exports. */
  readonly ctx: DurableObjectStateLike;
  /** The `env` of the dispatcher's Durable Object, which holds the bindings. */
  readonly env: unknown;
  /**
   * The dispatcher's runtime. A delivery that runs in another isolate uses
   * this runtime through RPC calls to the dispatcher.
   */
  readonly runtime: SqliteRuntime;
  readonly logger: Logger;
  /** How long a lease of this destination lasts unless renewed, in milliseconds. */
  readonly leaseDuration: number;
  /**
   * Extends the lease by `leaseDuration`. If the result is `lost`, another
   * claim holds the execution. The dispatcher has then freed the delivery's
   * slot, and the delivery must not run any more workflow code.
   */
  renew(lease: ExecutionLease): Promise<ExecutionRenewResult>;
  /**
   * Reports how the delivery ended, and frees its slot. Every destination
   * calls `settle`. A delivery in the dispatcher's isolate calls it directly.
   * A delivery in another isolate calls it through RPC.
   */
  settle(lease: ExecutionLease, report: DeliveryReport): Promise<void>;
}

/** Starts deliveries. `WorkflowDestination.connect` returns it. */
export interface Destination {
  /**
   * Set to `true` if a delivery runs outside the dispatcher's isolate, for
   * example in another Worker. Such a delivery keeps running after the
   * dispatcher instance that started it stops. So a new dispatcher instance
   * counts the delivery's lease against `concurrency` until the delivery
   * settles or the lease expires.
   *
   * Such a delivery also makes calls back to the dispatcher. Cloudflare
   * limits the depth of a chain of calls between Workers. So the dispatcher
   * starts these deliveries only from its alarm, and never during a call
   * from another delivery.
   * @default false
   */
  readonly outlivesDispatcher?: boolean;
  /**
   * Set to `true` to give each delivery a slot number. The dispatcher picks
   * the lowest number that no other lease with a slot holds. The claim stores
   * the slot number on the execution's row. A new dispatcher instance can
   * then find the slot of every lease that has not expired.
   * @default false
   */
  readonly usesSlots?: boolean;
  /**
   * Starts one delivery. The delivery must call `settle`, or else its lease
   * expires. The dispatcher stays in memory until the returned promise
   * resolves. For a delivery in another isolate, resolve the promise at
   * once. For a delivery in the dispatcher's isolate, resolve it when the
   * delivery settles.
   */
  start(delivery: Delivery): Promise<void>;
  /**
   * Called when the dispatcher stops counting a lease. The destination can
   * free the resources of the delivery here. The lease may belong to a
   * delivery that an earlier dispatcher instance started, so `start` may not
   * have seen this lease. `ended` must not throw. After `ended` returns, the
   * dispatcher can give the lease's slot to another delivery.
   */
  ended?(lease: ExecutionLease, reason: LeaseEnd, slot?: number): void;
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
 * Each destination function takes these limits as its last argument, for
 * example `toQueue(binding, { concurrency: 50 })`.
 */
export type DestinationLimits = {
  /**
   * The maximum number of deliveries of this destination that hold a lease
   * at the same time.
   * @default 10
   */
  concurrency?: number;
  /**
   * How long a lease lasts unless renewed, in milliseconds.
   * @default 60_000
   */
  leaseDuration?: number;
  /**
   * The maximum number of consecutive deliveries of one execution that can
   * end with an expired lease, for example after an eviction or a CPU limit
   * reset. If a claim would reach this number, the claim records the
   * execution as `failed` with a `DeliveryLimitError`, and the execution is
   * not delivered again.
   * @default no limit
   */
  maxExpiredDeliveries?: number;
};

/** Says where the deliveries of some workflows run, and with which limits. */
export interface WorkflowDestination<Router extends WorkflowRouter = WorkflowRouter> {
  /**
   * Set only when the workflows run in the dispatcher's script. The type of
   * the `workflows` map uses this field. Without it, a map entry could hold a
   * router that does not contain the entry's workflow.
   */
  readonly router?: Router;
  /**
   * The limits that the user passed, with this destination's own defaults
   * applied. The dispatcher applies the common defaults to the rest.
   */
  readonly limits?: DestinationLimits;
  /**
   * Text that is added to the message of a `DeliveryLimitError`. Use it to
   * say why deliveries of this destination can end with an expired lease,
   * and what the user can change.
   */
  readonly deliveryLimitHint?: string;
  /** Each dispatcher instance calls `connect` once, before its first claim. */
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
 * Runs every delivery in the dispatcher's own isolate. If one step exceeds
 * the CPU limit, Cloudflare resets the dispatcher and every delivery in it.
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
            // Flush the claim before the workflow runs. A step that never
            // awaits can run until Cloudflare resets the object, and the reset
            // discards writes that are not flushed yet. If the claim were
            // lost, the reset would not count as an expired delivery. The
            // execution would then be delivered again without limit, whatever
            // `maxExpiredDeliveries` is.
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
          // `stop` returns no lease if the lease was lost. The slot is then
          // already free, and there is nothing to report.
          const current = await renewal.stop();
          if (current) await dispatcher.settle(current, report);
        },
      };
    },
  };
}
