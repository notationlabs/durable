import type { Logger } from "pino";
import {
  DispatcherObject,
  WorkflowObject,
  inDispatcher,
  toDurableObject,
  toQueue,
  toService,
  workflowQueueConsumer,
} from "@durable/cloudflare";
import { CONCURRENCY, router, type Router } from "./workflows";

const silent = { info() {}, warn() {}, error() {} } as unknown as Logger;
const options = { logger: silent, basePath: "/durable" } as const;
const limits = { concurrency: CONCURRENCY };

// The number of times each dispatcher's alarm handler ran, by the
// dispatcher's ID. The pool runs this module in the same isolate as the test
// file, so the test reads it directly.
export const alarmRuns = new Map<string, number>();

const countAlarm = (ctx: { id: { toString(): string } }) => {
  const id = ctx.id.toString();
  alarmRuns.set(id, (alarmRuns.get(id) ?? 0) + 1);
};

// One dispatcher class for each destination. destinations.workerd.mts runs
// the same tests against each of them.

export class InDispatcher extends DispatcherObject<Router>({
  ...options,
  workflows: inDispatcher(router, limits),
}) {
  alarm() {
    countAlarm(this.ctx);
    return super.alarm();
  }
}

export class ToDurableObject extends DispatcherObject<Router>({
  ...options,
  workflows: toDurableObject((env) => env.DELIVERY_OBJECTS, limits),
}) {
  alarm() {
    countAlarm(this.ctx);
    return super.alarm();
  }
}

export class DeliveryObjects extends WorkflowObject({
  router,
  dispatcher: (env) => env.TO_DURABLE_OBJECT,
  logger: silent,
}) {}

// The deliveries run in the second script, deliveries.ts.
export class ToService extends DispatcherObject<Router>({
  ...options,
  workflows: toService((env) => env.WORKFLOW_SERVICE, limits),
}) {
  alarm() {
    countAlarm(this.ctx);
    return super.alarm();
  }
}

export class ToQueue extends DispatcherObject<Router>({
  ...options,
  workflows: toQueue((env) => env.WORKFLOW_QUEUE, limits),
}) {
  alarm() {
    countAlarm(this.ctx);
    return super.alarm();
  }
}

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
