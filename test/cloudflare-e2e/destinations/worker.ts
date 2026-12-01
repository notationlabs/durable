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

// One dispatcher class for each destination. destinations.workerd.mts runs
// the same tests against each of them.

export class InDispatcher extends DispatcherObject<Router>({
  ...options,
  workflows: inDispatcher(router, limits),
}) {}

export class ToDurableObject extends DispatcherObject<Router>({
  ...options,
  workflows: toDurableObject((env) => env.DELIVERY_OBJECTS, limits),
}) {}

export class DeliveryObjects extends WorkflowObject({
  router,
  dispatcher: (env) => env.TO_DURABLE_OBJECT,
  logger: silent,
}) {}

// The deliveries run in the second script, deliveries.ts.
export class ToService extends DispatcherObject<Router>({
  ...options,
  workflows: toService((env) => env.WORKFLOW_SERVICE, limits),
}) {}

export class ToQueue extends DispatcherObject<Router>({
  ...options,
  workflows: toQueue((env) => env.WORKFLOW_QUEUE, limits),
}) {}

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
