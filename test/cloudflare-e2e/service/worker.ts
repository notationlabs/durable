import type { Logger } from "pino";
import { DispatcherObject, toService } from "@durable/cloudflare";
import type { Router } from "./workflows";

const silent = { info() {}, warn() {}, error() {} } as unknown as Logger;

// The script under test holds no workflow code. It imports only the router's
// type, and sends each delivery to the Worker in deliveries.ts.
export class Dispatcher extends DispatcherObject<Router>({
  workflows: toService((env) => env.WORKFLOW_SERVICE),
  logger: silent,
  basePath: "/durable",
}) {}

export default {
  fetch() {
    return new Response("ok");
  },
};
