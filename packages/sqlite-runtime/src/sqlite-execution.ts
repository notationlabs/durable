import {
  acknowledgeExecution,
  claimExecution,
  clearExecutionDivergence,
  createExecutionState,
  assertStartCaller,
  createStartedExecution,
  executionNotFound,
  expiredDeliveryCountAt,
  finishExecutionPrune,
  isExecutionClaimable,
  isExecutionExpired,
  isLeaseCurrent,
  isTerminalExecutionStatus,
  matchExecutionAdmission,
  matchStartRequest,
  prepareExecutionAdmission,
  prepareExecutionCancel,
  prepareExecutionListRequest,
  prepareExecutionStart,
  propagatedCancellation,
  pruneExecution,
  prunesExecutionStores,
  releaseExecutionLease,
  renewExecutionLease,
  requestExecutionCancellation,
  requestExecutionWake,
  toExecutionListPage,
  toExecutionRecordOrTombstone,
  toPrunedExecutionRecord,
  type ExecutionAcknowledgeResult,
  type ExecutionAdmissionRequest,
  type ExecutionAdmissionResult,
  type CancellationRequest,
  type ExecutionCancelRequest,
  type ExecutionCancelResult,
  type ExecutionClaimFilter,
  type ExecutionClearDivergenceResult,
  type ExecutionClient,
  type ExecutionLease,
  type ExecutionListPage,
  type ExecutionListRequest,
  type ExecutionRecord,
  type PrunedExecutionRecord,
  type RetentionOptions,
  type ExecutionStartRequest,
  type ExecutionStartResult,
  type ExecutionReleaseResult,
  type ExecutionRenewResult,
  type ExecutionState,
  type ExecutionWakeResult,
  type WorkflowRunOutcome,
} from "@durable/core";
import { EffectWaitersDao } from "./dao/effect-waiters-dao";
import { ExecutionsDao } from "./dao/executions-dao";
import { JoinWaitersDao } from "./dao/join-waiters-dao";
import { StartRequestsDao } from "./dao/start-requests-dao";
import { StepResponsesDao } from "./dao/step-response-dao";
import { StoreWaitersDao } from "./dao/store-waiters-dao";
import type { SqliteDriver } from "./sqlite-driver";
import { runTransaction } from "./sqlite-transaction";

export type SqliteExecutionClientOptions = {
  /** Reads the current time. Defaults to `Date.now`. */
  clock?: () => number;
};

/**
 * Whether a delivery's lease is still the execution's current lease. `lost`
 * means that another claim holds the execution, or that the lease has ended.
 * `cancelled` means that the execution is cancelled. A forced cancel ends
 * the lease.
 */
export type LeaseStatus = "current" | "lost" | "cancelled";

/** The lease that a host gives to a new execution. */
export type ClaimOnInsert = {
  duration: number;
  /** Limits the check for older due executions to these workflows. */
  workflowIds?: readonly string[];
  /** Called in the same turn as the commit, and only if the claim commits. */
  onClaimed(lease: ExecutionLease): void;
};

/**
 * Execution records in the `executions` table. Every operation loads a row,
 * applies a pure transition from the core package and writes it back inside one
 * IMMEDIATE transaction, so processes sharing the database file see the same
 * semantics as the memory runtime.
 */
export class SqliteExecutionClient implements ExecutionClient {
  private db: SqliteDriver;
  private executionsDao: ExecutionsDao;
  private startRequestsDao: StartRequestsDao;
  private joinWaitersDao: JoinWaitersDao;
  private storeWaitersDao: StoreWaitersDao;
  private effectWaitersDao: EffectWaitersDao;
  private clock: () => number;

  /**
   * Set by a host that can start a delivery as soon as it admits an
   * execution. Returns the lease to give to `state`, or undefined if the host
   * has no free slot for it. The insert then also claims the execution, which
   * saves the write of a separate claim. An execution is claimed this way only
   * if no other execution is due before it.
   */
  claimOnInsert: ((state: ExecutionState) => ClaimOnInsert | undefined) | undefined;

