import { EventEmitter } from "node:events";
import { DurableObject } from "cloudflare:workers";
import type { Logger } from "pino";
import {
  DEFAULT_DISPATCHER_CONCURRENCY,
  DEFAULT_LEASE_DURATION,
  REDELIVERY_DELAY_BASE,
  type ExecutionLease,
  type MiddlewareFunction,
  type WorkflowInvoker,
  type WorkflowRouter,
} from "@durable/core";
import {
  createRoutes,
  type ObservationMiddlewareFunction,
} from "@durable/http-server";
import { SqliteRuntime } from "@durable/sqlite-runtime";
import {
  DELIVERY_STOPPED,
  createIsolatedDeliver,
  runDelivery,
  type DeliveryHost,
  type DeliveryReply,
  type DeliveryRequest,
  type DeliveryRunner,
} from "./delivery";
import { createClaimLoop } from "./claim-loop";
import { serveDeliveries, type DispatcherDeliveryMethods } from "./remote-delivery";
import type { RuntimeCall } from "./remote-runtime";
import { inDispatcher, waitForDeliveries, type WorkflowDestination } from "./destination";
import { DurableObjectSqliteDriver } from "./do-sqlite-driver";
import { consoleLogger } from "./logger";
import type { DeliveryCalls, DeliveryCallsHost } from "./queue-calls";
import type { DurableObjectNamespaceLike, DurableObjectStateLike } from "./storage";

export type DispatcherObjectOptions<Router extends WorkflowRouter> = {
  /** Where the deliveries of the workflows run, such as `inDispatcher(router)`. */
  workflows: WorkflowDestination<Router>;
  /** @default a logger that writes to `console` */
  logger?: Logger;
  /** The path prefix of the HTTP routes, such as `/durable`. @default "" */
  basePath?: `/${string}`;
  /** Runs before admission on `/trigger`. */
  middleware?: MiddlewareFunction[];
  /** Runs before `/poll`, `/wait`, `/list`, `/events` and `/cancel` read any record. */
  observationMiddleware?: ObservationMiddlewareFunction[];
  /** The longest the object holds a `/wait` request open, in milliseconds. @default 8000 */
  maxWait?: number;
  /** The maximum number of deliveries the object runs at once. @default 10 */
  concurrency?: number;
  /**
   * How long each lease lasts unless renewed, in milliseconds. `toService`
   * sets its own lease. @default 30_000
   */
  leaseDuration?: number;
  /**
   * The number of consecutive deliveries of one execution that may end with
   * an expired lease, such as after an eviction or a CPU limit reset. The
   * claim that would reach it records the execution `failed` with a
   * `DeliveryLimitError` instead of delivering it again.
   * @default no limit
   */
  maxExpiredDeliveries?: number;
};

/** `createDispatcherObject` runs every delivery of `router` in the object's own isolate. */
export type DispatcherHostOptions<Router extends WorkflowRouter> = Omit<
  DispatcherObjectOptions<Router>,
  "workflows"
> & { router: Router };

/** The shortest wait before claiming again while deliveries are in flight. */
const MIN_CLAIM_DELAY = 10;

/**
 * The longest `alarm` waits for deliveries. Cloudflare stops an alarm handler
 * after 15 minutes. Deliveries still in flight carry on after it returns.
 */
const MAX_ALARM_WAIT = 5 * 60_000;

/**
 * An alarm this close to the clock is written again when the claim time
 * moves later, instead of being left to fire early.
 */
const ALARM_MARGIN = 1_000;

/**
 * The wait before the alarm runs again after `alarm` fails. Each failure in a
 * row doubles the wait, up to `MAX_ALARM_RETRY_DELAY`.
 */
const ALARM_RETRY_DELAY = 500;
const MAX_ALARM_RETRY_DELAY = 60_000;

