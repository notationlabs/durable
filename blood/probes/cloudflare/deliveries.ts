// The Worker that runs the workflows of dispatched.mjs in the other destinations.
import { WorkflowObject, WorkflowService, workflowQueueConsumer } from "@notation/durable/cloudflare";
import { router } from "./router";

/** A dispatcher ID says which of the classes it belongs to, so each has its own binding. */
export class Service extends WorkflowService({
  router,
  dispatcher: (env) => env.TO_SERVICE,
  // Every delivery runs one step.
  handOverAfter: 0,
}) {}

export class Objects extends WorkflowObject({ router, dispatcher: (env) => env.TO_OBJECT }) {}

export default {
  fetch: () => new Response(null, { status: 404 }),
  queue: workflowQueueConsumer({ router, dispatcher: (env: any) => env.TO_QUEUE, handOverAfter: 0 }),
};
