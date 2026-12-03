import { EventEmitter } from "node:events";
import { DurableObject } from "cloudflare:workers";
import type { Logger } from "pino";
import {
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
import { createClaimLoop, toRoutes, type Route } from "./claim-loop";
import {
  serveDeliveries,
  type DeliveryReply,
  type DispatcherDeliveryMethods,
} from "./remote-delivery";
import type { RuntimeCall } from "./remote-runtime";
import {
  inDispatcher,
  type DestinationLimits,
  type WorkflowDestinations,
} from "./destination";
import { DurableObjectSqliteDriver } from "./do-sqlite-driver";
import { consoleLogger } from "./logger";
import type { DurableObjectStateLike } from "./storage";

export type DispatcherObjectOptions<Router extends WorkflowRouter> = {
  /**
   * Where the deliveries of the workflows run: one destination, such as
   * `inDispatcher(router)`, or a map with one destination for each workflow
   * of `Router`. With a map, a trigger of a workflow that has no entry is
   * rejected. The limits of the deliveries are options of each destination.
   */
  workflows: WorkflowDestinations<Router>;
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
};

/**
 * `createDispatcherObject` runs every delivery of `router` in the object's
 * own isolate, with the limits of `inDispatcher`.
 */
export type DispatcherHostOptions<Router extends WorkflowRouter> = Omit<
  DispatcherObjectOptions<Router>,
  "workflows"
> &
  DestinationLimits & { router: Router };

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
 * the same turn as the write. If the object is evicted during a delivery, the
 * delivery's lease expires and the alarm delivers the execution again.
 *
 * Deliveries outside the dispatcher's isolate start only from the alarm
 * handler. Such a delivery calls the dispatcher back, and Cloudflare fails a
 * call when its chain of calls is about 15 calls deep. A delivery that the
 * dispatcher starts while it handles a call from another delivery is part
 * of that call's chain, so each delivery started that way makes the chain
 * two calls deeper. Cloudflare also counts a call as part of the newest
 * request that is still open in the object, whatever code made the call. So
 * the alarm handler claims and calls `start` in its first turn, before it
 * waits for any I/O, and does not claim for these routes again. Every other
 * path only sets the alarm, one millisecond ahead when an execution is due
 * and its route has a free slot.
 *
 * Deliveries in the dispatcher's isolate make no calls back, so a pump
 * claims them in the same turn as the write. While they are in flight the
 * pump claims again when one settles, when a write changes the claim time,
 * and when that time arrives. When none is in flight it stops, and the
 * alarm starts it again.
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
  const { router, concurrency, leaseDuration, maxExpiredDeliveries, ...rest } = options;
  const workflows = inDispatcher(router, { concurrency, leaseDuration, maxExpiredDeliveries });
  return createHost(ctx, undefined, rest, toRoutes(workflows));
}

