import type { Logger } from "pino";
import {
  DispatcherObject,
  WorkflowObject,
  createDispatcherObject,
  toDurableObject,
  toQueue,
  workflowQueueConsumer,
  type DurableObjectNamespaceLike,
  type DurableObjectStateLike,
} from "@durable/cloudflare";
import type { DeliveryMessage, QueueLike } from "../../../packages/cloudflare/src/queue";
import { createLocalSdk, createWorkflow } from "@durable/sdk";

export { DispatcherConnection } from "@durable/cloudflare";

// The pool runs this module in the same isolate as the test files, so the
// tests can read these counters directly.
export const live = { running: 0, peak: 0 };
export const attempts = new Map<string, number>();

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const double = createWorkflow(async function* (step, event: { params: { n: number } }) {
  const doubled = yield* step.run(() => event.params.n * 2);
  return doubled + 1;
});

const delayed = createWorkflow(async function* (step, event: { params: { ms: number } }) {
  const before = yield* step.run(() => Date.now());
  yield* step.delay(event.params.ms);
  const after = yield* step.run(() => Date.now());
  return after - before;
});

const slow = createWorkflow(async function* (step, event: { params: { n: number } }) {
  return yield* step.run(async () => {
    live.peak = Math.max(live.peak, ++live.running);
    await sleep(20);
    live.running--;
    return event.params.n;
  });
});

const child = createWorkflow(async function* (step, event: { params: { n: number } }) {
  yield* step.delay(20);
  return event.params.n * 3;
});

const parent = createWorkflow(async function* (step) {
  const { executionId } = yield* step.start("start-child", {
    workflowId: "child",
    params: { n: 7 },
  });
  return yield* step.join("join-child", executionId);
});

// On its first attempt, the step never settles. So the delivery is still
// running when the test evicts the object.
const stuckOnce = createWorkflow(async function* (step, event: { params: { key: string } }) {
  return yield* step.run(async () => {
    const attempt = (attempts.get(event.params.key) ?? 0) + 1;
    attempts.set(event.params.key, attempt);
    if (attempt === 1) await new Promise(() => {});
    return attempt;
  });
});

// The step of the `hold` workflow records here that it started. Then it
// waits, and records that it finished.
export const held = {
  started: new Set<string>(),
  finished: new Set<string>(),
  // The number of times the step function started, keyed by `key`.
  starts: new Map<string, number>(),
};
export const HOLD = 1_200;

const hold = createWorkflow(async function* (step, event: { params: { key: string } }) {
  return yield* step.run(async () => {
    held.started.add(event.params.key);
    held.starts.set(event.params.key, (held.starts.get(event.params.key) ?? 0) + 1);
    await sleep(HOLD);
    held.finished.add(event.params.key);
    return "held";
  });
});

const steps = createWorkflow(async function* (step, event: { params: { steps: number } }) {
  for (let i = 0; i < event.params.steps; i++) yield* step.run(`step-${i}`, () => i);
});

const delays = createWorkflow(async function* (step, event: { params: { delays: number } }) {
  for (let i = 0; i < event.params.delays; i++) {
    yield* step.run(`step-${i}`, () => i);
    yield* step.delay(`delay-${i}`, 200);
  }
});

export const router = { double, delayed, slow, child, parent, stuckOnce, hold, steps, delays };
export type Router = typeof router;

export const CONCURRENCY = 2;
export const SHORT_LEASE = 600;

const silent = { info() {}, warn() {}, error() {} } as unknown as Logger;

export class Workflows {
  durable;
  alarms = 0;

  constructor(ctx: DurableObjectStateLike, _env?: unknown, leaseDuration?: number) {
    this.durable = createDispatcherObject(ctx, {
      router,
      logger: silent,
      basePath: "/durable",
      concurrency: CONCURRENCY,
      leaseDuration,
    });
  }

  fetch(request: Request) {
    return this.durable.fetch(request);
  }

  async alarm() {
    this.alarms++;
    await this.durable.alarm();
  }
}

// The writes that Cloudflare bills: the rows and index entries that each SQL
// statement writes, and the alarm writes.
export const written = { rows: 0, alarmWrites: 0 };

type Cursor = { toArray(): unknown[]; rowsWritten: number };

