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
   * Aborts the instance, which stops the workflow code of its delivery at
   * once, a step that is waiting included.
   */
  durableStopDelivery(): Promise<void>;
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
 * Each delivery runs in its own instance, named after the dispatcher's ID,
 * the execution's ID and the lease token. When the dispatcher finds that the
 * lease of a delivery is lost or cancelled, or that it expired, it aborts the
 * instance of that lease. The instance also aborts itself when a reply from
 * the dispatcher says that its lease is lost or cancelled.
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
      const instance = (lease: ExecutionLease) =>
        namespace.get(
          namespace.idFromName(`${dispatcherId}/${lease.executionId}/${lease.token}`)
        ) as WorkflowObjectMethods;

      return {
        outlivesDispatcher: true,
        async start(delivery) {
          await instance(delivery.lease).durableStartDelivery({
            ...createStartRequest(dispatcher.runtime, dispatcherId, delivery),
            renewEvery: dispatcher.leaseDuration / 3,
          });
        },
        ended(lease, reason) {
          if (reason === "settled") return;
          void Promise.resolve()
            .then(() => instance(lease).durableStopDelivery())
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
 */
export function WorkflowObject<Router extends WorkflowRouter>(
  options: WorkflowObjectOptions<Router>
): WorkflowObjectClass {
  const logger = options.logger ?? consoleLogger;

  class WorkflowObject extends DurableObject implements WorkflowObjectMethods {
    async durableStartDelivery(request: StartDeliveryRequest) {
      this.ctx.waitUntil(
        runRemoteDelivery(request, {
          router: options.router,
          namespace: requireBinding(
            options.dispatcher(this.env),
            "idFromString",
            "The dispatcher namespace of WorkflowObject"
          ),
          logger,
          onStopped: () => this.ctx.abort?.(DELIVERY_STOPPED),
        })
      );
    }

    async durableStopDelivery() {
      this.ctx.abort?.(DELIVERY_STOPPED);
    }
  }

  return WorkflowObject as unknown as WorkflowObjectClass;
}