/**
 * Runs workflows inside one Durable Object, the dispatcher. The object's
 * SQLite storage holds the runtime, and deliveries run in the object's own
 * isolate.
 *
 * The object does not poll. After every write to the runtime it makes sure
 * the object's alarm covers the earliest time an execution can be claimed, in
 * the same turn as the write, and claims what is due. While deliveries are in
 * flight it claims again when one settles, when a write changes that time,
 * and when that time arrives. When none is in flight it stops, and the alarm
 * starts it again. If the object is evicted during a delivery, the delivery's
 * lease expires and the alarm delivers the execution again.
 *
 * With nothing left to claim, an alarm that is at most a lease ahead is left
 * to fire once. `alarm` then finds nothing to claim and sets no other alarm.
 *
 * `DispatcherObject` builds a class on it, with a choice of where deliveries
 * run. Call `createDispatcherObject` directly only to write the class
 * yourself and run every delivery in the object's own isolate:
 *
 * ```ts
 * export class Dispatcher extends DurableObject {
 *   durable = createDispatcherObject(this.ctx, { router });
 *   fetch(request: Request) { return this.durable.fetch(request); }
 *   alarm() { return this.durable.alarm(); }
 * }
 * ```
 */
export function createDispatcherObject<Router extends WorkflowRouter>(
  ctx: DurableObjectStateLike,
  options: DispatcherHostOptions<Router>
) {
  const { router, ...rest } = options;
  return createHost(ctx, undefined, { ...rest, workflows: inDispatcher(router) });
}

function validate(options: {
  concurrency: number;
  leaseDuration: number;
  maxExpiredDeliveries?: number;
}) {
  const { concurrency, leaseDuration, maxExpiredDeliveries } = options;
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    throw new RangeError("concurrency must be a positive integer");
  }
  if (!(leaseDuration > 0)) {
    throw new RangeError("leaseDuration must be positive");
  }
  if (
    maxExpiredDeliveries !== undefined &&
    !(Number.isInteger(maxExpiredDeliveries) && maxExpiredDeliveries >= 1)
  ) {
    throw new RangeError("maxExpiredDeliveries must be a positive integer");
  }
}

