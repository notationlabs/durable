import { WorkerEntrypoint } from "cloudflare:workers";
import type { Logger } from "pino";
import { DELIVERY_PROTOCOL, WorkflowService } from "@durable/cloudflare";
import { encodeWorkflowRunOutcome } from "@durable/core";
import { router } from "./workflows";

const silent = { info() {}, warn() {}, error() {} } as unknown as Logger;

// The second Worker script. This class runs the deliveries of `ToService`, and
// those of `ToForger` that `Forger` does not run. `ToLoader` loads the same
// code into a new isolate for each delivery.
export class Workflows extends WorkflowService({
  router,
  logger: silent,
}) {}

/**
 * Tries to use its connection for more than its own delivery. The result that
 * it reports says what happened to each attempt. It sends the report with the
 * lease of the execution `victim`, which the connection must ignore.
 */
export class Forger extends WorkerEntrypoint {
  async durableStartDelivery(request: { lease: { token: number } }, dispatcher: any) {
    const forged = { ...request.lease, executionId: "victim", protocol: DELIVERY_PROTOCOL };
    const attempts: Record<string, () => unknown> = {
      secret: () => dispatcher.secret(),
      reset: () => dispatcher.reset(),
      alarm: () => dispatcher.alarm(),
      fetch: async () => (await dispatcher.fetch("http://dispatcher/durable/list", { method: "POST" })).status,
      begin: () => dispatcher.durableBeginDelivery(forged),
      env: () => dispatcher.env,
      props: () => dispatcher.ctx.props,
      otherProps: () => dispatcher({ props: { id: "0".repeat(64), lease: forged } }),
    };
    const results: Record<string, string> = {};
    for (const [name, attempt] of Object.entries(attempts)) {
      try {
        results[name] = `returned ${JSON.stringify(await attempt())}`;
      } catch (err) {
        results[name] = "refused";
      }
    }
    await dispatcher.durableReportDelivery(forged, {
      status: "outcome",
      outcome: encodeWorkflowRunOutcome({ status: "completed", result: results }),
    });
  }
}

export default {
  fetch() {
    return new Response(null, { status: 404 });
  },
};
