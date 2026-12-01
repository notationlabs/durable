import type { Logger } from "pino";
import { LeaseLostError, type ExecutionLease, type WorkflowRouter } from "@durable/core";
import { runDelivery } from "./delivery";
import type { WorkflowDestination } from "./destination";
import { consoleLogger } from "./logger";
import { callDispatcher, serveDeliveryCalls } from "./queue-calls";
import type { DurableObjectNamespaceLike } from "./storage";

/** The body of a message that asks the queue's consumer to run one delivery. */
export type DeliveryMessage = {
  /** The ID of the dispatcher that claimed the delivery. */
  dispatcher: string;
  lease: ExecutionLease;
};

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
  queue: (env: any) => QueueLike
): WorkflowDestination<Router> {
  return {
    connect(dispatcher) {
      const id = dispatcher.ctx.id?.toString();
      if (!id) throw new Error("toQueue needs the ID of the dispatcher's Durable Object");
      const binding = queue(dispatcher.env);
      return {
        calls: serveDeliveryCalls(dispatcher),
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

/** The attempts to report a delivery's outcome before its lease is left to expire. */
const SETTLE_ATTEMPTS = 3;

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
  /** @default a logger that writes to `console` */
  logger?: Logger;
}) {
  const logger = options.logger ?? consoleLogger;

  const run = async (body: DeliveryMessage, namespace: DurableObjectNamespaceLike) => {
    const dispatcher = callDispatcher(namespace, body.dispatcher);
    const request = await dispatcher.begin(body.lease);
    if (!request) return;
    const { lease } = request;

    const controller = new AbortController();
    const reply = await runDelivery(
      request,
      {
        call: dispatcher.call,
        // Rejects only for a lost lease. After a call that fails, the lease
        // may still be current, and the next renewal tries again.
        async ping() {
          let current: boolean;
          try {
            current = await dispatcher.renew(lease);
          } catch (err) {
            logger.error({ executionId: lease.executionId, err }, "Failed to renew lease");
            return;
          }
          if (!current) throw new LeaseLostError(lease.executionId);
        },
      },
      {
        router: options.router,
        logger,
        signal: controller.signal,
        onOrphaned: () => controller.abort(new LeaseLostError(lease.executionId)),
      }
    );

    for (let attempt = 1; ; attempt++) {
      try {
        await dispatcher.settle(lease, reply);
        return;
      } catch (err) {
        if (attempt < SETTLE_ATTEMPTS) continue;
        logger.error(
          { executionId: lease.executionId, err },
          "Failed to report the delivery's outcome; the lease will expire and the execution will be redelivered"
        );
        return;
      }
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
