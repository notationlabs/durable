import type { Logger } from "pino";
import type { ExecutionLease, WorkflowRouter } from "@durable/core";
import type { DestinationLimits, WorkflowDestination } from "./destination";
import { consoleLogger } from "./logger";
import {
  DELIVERY_PROTOCOL,
  DeliveryProtocolError,
  runRemoteDelivery,
  type DispatcherDeliveryMethods,
} from "./remote-delivery";
import { requireBinding, type DurableObjectNamespaceLike } from "./storage";

/** The body of a Queue message. The consumer runs one delivery for each message. */
export type DeliveryMessage = {
  /** The ID of the dispatcher that claimed the delivery. */
  dispatcherId: string;
  lease: ExecutionLease;
};

/**
 * The default `handOverAfter` of `workflowQueueConsumer`. Cloudflare stops a
 * consumer's invocation after 15 minutes.
 */
export const QUEUE_HAND_OVER_AFTER = 10 * 60_000;

/** The part of a Queue binding that the dispatcher uses. */
export interface QueueLike {
  send(message: DeliveryMessage): Promise<unknown>;
}

/**
 * Sends each delivery to a Queue, and does not wait for the delivery. A
 * Worker consumes the Queue with `workflowQueueConsumer` and runs the
 * delivery. The delivery calls the dispatcher to begin, to read and write
 * records, to renew the lease, and to report the outcome. While a step
 * waits, no Durable Object is billed.
 *
 * ```ts
 * export class Dispatcher extends DispatcherObject<Router>({
 *   workflows: toQueue((env) => env.WORKFLOW_QUEUE),
 * }) {}
 * ```
 *
 * A delivery usually starts about 0.3 s after the claim. In the worst case it
 * starts several seconds later. Cloudflare stops a consumer's invocation
 * after 15 minutes.
 */
export function toQueue<Router extends WorkflowRouter = WorkflowRouter>(
  /** Returns the Queue's producer binding from the dispatcher's `env`. */
  queue: (env: any) => QueueLike,
  limits?: DestinationLimits
): WorkflowDestination<Router> {
  return {
    limits,
    connect(dispatcher) {
      const dispatcherId = dispatcher.ctx.id.toString();
      const binding = requireBinding(queue(dispatcher.env), "send", "The Queue binding of toQueue");
      return {
        outlivesDispatcher: true,
        async start({ lease }) {
          await binding.send({ dispatcherId, lease });
        },
      };
    },
  };
}

type QueueMessageLike = {
  body: unknown;
  ack(): void;
  retry(): void;
};

/**
 * Returns the `queue` handler for a Worker that consumes the Queue of
 * `toQueue`. The handler runs the delivery of each message in the Worker's
 * invocation. For each read and write, the delivery calls the dispatcher
 * that claimed it.
 *
 * ```ts
 * export default {
 *   queue: workflowQueueConsumer({ router, dispatcher: (env) => env.DISPATCHER_DO }),
 * };
 * ```
 *
 * Set `max_batch_timeout` to 0 on the consumer, so that a message does not
 * wait for a batch to fill. Keep `max_batch_size` above 1. Cloudflare adds
 * consumers only when a batch finishes. So with a batch size of 1, a step
 * that waits holds back every delivery that is sent after it. All messages
 * of a batch run in one invocation, and share one CPU limit.
 *
 * The handler acknowledges a message once its delivery has run, whatever the
 * outcome. A delivery that stops is delivered again when its lease expires,
 * not when the Queue retries the message.
 *
 * If the dispatcher has a different `DELIVERY_PROTOCOL`, it refuses the call
 * that begins the delivery, and nothing runs. The handler logs the
 * `DeliveryProtocolError` and acknowledges the message. The dispatcher
 * releases the lease and delivers the execution again later. But if another
 * copy of the message has already begun a delivery under the lease, that
 * delivery keeps the lease.
 */
export function workflowQueueConsumer<Env = any>(options: {
  router: WorkflowRouter;
  /** Returns the namespace of the dispatcher's class from the Worker's `env`. */
  dispatcher: (env: Env) => DurableObjectNamespaceLike;
  /**
   * How long a delivery runs before it hands over, in milliseconds. At the
   * next step boundary after this time, the delivery ends as suspended until
   * now, and the dispatcher sends another delivery that carries on.
   * Cloudflare stops an invocation after 15 minutes. Must be less than
   * 900_000.
   * @default 600_000
   */
  handOverAfter?: number;
  /** @default a logger that writes to `console` */
  logger?: Logger;
}) {
  const logger = options.logger ?? consoleLogger;
  const handOverAfter = options.handOverAfter ?? QUEUE_HAND_OVER_AFTER;
  if (!(handOverAfter >= 0)) throw new RangeError("handOverAfter must not be negative");
  if (handOverAfter >= 15 * 60_000) {
    throw new RangeError(
      "handOverAfter must be less than 900_000: Cloudflare stops a consumer's invocation after 15 minutes"
    );
  }

  const run = async (body: DeliveryMessage, namespace: DurableObjectNamespaceLike) => {
    const dispatcher = () =>
      namespace.get(namespace.idFromString(body.dispatcherId)) as DispatcherDeliveryMethods;
    const request = await dispatcher().durableBeginDelivery({
      ...body.lease,
      protocol: DELIVERY_PROTOCOL,
    });
    if (request) {
      await runRemoteDelivery(request, { router: options.router, dispatcher, logger, handOverAfter });
    }
  };

  return async (batch: { messages: readonly QueueMessageLike[] }, env: Env): Promise<void> => {
    const namespace = requireBinding(
      options.dispatcher(env),
      "idFromString",
      "The dispatcher namespace of workflowQueueConsumer"
    );
    await Promise.all(
      batch.messages.map(async (message) => {
        try {
          await run(message.body as DeliveryMessage, namespace);
          message.ack();
        } catch (err) {
          // The dispatcher has released the lease, or a delivery under the
          // lease runs already. A retry would be refused again.
          if (DeliveryProtocolError.is(err)) {
            logger.error({ err }, (err as Error).message);
            message.ack();
            return;
          }
          // Only `durableBeginDelivery` can reject here, because
          // `runRemoteDelivery` never rejects. The dispatcher begins each
          // lease only once. If the first call began the delivery and only its
          // reply was lost, the retry runs nothing. The execution then waits
          // for its lease to expire, and the expired lease counts towards
          // `maxExpiredDeliveries`.
          logger.error({ err }, "Failed to begin a queued delivery; the queue will retry it");
          message.retry();
        }
      })
    );
  };
}