function createHost<Router extends WorkflowRouter>(
  ctx: DurableObjectStateLike,
  env: unknown,
  options: DispatcherObjectOptions<Router>
) {
  const logger = options.logger ?? consoleLogger;
  const concurrency = options.concurrency ?? DEFAULT_DISPATCHER_CONCURRENCY;
  const leaseDuration =
    options.workflows.leaseDuration ?? options.leaseDuration ?? DEFAULT_LEASE_DURATION;
  validate({ concurrency, leaseDuration, maxExpiredDeliveries: options.maxExpiredDeliveries });
  // The alarm that covers a lease is set this far ahead: when the lease
  // expires, plus the redelivery delay.
  const linger = leaseDuration + REDELIVERY_DELAY_BASE;
  const { storage } = ctx;

  const db = new DurableObjectSqliteDriver(storage);
  const runtime = new SqliteRuntime(db);
  const invoker: Pick<WorkflowInvoker, "workflowEndEmitter"> = {
    workflowEndEmitter: new EventEmitter(),
  };
  const loop = createClaimLoop({
    ctx,
    env,
    runtime,
    logger,
    emitter: invoker.workflowEndEmitter,
    routes: [
      {
        destination: options.workflows,
        concurrency,
        leaseDuration,
        maxExpiredDeliveries: options.maxExpiredDeliveries,
      },
    ],
    // A delivery that settles frees a slot, which no write to the runtime
    // reports when the settle fails.
    onSlotFreed: () => start(),
  });
  const routes = createRoutes({
    basePath: options.basePath,
    runtime,
    invoker,
    logger,
    middleware: options.middleware,
    observationMiddleware: options.observationMiddleware ?? [],
    maxWait: options.maxWait,
  });

  // The time the alarm is set to, null when none is set, and undefined when
  // unknown: after a restart or a failed write.
  let armedAt: number | null | undefined;
  // After `alarm` fails, the alarm is not set earlier than this.
  let retryAt = 0;
  let alarmFailures = 0;
  // The earliest claim time when it was last read.
  let claimAt: number | null | undefined;
  let requested = false;
  let nudge: (() => void) | undefined;
  let pumping: Promise<void> | undefined;

  // Makes the alarm cover the earliest claim time, and returns whether that
  // time has changed since the last call. Each alarm write is billed as a row
  // written, so the alarm is written only when the one that is set does not
  // cover that time:
  //
  // - An execution due later needs the alarm at its claim time. While a
  //   delivery is in flight, an earlier alarm is left alone if it is more
  //   than `ALARM_MARGIN` ahead of the clock: each lease renewal moves the
  //   claim time later, and the alarm sets itself again when it fires.
  // - An execution due now, which the pump of this instance is about to
  //   claim, needs the alarm only in case the instance stops first. Any alarm
  //   within a lease of the clock covers it. A claim then moves the claim
  //   time to about the same time, the end of the lease, so the admission and
  //   the claim share one write. With `strict`, or with every slot busy,
  //   nothing here is about to claim and the alarm is set to the clock.
  // - With nothing to claim, an alarm that fires within `linger` is left to
  //   fire and find nothing: that costs a request, which is less than the
  //   write that deletes it, and it covers the next execution to arrive.
  //
  // The alarm is never set to the clock itself: on Cloudflare an alarm set
  // inside the alarm handler to the handler's own scheduled time fires up to
  // a minute late, and the clock in the handler often reads that time. One
  // millisecond later fires on time.
  const arm = (strict = false) => {
    const at = runtime.executions.nextClaimAt();
    const changed = at !== claimAt;
    claimAt = at;
    const now = Date.now();
    if (at === null) {
      if (typeof armedAt === "number" && armedAt > now + linger) writeAlarm(null);
      return changed;
    }
    const due = at <= now;
    const claiming =
      due && !strict && (changed || pumping !== undefined) && loop.hasFreeSlot();
    // With every slot taken and no delivery in this isolate, nothing here
    // waits for a slot: the delivery that settles claims again, and the alarm
    // covers a delivery whose lease expires without a report.
    const parked = due && loop.waiting === 0 && !loop.hasFreeSlot();
    const target = Math.max(
      due ? now + (claiming || parked ? leaseDuration : 1) : at,
      now + 1,
      retryAt
    );
    // With nothing in flight and nothing about to be claimed, the claim time
    // stays where it is until the alarm fires.
    const moving = !strict || loop.leased() > 0;
    const covered =
      typeof armedAt === "number" &&
      armedAt <= target &&
      (due || armedAt === target || (moving && armedAt > now + ALARM_MARGIN));
    if (!covered) writeAlarm(target);
    return changed;
  };

  const writeAlarm = (at: number | null) => {
    armedAt = at;
    const write = at === null ? storage.deleteAlarm() : storage.setAlarm(at);
    write.catch((err) => {
      armedAt = undefined;
      logger.error({ err }, "Failed to set the Durable Object alarm");
    });
  };

  const pump = () => {
    requested = true;
    nudge?.();
    pumping ??= run().finally(() => {
      pumping = undefined;
    });
    return pumping;
  };

  const run = async () => {
    // Other writes may be mid-turn when a commit starts the pump.
    await Promise.resolve();
    while (requested || loop.waiting > 0) {
      requested = false;
      await loop.tick();
      // The tick has claimed what it could, so nothing is about to claim an
      // execution that is still due, unless a write has asked for another.
      arm(!requested);
      if (requested || loop.waiting === 0) continue;
      let timer: ReturnType<typeof setTimeout> | undefined;
      await new Promise<void>((resolve) => {
        nudge = resolve;
        void loop.returned().then(resolve);
        // With every slot busy, nothing can be claimed until a delivery settles.
        if (!loop.hasFreeSlot()) return;
        const at = runtime.executions.nextClaimAt();
        if (at !== null) {
          timer = setTimeout(resolve, Math.max(MIN_CLAIM_DELAY, at - Date.now()));
        }
      });
      clearTimeout(timer);
      nudge = undefined;
      // Claim again after every wait. A delivery that settles frees a slot,
      // and an execution that was due with every slot busy is still due.
      requested = true;
    }
  };

  // Claims what is due, and keeps the object in memory while it claims.
  const start = () => {
    const starting = !pumping;
    const pumped = pump();
    if (!starting) return;
    ctx.waitUntil(
      pumped.catch((err) => {
        logger.error({ err }, "Failed to claim due executions");
        // The alarm may be a lease away, and it is what runs the pump again.
        try {
          arm(true);
        } catch (err) {
          logger.error({ err }, "Failed to set the alarm after a failed claim");
        }
      })
    );
  };

  // The hook is attached after the runtime has created its tables.
  db.onCommit = () => {
    if (arm()) start();
  };

  // A new instance does not know the alarm time. If an alarm write failed
  // before an eviction, executions are due and no alarm is set, and without
  // this read nothing would claim them until the next write.
  storage
    .getAlarm()
    .then((current) => {
      // A commit or the alarm handler has set the alarm since.
      if (armedAt !== undefined || pumping) return;
      armedAt = current;
      arm(true);
    })
    .catch((err) => {
      logger.error({ err }, "Failed to read the Durable Object alarm");
    });

  return {
    runtime,
    invoker,
    /** The calls that deliveries in other isolates make, when the destination takes them. */
    calls: loop.calls,

    /** Serves the calls of the deliveries that run outside the dispatcher. */
    deliveries: serveDeliveries(runtime, loop.settle),

    /** Serves the trigger, poll, wait, list, events and cancel routes. */
    async fetch(request: Request): Promise<Response> {
      const route = routes[new URL(request.url).pathname];
      if (!route) return new Response("Not found", { status: 404 });
      if (request.method !== "POST") {
        return new Response("Method not allowed", {
          status: 405,
          headers: { allow: "POST" },
        });
      }
      return route.POST(request);
    },

    /**
     * Claims what is due, and resolves when no delivery is in flight or after
     * `MAX_ALARM_WAIT`, so the object stays in memory while deliveries run.
     *
     * Cloudflare runs a rejected alarm handler again six times and then drops
     * the alarm. So a failure here is logged and the alarm is set to a later
     * time, and `alarm` rejects only if that write fails too.
     */
    async alarm(): Promise<void> {
      // Cloudflare clears the alarm before it calls the handler.
      armedAt = null;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          pump(),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, MAX_ALARM_WAIT);
          }),
        ]);
        retryAt = 0;
        alarmFailures = 0;
        arm(true);
      } catch (err) {
        const delay = Math.min(
          MAX_ALARM_RETRY_DELAY,
          ALARM_RETRY_DELAY * 2 ** alarmFailures++
        );
        logger.error({ err, delay }, "The alarm failed, and is set to run again");
        retryAt = Date.now() + delay;
        // Unknown, so that the next write sets the alarm from the claim time.
        armedAt = undefined;
        await storage.setAlarm(retryAt);
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

// A service binding answers every property with an RPC method, so a namespace
// is recognised by its class: `DurableObjectNamespace` in `env` and
// `LoopbackDurableObjectNamespace` in `ctx.exports`.
function isNamespace(value: unknown): value is DurableObjectNamespaceLike {
  return (
    typeof value === "object" &&
    value !== null &&
    /DurableObjectNamespace$/.test(value.constructor?.name ?? "")
  );
}

/**
 * Finds the namespace of the object's own class in `ctx.exports` or `env`. A
 * namespace accepts an ID string only when the ID belongs to its class.
 */
function findOwnNamespace(
  ctx: DurableObjectStateLike,
  env: unknown
): DurableObjectNamespaceLike | undefined {
  const id = ctx.id?.toString();
  if (!id) return undefined;
  for (const bindings of [ctx.exports, env]) {
    if (typeof bindings !== "object" || bindings === null) continue;
    for (const value of Object.values(bindings)) {
      if (!isNamespace(value)) continue;
      try {
        value.idFromString(id);
      } catch {
        continue;
      }
      // An object in a jurisdiction runs its deliveries in the same one.
      const { jurisdiction } = ctx.id!;
      return jurisdiction && value.jurisdiction ? value.jurisdiction(jurisdiction) : value;
    }
  }
  return undefined;
}

/**
 * Runs each delivery in another instance of the dispatcher's class, with an
 * isolate and a CPU limit to itself. The dispatcher keeps a pool of these
 * instances, one for each delivery that runs at once, and names them after
 * its own ID. An instance that runs a delivery writes nothing to its own
 * storage: every step it records goes to the dispatcher. The dispatcher
 * waits for each delivery.
 *
 * Temporary: `toDurableObject` replaces it, with deliveries in a class of
 * their own that the dispatcher does not wait for.
 */
export function inOtherInstances<Router extends WorkflowRouter>(
  router: Router
): WorkflowDestination<Router> {
  return {
    router,
    connect(dispatcher) {
      const { ctx, runtime } = dispatcher;
      const namespace = findOwnNamespace(ctx, dispatcher.env);
      if (!namespace) {
        throw new Error(
          "DispatcherObject could not find the Durable Object namespace of its own class, " +
            "which it needs to run each delivery in its own instance. Bind the class under " +
            "durable_objects.bindings in the Worker that exports it, or pass " +
            "workflows: inDispatcher(router) to run deliveries in the object's own isolate."
        );
      }
      const id = ctx.id!.toString();
      return waitForDeliveries(
        dispatcher,
        createIsolatedDeliver({
          runtime,
          readSteps: (executionId) => runtime.heap.readSteps(executionId),
          leaseDuration: dispatcher.leaseDuration,
          // A stub stays broken after its instance aborts, so each call gets one.
          getRunner: (slot) =>
            namespace.get(namespace.idFromName(`${id}/delivery/${slot}`)) as DeliveryRunner,
        })
      );
    },
  };
}

export interface DispatcherObjectInstance<Router extends WorkflowRouter> {
  /**
   * The host: `durable.runtime` for the local SDK, stores and effects, and
   * `durable.invoker`. The first read creates the runtime's tables.
   */
  readonly durable: ReturnType<typeof createDispatcherObject<Router>>;
  /** Serves the trigger, poll, wait, list, events and cancel routes. */
  fetch(request: Request): Promise<Response>;
  /** Claims the executions that are due. */
  alarm(): Promise<void>;
}

export type DispatcherObjectClass<Router extends WorkflowRouter> = new (
  ctx: DurableObjectStateLike,
  env: any
) => DurableObject & DispatcherObjectInstance<Router>;

/**
 * Returns the class of the dispatcher, the Durable Object that holds the
 * execution records and the alarm, claims the executions that are due and
 * starts their deliveries. Export it under the `class_name` that
 * `wrangler.jsonc` binds:
 *
 * ```ts
 * export class Dispatcher extends DispatcherObject({ workflows: inDispatcher(router) }) {}
 * ```
 *
 * The class serves the HTTP routes from `fetch`, resumes executions from
 * `alarm`, and exposes the host as `durable`, such as `this.durable.runtime`
 * for the local SDK. `workflows` chooses where each delivery runs.
 */
export function DispatcherObject<Router extends WorkflowRouter>(
  options: DispatcherObjectOptions<Router>
): DispatcherObjectClass<Router> {
  const logger = options.logger ?? consoleLogger;

  class DispatcherObject
    extends DurableObject
    implements DeliveryRunner, DispatcherDeliveryMethods, DeliveryCallsHost
  {
    #host: ReturnType<typeof createDispatcherObject<Router>> | undefined;
    #delivering = false;

    // Created on first use, so that an instance that only runs a delivery
    // never creates the runtime's tables.
    get durable() {
      return (this.#host ??= createHost(this.ctx, this.env, options));
    }

    fetch(request: Request) {
      return this.durable.fetch(request);
    }

    alarm() {
      return this.durable.alarm();
    }

    durableDeliveryCall(...args: Parameters<RuntimeCall>) {
      return this.durable.deliveries.durableDeliveryCall(...args);
    }

    durableReportDelivery(lease: ExecutionLease, reply: DeliveryReply) {
      return this.durable.deliveries.durableReportDelivery(lease, reply);
    }

    // Runs a delivery for `inOtherInstances`.
    async durableRunDelivery(
      request: DeliveryRequest,
      host: DeliveryHost
    ): Promise<DeliveryReply> {
      const { router } = options.workflows;
      if (!router) throw new Error("This DispatcherObject has no workflows to run here");
      this.#delivering = true;
      try {
        return await runDelivery(request, host, {
          router,
          logger,
          onOrphaned: () => this.ctx.abort?.("The object that claimed the delivery stopped"),
        });
      } finally {
        this.#delivering = false;
      }
    }

    async durableStopDelivery() {
      if (this.#delivering) this.ctx.abort?.(DELIVERY_STOPPED);
    }

    get #calls(): DeliveryCalls {
      const { calls } = this.durable;
      if (!calls) throw new Error("This DispatcherObject's destination takes no calls from deliveries");
      return calls;
    }

    durableBeginDelivery(lease: ExecutionLease) {
      return this.#calls.begin(lease);
    }

    durableRuntimeCall(...args: Parameters<RuntimeCall>) {
      return this.#calls.call(...args);
    }

    durableRenewDelivery(lease: ExecutionLease) {
      return this.#calls.renew(lease);
    }

    durableSettleDelivery(lease: ExecutionLease, reply: DeliveryReply) {
      return this.#calls.settle(lease, reply);
    }
  }

  return DispatcherObject as unknown as DispatcherObjectClass<Router>;
}
