import type { Logger } from "pino";
import { WorkflowService } from "@durable/cloudflare";
import { router } from "./workflows";

const silent = { info() {}, warn() {}, error() {} } as unknown as Logger;

// The second Worker script, which runs the deliveries of `ToService`.
// vitest.config.mts bundles it, and its binding DISPATCHER points at that
// class in the script under test.
export class Workflows extends WorkflowService({
  router,
  dispatcher: (env) => env.DISPATCHER,
  logger: silent,
}) {}

export default {
  fetch() {
    return new Response(null, { status: 404 });
  },
};
