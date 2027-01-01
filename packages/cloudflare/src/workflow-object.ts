import { DurableObject } from "cloudflare:workers";
import type { Logger } from "pino";
import type { ExecutionLease, WorkflowRouter } from "@durable/core";
import { createConnections } from "./connection";
import type { DestinationLimits, WorkflowDestination } from "./destination";
import { consoleLogger } from "./logger";
import {
  checkStartProtocol,
  createStartRequest,
  runRemoteDelivery,
  type DeliveryConnection,
  type StartDeliveryRequest,
} from "./remote-delivery";
import { requireBinding, type DurableObjectNamespaceLike } from "./storage";

/** The abort reason of a `WorkflowObject` instance when its delivery is stopped. */
export const DELIVERY_STOPPED = "The delivery was stopped";

export interface WorkflowObjectMethods {
  /**
   * Starts the delivery and returns without waiting for it. The delivery
   * reports its outcome through `dispatcher`.
   */
  durableStartDelivery(request: StartDeliveryRequest, dispatcher: DeliveryConnection): Promise<void>;
  /**
   * Stops the current delivery if it runs under `lease`, and otherwise does
   * nothing. To stop the delivery, the instance aborts. This stops the
   * workflow code at once, even in a step that is waiting.
   */
  durableStopDelivery(lease: ExecutionLease): Promise<void>;
}

/**
 * Runs each delivery in an instance of a `WorkflowObject` class. Each
 * instance has its own isolate and its own CPU limit. The dispatcher calls
 * the instance once to start the delivery, and does not wait for it. The
 * delivery renews its lease every third of `leaseDuration`, writes each step
 * to the dispatcher, and reports its outcome. So while a step waits, only
 * the instance is billed.
 *
 * ```ts
 * export class Dispatcher extends DispatcherObject<Router>({
 *   workflows: toDurableObject((env) => env.WORKFLOW_DO),
 * }) {}
 *
 * // Each delivery calls the dispatcher through this class.
 * export { DispatcherConnection } from "@notation/durable/cloudflare";
 * ```
 *
 * The dispatcher keeps a pool of instances. Each instance is named after the
 * dispatcher's ID and a slot number, for example `<dispatcher ID>/3`. Each
 * delivery gets the lowest slot that no other delivery holds, and the
 * instances are reused. All `toDurableObject` destinations of a dispatcher
 * share one set of slot numbers. So the pool of one namespace can grow to
 * the sum of the `concurrency` of those destinations. The pool can briefly
 * grow beyond that sum, because the dispatcher can hold one lease more than
 * `concurrency`, and because a claim does not take the slot of a lease that
 * expired in the same tick.
 *
 * A reused instance starts a delivery in about 22 ms, and a new instance in
 * about 250 ms. An idle instance is not billed. The claim stores the slot on
 * the execution's row. So a new dispatcher instance knows the slot of each
 * delivery that an earlier dispatcher instance started, and can stop that
 * delivery.
 *
 * When the dispatcher finds that the lease of a delivery is lost, cancelled
 * or expired, it sends a stop to the delivery's instance and does not wait
 * for the reply. The slot of a lost or cancelled lease can take the next
 * delivery at once. The start of the next delivery also stops the earlier
 * delivery. A stop aborts the instance, so the next delivery in that slot
 * starts in a new instance. The instance also stops its delivery by itself
 * when a reply from the dispatcher says that the lease is lost or cancelled.
 */
