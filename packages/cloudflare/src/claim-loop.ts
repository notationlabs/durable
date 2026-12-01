import type { EventEmitter } from "node:events";
import type { Logger } from "pino";
import {
  DEFAULT_DISPATCHER_CONCURRENCY,
  DeliveryLimitError,
  WorkerExitedError,
  WorkflowCancelledError,
  isTerminalExecutionStatus,
  type ExecutionAcknowledgeResult,
  type ExecutionLease,
  type ExecutionRecord,
  type ExecutionRenewResult,
} from "@durable/core";
import type { SqliteRuntime } from "@durable/sqlite-runtime";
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

/**
 * Whether a delivery's lease is still held. `lost`: another claim holds the
 * execution, or the lease has ended. `cancelled`: the execution was
 * cancelled, which ended the lease.
 */
export type LeaseStatus = "current" | "lost" | "cancelled";

/** The lease of a destination that does not set its own. */
export const DEFAULT_DESTINATION_LEASE_DURATION = 60_000;

/** One destination, and the limits of its deliveries. */
export type Route = {
  destination: WorkflowDestination<any>;
  /** The most deliveries of this destination that hold a lease at once. */
  concurrency: number;
  leaseDuration: number;
  maxExpiredDeliveries?: number;
  deliveryLimitHint?: string;
  /** The workflows whose deliveries this route starts. @default every workflow */
  workflowIds?: readonly string[];
};

/**
 * Turns the `workflows` option into routes, with the defaults applied to
 * each destination's limits. A map has one route for each destination
 * object, so entries that hold the same object share one `concurrency`.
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

// A map is told apart from a destination by `connect`: a map's values are
// destinations, never functions.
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
    concurrency,
    leaseDuration,
    ...(maxExpiredDeliveries !== undefined ? { maxExpiredDeliveries } : {}),
    ...(destination.deliveryLimitHint ? { deliveryLimitHint: destination.deliveryLimitHint } : {}),
    ...(workflowIds ? { workflowIds } : {}),
  };
}

type ConnectedRoute = Route & { started: Destination; claiming: number };

type Held = { token: number; expiresAt: number; route: ConnectedRoute };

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
 * that started it. So the loop starts by counting every lease on the records
 * that has not expired, for the destinations whose deliveries outlive it.
 */
