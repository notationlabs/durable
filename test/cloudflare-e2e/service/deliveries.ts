import type { Logger } from "pino";
import { WorkflowService } from "@durable/cloudflare";
import { router } from "./workflows";

const silent = { info() {}, warn() {}, error() {} } as unknown as Logger;

// The second Worker script. It has no bindings, so it reaches the dispatcher
// only through the connection that comes with each delivery.
export class Workflows extends WorkflowService({
  router,
  // Short, so that a test can see a delivery hand over.
  handOverAfter: 1_000,
  logger: silent,
}) {}

export default {
  fetch() {
    return new Response(null, { status: 404 });
  },
};
