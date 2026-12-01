import type { Logger } from "pino";
import { WorkflowService } from "@durable/cloudflare";
import { router } from "./workflows";

const silent = { info() {}, warn() {}, error() {} } as unknown as Logger;

// The second Worker script. vitest.config.mts bundles it, and its binding
// DISPATCHER points at the dispatcher's class in the script under test.
export class Workflows extends WorkflowService({
  router,
  dispatcher: (env) => env.DISPATCHER,
  // Short, so that a test sees a delivery hand over.
  handOverAfter: 1_000,
  logger: silent,
}) {}

export default {
  fetch() {
    return new Response(null, { status: 404 });
  },
};
