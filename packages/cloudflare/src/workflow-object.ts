import { DurableObject } from "cloudflare:workers";
import type { Logger } from "pino";
import type { ExecutionLease, WorkflowRouter } from "@durable/core";
import type { DestinationLimits, WorkflowDestination } from "./destination";
import { consoleLogger } from "./logger";
import {
  createStartRequest,
  runRemoteDelivery,
  type DispatcherDeliveryMethods,
  type StartDeliveryRequest,
} from "./remote-delivery";
import type { DurableObjectNamespaceLike } from "./storage";

/** The reason a `WorkflowObject` instance aborts with when the dispatcher stops its delivery. */
export const DELIVERY_STOPPED = "The delivery was stopped";

/** The methods that a `WorkflowObject` instance serves to the dispatcher. */
export interface WorkflowObjectMethods {
  /**
   * Starts the delivery and returns without waiting for it. The delivery
   * reports its outcome to the dispatcher. Resolves with false, and starts
   * nothing, when the instance runs another delivery.
   */
  durableStartDelivery(request: StartDeliveryRequest): Promise<boolean>;
  /**
   * Aborts the instance if it runs a delivery under `lease`, which stops the
   * workflow code at once, a step that is waiting included.
   */
  durableStopDelivery(lease: ExecutionLease): Promise<void>;
}

const leaseKey = (lease: ExecutionLease) => `${lease.executionId}:${lease.token}`;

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
 * The dispatcher keeps a pool of instances, one for each delivery in
 * flight, named after the dispatcher's ID and a slot number. An instance
 * runs one delivery at a time. When the dispatcher finds that the lease of a
 * delivery is lost or cancelled, or that it expired, it aborts the instance
 * before it uses the slot again. The instance also aborts itself when a reply
 * from the dispatcher says that its lease is lost or cancelled, as a new
 * instance of the dispatcher does not know the slots of the deliveries that
 * an earlier one started.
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
      if (!id) throw new Error("toDurableObject needs the ID of the dispatcher's Durable Object");
      const dispatcherId = id.toString();
      let namespace = binding(dispatcher.env);
      // A dispatcher in a jurisdiction runs its deliveries in the same one.
      if (id.jurisdiction && namespace.jurisdiction) {
        namespace = namespace.jurisdiction(id.jurisdiction);
      }
      // A stub stays broken after its instance aborts, so each call gets a new one.
      const instance = (slot: number) =>
        namespace.get(
          namespace.idFromName(`${dispatcherId}/delivery/${slot}`)
        ) as WorkflowObjectMethods;

      const free: number[] = [];
      let size = 0;
      const slots = new Map<string, number>();
      const acquire = () => {
        if (free.length === 0) return size++;
        free.sort((a, b) => b - a);
        return free.pop()!;
      };

      return {
        outlivesDispatcher: true,
        async start(delivery) {
          const key = leaseKey(delivery.lease);
          // The slots whose instance runs a delivery that an earlier instance
          // of the dispatcher started. They are tried again by later deliveries.
          const busy: number[] = [];
          try {
            for (;;) {
              const slot = acquire();
              slots.set(key, slot);
              const started = await instance(slot).durableStartDelivery({
                dispatcherId,
                renewEvery: dispatcher.leaseDuration / 3,
                ...createStartRequest(dispatcher.runtime, delivery),
              });
              if (started) return;
              slots.delete(key);
              busy.push(slot);
            }
          } finally {
            free.push(...busy);
          }
        },
        ended(lease, reason) {
          const key = leaseKey(lease);
          const slot = slots.get(key);
          if (slot === undefined) return;
          slots.delete(key);
          if (reason === "settled") {
            free.push(slot);
            return;
          }
          // The slot is held until the instance has stopped, so that the next
          // delivery does not arrive at an instance that is about to abort.
          void Promise.resolve()
            .then(() => instance(slot).durableStopDelivery(lease))
            .catch(() => {
              // Rejects when the stop aborts the instance. An instance that
              // cannot be reached and still runs the delivery refuses the
              // next start, and `start` tries another slot.
            })
            .finally(() => free.push(slot));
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
    // The lease of the delivery that this instance runs.
    #running: string | undefined;

    async durableStartDelivery(request: StartDeliveryRequest) {
      if (this.#running) return false;
      const namespace = options.dispatcher(this.env);
      const key = leaseKey(request.lease);
      this.#running = key;
      this.ctx.waitUntil(
        runRemoteDelivery(request, {
          router: options.router,
          logger,
          dispatcher: () =>
            namespace.get(namespace.idFromString(request.dispatcherId)) as DispatcherDeliveryMethods,
          onStopped: () => this.ctx.abort?.(DELIVERY_STOPPED),
        }).finally(() => {
          this.#running = undefined;
        })
      );
      return true;
    }

    async durableStopDelivery(lease: ExecutionLease) {
      if (this.#running === leaseKey(lease)) this.ctx.abort?.(DELIVERY_STOPPED);
    }
  }

  return WorkflowObject as unknown as WorkflowObjectClass;
}
