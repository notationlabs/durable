import type { Logger } from "pino";
import { WorkflowService } from "@durable/cloudflare";
import { router } from "./workflows";

const silent = { info() {}, warn() {}, error() {} } as unknown as Logger;

// The second Worker script. It runs the deliveries of `ToService`. Its
// binding DISPATCHER points at `ToService` in the script under test.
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
