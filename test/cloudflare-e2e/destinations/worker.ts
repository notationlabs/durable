import type { Logger } from "pino";
import {
  DispatcherObject,
  WorkflowObject,
  inDispatcher,
  toDurableObject,
  toQueue,
  toService,
  workflowQueueConsumer,
  type DispatcherObjectClass,
  type DurableObjectStateLike,
} from "@durable/cloudflare";
import { CONCURRENCY, router, type Router } from "./workflows";

const silent = { info() {}, warn() {}, error() {} } as unknown as Logger;
const options = { logger: silent, basePath: "/durable" } as const;
const limits = { concurrency: CONCURRENCY };

export { DispatcherConnection } from "@durable/cloudflare";

// The number of alarm handler runs, keyed by dispatcher ID. The pool runs
// this module in the same isolate as the test file, so the test can read
// this map directly.
export const alarmRuns = new Map<string, number>();

/** Counts the alarms of a dispatcher class, and lets a test reset the object. */
function observed<Class extends new (...args: any[]) => InstanceType<DispatcherObjectClass<Router>>>(
  Dispatcher: Class
) {
  return class extends Dispatcher {
    alarm() {
      const id = (this.ctx as DurableObjectStateLike).id.toString();
      alarmRuns.set(id, (alarmRuns.get(id) ?? 0) + 1);
      return super.alarm();
    }

    reset() {
      (this.ctx as DurableObjectStateLike).abort!("reset by the test");
    }

    secret() {
      return "a method of the dispatcher's own class";
    }
  };
}

export class InDispatcher extends observed(DispatcherObject<Router>({
  ...options,
  workflows: inDispatcher(router, limits),
})) {}

export class ToDurableObject extends observed(DispatcherObject<Router>({
  ...options,
  workflows: toDurableObject((env) => env.DELIVERY_OBJECTS, limits),
})) {}

export class DeliveryObjects extends WorkflowObject({
  router,
  logger: silent,
}) {}

// The deliveries of `ToService` run in the second script, deliveries.ts.
export class ToService extends observed(DispatcherObject<Router>({
  ...options,
  workflows: toService((env) => env.WORKFLOW_SERVICE, limits),
})) {}

// Runs each delivery in a new isolate, which has no bindings and no network.
// In local workerd, a Worker from `LOADER.load` stops when the dispatcher is reset.
export class ToLoader extends observed(DispatcherObject<Router>({
  ...options,
  workflows: toService(
    (env) =>
      env.LOADER.get(crypto.randomUUID(), () => ({
        compatibilityDate: "2026-10-15",
        compatibilityFlags: ["nodejs_compat"],
        mainModule: "deliveries.js",
        modules: { "deliveries.js": env.DELIVERIES_CODE },
        globalOutbound: null,
      })).getEntrypoint("Workflows"),
    limits
  ),
})) {}

// Runs the workflow `steps` in `Forger`, an entrypoint that misuses its connection.
export class ToForger extends observed(DispatcherObject<Router>({
  ...options,
  workflows: toService(
    (env, { workflowId }) => (workflowId === "steps" ? env.FORGER : env.WORKFLOW_SERVICE),
    limits
  ),
})) {}

export class ToQueue extends observed(DispatcherObject<Router>({
  ...options,
  workflows: toQueue((env) => env.WORKFLOW_QUEUE, limits),
})) {}

export default {
  fetch() {
    return new Response("ok");
  },
  queue: workflowQueueConsumer({
    router,
    dispatcher: (env: { TO_QUEUE: never }) => env.TO_QUEUE,
    logger: silent,
  }),
};
