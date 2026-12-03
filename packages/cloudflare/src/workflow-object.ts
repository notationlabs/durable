import { DurableObject } from "cloudflare:workers";
import type { Logger } from "pino";
import type { ExecutionLease, WorkflowRouter } from "@durable/core";
import type { DestinationLimits, WorkflowDestination } from "./destination";
import { consoleLogger } from "./logger";
import {
  checkStartProtocol,
  createStartRequest,
  runRemoteDelivery,
  type StartDeliveryRequest,
} from "./remote-delivery";
import { requireBinding, type DurableObjectNamespaceLike } from "./storage";

/** The reason a `WorkflowObject` instance aborts with when the dispatcher stops its delivery. */
export const DELIVERY_STOPPED = "The delivery was stopped";

/** The methods that a `WorkflowObject` instance serves to the dispatcher. */
export interface WorkflowObjectMethods {
  /**
   * Starts the delivery and returns without waiting for it. The delivery
   * reports its outcome to the dispatcher.
   */
  durableStartDelivery(request: StartDeliveryRequest): Promise<void>;
  /**
   * Stops the delivery under `lease` if it is the delivery that the instance
   * runs now. The instance aborts, which stops the workflow code at once, a
   * step that is waiting included. For any other lease it does nothing.
   */
  durableStopDelivery(lease: ExecutionLease): Promise<void>;
}

/**
 * Runs each delivery in an instance of a `WorkflowObject` class, with an
 * isolate and a CPU limit to itself. The dispatcher calls the instance once
 * to start the delivery and does not wait for it. The delivery renews its
 * lease every third of `leaseDuration`, writes each step to the dispatcher
 * and reports its outcome, so only the instance is billed while a step waits.
 *
 * ```ts
 * export class Dispatcher extends DispatcherObject<Router>({
 *   workflows: toDurableObject((env) => env.WORKFLOW_DO),
 * }) {}
 * ```
 *
 * The dispatcher keeps a pool of instances, named after the dispatcher's ID
 * and a slot number, such as `<dispatcher ID>/3`. Each delivery gets the
 * lowest slot that no other delivery holds, and the instances are reused.
 * Every `toDurableObject` route of the dispatcher takes slot numbers from
 * one shared set, so the pool of one namespace can grow to the sum of the
 * routes' `concurrency`. For a while it can grow beyond that, as the
 * dispatcher can hold one lease more than `concurrency`, and a claim does
 * not take the slot of a lease that expired in the same tick. A reused
 * instance starts a delivery in about 22 ms, a new one in about 250 ms, and
 * an idle instance is not billed. The claim stores the slot on the execution's row,
 * so a new instance of the dispatcher knows the slot of each delivery that
 * an earlier instance started, and can stop it.
 *
 * When the dispatcher finds that the lease of a delivery is lost or
 * cancelled, or that it expired, it sends a stop to the delivery's instance
 * and does not wait for it. The slot of a lost or cancelled lease can take
 * the next delivery at once, and that start also stops the earlier
 * delivery. A stop aborts the instance, so the next delivery in that slot
 * starts in a new instance. The instance also stops
 * the delivery itself when a reply from the dispatcher says that its lease
 * is lost or cancelled.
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
      let namespace = requireBinding(
        binding(dispatcher.env),
        "idFromName",
        "The Durable Object namespace of toDurableObject"
      );
      // A dispatcher in a jurisdiction runs its deliveries in the same one.
      if (id.jurisdiction && namespace.jurisdiction) {
        namespace = namespace.jurisdiction(id.jurisdiction);
      }
      // A stub stays broken after its instance aborts, so each call gets a new one.
      const instance = (slot: number) =>
        namespace.get(namespace.idFromName(`${dispatcherId}/${slot}`)) as WorkflowObjectMethods;

      return {
        outlivesDispatcher: true,
        usesSlots: true,
        async start(delivery) {
          await instance(delivery.slot!).durableStartDelivery({
            ...createStartRequest(dispatcher.runtime, dispatcherId, delivery),
            renewEvery: dispatcher.leaseDuration / 3,
          });
        },
        ended(lease, reason, slot) {
          if (reason === "settled" || slot === undefined) return;
          // Rejects when the stop aborts the instance.
          void instance(slot)
            .durableStopDelivery(lease)
            .catch(() => {});
        },
      };
    },
  };
}

export type WorkflowObjectOptions<Router extends WorkflowRouter> = {
  /** The workflows that this class runs. */
  router: Router;
  /** Returns the namespace of the dispatcher's Durable Object class from this object's `env`. */
  dispatcher: (env: any) => DurableObjectNamespaceLike;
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
 * export class Workflows extends WorkflowObject({
 *   router,
 *   dispatcher: (env) => env.DISPATCHER_DO,
 * }) {}
 * ```
 *
 * An instance stores nothing: every step result goes to the dispatcher. The
 * delivery runs under `ctx.waitUntil` after the call that started it has
 * returned. Its lease renewals are calls to the dispatcher, and they keep
 * the instance running while a step waits.
 *
 * An instance runs one delivery at a time. The dispatcher knows the slot of
 * every lease that has not expired, so a new start in a slot means that the
 * delivery there before has reported, or that its lease has expired or been
 * lost. The start aborts that delivery's signal, so workflow code that still
 * runs stops at its next step.
 *
 * A start from a dispatcher with another `DELIVERY_PROTOCOL` rejects with a
 * `DeliveryProtocolError`, runs nothing and leaves the delivery that runs now
 * alone. The dispatcher then releases the lease, and delivers the execution
 * again later.
 */
export function WorkflowObject<Router extends WorkflowRouter>(
  options: WorkflowObjectOptions<Router>
): WorkflowObjectClass {
  const logger = options.logger ?? consoleLogger;

  class WorkflowObject extends DurableObject implements WorkflowObjectMethods {
    #current: { lease: ExecutionLease; stop: AbortController } | undefined;

    async durableStartDelivery(request: StartDeliveryRequest) {
      const namespace = requireBinding(
        options.dispatcher(this.env),
        "idFromString",
        "The dispatcher namespace of WorkflowObject"
      );
      // Checked before the delivery that runs now is aborted.
      checkStartProtocol(request, logger);
      // A delivery that has reported, and waits only for the reply, ignores
      // the abort.
      this.#current?.stop.abort();
      const current = { lease: request.lease, stop: new AbortController() };
      this.#current = current;
      this.ctx.waitUntil(
        runRemoteDelivery(request, {
          router: options.router,
          namespace,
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
      // Throws, and stops the workflow code at once.
      this.ctx.abort?.(DELIVERY_STOPPED);
    }
  }

  return WorkflowObject as unknown as WorkflowObjectClass;
}