export function createClaimLoop(params: {
  ctx: DurableObjectStateLike;
  env: unknown;
  runtime: SqliteRuntime;
  logger: Logger;
  emitter: EventEmitter;
  routes: Route[];
  onSlotFreed: () => void;
}) {
  const { runtime, logger, emitter, onSlotFreed } = params;
  const { executions } = runtime;
  const held = new Map<string, Held>();
  // The promises of `start` that have not resolved: the deliveries that the
  // dispatcher stays in memory for.
  const local = new Set<Promise<void>>();

  // Drops the lease of an execution if it is the one held, tells its
  // destination how the lease ended, and reports whether it was held.
  const forget = (lease: ExecutionLease, reason: LeaseEnd) => {
    const entry = held.get(lease.executionId);
    if (!entry || entry.token !== lease.token) return false;
    held.delete(lease.executionId);
    entry.route.started.ended?.(lease, reason);
    return true;
  };

  const leasedBy = (route?: ConnectedRoute) => {
    const now = runtime.clock();
    let count = 0;
    for (const [executionId, entry] of held) {
      // A lease that expired without a report frees its slot.
      if (entry.expiresAt <= now) {
        forget({ executionId, token: entry.token, expiresAt: entry.expiresAt }, "expired");
      } else if (!route || entry.route === route) count++;
    }
    return count;
  };

  const freeSlots = (route: ConnectedRoute) =>
    route.concurrency - leasedBy(route) - route.claiming;

  const emit = (executionId: string, result: ExecutionAcknowledgeResult) => {
    if (result.status === "completed") emitter.emit(executionId, result.result);
    else if (result.status === "failed") emitter.emit(executionId, result.error);
    else if (result.status === "cancelled") {
      emitter.emit(
        executionId,
        new WorkflowCancelledError({ reason: result.reason, source: result.source })
      );
    }
  };

  const warnLost = (lease: ExecutionLease) =>
    logger.warn(
      { executionId: lease.executionId, token: lease.token },
      "Lease was lost to another claim; this delivery stops without an outcome"
    );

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
    const { executionId } = lease;
    forget(lease, "settled");
    try {
      if (report.status === "error") {
        if (WorkerExitedError.is(report.error)) {
          // The delivery may have stopped mid-write. Its lease expires rather
          // than inviting a new holder while its last writes may still land.
          logger.error(
            { executionId, err: report.error },
            "Worker exited without replying; the lease will expire and the execution will be redelivered"
          );
          return;
        }
        logger.error(
          { executionId, err: report.error },
          "Delivery failed without an outcome; releasing its lease for redelivery"
        );
        const released = await executions.release({ lease });
        if (released.status === "lost") warnLost(lease);
        return;
      }
      const result = await executions.acknowledge({ lease, outcome: report.outcome });
      if (result.status === "lost") {
        warnLost(lease);
        return;
      }
      emit(executionId, result);
    } catch (err) {
      // The backend that just threw may be unreachable, so the lease is left
      // to expire, which counts as an unacknowledged delivery.
      logger.error(
        { executionId, err },
        "Failed to settle the delivery; the lease will expire and the execution will be redelivered"
      );
    } finally {
      onSlotFreed();
    }
  };

  // Extends `lease` by the lease duration of `route`.
  const renewOn = async (route: Route, lease: ExecutionLease) => {
    const result = await executions.renew({ lease, duration: route.leaseDuration });
    if (result.status === "lost") {
      warnLost(lease);
      if (forget(lease, "lost")) onSlotFreed();
      return result;
    }
    const entry = held.get(lease.executionId);
    if (entry?.token === lease.token) entry.expiresAt = result.lease.expiresAt;
    return result;
  };

  const connect = (route: Route): ConnectedRoute => {
    const context: DispatcherContext = {
      ctx: params.ctx,
      env: params.env,
      runtime,
      logger,
      leaseDuration: route.leaseDuration,
      renew: (lease) => renewOn(route, lease),
      settle,
    };
    return { ...route, started: route.destination.connect(context), claiming: 0 };
  };
  const routes = params.routes.map(connect);

  const routeFor = (workflowId: string) =>
    routes.find((route) => route.workflowIds?.includes(workflowId) ?? true);

  for (const { workflowId, ...lease } of executions.liveLeases()) {
    const route = routeFor(workflowId);
    // A delivery in the dispatcher's isolate stopped with the earlier instance.
    if (route?.started.outlivesDispatcher) held.set(lease.executionId, { token: lease.token, expiresAt: lease.expiresAt, route });
  }

  // The earliest claim time of the executions of `selected`. Either one
  // route takes every workflow, or each route has its list.
  const claimTimeOf = (selected: ConnectedRoute[]) => {
    if (selected.length === 0) return null;
    if (selected.some((route) => !route.workflowIds)) return executions.nextClaimAt();
    return executions.nextClaimAt({ workflowIds: selected.flatMap((route) => route.workflowIds!) });
  };

  const toDelivery = (record: ExecutionRecord, lease: ExecutionLease): Delivery => ({
    event: {
      workflowId: record.workflowId,
      executionId: record.executionId,
      params: record.params,
      context: record.context,
    },
    lease,
    ...(record.cancellation ? { cancellation: record.cancellation } : {}),
  });

  // Reads the record of a claimed execution and starts its delivery.
  const dispatch = async (route: ConnectedRoute, lease: ExecutionLease) => {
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
      forget(lease, "lost");
      logger.error({ executionId }, "Claimed execution has no record");
      return;
    }
    // A finished execution never runs again: emit its recorded outcome.
    // Reaching a terminal status ends the lease.
    if (isTerminalExecutionStatus(record.status)) {
      forget(lease, "lost");
      emit(executionId, record.outcome!);
      return;
    }
    try {
      await route.started.start(toDelivery(record, lease));
    } catch (err) {
      logger.error(
        { executionId, err },
        "Failed to start the delivery; the lease will expire and the execution will be redelivered"
      );
    }
  };

  const claim = async (route: ConnectedRoute) => {
    const slots = freeSlots(route);
    if (slots <= 0) return 0;
    route.claiming += slots;
    let leases: ExecutionLease[];
    try {
      leases = await executions.claimDue({
        limit: slots,
        duration: route.leaseDuration,
        filter: route.workflowIds && { workflowIds: route.workflowIds },
        maxExpiredDeliveries: route.maxExpiredDeliveries,
        deliveryLimitHint: route.deliveryLimitHint,
        onDeliveryLimit: (event) => onDeliveryLimit(event, route.deliveryLimitHint),
      });
    } finally {
      route.claiming -= slots;
    }
    for (const lease of leases) {
      held.set(lease.executionId, { token: lease.token, expiresAt: lease.expiresAt, route });
      const task: Promise<void> = dispatch(route, lease).finally(() => {
        local.delete(task);
      });
      local.add(task);
    }
    return leases.length;
  };

  return {
    /**
     * Claims what is due for every route with a free slot and starts the
     * deliveries. Resolves with the number of executions claimed, without
     * waiting for their deliveries.
     */
    async tick() {
      let claimed = 0;
      for (const route of routes) claimed += await claim(route);
      return claimed;
    },

    settle,

    /**
     * Extends `lease` by the lease duration of its route. The route is the
     * one that holds the lease, or else the route of the execution's workflow.
     */
    async renew(lease: ExecutionLease): Promise<ExecutionRenewResult> {
      let route = held.get(lease.executionId)?.route;
      if (!route) {
        const record = await executions.get(lease.executionId);
        route = record && routeFor(record.workflowId);
      }
      return route ? renewOn(route, lease) : { status: "lost" };
    },

    /**
     * Begins the delivery under `lease` for a destination that sends only the
     * lease, and renews the lease. Resolves with the delivery and the lease
     * duration of its route. Resolves with undefined when a delivery under
     * this lease has begun already, when the lease is lost, or when the
     * execution has finished.
     */
    async begin(lease: ExecutionLease) {
      const record = await executions.get(lease.executionId);
      const route = record && routeFor(record.workflowId);
      // A finished execution's lease has ended, such as by a forced
      // cancellation, so its slot is freed now.
      if (!record || !route || isTerminalExecutionStatus(record.status)) {
        if (forget(lease, "lost")) onSlotFreed();
        return undefined;
      }
      // A queue can deliver the same message more than once.
      if (!executions.beginDelivery(lease)) return undefined;
      const renewed = await renewOn(route, lease);
      if (renewed.status === "lost") return undefined;
      return { delivery: toDelivery(record, renewed.lease), leaseDuration: route.leaseDuration };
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
     * - `free` is the earliest claim time of the executions of the routes
     *   with a free slot: when a tick can claim next.
     * - `next` adds the routes whose slots are all held. A route whose
     *   deliveries run in the dispatcher's isolate adds the claim times of
     *   its executions, as the pump waits for those deliveries anyway. A
     *   route whose deliveries outlive the dispatcher adds the earliest end
     *   of the leases it holds instead, since no write reports a slot that
     *   frees when a lease expires, and an execution that is due cannot be
     *   claimed before then.
     */
    claimTimes(): { next: number | null; free: number | null } {
      const free: ConnectedRoute[] = [];
      const queried: ConnectedRoute[] = [];
      let expiry: number | null = null;
      for (const route of routes) {
        if (freeSlots(route) > 0) free.push(route);
        if (leasedBy(route) < route.concurrency || !route.started.outlivesDispatcher) {
          queried.push(route);
          continue;
        }
        for (const entry of held.values()) {
          if (entry.route === route && (expiry === null || entry.expiresAt < expiry)) {
            expiry = entry.expiresAt;
          }
        }
      }
      const freeAt = claimTimeOf(free);
      const queriedAt = queried.length === free.length ? freeAt : claimTimeOf(queried);
      const next = [queriedAt, expiry].reduce<number | null>(
        (min, at) => (at !== null && (min === null || at < min) ? at : min),
        null
      );
      return { next, free: freeAt };
    },

    /** The deliveries that the dispatcher stays in memory for. */
    get waiting() {
      return local.size;
    },

    /** Resolves when one of the deliveries that the dispatcher stays in memory for returns. */
    async returned() {
      if (local.size > 0) await Promise.race([...local]);
    },
  };
}
