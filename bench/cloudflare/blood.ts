import { env } from "cloudflare:workers";
import { DispatcherObject, inDispatcher } from "../../packages/durable/dist/cloudflare.js";
import { bloodWorkflows } from "../../blood/packages/cloudflare/worker";
import module from "./.wrangler/bench.wasm";
import { mark, sizes, sleep, type Run } from "./shared";
import driver from "./worker";

export { Bench, Ledger, NativeWorkflow } from "./worker";

const workflows = bloodWorkflows(module, {
  branchConcurrency: sizes.fanOut,
  functions: {
    mark: (input: Run & { label: string }) => mark(env, input, input.label),
    sleep,
  },
});

export class BloodDispatcher extends DispatcherObject({
  workflows: inDispatcher(workflows),
  basePath: "/durable",
}) {}

export default {
  fetch(request: Request, bindings: Parameters<typeof driver.fetch>[1]) {
    const url = new URL(request.url);
    const system = url.searchParams.get("system");
    const scenario = url.searchParams.get("scenario");
    if (
      request.method !== "POST" ||
      url.pathname !== "/run" ||
      (system !== "native" && system !== "inline") ||
      !scenario ||
      !["start", "chain", "payload", "sleep", "fanout", "children"].includes(scenario)
    ) {
      return new Response("Not found", { status: 404 });
    }
    return driver.fetch(request, bindings);
  },
};
