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

/** The body of a message that asks the queue's consumer to run one delivery. */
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
 * Sends each delivery to a Queue, and does not wait for it. A Worker that
 * consumes the Queue with `workflowQueueConsumer` runs the delivery, and
 * calls the dispatcher to begin it, to read and write, to renew the lease and
 * to report the outcome. No Durable Object is billed while a step waits.
 *
 * ```ts
 * export class Dispatcher extends DispatcherObject<Router>({
 *   workflows: toQueue((env) => env.WORKFLOW_QUEUE),
 * }) {}
 * ```
 *
 * A delivery starts about 0.3 s after the claim, and several seconds late at
 * worst. Cloudflare stops a consumer's invocation after 15 minutes.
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
 * Returns the `queue` handler of the Worker that consumes the Queue of
 * `toQueue`. The handler runs each message's delivery in the Worker's
 * invocation, and calls the dispatcher that claimed it for each read and
 * write.
 *
 * ```ts
 * export default {
 *   queue: workflowQueueConsumer({ router, dispatcher: (env) => env.DISPATCHER_DO }),
 * };
 * ```
 *
 * Set `max_batch_timeout` to 0 on the consumer, so a message does not wait
 * for a batch to fill, and leave `max_batch_size` above 1. Cloudflare adds
 * consumers only when a batch finishes, so with a batch size of 1 a step
 * that waits holds back every delivery that is sent after it. The messages
 * of a batch run in one invocation, which shares one CPU limit.
 *
 * The handler acknowledges a message once its delivery has run, whatever the
 * outcome. A delivery that stops is delivered again when its lease expires,
 * not when the Queue retries the message.
 *
 * When the dispatcher has another `DELIVERY_PROTOCOL`, it refuses the call
 * that begins the delivery, and nothing runs. The handler logs the
 * `DeliveryProtocolError` and acknowledges the message. The dispatcher
 * releases the lease, unless a delivery under the lease runs already from
 * another copy of the message, and delivers the execution again later.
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
    const dispatcher = namespace.get(
      namespace.idFromString(body.dispatcherId)
    ) as DispatcherDeliveryMethods;
    const request = await dispatcher.durableBeginDelivery({
      ...body.lease,
      protocol: DELIVERY_PROTOCOL,
    });
    if (request) {
      await runRemoteDelivery(request, { router: options.router, namespace, logger, handOverAfter });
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
          // Only the call that begins the delivery rejects here. The
          // dispatcher begins each lease once, so a retry runs nothing if the
          // first call began the delivery and only its reply was lost. In that
          // case the execution waits for its lease to expire, and the expired
          // lease counts towards `maxExpiredDeliveries`.
          logger.error({ err }, "Failed to begin a queued delivery; the queue will retry it");
          message.retry();
        }
      })
    );
  };
}