  constructor(db: SqliteDriver, options: SqliteExecutionClientOptions = {}) {
    this.db = db;
    this.executionsDao = new ExecutionsDao(db);
    this.startRequestsDao = new StartRequestsDao(db);
    // The compact layout reads the workflow version from the step records, so
    // their table must exist even if no heap client is created.
    new StepResponsesDao(db);
    this.joinWaitersDao = new JoinWaitersDao(db);
    this.storeWaitersDao = new StoreWaitersDao(db);
    this.effectWaitersDao = new EffectWaitersDao(db);
    // Read Date.now lazily so fake timers installed later still apply.
    this.clock = options.clock ?? (() => Date.now());
  }

  async admit(
    request: ExecutionAdmissionRequest
  ): Promise<ExecutionAdmissionResult> {
    const prepared = prepareExecutionAdmission(request);
    if (!prepared.ok) {
      return {
        status: "rejected",
        code: prepared.code,
        message: prepared.message,
      };
    }

    return this.inserting((insert) => {
      const state = createExecutionState({
        executionId: prepared.executionId,
        workflowId: request.workflowId,
        encoded: prepared.encoded,
        now: this.clock(),
      });
      // The record is inserted already due, so it and its first wake commit
      // together. The insert and the read of an existing record share the
      // transaction, so of two concurrent idempotent admissions one is
      // accepted and the other sees its record.
      if (!insert(state)) {
        return matchExecutionAdmission(
          this.executionsDao.getState(prepared.executionId)!,
          prepared
        );
      }
      return { status: "accepted" as const, executionId: prepared.executionId };
    });
  }

  async start(request: ExecutionStartRequest): Promise<ExecutionStartResult> {
    const prepared = prepareExecutionStart(request);
    if (!prepared.ok) return prepared.result;
    const { start } = prepared;

    // The lookup, the target and the start request share one IMMEDIATE
    // transaction, so concurrent starts with one request ID serialize and a
    // new start commits all-or-nothing.
    return this.inserting((insert) => {
      const caller = this.executionsDao.getState(start.callerExecutionId);
      assertStartCaller(caller, start.callerExecutionId, request.lease);
      const recorded = this.startRequestsDao.get(
        start.callerExecutionId,
        start.stepKey
      );
      if (recorded) return matchStartRequest(recorded, start);

      let created = createStartedExecution({ start, caller, now: this.clock() });
      while (!insert(created.target)) {
        created = createStartedExecution({ start, caller, now: this.clock() });
      }
      this.startRequestsDao.insert(created.startRequest);
      return {
        status: "accepted" as const,
        executionId: created.target.executionId,
      };
    });
  }

  /**
   * Runs `fn` in one transaction. The `insert` that `fn` receives adds a new
   * execution, and claims it if `claimOnInsert` allows that. It returns false
   * if the execution ID is already in use.
   */
  private inserting<R>(fn: (insert: (state: ExecutionState) => boolean) => R): R {
    let claimed: (() => void) | undefined;
    const result = runTransaction(this.db, () =>
      fn((state) => {
        const now = this.clock();
        const claim = isExecutionClaimable(state, now) ? this.claimOnInsert?.(state) : undefined;
        const earliest = claim ? this.executionsDao.getEarliestClaimAt(claim.workflowIds) : null;
        if (!claim || (earliest !== null && earliest <= now)) {
          return this.executionsDao.insertState(state);
        }
        const { duration } = claim;
        const { state: next, lease } = claimExecution(state, { now, duration });
        if (!this.executionsDao.insertState(next, { slot: null, duration })) return false;
        claimed = () => claim.onClaimed(lease!);
        return true;
      })
    );
    claimed?.();
    return result;
  }

  async get(executionId: string): Promise<ExecutionRecord | PrunedExecutionRecord | undefined> {
    const state = this.executionsDao.getState(executionId);
    return state ? toExecutionRecordOrTombstone(state, this.clock()) : undefined;
  }

