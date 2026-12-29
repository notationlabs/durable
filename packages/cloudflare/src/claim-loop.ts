import type { EventEmitter } from "node:events";
import type { Logger } from "pino";
import {
  DEFAULT_DISPATCHER_CONCURRENCY,
  DeliveryLimitError,
  emitExecutionEnd,
  isPrunedExecution,
  isTerminalExecutionStatus,
  settleDelivery,
  warnLeaseLost,
  type ExecutionLease,
  type ExecutionRecord,
} from "@durable/core";
import type { LeaseStatus, SqliteRuntime } from "@durable/sqlite-runtime";
import type {
  Delivery,
  Destination,
  DispatcherContext,
  DeliveryReport,
  LeaseEnd,
  WorkflowDestination,
  WorkflowDestinations,
} from "./destination";
import type { DurableObjectStateLike } from "./storage";

/** The lease duration, in milliseconds, for a destination that does not set `leaseDuration`. */
export const DEFAULT_DESTINATION_LEASE_DURATION = 60_000;

export type Route = {
  destination: WorkflowDestination<any>;
  /** The destination's limits, with the defaults applied. */
  limits: {
    /** The most deliveries of this destination that hold a lease at once. */
    concurrency: number;
    leaseDuration: number;
    maxExpiredDeliveries?: number;
  };
  /** The workflows whose deliveries this route starts. @default every workflow */
  workflowIds?: readonly string[];
};

/**
 * Turns the `workflows` option into routes, with the defaults applied to
 * each destination's limits. In a map, the workflows that share one
 * destination object get one route, so they share one `concurrency`.
 * Throws a `RangeError` for a limit that is out of range.
 */
export function toRoutes(workflows: WorkflowDestinations<any>): Route[] {
  if (isDestination(workflows)) return [toRoute(workflows)];
  const workflowIds = new Map<WorkflowDestination<any>, string[]>();
  for (const [workflowId, destination] of Object.entries(workflows)) {
    if (!isDestination(destination)) {
      throw new TypeError(`The destination of workflow "${workflowId}" has no connect method`);
    }
    const ids = workflowIds.get(destination) ?? [];
    ids.push(workflowId);
    workflowIds.set(destination, ids);
  }
  return [...workflowIds].map(([destination, ids]) => toRoute(destination, ids));
}

// A destination has a `connect` method. A map of destinations can have a
// `connect` key, but its value is a destination, not a function.
function isDestination(value: unknown): value is WorkflowDestination<any> {
  return typeof (value as WorkflowDestination | undefined)?.connect === "function";
}

function toRoute(destination: WorkflowDestination<any>, workflowIds?: string[]): Route {
  const {
    concurrency = DEFAULT_DISPATCHER_CONCURRENCY,
    leaseDuration = DEFAULT_DESTINATION_LEASE_DURATION,
    maxExpiredDeliveries,
  } = destination.limits ?? {};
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
  return {
    destination,
    limits: {
      concurrency,
      leaseDuration,
      ...(maxExpiredDeliveries !== undefined ? { maxExpiredDeliveries } : {}),
    },
    ...(workflowIds ? { workflowIds } : {}),
  };
}

type ConnectedRoute = Route & { started: Destination; claiming: number };

// Whether the deliveries of `route` run outside the dispatcher's isolate, so
// that they can outlive the instance of the dispatcher that started them.
const outlives = (route: ConnectedRoute) => route.started.outlivesDispatcher === true;

type Held = {
  token: number;
  expiresAt: number;
  /**
   * The route that counts this lease against its `concurrency`. It is
   * undefined when no route counts the lease. This is the case for a lease
   * that only keeps its slot busy. It is also the case for a lease without a
   * slot whose delivery runs outside the dispatcher, when a deploy has since
   * moved the workflow into the dispatcher, such as to `inDispatcher`.
   */
  route?: ConnectedRoute;
  slot?: number;
  /** The lease duration that the claim stored on the row. Each renewal extends the lease by this duration. */
  duration?: number;
};