function createHost(
  ctx: DurableObjectStateLike,
  env: unknown,
  options: Omit<DispatcherObjectOptions<any>, "workflows">,
  routes: Route[]
) {
  const logger = options.logger ?? consoleLogger;
  const leaseDurations = routes.map((route) => route.limits.leaseDuration);
  // An alarm this far ahead is at or before the end of the lease of a
  // delivery that any route is about to start.
  const shortestLease = Math.min(...leaseDurations);
  // The alarm that covers a lease is set at most this far ahead: when the
  // longest lease expires, plus the redelivery delay.
  const linger = Math.max(...leaseDurations) + REDELIVERY_DELAY_BASE;
  const { storage } = ctx;

  const db = new DurableObjectSqliteDriver(storage);
  const runtime = new SqliteRuntime(db);
  rejectWorkflowsWithoutDestination(runtime, routes);
  const invoker: Pick<WorkflowInvoker, "workflowEndEmitter"> = {
    workflowEndEmitter: new EventEmitter(),
  };
  const loop = createClaimLoop({
    ctx,
    env,
    runtime,
    logger,
    emitter: invoker.workflowEndEmitter,
    routes,
    // A delivery that settles frees a slot, which no write to the runtime
    // reports when the settle fails.
    onSlotFreed: () => {
      try {
        wake(true);
      } catch (err) {
        logger.error({ err }, "Failed to set the alarm after a slot was freed");
      }
    },
  });
  const httpRoutes = createRoutes({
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
  // True while the alarm handler claims. The handler sets the alarm once
  // after the claim, so the claim's commit does not.
  let alarmClaiming = false;
  // Ends the alarm handler's wait for the deliveries in this isolate. A
  // second alarm runs only after the handler returns, so the handler stops
  // waiting when a route outside the dispatcher can claim.
  let endAlarmWait: (() => void) | undefined;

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
  //   the claim share one write. With `strict`, or when the execution's
  //   route has no free slot, nothing here is about to claim and the alarm
  //   is set to the clock. The alarm handler then waits in the pump for the
  //   deliveries in this isolate.
  // - An execution due now on a route whose deliveries run outside the
  //   dispatcher, with a free slot, is claimed only by the alarm handler, so
  //   the alarm is set to the clock. An alarm already at or behind the clock
  //   covers it, so many writes in a row share one alarm. A handler that
  //   waits for the deliveries in this isolate stops waiting, so that the
  //   next alarm can run.
  // - A route whose deliveries run outside the dispatcher and that holds
  //   every slot cannot claim before one of its leases ends, so its claim
  //   time is the end of its earliest lease. A delivery that settles before
  //   then sets the alarm through `onSlotFreed`.
  // - With nothing to claim, an alarm that fires within `linger` is left to
  //   fire and find nothing: that costs a request, which is less than the
  //   write that deletes it, and it covers the next execution to arrive.
  //
  // The alarm is never set to the clock itself: on Cloudflare an alarm set
  // inside the alarm handler to the handler's own scheduled time fires up to
  // a minute late, and the clock in the handler often reads that time. One
  // millisecond later fires on time.
  const arm = (strict = false) => {
    const { next: at, free, remote } = loop.claimTimes();
    const changed = at !== claimAt;
    claimAt = at;
    const now = Date.now();
    if (at === null) {
      if (typeof armedAt === "number" && armedAt > now + linger) writeAlarm(null);
      return changed;
    }
    const due = at <= now;
    const remoteDue = remote !== null && remote <= now;
    if (remoteDue) endAlarmWait?.();
    const claiming =
      due &&
      !strict &&
      !remoteDue &&
      (changed || pumping !== undefined) &&
      free !== null &&
      free <= now;
    const target = Math.max(
      due ? now + (claiming ? shortestLease : 1) : at,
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
    return (pumping ??= run());
  };

  const run = async () => {
    // Other writes may be mid-turn when a commit starts the pump. This await
    // also makes `pump` assign `pumping` before the `finally` below clears it.
    await Promise.resolve();
    try {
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
          // A route with every slot busy claims when a delivery returns or settles.
          // While the alarm handler waits here, no alarm can fire, so the
          // wait also ends when a route outside the dispatcher can claim.
          // The `arm` that follows then ends the handler's wait.
          const { free, remote } = loop.claimTimes();
          const at =
            endAlarmWait && remote !== null && (free === null || remote < free) ? remote : free;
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
    } finally {
      // Cleared in the same turn as the last check of `requested`, so that a
      // `pump` after that check starts a new run instead of joining this one.
      pumping = undefined;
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

  // Makes the alarm cover the claim time after a write or a freed slot, and
  // runs the pump for the deliveries in this isolate when the claim time
  // changed, or with `always`.
  const wake = (always = false) => {
    if (alarmClaiming) return;
    if ((arm() || always) && loop.hasLocalRoutes) start();
  };

  // The hook is attached after the runtime has created its tables.
  db.onCommit = () => wake();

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

    /** Serves the calls of the deliveries that run outside the dispatcher. */
    deliveries: serveDeliveries(runtime, ctx.id.toString(), loop),

    /** Serves the trigger, poll, wait, list, events and cancel routes. */
    async fetch(request: Request): Promise<Response> {
      const route = httpRoutes[new URL(request.url).pathname];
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
     * Claims what is due and starts the deliveries, without waiting for the
     * deliveries outside the dispatcher's isolate. With routes in the
     * dispatcher's isolate, it then runs the pump, so that the object stays
     * in memory while their deliveries run. It resolves when none is in
     * flight, when a route outside the dispatcher can claim, or after
     * `MAX_ALARM_WAIT`.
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
        // The claim reads and writes SQLite without waiting for I/O, so every
        // start call is made in the handler's first turn.
        alarmClaiming = true;
        try {
          await loop.tick({ remote: true });
        } finally {
          alarmClaiming = false;
        }
        if (loop.hasLocalRoutes) {
          await Promise.race([
            new Promise<void>((resolve) => {
              endAlarmWait = resolve;
              timer = setTimeout(resolve, MAX_ALARM_WAIT);
            }),
            pump(),
          ]);
        }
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
        endAlarmWait = undefined;
        clearTimeout(timer);
      }
    },
  };
}

/**
 * Makes `admit` and `start` reject a workflow that no route takes, when every
 * route has a list of workflows. No claim would ever take its executions, so
 * a parent that joined a child of that workflow would wait forever.
 */
function rejectWorkflowsWithoutDestination(runtime: SqliteRuntime, routes: Route[]) {
  if (!routes.every((route) => route.workflowIds)) return;
  const workflowIds = new Set(routes.flatMap((route) => route.workflowIds!));
  const message = (workflowId: string) =>
    `Workflow "${workflowId}" has no destination. ` +
    "Add it to the workflows option of DispatcherObject.";
  const { executions } = runtime;
  const admit = executions.admit.bind(executions);
  executions.admit = async (request) => {
    if (workflowIds.has(request.workflowId)) return admit(request);
    return { status: "rejected", code: "INVALID_EXECUTION_EVENT", message: message(request.workflowId) };
  };
  const start = executions.start.bind(executions);
  executions.start = async (request) => {
    if (workflowIds.has(request.workflowId)) return start(request);
    // `step.start` throws this to the workflow as a `WorkflowStartError`, and
    // records it, so a replay throws it again.
    return { status: "rejected", code: "INVALID_START_PARAMETERS", message: message(request.workflowId) };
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
  // Built here, so that a limit out of range throws where the class is defined.
  const routes = toRoutes(options.workflows);

  class DispatcherObject extends DurableObject implements DispatcherDeliveryMethods {
    #host: ReturnType<typeof createDispatcherObject<Router>> | undefined;

    get durable() {
      return (this.#host ??= createHost(this.ctx, this.env, options, routes));
    }

    fetch(request: Request) {
      return this.durable.fetch(request);
    }

    alarm() {
      return this.durable.alarm();
    }

    durableBeginDelivery(lease: ExecutionLease) {
      return this.durable.deliveries.durableBeginDelivery(lease);
    }

    durableDeliveryCall(lease: ExecutionLease, ...args: Parameters<RuntimeCall>) {
      return this.durable.deliveries.durableDeliveryCall(lease, ...args);
    }

    durableRenewDelivery(lease: ExecutionLease) {
      return this.durable.deliveries.durableRenewDelivery(lease);
    }

    durableReportDelivery(lease: ExecutionLease, reply: DeliveryReply) {
      return this.durable.deliveries.durableReportDelivery(lease, reply);
    }
  }

  return DispatcherObject as unknown as DispatcherObjectClass<Router>;
}