// Wrap `ctx` so that it counts what the runtime writes. The runtime's driver
// always reads a cursor to the end with `toArray`. After `toArray`, the row
// count of the cursor is final.
function counted(ctx: DurableObjectStateLike): DurableObjectStateLike {
  const { storage } = ctx;
  return {
    id: ctx.id,
    waitUntil: (promise) => ctx.waitUntil(promise),
    storage: {
      sql: {
        exec(query, ...bindings) {
          const cursor = storage.sql.exec(query, ...bindings) as Cursor;
          return {
            toArray() {
              const rows = cursor.toArray();
              written.rows += cursor.rowsWritten;
              return rows;
            },
          };
        },
      },
      transactionSync: (closure) => storage.transactionSync(closure),
      getAlarm: () => storage.getAlarm(),
      setAlarm(at) {
        written.alarmWrites++;
        return storage.setAlarm(at);
      },
      deleteAlarm() {
        written.alarmWrites++;
        return storage.deleteAlarm();
      },
      sync: () => storage.sync?.() ?? Promise.resolve(),
    },
  };
}

export class CountedWorkflows extends Workflows {
  constructor(ctx: DurableObjectStateLike, env?: unknown) {
    super(counted(ctx), env);
  }
}

// The lease is short enough for a test to wait until it expires.
export class ShortLeaseWorkflows extends Workflows {
  constructor(ctx: DurableObjectStateLike, env?: unknown) {
    super(ctx, env, SHORT_LEASE);
  }
}

export const isolated = { constructed: 0 };

// Runs each delivery in an instance of `IsolatedDeliveries`. The lease is
// short, so that the dispatcher learns of a lost lease at a renewal soon
// enough for a test to wait for it.
export class IsolatedWorkflows extends DispatcherObject({
  workflows: toDurableObject((env) => env.ISOLATED_DELIVERIES, { leaseDuration: SHORT_LEASE }),
  logger: silent,
  basePath: "/durable",
}) {
  // An RPC method that a subclass adds. It triggers through the local SDK.
  async double(n: number) {
    const sdk = createLocalSdk<Router>(this.durable.runtime, { invoker: this.durable.invoker });
    const { executionId } = await sdk.trigger({ workflowId: "double", params: { n } });
    return executionId;
  }

  // The tables in this instance's own storage, without Cloudflare's own tables.
  tables() {
    return this.ctx.storage.sql
      .exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_cf%' ESCAPE '\\'")
      .toArray()
      .map((row) => row.name as string);
  }
}

const WorkflowObjectBase = WorkflowObject({
  router,
  logger: silent,
});

export class IsolatedDeliveries extends WorkflowObjectBase {
  started = 0;

  constructor(ctx: DurableObjectStateLike, env: unknown) {
    super(ctx, env);
    isolated.constructed++;
  }

  durableStartDelivery(...args: Parameters<InstanceType<typeof WorkflowObjectBase>["durableStartDelivery"]>) {
    this.started++;
    return super.durableStartDelivery(...args);
  }

  deliveries() {
    return this.started;
  }

  // The tables in this instance's own storage, without Cloudflare's own tables.
  tables() {
    return this.ctx.storage.sql
      .exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_cf%' ESCAPE '\\'")
      .toArray()
      .map((row) => row.name as string);
  }
}

const queued = {
  logger: silent,
  basePath: "/durable",
} as const;
const queueLimits = { concurrency: CONCURRENCY, leaseDuration: SHORT_LEASE };

// Sends each delivery to the queue that this Worker consumes.
export class QueuedWorkflows extends DispatcherObject<Router>({
  ...queued,
  workflows: toQueue((env: { DELIVERIES: QueueLike }) => env.DELIVERIES, queueLimits),
}) {}

// Keeps each message. A test then hands the message to the consumer or drops it.
export const captured: DeliveryMessage[] = [];

export class CapturedWorkflows extends DispatcherObject<Router>({
  ...queued,
  workflows: toQueue(
    () => ({
      async send(message) {
        captured.push(message);
      },
    }),
    queueLimits
  ),
}) {
  alarms = 0;

  async alarm() {
    this.alarms++;
    await super.alarm();
  }
}

export const consume = (binding: "QUEUED" | "CAPTURED") =>
  workflowQueueConsumer({
    router,
    logger: silent,
    dispatcher: (env: Record<string, unknown>) => env[binding] as DurableObjectNamespaceLike,
  });

export default {
  fetch() {
    return new Response("ok");
  },
  queue: consume("QUEUED"),
};
