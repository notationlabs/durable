import type { Logger } from "pino";
import {
  DEFAULT_ABORT_GRACE_PERIOD,
  LeaseLostError,
  WorkflowRunner,
  type ExecutionCancellation,
  type ExecutionLease,
  type ExecutionRenewResult,
  type WorkflowEvent,
  type WorkflowInvoker,
  type WorkflowRouter,
  type WorkflowRunOutcome,
} from "@durable/core";
import type { SqliteRuntime } from "@durable/sqlite-runtime";
import type { DeliveryCalls } from "./queue-calls";
import type { DurableObjectStateLike } from "./storage";

/** One delivery of an execution, under a lease that the dispatcher holds. */
export type Delivery = {
  event: WorkflowEvent;
  lease: ExecutionLease;
  /** The cancellation request on the record when the dispatcher claimed the execution. */
  cancellation?: ExecutionCancellation;
};

/**
 * How a delivery ended. `outcome` is acknowledged. `error` is not an outcome:
 * with a `WorkerExitedError` the dispatcher leaves the lease to expire, and
 * with any other error it releases the lease, so the execution is delivered
 * again after the redelivery delay.
 */
export type DeliveryReport =
  | { status: "outcome"; outcome: WorkflowRunOutcome }
  | { status: "error"; error: unknown };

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
   * Whether a delivery keeps running after the instance of the dispatcher
   * that started it has stopped, as a delivery in another Worker does. A new
   * instance of the dispatcher then counts the lease of every such delivery
   * against `concurrency` until it settles or expires.
   * @default false
   */
  readonly outlivesDispatcher?: boolean;
  /**
   * Starts one delivery. The delivery reports through `settle`, or its lease
   * expires. The returned promise resolves when the dispatcher no longer has
   * to stay in memory for the delivery: at once for a delivery that runs in
   * another isolate, and when it settles for one that runs in the
   * dispatcher's own isolate.
   */
  start(delivery: Delivery): Promise<void>;
  /**
   * Serves the calls that a delivery in another isolate makes back to the
   * dispatcher, which the dispatcher's class exposes as RPC methods.
   * @default the destination takes no calls
   */
  readonly calls?: DeliveryCalls;
}

/** The value of the `workflows` option: where the deliveries of the workflows run. */
export interface WorkflowDestination<Router extends WorkflowRouter = WorkflowRouter> {
  /** The workflows that run in the dispatcher's script, when they run there. */
  readonly router?: Router;
  /**
   * The lease of every delivery of this destination, in milliseconds. It
   * replaces the dispatcher's `leaseDuration`.
   * @default the dispatcher's `leaseDuration`
   */
  readonly leaseDuration?: number;
  /** Called once for each instance of the dispatcher, before its first claim. */
  connect(dispatcher: DispatcherContext): Destination;
}

type Deliver = WorkflowInvoker["deliver"];

const ABANDONED = Symbol("abandoned");

/**
 * Returns a destination that runs each delivery with `deliver` and waits for
 * it, so the dispatcher stays in memory until the delivery settles.
 *
 * While the delivery runs, the destination renews the lease every third of
 * the lease duration. When a renewal returns `lost`, the delivery's signal
 * aborts. A delivery that has not settled `DEFAULT_ABORT_GRACE_PERIOD` after
 * that is abandoned: its late outcome is logged and not reported.
 */
export function waitForDeliveries(dispatcher: DispatcherContext, deliver: Deliver): Destination {
  const { logger } = dispatcher;
  return {
    async start({ event, lease, cancellation }) {
      const renewal = renewWhileRunning(dispatcher, lease);
      let report: DeliveryReport;
      try {
        const outcome = await abandonAfterAbort(
          deliver(event, { lease, signal: renewal.signal, ...(cancellation ? { cancellation } : {}) }),
          lease,
          renewal.signal,
          logger
        );
        if (outcome === ABANDONED) return;
        report = { status: "outcome", outcome };
      } catch (error) {
        report = { status: "error", error };
      } finally {
        await renewal.stop();
      }
      // A lost lease has freed the slot already, and there is nothing to report.
      const current = renewal.current();
      if (current) await dispatcher.settle(current, report);
    },
  };
}

/**
 * Runs every delivery in the dispatcher's own isolate. One step that exceeds
 * the CPU limit resets the dispatcher and every delivery in it.
 *
 * ```ts
 * export class Dispatcher extends DispatcherObject({ workflows: inDispatcher(router) }) {}
 * ```
 */
export function inDispatcher<Router extends WorkflowRouter>(
  router: Router
): WorkflowDestination<Router> {
  return {
    router,
    connect(dispatcher) {
      const { storage } = dispatcher.ctx;
      const runner = new WorkflowRunner(dispatcher.runtime, {
        router,
        logger: dispatcher.logger,
      });
      return waitForDeliveries(dispatcher, async (event, options) => {
        // A step that computes without awaiting can run until Cloudflare
        // resets the object, and a reset discards the writes that are not yet
        // flushed. The claim must not be one of them: without it the reset
        // would not count as an expired delivery, and the execution would be
        // delivered again whatever `maxExpiredDeliveries` is.
        await storage.sync?.();
        return runner.run(event, options);
      });
    },
  };
}

// Renews `lease` until stopped. `signal` aborts with a `LeaseLostError` once
// a renewal returns `lost`. `stop` waits for a renewal in flight. `current`
// is the latest lease, or undefined once it is lost.
function renewWhileRunning(dispatcher: DispatcherContext, lease: ExecutionLease) {
  const controller = new AbortController();
  let current: ExecutionLease | undefined = lease;
  let pending: Promise<void> | undefined;

  const timer = setInterval(() => {
    if (pending || !current) return;
    pending = dispatcher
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
          // Keep trying: the lease stays current until another claim issues
          // a higher token, even after it expires.
          dispatcher.logger.error({ executionId: lease.executionId, err }, "Failed to renew lease");
        }
      )
      .finally(() => {
        pending = undefined;
      });
  }, dispatcher.leaseDuration / 3);

  return {
    signal: controller.signal,
    current: () => current,
    async stop() {
      clearInterval(timer);
      await pending;
    },
  };
}

// Settles with `delivery`, or with `ABANDONED` once the grace period has
// passed since `signal` aborted. An abandoned delivery's late outcome or
// rejection is logged, and never surfaces as an unhandled rejection.
function abandonAfterAbort<T>(
  delivery: Promise<T>,
  lease: ExecutionLease,
  signal: AbortSignal,
  logger: Logger
): Promise<T | typeof ABANDONED> {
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
      }, DEFAULT_ABORT_GRACE_PERIOD);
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
