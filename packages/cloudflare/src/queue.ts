import type { Logger } from "pino";
import type { ExecutionLease, WorkflowRouter } from "@durable/core";
import type { DestinationLimits, WorkflowDestination } from "./destination";
import { consoleLogger } from "./logger";
import { runRemoteDelivery, type DispatcherDeliveryMethods } from "./remote-delivery";
import type { DurableObjectNamespaceLike } from "./storage";

/** The body of a message that asks the queue's consumer to run one delivery. */
export type DeliveryMessage = {
  /** The ID of the dispatcher that claimed the delivery. */
  dispatcher: string;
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
      const id = dispatcher.ctx.id?.toString();
      if (!id) throw new Error("toQueue needs the ID of the dispatcher's Durable Object");
      const binding = queue(dispatcher.env);
      return {
        outlivesDispatcher: true,
        async start({ lease }) {
          try {
            await binding.send({ dispatcher: id, lease });
          } catch (error) {
            // Released, so the execution is delivered again after the redelivery delay.
            await dispatcher.settle(lease, {
              status: "error",
              error: new Error("Failed to send the delivery to the queue", { cause: error }),
            });
          }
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
 */
export function workflowQueueConsumer<Env = any>(options: {
  router: WorkflowRouter;
  /** Returns the namespace of the dispatcher's class from the Worker's `env`. */
  dispatcher: (env: Env) => unknown;
  /**
   * How long a delivery runs before it hands over, in milliseconds. At the
   * next step boundary after this time, the delivery ends as suspended until
   * now, and the dispatcher sends another delivery that carries on.
   * Cloudflare stops an invocation after 15 minutes.
   * @default 600_000
   */
  handOverAfter?: number;
  /** @default a logger that writes to `console` */
  logger?: Logger;
}) {
  const logger = options.logger ?? consoleLogger;
  const handOverAfter = options.handOverAfter ?? QUEUE_HAND_OVER_AFTER;
  if (!(handOverAfter >= 0)) throw new RangeError("handOverAfter must not be negative");

  const run = async (body: DeliveryMessage, namespace: DurableObjectNamespaceLike) => {
    const dispatcher = () =>
      namespace.get(namespace.idFromString(body.dispatcher)) as DispatcherDeliveryMethods;
    const request = await dispatcher().durableBeginDelivery(body.lease);
    if (request) {
      await runRemoteDelivery(request, { router: options.router, logger, handOverAfter, dispatcher });
    }
  };

  return async (batch: { messages: readonly QueueMessageLike[] }, env: Env): Promise<void> => {
    const namespace = options.dispatcher(env) as DurableObjectNamespaceLike;
    await Promise.all(
      batch.messages.map(async (message) => {
        try {
          await run(message.body as DeliveryMessage, namespace);
          message.ack();
        } catch (err) {
          // Only the call that begins the delivery rejects here, and the
          // dispatcher refuses to begin the same lease twice.
          logger.error({ err }, "Failed to begin a queued delivery; the queue will retry it");
          message.retry();
        }
      })
    );
  };
}