export type ClaimLoop = ReturnType<typeof createClaimLoop>;

/**
 * Claims the executions that are due and hands each lease to the destination
 * of its route. Every delivery reports through `settle`, wherever it runs.
 *
 * The loop counts the leases it has handed out and that have not settled,
 * expired or been lost. Each route claims only while it has fewer than its
 * `concurrency`. `onSlotFreed` is called when a lease stops counting, so that
 * the dispatcher claims again.
 *
 * A delivery in another isolate can outlive the instance of the dispatcher
 * that started it. So at start-up, the loop reads every lease on the records
 * that has not expired. If the lease's destination runs deliveries outside
 * the dispatcher, the loop counts the lease and its slot. For any other
 * lease with a slot, the loop only keeps the slot busy. An example is the
 * lease of a workflow that a deploy moved from `toDurableObject` into the
 * dispatcher.
 *
 * A renewal extends a lease by the duration that its claim stored on the
 * row. So when a deploy moves a workflow to another destination, a running
 * delivery keeps the lease duration that it renews for.
 *
 * `tick` claims for destinations outside the dispatcher only when it is
 * called with `remote: true`. The dispatcher does this only from its alarm.
 */
export function createClaimLoop(params: {
  ctx: DurableObjectStateLike;
  env: unknown;
  runtime: SqliteRuntime;
  logger: Logger;
  emitter: EventEmitter;
  routes: Route[];
  onSlotFreed: () => void;
  /** Called when an execution was claimed as it was admitted, and its delivery has started. */
  onStarted: () => void;
}) {
  const { runtime, logger, emitter, onSlotFreed, onStarted } = params;
  const { executions } = runtime;
  const held = new Map<string, Held>();
  // The pending `start` promises of the deliveries in the dispatcher's
  // isolate. The dispatcher stays in memory until these promises resolve.
  const local = new Set<Promise<void>>();
  // The slots of the leases that ended without a report since the last tick.
  // For each such slot, `ended` sends a stop to the instance in the slot and
  // does not wait for the stop to arrive. So the stop and a later start in
  // the same slot can reach the instance in either order. If the stop
  // arrives first, it aborts the instance, and the start can then fail. So
  // the next tick does not give these slots to its claims.
  const stopping = new Set<number>();

  // Drops the lease of an execution if it is the one held, tells its
  // destination how the lease ended, and reports whether it was held.
  const forget = (lease: ExecutionLease, reason: LeaseEnd) => {
    const entry = held.get(lease.executionId);
    if (!entry || entry.token !== lease.token) return false;
    held.delete(lease.executionId);
    if (reason !== "settled" && entry.slot !== undefined) stopping.add(entry.slot);
    entry.route?.started.ended?.(lease, reason, entry.slot);
    return true;
  };

  // The `count` lowest slots that no lease holds and that are not in `skip`.
  const freeSlotNumbers = (count: number, skip: ReadonlySet<number>) => {
    const used = new Set(skip);
    for (const entry of held.values()) if (entry.slot !== undefined) used.add(entry.slot);
    const slots: number[] = [];
    for (let slot = 0; slots.length < count; slot++) if (!used.has(slot)) slots.push(slot);
    return slots;
  };

  // Counts the leases held by `route`, or by every route. A lease that
  // expired without a report does not count, even before `sweep` drops it.
  const leasedBy = (route?: ConnectedRoute, now = runtime.clock()) => {
    let count = 0;
    for (const entry of held.values()) {
      if (entry.expiresAt > now && (!route || entry.route === route)) count++;
    }
    return count;
  };

  // Drops the leases that expired without a report, and tells their destinations.
  const sweep = () => {
    const now = runtime.clock();
    for (const [executionId, entry] of held) {
      if (entry.expiresAt <= now) {
        forget({ executionId, token: entry.token, expiresAt: entry.expiresAt }, "expired");
      }
    }
  };

  // Drops a lease whose delivery `dispatch` did not start, without telling
  // the destination, which has nothing to free.
  const drop = (lease: ExecutionLease) => {
    if (held.get(lease.executionId)?.token === lease.token) held.delete(lease.executionId);
  };

  const freeSlots = (route: ConnectedRoute) =>
    route.limits.concurrency - leasedBy(route) - route.claiming;

  const onDeliveryLimit = (
    event: { executionId: string; deliveries: number },
    hint: string | undefined
  ) => {
    logger.error(event, "Execution failed: its deliveries reached the limit of expired leases");
    // The claim has committed, so a throw here would lose the other leases it took.
    try {
      emitter.emit(event.executionId, new DeliveryLimitError(event.deliveries, hint));
    } catch (err) {
      logger.error({ err, executionId: event.executionId }, "A workflowEndEmitter listener threw");
    }
  };

  const settle = async (lease: ExecutionLease, report: DeliveryReport) => {
    forget(lease, "settled");
    try {
      await settleDelivery(lease, report, { executions, logger, emitter });
    } catch (err) {
      // The backend that just threw may be unreachable, so the lease is left
      // to expire, which counts as an unacknowledged delivery.
      logger.error(
        { executionId: lease.executionId, err },
        "Failed to settle the delivery; the lease will expire and the execution will be redelivered"
      );
    } finally {
      onSlotFreed();
    }
  };

  // The duration that the claim of `lease` stored, or the lease duration of
  // `route` for a lease that a claim made before the runtime stored durations.
  const durationOf = (route: ConnectedRoute, lease: ExecutionLease) => {
    const entry = held.get(lease.executionId);
    if (entry?.token === lease.token && entry.duration !== undefined) return entry.duration;
    return executions.leaseDuration(lease) ?? route.limits.leaseDuration;
  };

  // Extends `lease` by the duration that its claim stored, and returns the
  // result with that duration. If `held` has the lease, the lease keeps its
  // route. Otherwise the lease now counts against `route`, even if the lease
  // had expired. The exception is a `route` that runs its deliveries in the
  // dispatcher's isolate. A delivery that calls the dispatcher reaches such a
  // route only after a deploy moved its workflow there. The start-up code
  // below explains why such a route does not count the lease.
  //
  // This can put more than `concurrency` leases on `route` for a while. If
  // `sweep` drops an expired lease and a claim takes its slot, a renewal of
  // the old lease that succeeds late puts the old lease back in `held`. The
  // route then holds `concurrency + 1` leases until one of them ends.
  //
  // A lease that `sweep` dropped comes back without a slot, because another
  // delivery may already hold its slot.
  const renewOn = async (route: ConnectedRoute, lease: ExecutionLease) => {
    const duration = durationOf(route, lease);
    const result = await executions.renew({ lease, duration });
    if (result.status === "lost") {
      warnLeaseLost(logger, lease);
      if (forget(lease, "lost")) onSlotFreed();
      return { result, duration };
    }
    const entry = held.get(lease.executionId);
    const same = entry?.token === lease.token;
    held.set(lease.executionId, {
      token: lease.token,
      expiresAt: result.lease.expiresAt,
      route: same ? entry.route : outlives(route) ? route : undefined,
      slot: same ? entry.slot : undefined,
      duration,
    });
    return { result, duration };
  };

  const connect = (route: Route): ConnectedRoute => {
    let connected: ConnectedRoute;
    const context: DispatcherContext = {
      ctx: params.ctx,
      env: params.env,
      runtime,
      logger,
      leaseDuration: route.limits.leaseDuration,
      renew: async (lease) => (await renewOn(connected, lease)).result,
      settle,
    };
    connected = { ...route, started: route.destination.connect(context), claiming: 0 };
    return connected;
  };
  const routes = params.routes.map(connect);

  const routeFor = (workflowId: string) =>
    routes.find((route) => route.workflowIds?.includes(workflowId) ?? true);

  for (const { workflowId, slot, duration, ...lease } of executions.liveLeases()) {
    const route = routeFor(workflowId);
    const counts = route !== undefined && outlives(route);
    // A delivery in the dispatcher's isolate stopped when the earlier
    // instance stopped, so its lease is skipped. A lease with a slot comes
    // from `toDurableObject`. The instance in that slot may still run the
    // delivery, even if the workflow now has another route. A new start in
    // that slot would abort the delivery, so the slot stays busy.
    if (!counts && slot === null) continue;
    held.set(lease.executionId, {
      token: lease.token,
      expiresAt: lease.expiresAt,
      // A route in the dispatcher's isolate does not count this lease. The
      // pump waits only for the deliveries in this isolate. If such leases
      // filled the route while an execution was due, the dispatcher would set
      // the alarm 1 ms ahead again and again until the leases ended.
      ...(counts ? { route } : {}),
      slot: slot ?? undefined,
      duration: duration ?? route?.limits.leaseDuration,
    });
  }

  // The last claim time read for each route. A write that only records a step
  // does not change the schedule, so the dispatcher does not read it again.
  const claimTimes = new Map<ConnectedRoute, { version: number; at: number | null }>();

  // The earliest time that `route` can claim. A route outside the dispatcher
  // that has no free slot can claim only when one of its leases ends. Nothing
  // is written when a lease expires, so this time comes from `held`.
  const nextClaimFor = (route: ConnectedRoute) => {
    const now = runtime.clock();
    if (route.started.outlivesDispatcher && leasedBy(route, now) >= route.limits.concurrency) {
      let earliest = Infinity;
      for (const entry of held.values()) {
        if (entry.route === route && entry.expiresAt > now) {
          earliest = Math.min(earliest, entry.expiresAt);
        }
      }
      return earliest;
    }
    const version = executions.scheduleVersion;
    const known = claimTimes.get(route);
    if (known?.version === version) return known.at;
    const at = executions.nextClaimAt(route.workflowIds && { workflowIds: route.workflowIds });
    claimTimes.set(route, { version, at });
    return at;
  };

  const toDelivery = (record: ExecutionRecord, lease: ExecutionLease, slot?: number): Delivery => ({
    event: {
      workflowId: record.workflowId,
      executionId: record.executionId,
      params: record.params,
      context: record.context,
    },
    lease,
    ...(record.cancellation ? { cancellation: record.cancellation } : {}),
    slot,
  });

  // Reads the record of a claimed execution and starts its delivery.
  const dispatch = async (route: ConnectedRoute, lease: ExecutionLease, slot?: number) => {
    const { executionId } = lease;
    let record;
    try {
      record = await executions.get(executionId);
    } catch (err) {
      logger.error(
        { executionId, err },
        "Failed to read a claimed execution; the lease will expire and the execution will be redelivered"
      );
      return;
    }
    if (!record) {
      drop(lease);
      logger.error({ executionId }, "Claimed execution has no record");
      return;
    }
    // A tombstone is never due; a pruned record has no outcome to return.
    if (isPrunedExecution(record)) {
      drop(lease);
      return;
    }
    // A finished execution never runs again: emit its recorded outcome.
    // Reaching a terminal status ends the lease.
    if (isTerminalExecutionStatus(record.status)) {
      drop(lease);
      emitExecutionEnd(emitter, executionId, record.outcome!);
      return;
    }
    try {
      await route.started.start(toDelivery(record, lease, slot));
    } catch (error) {
      // Released, so the execution is delivered again after the redelivery delay.
      await settle(lease, { status: "error", error });
    }
  };

  // Counts a claimed lease against `route` and starts its delivery.
  const launch = (route: ConnectedRoute, lease: ExecutionLease, slot?: number) => {
    held.set(lease.executionId, {
      token: lease.token,
      expiresAt: lease.expiresAt,
      route,
      slot,
      duration: route.limits.leaseDuration,
    });
    const task: Promise<void> = dispatch(route, lease, slot);
    // `dispatch` catches its errors, so the task can float. In a Durable
    // Object, `ctx.waitUntil` would make no difference.
    if (route.started.outlivesDispatcher) return;
    const tracked = task.finally(() => {
      local.delete(tracked);
    });
    local.add(tracked);
  };

  // Only a route in the dispatcher's isolate can claim an execution as it is
  // admitted. A route outside it must start its deliveries from the alarm.
  executions.claimOnInsert = ({ workflowId }) => {
    const route = routeFor(workflowId);
    if (!route || outlives(route) || route.started.usesSlots || freeSlots(route) <= 0) return;
    return {
      duration: route.limits.leaseDuration,
      workflowIds: route.workflowIds,
      onClaimed: (lease) => {
        launch(route, lease);
        onStarted();
      },
    };
  };

  // Claims what is due for `route`. A destination with `usesSlots` gets no
  // slot number that is in `stopped`.
  const claim = async (route: ConnectedRoute, stopped: ReadonlySet<number>) => {
    const slots = freeSlots(route);
    if (slots <= 0) return 0;
    route.claiming += slots;
    const { deliveryLimitHint } = route.destination;
    const numbers = route.started.usesSlots ? freeSlotNumbers(slots, stopped) : undefined;
    let leases: ExecutionLease[];
    try {
      leases = await executions.claimDue({
        limit: slots,
        ...(numbers ? { slots: numbers } : {}),
        duration: route.limits.leaseDuration,
        filter: route.workflowIds && { workflowIds: route.workflowIds },
        maxExpiredDeliveries: route.limits.maxExpiredDeliveries,
        deliveryLimitHint,
        onDeliveryLimit: (event) => onDeliveryLimit(event, deliveryLimitHint),
      });
    } finally {
      route.claiming -= slots;
    }
    leases.forEach((lease, index) => launch(route, lease, numbers?.[index]));
    return leases.length;
  };

  return {
    /**
     * Drops the leases that have expired, then claims what is due for every
     * route with a free slot and starts the deliveries. The routes whose
     * deliveries run outside the dispatcher claim only with `remote: true`.
     * Resolves with the number of executions claimed, without waiting for
     * their deliveries.
     *
     * With `remote: true`, every start call is made before the first await
     * on I/O.
     */
    async tick({ remote = false }: { remote?: boolean } = {}) {
      sweep();
      const stopped = new Set(stopping);
      stopping.clear();
      let claimed = 0;
      for (const route of routes) {
        if (remote || !route.started.outlivesDispatcher) claimed += await claim(route, stopped);
      }
      return claimed;
    },

    settle,

    /**
     * Refuses a call from the delivery under `lease`, such as a call with
     * another protocol version. It logs `error`, stops counting the lease,
     * and releases the lease. It runs nothing for the call. A released lease
     * does not count towards `maxExpiredDeliveries`, and the execution is
     * delivered again after the redelivery delay.
     *
     * Pass `begin` when the refused call is the call that begins the
     * delivery. Then the lease is released only if no delivery under the
     * lease has begun. After that, no delivery under the lease can begin. A
     * Queue delivers a message at least once. So another copy of the message
     * may already run a delivery under the lease, and that delivery keeps
     * its lease.
     */
    async refuse(lease: ExecutionLease, error: Error, { begin = false } = {}) {
      logger.error({ executionId: lease.executionId, err: error }, error.message);
      if (begin && !executions.beginDelivery(lease) && executions.leaseStatus(lease) === "current") {
        return;
      }
      // "lost" sends a stop to the delivery's instance, which may still run.
      forget(lease, "lost");
      try {
        const released = await executions.release({ lease });
        if (released.status === "lost") warnLeaseLost(logger, lease);
      } catch (err) {
        logger.error(
          { executionId: lease.executionId, err },
          "Failed to release a refused lease; it will expire and the execution will be redelivered"
        );
      } finally {
        onSlotFreed();
      }
    },

    /**
     * Extends `lease` by the duration that its claim stored, and resolves
     * with whether the lease is still current.
     */
    async renew(lease: ExecutionLease): Promise<LeaseStatus> {
      let route = held.get(lease.executionId)?.route;
      if (!route) {
        const record = await executions.get(lease.executionId);
        route = record && routeFor(record.workflowId);
      }
      // No record, or no route takes the execution's workflow.
      if (!route) return "lost";
      if ((await renewOn(route, lease)).result.status !== "lost") return "current";
      return executions.leaseStatus(lease);
    },

    /**
     * Begins the delivery under `lease` for a destination that sends only the
     * lease, and renews the lease. Resolves with the delivery and the
     * duration that the lease's claim stored. Resolves with undefined when a
     * delivery under this lease has begun already, when the lease is lost,
     * or when the execution has finished.
     */
    async begin(lease: ExecutionLease) {
      const record = await executions.get(lease.executionId);
      const route = record && routeFor(record.workflowId);
      // A finished execution's lease has ended, such as by a forced
      // cancellation, so its slot is freed now. A pruned execution has no
      // delivery to begin.
      if (
        !record ||
        isPrunedExecution(record) ||
        !route ||
        isTerminalExecutionStatus(record.status)
      ) {
        if (forget(lease, "lost")) onSlotFreed();
        return undefined;
      }
      // A queue can deliver the same message more than once.
      if (!executions.beginDelivery(lease)) return undefined;
      const { result, duration } = await renewOn(route, lease);
      if (result.status === "lost") return undefined;
      return { delivery: toDelivery(record, result.lease), leaseDuration: duration };
    },

    /**
     * Whether `lease` is still the execution's current lease, for a delivery
     * that runs elsewhere. A lease that is not current stops counting
     * against its route's `concurrency`.
     */
    leaseStatus(lease: ExecutionLease): LeaseStatus {
      const status = executions.leaseStatus(lease);
      if (status !== "current" && forget(lease, "lost")) onSlotFreed();
      return status;
    },

    /** The leases handed out that have not settled, expired or been lost. */
    leased: () => leasedBy(),

    /**
     * The claim times that the dispatcher's alarm and pump wait for. Each may
     * be in the past, and is null when nothing waits.
     *
     * - `next` is the earliest claim time of every route. For a route in
     *   the dispatcher's isolate, `next` includes the claim times of its
     *   executions even when the route has no free slot. The pump waits for
     *   those deliveries anyway.
     * - `free` is the earliest claim time of the routes in the dispatcher's
     *   isolate that have a free slot. The pump can claim next at this time.
     * - `remote` is the earliest claim time of the routes outside the
     *   dispatcher. The alarm must fire at this time to claim for them. For
     *   a route with no free slot, it is the end of its earliest lease.
     */
    claimTimes(): { next: number | null; free: number | null; remote: number | null } {
      const earlier = (a: number | null, b: number | null) =>
        a === null ? b : b === null ? a : Math.min(a, b);
      let next: number | null = null;
      let free: number | null = null;
      let remote: number | null = null;
      for (const route of routes) {
        const at = nextClaimFor(route);
        next = earlier(next, at);
        if (route.started.outlivesDispatcher) {
          // With no claim in flight, a route without a free slot holds every
          // slot, and `at` is the end of its earliest lease.
          if (route.claiming === 0) remote = earlier(remote, at);
        } else if (freeSlots(route) > 0) {
          free = earlier(free, at);
        }
      }
      return { next, free, remote };
    },

    /** Whether a route runs its deliveries in the dispatcher's isolate. */
    hasLocalRoutes: routes.some((route) => !route.started.outlivesDispatcher),

    /** The number of deliveries that keep the dispatcher in memory. */
    get waiting() {
      return local.size;
    },

    /** Resolves when any delivery that keeps the dispatcher in memory returns. */
    async returned() {
      if (local.size > 0) await Promise.race([...local]);
    },
  };
}
