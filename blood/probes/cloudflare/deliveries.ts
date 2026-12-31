// The Worker that runs the workflows of dispatched.mjs in the other destinations.
import { WorkflowObject, WorkflowService, workflowQueueConsumer } from "@notation/durable/cloudflare";
import { router } from "./router";

export class Service extends WorkflowService({
  router,
  // Every delivery runs one step.
  handOverAfter: 0,
}) {}

export class Objects extends WorkflowObject({ router }) {}

export default {
  fetch: () => new Response(null, { status: 404 }),
  queue: workflowQueueConsumer({ router, dispatcher: (env: any) => env.TO_QUEUE, handOverAfter: 0 }),
};