export function toDurableObject<Router extends WorkflowRouter = WorkflowRouter>(
  // Returns the namespace of the `WorkflowObject` class from the dispatcher's `env`.
  binding: (env: any) => DurableObjectNamespaceLike,
  limits?: DestinationLimits
): WorkflowDestination<Router> {
  return {
    limits,
    connect(dispatcher) {
      const { id } = dispatcher.ctx;
      const dispatcherId = id.toString();
      const connectionFor = createConnections(dispatcher.ctx);
      let namespace = requireBinding(
        binding(dispatcher.env),
        "idFromName",
        "The Durable Object namespace of toDurableObject"
      );
      // Run the deliveries in the dispatcher's jurisdiction, if it has one.
      if (id.jurisdiction && namespace.jurisdiction) {
        namespace = namespace.jurisdiction(id.jurisdiction);
      }
      // A stub stays broken after its instance aborts, so get a new stub for each call.
      const instance = (slot: number) =>
        namespace.get(namespace.idFromName(`${dispatcherId}/${slot}`)) as WorkflowObjectMethods;

      return {
        outlivesDispatcher: true,
        usesSlots: true,
        async start(delivery) {
          await instance(delivery.slot!).durableStartDelivery(
            {
              ...createStartRequest(dispatcher.runtime, delivery),
              renewEvery: dispatcher.leaseDuration / 3,
            },
            connectionFor(delivery.lease)
          );
        },
        ended(lease, reason, slot) {
          if (reason === "settled" || slot === undefined) return;
          // The call rejects when the stop aborts the instance.
          void instance(slot)
            .durableStopDelivery(lease)
            .catch(() => {});
        },
      };
    },
  };
}

export type WorkflowObjectOptions<Router extends WorkflowRouter> = {
  router: Router;
  /** @default a logger that writes to `console` */
  logger?: Logger;
};

export type WorkflowObjectClass = new (ctx: any, env: any) => DurableObject & WorkflowObjectMethods;

/**
 * Returns the Durable Object class that runs deliveries for
 * `toDurableObject`. Export it under the `class_name` that the dispatcher's
 * binding names:
 *
 * ```ts
 * export class Workflows extends WorkflowObject({ router }) {}
 * ```
 *
 * An instance stores nothing: every step result goes to the dispatcher. The
 * delivery runs under `ctx.waitUntil` after the call that started it has
 * returned. Its lease renewals are calls to the dispatcher, and they keep
 * the instance running while a step waits.
 *
 * An instance runs one delivery at a time. The dispatcher knows the slot of
 * every lease that has not expired. So when a new delivery starts in a slot,
 * the previous delivery in that slot has reported, or its lease has expired
 * or been lost. The new start aborts the signal of the previous delivery, so
 * the previous workflow code stops at its next step.
 *
 * If the start request has a different `DELIVERY_PROTOCOL`,
 * `durableStartDelivery` rejects with a `DeliveryProtocolError`. It runs
 * nothing and does not touch the current delivery. The dispatcher then
 * releases the lease and delivers the execution again later.
 */
export function WorkflowObject<Router extends WorkflowRouter>(
  options: WorkflowObjectOptions<Router>
): WorkflowObjectClass {
  const logger = options.logger ?? consoleLogger;

  class WorkflowObject extends DurableObject implements WorkflowObjectMethods {
    #current: { lease: ExecutionLease; stop: AbortController } | undefined;

    async durableStartDelivery(request: StartDeliveryRequest, dispatcher: DeliveryConnection) {
      // Check the protocol before aborting the current delivery, so that a
      // refused start leaves the current delivery running.
      checkStartProtocol(request, logger);
      // A delivery that has reported, and waits only for the reply, ignores
      // the abort.
      this.#current?.stop.abort();
      const current = { lease: request.lease, stop: new AbortController() };
      this.#current = current;
      this.ctx.waitUntil(
        runRemoteDelivery(request, {
          router: options.router,
          dispatcher: () => dispatcher,
          logger,
          signal: current.stop.signal,
          onStopped: () => {
            if (this.#current === current) this.ctx.abort?.(DELIVERY_STOPPED);
          },
        }).finally(() => {
          if (this.#current === current) this.#current = undefined;
        })
      );
    }

    async durableStopDelivery(lease: ExecutionLease) {
      const current = this.#current;
      if (current?.lease.executionId !== lease.executionId || current.lease.token !== lease.token) {
        return;
      }
      current.stop.abort();
      // `abort` throws, and stops the workflow code at once.
      this.ctx.abort?.(DELIVERY_STOPPED);
    }
  }

  return WorkflowObject as unknown as WorkflowObjectClass;
}
