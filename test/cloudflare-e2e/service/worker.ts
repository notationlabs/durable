import type { Logger } from "pino";
import { DispatcherObject, toService } from "@durable/cloudflare";
import type { Router } from "./workflows";

export { DispatcherConnection } from "@durable/cloudflare";

const silent = { info() {}, warn() {}, error() {} } as unknown as Logger;

// The script under test has no workflow code. It imports only the type of
// the router, and sends each delivery to the Worker in deliveries.ts.
export class Dispatcher extends DispatcherObject<Router>({
  workflows: toService((env) => env.WORKFLOW_SERVICE),
  logger: silent,
  basePath: "/durable",
}) {
  alarm() {
    const id = this.ctx.id.toString();
    alarmRuns.set(id, (alarmRuns.get(id) ?? 0) + 1);
    return super.alarm();
  }
}

// The number of alarm handler runs, keyed by dispatcher ID. The pool runs
// this module in the same isolate as the test file, so the test can read
// this map directly.
export const alarmRuns = new Map<string, number>();

export default {
  fetch() {
    return new Response("ok");
  },
};