  /**
   * Selects and tombstones the batch in one IMMEDIATE transaction. The join
   * waiter check is part of the selection, and `join` registers in its own
   * IMMEDIATE transaction, so a join either registers before the tombstone
   * and holds the target back, or reads the tombstone. Processes that prune
   * together serialize on the write lock, and a later one finds the
   * tombstones already written.
   */
  async prune(request: {
    retain: RetentionOptions;
    limit: number;
  }): Promise<PrunedExecutionRecord[]> {
    if (request.limit <= 0) return [];
    return runTransaction(this.db, () => {
      const now = this.clock();
      const tombstones: PrunedExecutionRecord[] = [];
      for (const executionId of this.executionsDao.getExpiredIds(
        request.retain,
        now,
        request.limit
      )) {
        const state = this.executionsDao.getState(executionId);
        if (!state || !isExecutionExpired(state, request.retain, now)) continue;
        const tombstone = pruneExecution(state, {
          now,
          deleteExecutionStore: prunesExecutionStores(request.retain, state.workflowId),
        });
        this.executionsDao.replaceWithTombstone(state, tombstone);
        this.joinWaitersDao.deleteTargetWaiters(executionId);
        tombstones.push(toPrunedExecutionRecord(tombstone));
      }
      return tombstones;
    });
  }

  async listPendingPrunes(request: {
    limit: number;
  }): Promise<{ executionId: string; deleteExecutionStore: boolean }[]> {
    if (request.limit <= 0) return [];
    return this.executionsDao.getPendingPrunes(request.limit);
  }

  async finishPrune(executionId: string): Promise<void> {
    runTransaction(this.db, () => {
      const state = this.executionsDao.getState(executionId);
      if (!state?.pruned) return;
      this.startRequestsDao.deleteForCaller(executionId);
      const finished = finishExecutionPrune(state);
      if (finished !== state) this.executionsDao.updateState(state, finished);
    });
  }

  async list(request?: ExecutionListRequest): Promise<ExecutionListPage> {
    const prepared = prepareExecutionListRequest(request);
    const now = this.clock();
    return toExecutionListPage(
      this.executionsDao.listStates(prepared, now),
      prepared,
      now
    );
  }

  async requestWake(request: {
    executionId: string;
    wakeAt: number;
  }): Promise<ExecutionWakeResult> {
    return runTransaction(this.db, () => {
      const state = this.executionsDao.getState(request.executionId);
      if (!state) return executionNotFound(request.executionId);

      const next = requestExecutionWake(state, request.wakeAt, this.clock());
      if (!next) return { status: "ignored" };

      this.executionsDao.updateState(state, next);
      return { status: "requested" };
    });
  }

  async cancel(request: ExecutionCancelRequest): Promise<ExecutionCancelResult> {
    const prepared = prepareExecutionCancel(request);
    if (!prepared.ok) throw new TypeError(`Invalid cancel request: ${prepared.message}`);

    // The request and its propagation to every descendant share one
    // IMMEDIATE transaction, so they commit all-or-nothing.
    return runTransaction(this.db, () => {
      const target = this.executionsDao.getState(prepared.executionId);
      if (!target) return executionNotFound(prepared.executionId);

      const now = this.clock();
      const pending: { state: ExecutionState; request: CancellationRequest }[] = [
        { state: target, request: prepared.request },
      ];
      let result: ExecutionCancelResult | undefined;
      while (pending.length > 0) {
        const { state, request } = pending.shift()!;
        const applied = requestExecutionCancellation(state, request, now);
        result ??= applied.result;
        if (applied.state !== state) this.executionsDao.updateState(state, applied.state);
        if (applied.terminal) this.onEndedOutsideDelivery(state.executionId);
        if (!applied.propagate) continue;
        const propagated = propagatedCancellation(applied.state);
        for (const child of this.executionsDao.getAttachedChildStates(state.executionId)) {
          if (isTerminalExecutionStatus(child.status)) continue;
          pending.push({ state: child, request: propagated });
        }
      }
      return result!;
    });
  }

  async clearDivergence(executionId: string): Promise<ExecutionClearDivergenceResult> {
    return runTransaction(this.db, () => {
      const state = this.executionsDao.getState(executionId);
      if (!state) return executionNotFound(executionId);
      const cleared = clearExecutionDivergence(state, this.clock());
      if (cleared.state !== state) this.executionsDao.updateState(state, cleared.state);
      return cleared.result;
    });
  }

  /**
   * Deletes the waiters held by an execution that became terminal without a
   * delivery (a forced cancel, or a claim that reached the delivery limit),
   * and wakes its join waiters, inside the caller's transaction. The join
   * waiters stay registered until each joiner records its step.
   */
  private onEndedOutsideDelivery(executionId: string) {
    this.storeWaitersDao.deleteExecutionWaiters(executionId);
    this.effectWaitersDao.deleteExecutionWaiters(executionId);
    this.joinWaitersDao.deleteExecutionWaiters(executionId);
    this.wakeJoinWaiters(executionId);
  }

