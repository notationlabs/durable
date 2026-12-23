import { workflowQueueConsumer, type DeliveryMessage } from "../../packages/durable/dist/cloudflare.js";
import { router } from "./durable";
import { ledgerOf } from "./remote";
import type { Ledger, Namespace } from "./shared";

type Env = { LEDGER: Namespace<Ledger> };
type Batch = Parameters<ReturnType<typeof workflowQueueConsumer>>[0];

const consume = workflowQueueConsumer({ router, dispatcher: (env: any) => env.QUEUE });

// After a batch has run, report to each dispatcher's `Ledger` how many
// messages the batch held for that dispatcher. Count the invocation only on
// the dispatcher of the first message.
export default {
  async queue(batch: Batch, env: Env) {
    await consume(batch, env);
    const messages = new Map<string, number>();
    for (const message of batch.messages) {
      const { dispatcherId } = message.body as DeliveryMessage;
      messages.set(dispatcherId, (messages.get(dispatcherId) ?? 0) + 1);
    }
    let invocations = 1;
    for (const [dispatcherId, count] of messages) {
      await ledgerOf(env.LEDGER, dispatcherId)
        .add({ messages: count, invocations })
        .catch(() => {});
      invocations = 0;
    }
  },
};
