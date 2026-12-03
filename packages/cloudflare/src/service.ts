import { WorkerEntrypoint } from "cloudflare:workers";
import type { Logger } from "pino";
import type { WorkflowRouter } from "@durable/core";
import type { DestinationLimits, WorkflowDestination } from "./destination";
import { consoleLogger } from "./logger";
import {
  checkStartProtocol,
  createStartRequest,
  runRemoteDelivery,
  type DeliveryStarter,
  type StartDeliveryRequest,
} from "./remote-delivery";
import { requireBinding, type DurableObjectNamespaceLike } from "./storage";

/**
 * The lease duration of a service delivery, in milliseconds. The lease is
 * not renewed. Cloudflare stops a Worker 30 s after the call that started
 * the Worker has returned. So the lease ends a little after the delivery
 * must have stopped.
 */
export const SERVICE_LEASE_DURATION = 35_000;

/**
 * The default `maxExpiredDeliveries` of a service delivery. A step that runs
 * longer than 30 s is stopped on every delivery. This limit makes the
 * execution fail, instead of being delivered again forever.
 */
export const SERVICE_MAX_EXPIRED_DELIVERIES = 3;

/**
 * The default `handOverAfter` of `WorkflowService`. A delivery that has run
 * for 15 s hands over before it starts another step, so every step has at
 * least 15 s before Cloudflare stops the delivery at 30 s.
 */
export const SERVICE_HAND_OVER_AFTER = 15_000;

const SERVICE_DELIVERY_LIMIT_HINT =
  "Cloudflare stops a service delivery after 30 s, so a step that runs for longer never " +
  "finishes. Give the workflow another destination, such as toQueue or toDurableObject";

/**
 * Runs each delivery in a stateless Worker, through a service binding to a
 * `WorkflowService` entrypoint. The dispatcher calls the entrypoint once to
 * start the delivery and does not wait for it. A delivery runs for at most
 * 30 s. Its lease lasts 35 s and is not renewed. `maxExpiredDeliveries` is 3
 * by default. When an execution reaches that limit, the message of its
 * `DeliveryLimitError` mentions the 30 s limit.
 *
 * ```ts
 * export class Dispatcher extends DispatcherObject<Router>({
 *   workflows: toService((env) => env.WORKFLOW_SERVICE),
 * }) {}
 * ```
 */
export function toService<Router extends WorkflowRouter = WorkflowRouter>(
  // Returns the service binding from the dispatcher's `env`.
  binding: (env: any) => DeliveryStarter,
  limits?: Omit<DestinationLimits, "leaseDuration">
): WorkflowDestination<Router> {
  return {
    limits: {
      ...limits,
      maxExpiredDeliveries: limits?.maxExpiredDeliveries ?? SERVICE_MAX_EXPIRED_DELIVERIES,
      leaseDuration: SERVICE_LEASE_DURATION,
    },
    deliveryLimitHint: SERVICE_DELIVERY_LIMIT_HINT,
    connect(dispatcher) {
      const dispatcherId = dispatcher.ctx.id.toString();
      const service = requireBinding(
        binding(dispatcher.env),
        "durableStartDelivery",
        "The service binding of toService"
      );
      return {
        outlivesDispatcher: true,
        async start(delivery) {
          await service.durableStartDelivery(
            createStartRequest(dispatcher.runtime, dispatcherId, delivery)
          );
        },
      };
    },
  };
}

export type WorkflowServiceOptions<Router extends WorkflowRouter> = {
  router: Router;
  /**
   * Returns the namespace of the dispatcher's Durable Object class from this
   * Worker's `env`. The binding names the dispatcher's script with `script_name`.
   */
  dispatcher: (env: any) => DurableObjectNamespaceLike;
  /**
   * How long a delivery runs before it hands over, in milliseconds. At the
   * next step boundary after this time, the delivery ends as suspended until
   * now, and the dispatcher starts another delivery that carries on.
   * Cloudflare stops a delivery after 30 s, so a step that starts before
   * this time has at least 30 s minus `handOverAfter` to finish. Must be
   * less than 30_000.
   * @default 15_000
   */
  handOverAfter?: number;
  /** @default a logger that writes to `console` */
  logger?: Logger;
};

export type WorkflowServiceClass = new (ctx: any, env: any) => WorkerEntrypoint & DeliveryStarter;

/**
 * Returns the entrypoint class of a Worker that runs deliveries for
 * `toService`. Export it under the `entrypoint` that the dispatcher's service
 * binding names:
 *
 * ```ts
 * export class Workflows extends WorkflowService({
 *   router,
 *   dispatcher: (env) => env.DISPATCHER_DO,
 * }) {}
 * ```
 *
 * Each delivery keeps running after the call that started it has returned.
 * Cloudflare stops the delivery 30 s after that. A stopped delivery reports
 * nothing, and the dispatcher starts the execution again when the lease
 * expires. So that a workflow can run for longer than 30 s, a delivery
 * hands over after `handOverAfter`.
 *
 * If the start request has a different `DELIVERY_PROTOCOL`,
 * `durableStartDelivery` rejects with a `DeliveryProtocolError` and runs
 * nothing. The dispatcher then releases the
 * lease, and delivers the execution again later.
 */
export function WorkflowService<Router extends WorkflowRouter>(
  options: WorkflowServiceOptions<Router>
): WorkflowServiceClass {
  const logger = options.logger ?? consoleLogger;
  const handOverAfter = options.handOverAfter ?? SERVICE_HAND_OVER_AFTER;
  if (!(handOverAfter >= 0)) throw new RangeError("handOverAfter must not be negative");
  if (handOverAfter >= 30_000) {
    throw new RangeError(
      "handOverAfter must be less than 30_000: Cloudflare stops a service delivery after 30 s"
    );
  }

  class WorkflowService extends WorkerEntrypoint implements DeliveryStarter {
    async durableStartDelivery(request: StartDeliveryRequest) {
      const namespace = requireBinding(
        options.dispatcher(this.env),
        "idFromString",
        "The dispatcher namespace of WorkflowService"
      );
      checkStartProtocol(request, logger);
      this.ctx.waitUntil(
        runRemoteDelivery(request, {
          router: options.router,
          namespace,
          logger,
          handOverAfter,
        })
      );
    }
  }

  return WorkflowService;
}
