import { DurableObject } from "cloudflare:workers";
import type { Logger } from "pino";
import type { ExecutionLease, WorkflowRouter } from "@durable/core";
import type { DestinationLimits, WorkflowDestination } from "./destination";
import { consoleLogger } from "./logger";
import { createStartRequest, runRemoteDelivery, type StartDeliveryRequest } from "./remote-delivery";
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
   * Stops the delivery under `lease` if the instance runs it. When it is the
   * only delivery in the instance, the instance aborts, which stops the
   * workflow code at once, a step that is waiting included. Otherwise the
   * delivery's signal aborts, and its workflow code stops at its next step.
   */
  durableStopDelivery(lease: ExecutionLease): Promise<void>;
}

const leaseKey = (lease: ExecutionLease) => `${lease.executionId}/${lease.token}`;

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
 * The pool has `concurrency` slots and a few more: the dispatcher can hold
 * one lease more than `concurrency` for a while, and a slot whose delivery
 * is being stopped stays busy until the stop returns. A reused instance
 * starts a delivery in about 22 ms, a new one in about 250 ms, and an idle
 * instance is not billed. The claim stores the slot on the execution's row,
 * so a new instance of the dispatcher knows the slot of each delivery that
 * an earlier instance started, and can stop it.
 *
 * When the dispatcher finds that the lease of a delivery is lost or
 * cancelled, or that it expired, it stops the delivery in its instance, and
 * gives the slot to no other delivery until that call returns. The instance
 * also stops the delivery itself when a reply from the dispatcher says that
 * its lease is lost or cancelled.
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
          return Promise.resolve()
            .then(() => instance(slot).durableStopDelivery(lease))
            .catch(() => {
              // Rejects when the stop aborts the instance.
            });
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
 * An instance runs any delivery that it is given. It usually runs one at a
 * time. It runs two for a short while when the dispatcher gives its slot to
 * the next delivery before the last one has ended, such as after a lease
 * that expired.
 */
export function WorkflowObject<Router extends WorkflowRouter>(
  options: WorkflowObjectOptions<Router>
): WorkflowObjectClass {
  const logger = options.logger ?? consoleLogger;

  class WorkflowObject extends DurableObject implements WorkflowObjectMethods {
    // The deliveries that this instance runs, by lease.
    #deliveries = new Map<string, AbortController>();

    async durableStartDelivery(request: StartDeliveryRequest) {
      const namespace = requireBinding(
        options.dispatcher(this.env),
        "idFromString",
        "The dispatcher namespace of WorkflowObject"
      );
      const key = leaseKey(request.lease);
      const stop = new AbortController();
      this.#deliveries.set(key, stop);
      this.ctx.waitUntil(
        runRemoteDelivery(request, {
          router: options.router,
          namespace,
          logger,
          signal: stop.signal,
          onStopped: () => this.#abortIfAlone(),
        }).finally(() => {
          if (this.#deliveries.get(key) === stop) this.#deliveries.delete(key);
        })
      );
    }

    async durableStopDelivery(lease: ExecutionLease) {
      const stop = this.#deliveries.get(leaseKey(lease));
      if (!stop) return;
      stop.abort();
      this.#abortIfAlone();
    }

    // Aborting the instance stops the workflow code at once, but it would
    // also stop the other delivery in the instance. `ctx.abort` throws.
    #abortIfAlone() {
      if (this.#deliveries.size <= 1) this.ctx.abort?.(DELIVERY_STOPPED);
    }
  }

  return WorkflowObject as unknown as WorkflowObjectClass;
}
