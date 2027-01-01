import { EventEmitter } from "node:events";
import { DurableObject } from "cloudflare:workers";
import type { Logger } from "pino";
import {
  REDELIVERY_DELAY_BASE,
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
  type DeliveryLease,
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
   * Where the workflows run. Pass one destination for every workflow, such
   * as `inDispatcher(router)`, or a map from workflow ID to destination. With
   * a map, a trigger for a workflow that is not in the map is rejected. Each
   * destination takes its own limits, such as `concurrency`.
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
 * `createDispatcherObject` runs every delivery in the object's own isolate.
 * So it takes the limits of `inDispatcher` directly, instead of `workflows`.
 */
export type DispatcherHostOptions<Router extends WorkflowRouter> = Omit<
  DispatcherObjectOptions<Router>,
  "workflows"
> &
  DestinationLimits & { router: Router };

/** The shortest wait, in milliseconds, before the pump claims again while deliveries run. */
const MIN_CLAIM_DELAY = 10;

/**
 * The longest time, in milliseconds, that `alarm` waits for deliveries.
 * Cloudflare stops an alarm handler after 15 minutes. Deliveries that are
 * still running continue after `alarm` returns.
 */
const MAX_ALARM_WAIT = 5 * 60_000;

/**
 * When the claim time moves later, an alarm less than this many milliseconds
 * ahead of the clock is set again. An alarm further ahead is kept, and fires
 * early.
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
 * Deliveries that run outside the dispatcher's isolate start only from the
 * alarm handler, because of a Cloudflare limit. Such a delivery calls the
 * dispatcher back, and Cloudflare fails a call when its chain of calls is
 * about 15 calls deep. If the dispatcher started a delivery while it handled
 * a call from another delivery, the new delivery would join that call's
 * chain. Each delivery started this way would make the chain several calls
 * deeper. Cloudflare also adds every call that the object makes to the
 * newest request that is still open in the object, whichever code makes the
 * call. So the alarm handler claims and calls `start` in its first turn,
 * before it waits for any I/O, and it does not claim for these routes again.
 * Every other code path only sets the alarm. When an execution is due and
 * its route has a free slot, the alarm is set one millisecond ahead.
 *
 * Deliveries in the dispatcher's isolate make no calls back. For these
 * deliveries, a loop called the pump claims in the same turn as the write.
 * While deliveries are running, the pump claims again when a delivery
 * settles, when a write changes the claim time, and when the claim time
 * arrives. When no delivery is running, the pump stops, and the next alarm
 * starts it again.
 *
 * When nothing is left to claim, an alarm that is about one lease ahead is
 * not deleted. The alarm fires once, finds nothing to claim, and sets no new
 * alarm.
 *
 * `DispatcherObject` builds a Durable Object class on this function, and
 * lets you choose where deliveries run. Call `createDispatcherObject`
 * directly only if you write the class yourself. Every delivery then runs in
 * the object's own isolate:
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
  // An alarm at most this far ahead fires before the lease of any new
  // delivery expires.
  const shortestLease = Math.min(...leaseDurations);
  // When nothing is left to claim, an alarm further ahead than this is
  // deleted. The value is the longest lease plus the redelivery delay.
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
    // A delivery that settles frees its slot. If the settle fails, nothing is
    // written to the runtime, so no commit wakes the object. Wake it here.
    onSlotFreed: () => {
      try {
        wake(true);
      } catch (err) {
        logger.error({ err }, "Failed to set the alarm after a slot was freed");
      }
    },
    // The pump keeps the object in memory while the delivery runs.
    onStarted: () => start(),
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

  // The time the alarm is set to. It is null when no alarm is set. It is
  // undefined when the time is unknown, such as after a restart or a failed
  // write.
  let armedAt: number | null | undefined;
  // After `alarm` fails, the alarm is not set earlier than this.
  let retryAt = 0;
  let alarmFailures = 0;
  // The earliest claim time when it was last read.
  let claimAt: number | null | undefined;
  let requested = false;
  let nudge: (() => void) | undefined;
  let pumping: Promise<void> | undefined;
  // True while the alarm handler claims. The commit of that claim does not
  // set the alarm, because the handler sets the alarm itself after the claim.
  let alarmClaiming = false;
  // Ends the alarm handler's wait for the deliveries in this isolate.
  // Cloudflare runs the next alarm only after the handler returns, and only
  // an alarm claims for a route outside the dispatcher. So the handler stops
  // waiting when such a route can claim.
  let endAlarmWait: (() => void) | undefined;

  // Makes the alarm cover the earliest claim time, and returns whether that
  // time has changed since the last call. Cloudflare bills each alarm write
  // as a written row. So `arm` writes the alarm only when the current alarm
  // does not cover the claim time. The cases are:
  //
  // - An execution that is due later needs the alarm at its claim time.
  //   While a delivery is running, an earlier alarm is kept if it is more
  //   than `ALARM_MARGIN` ahead of the clock. Each lease renewal moves the
  //   claim time later, and the early alarm sets the alarm again when it
  //   fires.
  // - An execution that is due now, and that the pump of this instance is
  //   about to claim, needs the alarm only in case the instance stops before
  //   the claim. Any alarm within one lease of the clock covers it. The claim
  //   moves the claim time to the end of the new lease, which is about the
  //   same time. So the admission and the claim need only one alarm write.
  //   With `strict`, or when the execution's route has no free slot, the pump
  //   is not about to claim, and the alarm is set to the clock. The alarm
  //   handler then waits in the pump for the deliveries in this isolate.
  // - An execution that is due now on a route outside the dispatcher, where
  //   the route has a free slot, can be claimed only by the alarm handler. So
  //   the alarm is set to the clock. An alarm that is already at or before
  //   the clock is kept, so many writes in a row need only one alarm write.
  //   If the alarm handler is waiting for the deliveries in this isolate, it
  //   stops waiting, so that the next alarm can run.
  // - A route outside the dispatcher that has no free slot cannot claim until
  //   one of its leases ends. So its claim time is the end of its earliest
  //   lease. If a delivery settles before then, `onSlotFreed` sets the alarm.
  // - When nothing is due, an alarm within `linger` of the clock is kept. The
  //   alarm fires and finds nothing. That costs one request, which is cheaper
  //   than the write that deletes the alarm. The kept alarm also covers the
  //   next execution that arrives.
  //
  // "Set to the clock" means one millisecond after the clock. Inside the
  // alarm handler, the clock often reads the handler's own scheduled time. On
  // Cloudflare, an alarm that the handler sets to its own scheduled time
  // fires up to a minute late. An alarm one millisecond later fires on time.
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
    // A commit can start the pump while other writes in the same turn are
    // not finished, so wait for them. The wait also makes `pump` assign
    // `pumping` before the `finally` below clears it.
    await Promise.resolve();
    try {
      while (requested || loop.waiting > 0) {
        requested = false;
        await loop.tick();
        // The tick has claimed all that it could. An execution that is still
        // due will not be claimed soon, unless a write has requested another
        // tick. So `arm` is strict unless a write has requested a tick.
        arm(!requested);
        if (requested || loop.waiting === 0) continue;
        let timer: ReturnType<typeof setTimeout> | undefined;
        await new Promise<void>((resolve) => {
          nudge = resolve;
          void loop.returned().then(resolve);
          // The wait ends when a delivery returns or settles, because that
          // frees a slot. While the alarm handler waits here, no other alarm
          // can fire. So during the alarm handler, the wait also ends when a
          // route outside the dispatcher can claim. The `arm` call after the
          // wait then ends the alarm handler's wait.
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
        // Only the alarm runs the pump again, and the alarm may be a whole
        // lease away.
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
    deliveries: serveDeliveries(runtime, loop),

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
     * Claims the executions that are due and starts their deliveries. It
     * does not wait for deliveries outside the dispatcher's isolate. If some
     * routes run in the dispatcher's isolate, it then runs the pump, so that
     * the object stays in memory while those deliveries run. It resolves
     * when no such delivery is running, when a route outside the dispatcher
     * can claim, or after `MAX_ALARM_WAIT`.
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
        // Mark the alarm time as unknown, so that the next `arm` writes the
        // alarm from the claim time.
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
   * The host. Use `durable.runtime` for the local SDK, stores and effects.
   * The first read of `durable` creates the runtime's tables.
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
 * Returns the class of the dispatcher. The dispatcher is the Durable Object
 * that holds the execution records and the alarm. It claims the executions
 * that are due and starts their deliveries. Export the class under the `class_name` that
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

    async alarm() {
      try {
        this.durable;
      } catch (err) {
        // The first read of `durable` builds the host. This throws, for
        // example, when the Worker lacks a binding. Cloudflare retries a
        // rejected alarm six times and then drops it, so the due executions
        // would stay stuck after the Worker is fixed. A new alarm starts the
        // retry count again.
        await this.ctx.storage.setAlarm(Date.now() + MAX_ALARM_RETRY_DELAY);
        throw err;
      }
      return this.durable.alarm();
    }

    durableBeginDelivery(lease: DeliveryLease) {
      return this.durable.deliveries.durableBeginDelivery(lease);
    }

    durableDeliveryCall(lease: DeliveryLease, ...args: Parameters<RuntimeCall>) {
      return this.durable.deliveries.durableDeliveryCall(lease, ...args);
    }

    durableRenewDelivery(lease: DeliveryLease) {
      return this.durable.deliveries.durableRenewDelivery(lease);
    }

    durableReportDelivery(lease: DeliveryLease, reply: DeliveryReply) {
      return this.durable.deliveries.durableReportDelivery(lease, reply);
    }
  }

  return DispatcherObject as unknown as DispatcherObjectClass<Router>;
}