  private wakeJoinWaiters(executionId: string) {
    for (const joiner of this.joinWaitersDao.getWaitingExecutionIds(executionId)) {
      this.wakeInTransaction(joiner);
    }
  }

  /**
   * Claims up to `limit` executions that are due. The claim stores
   * `duration` on the row of each lease.
   *
   * If `slots` is given, it must hold `limit` numbers. The claim stores
   * `slots[i]` on the row of the lease at index `i` of the result. If
   * `slots` is not given, the claim clears the slot on each row.
   * `liveLeases` and `leaseDuration` read these values back.
   */
  async claimDue(request: {
    limit: number;
    duration: number;
    filter?: ExecutionClaimFilter;
    maxExpiredDeliveries?: number;
    onDeliveryLimit?: (event: { executionId: string; deliveries: number }) => void;
    deliveryLimitHint?: string;
    slots?: readonly number[];
  }): Promise<ExecutionLease[]> {
    const { executionIds, workflowIds } = request.filter ?? {};
    const { limit, slots } = request;
    if (limit <= 0 || executionIds?.length === 0 || workflowIds?.length === 0) return [];
    const failed: { executionId: string; deliveries: number }[] = [];
    // The IMMEDIATE transaction holds the write lock, so concurrent claims from
    // any process sharing the file see each other's leases.
    const leases = runTransaction(this.db, () => {
      const now = this.clock();
      const leases: ExecutionLease[] = [];

      for (const executionId of this.executionsDao.getClaimableIds(
        now,
        limit,
        request.filter
      )) {
        const state = this.executionsDao.getState(executionId);
        if (!state || !isExecutionClaimable(state, now)) continue;

        const claimed = claimExecution(state, {
          now,
          duration: request.duration,
          maxExpiredDeliveries: request.maxExpiredDeliveries,
          deliveryLimitHint: request.deliveryLimitHint,
        });
        this.executionsDao.updateState(
          state,
          claimed.state,
          claimed.lease
            ? { slot: slots?.[leases.length] ?? null, duration: request.duration }
            : undefined
        );
        if (claimed.lease === null) {
          this.onEndedOutsideDelivery(executionId);
          failed.push({ executionId, deliveries: expiredDeliveryCountAt(state, now) });
          continue;
        }
        leases.push(claimed.lease);
      }

      return leases;
    });
    for (const event of failed) request.onDeliveryLimit?.(event);
    return leases;
  }

  async renew(request: {
    lease: ExecutionLease;
    duration: number;
  }): Promise<ExecutionRenewResult> {
    return this.transition(request.lease, (state) =>
      renewExecutionLease(state, {
        lease: request.lease,
        duration: request.duration,
        now: this.clock(),
      })
    );
  }

  async release(request: {
    lease: ExecutionLease;
  }): Promise<ExecutionReleaseResult> {
    return this.transition(request.lease, (state) =>
      releaseExecutionLease(state, { lease: request.lease, now: this.clock() })
    );
  }

  async acknowledge(request: {
    lease: ExecutionLease;
    outcome: WorkflowRunOutcome;
  }): Promise<ExecutionAcknowledgeResult> {
    return this.transition(request.lease, (state) =>
      acknowledgeExecution(state, {
        lease: request.lease,
        outcome: request.outcome,
        now: this.clock(),
      })
    );
  }

  /**
   * Returns the earliest time at which `claimDue` could return an
   * execution, as a millisecond Unix timestamp. Returns null if no execution
   * is waiting. The time may be in the past. For an execution with a live
   * lease, the time is when the lease expires plus the redelivery delay.
   *
   * A host that claims on a timer instead of polling, such as a Durable
   * Object alarm, sets the timer to this time. With `workflowIds`, only the
   * executions of those workflows count. An empty list returns null.
   */
  nextClaimAt(filter?: { workflowIds?: readonly string[] }): number | null {
    if (filter?.workflowIds?.length === 0) return null;
    return this.executionsDao.getEarliestClaimAt(filter?.workflowIds);
  }

  /**
   * Changes after each write through this database connection that can change
   * the result of `nextClaimAt`. A host that is the only writer can keep the
   * result until this value changes.
   */
  get scheduleVersion(): number {
    return this.executionsDao.scheduleVersion;
  }

  /**
   * Returns up to `limit` IDs of executions that `claimDue` could claim now,
   * latest due first. A host that tells other processes when an execution
   * becomes due reads these IDs after each write. Executions that nobody
   * claims stay due at the end with the earliest times, so they do not hide
   * the executions that became due last.
   */
  claimableIds(limit: number): string[] {
    return this.executionsDao.getClaimableIds(this.clock(), limit, {}, "latest");
  }

  /**
   * Returns the leases that have not expired. Each lease has the workflow
   * of its execution, and the slot and duration that the claim stored.
   *
   * A host that counts its deliveries in flight reads these leases when it
   * starts. The leases tell the host how many leases an earlier instance
   * handed out, and which slots those leases hold. The duration is null for
   * a lease that was claimed before the runtime stored durations.
   */
  liveLeases(): (ExecutionLease & {
    workflowId: string;
    slot: number | null;
    duration: number | null;
  })[] {
    return this.executionsDao.getLiveLeases(this.clock());
  }

  /**
   * Returns the duration that the claim of `lease` stored on the execution's
   * row. Returns null if `lease` is not the execution's current lease, or if
   * the lease was claimed before the runtime stored durations. A host can
   * change its lease duration while old leases are still held. Such a host
   * renews each lease by the duration that this method returns.
   */
  leaseDuration(lease: ExecutionLease): number | null {
    return this.executionsDao.getLeaseDuration(lease.executionId, lease.token);
  }

  /**
   * Records that the delivery under `lease` has begun, and returns whether it
   * is the first to begin. A host whose deliveries can be started more than
   * once under one lease, such as through a queue that delivers a message at
   * least once, runs only the delivery for which this returns true.
   */
  beginDelivery(lease: ExecutionLease): boolean {
    return this.executionsDao.markBegun(lease.executionId, lease.token);
  }

  /**
   * Whether `lease` is still the execution's current lease. A host whose
   * deliveries run in another place sends this status with each reply to a
   * delivery. The delivery then stops once its lease is no longer current.
   */
  leaseStatus(lease: ExecutionLease): LeaseStatus {
    const state = this.executionsDao.getState(lease.executionId);
    if (state && isLeaseCurrent(state, lease)) return "current";
    return state?.status === "cancelled" ? "cancelled" : "lost";
  }

  /**
   * Applies a fenced transition in one transaction. The transition checks the
   * lease against the stored token, so the check and the write are atomic.
   */
  private transition<R>(
    lease: ExecutionLease,
    fn: (state: ExecutionState) => { state: ExecutionState; result: R }
  ): Promise<R | { status: "lost" }> {
    return Promise.resolve(
      runTransaction(this.db, () => {
        const state = this.executionsDao.getState(lease.executionId);
        if (!state) return { status: "lost" as const };
        const next = fn(state);
        // A transition returns the same state when the lease is lost or the
        // record is already terminal, so a changed terminal state is the
        // acknowledgement that made it terminal. Its join waiters stay
        // registered until each joiner records its step.
        if (next.state !== state) {
          this.executionsDao.updateState(state, next.state);
          if (isTerminalExecutionStatus(next.state.status)) {
            this.wakeJoinWaiters(state.executionId);
          }
        }
        return next.result;
      })
    );
  }

  /**
   * @internal Whether the execution is a tombstone, read inside a transaction
   * the caller already holds on the same database (a store commit).
   */
  isPrunedInTransaction(executionId: string): boolean {
    return (this.executionsDao.getState(executionId)?.pruned ?? null) !== null;
  }

  /**
   * @internal Requests a wake from inside a transaction the caller already
   * holds on the same database, so the wake commits with the caller's write
   * (e.g. a store commit). `wakeAt` defaults to the runtime clock's now.
   * Unknown and terminal executions are ignored.
   */
  wakeInTransaction(executionId: string, wakeAt: number = this.clock()) {
    const state = this.executionsDao.getState(executionId);
    if (!state) return;

    const next = requestExecutionWake(state, wakeAt, this.clock());
    if (next) this.executionsDao.updateState(state, next);
  }
}
