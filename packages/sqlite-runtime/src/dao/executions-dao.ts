import type {
  ExecutionDivergenceState,
  ExecutionLease,
  ExecutionState,
  PreparedExecutionListRequest,
  RetentionOptions,
  SequencedExecutionState,
} from "@durable/core";
import { LeaseLostError, isTerminalExecutionStatus, nextClaimAt } from "@durable/core";
import type { SqliteDriver, SqliteParameters } from "../sqlite-driver";
import { addMissingColumns, runTransaction, usesCompactLayout } from "../sqlite-transaction";

class ExecutionRow {
  execution_id!: string;
  workflow_id!: string;
  params!: string;
  context!: string;
  status!: ExecutionState["status"];
  outcome!: string | null;
  admitted_at!: number;
  updated_at!: number;
  due_at!: number | null;
  claimed_due_at!: number | null;
  lease_token!: number;
  lease_expires_at!: number | null;
  unacknowledged_delivery_count!: number;
  expired_delivery_count!: number;
  redeliver_at!: number | null;
  next_claim_at!: number | null;
  parent_execution_id!: string | null;
  parent_step_key!: string | null;
  parent_detached!: number;
  cancellation_reason!: string | null;
  cancellation_source!: string | null;
  cancellation_forced!: number | null;
  cancellation_requested_at!: number | null;
  cancellation_delivered_at!: number | null;
  workflow_version!: number | null;
  /** Only in the compact layout, and only when `workflow_version` is null. */
  step_workflow_version?: number | null;
  divergence_code!: string | null;
  divergence_step_key!: string | null;
  divergence_message!: string | null;
  divergence_detected_at!: number | null;
  pruned_at!: number | null;
  prune_cleanup_pending!: number;
  prune_execution_stores!: number;
}

const UNPRUNED_TERMINAL =
  "pruned_at IS NULL AND status IN ('completed', 'failed', 'cancelled')";

/**
 * The number of newest executions that the compact layout reads without an
 * index. An execution that is still open when it leaves this window is marked
 * `cold`, and only a cold execution has entries in the indexes on open
 * executions. So an execution that ends soon after its admission never writes
 * those entries. A larger window saves writes when more executions are open at
 * once, but every read of the schedule reads the whole window.
 */
const WINDOW = 32;

const OPEN = "status IN ('admitted', 'suspended')";

// The columns of `executions` that were added after its first version.
const ADDED_COLUMNS = [
  "expired_delivery_count INTEGER NOT NULL DEFAULT 0",
  "parent_detached INTEGER NOT NULL DEFAULT 0",
  "cancellation_reason TEXT",
  "cancellation_source TEXT",
  "cancellation_forced INTEGER",
  "cancellation_requested_at INTEGER",
  "cancellation_delivered_at INTEGER",
  "begun_lease_token INTEGER",
  "lease_slot INTEGER",
  "lease_duration INTEGER",
  "workflow_version INTEGER",
  "divergence_code TEXT",
  "divergence_step_key TEXT",
  "divergence_message TEXT",
  "divergence_detected_at INTEGER",
  "pruned_at INTEGER",
  "prune_cleanup_pending INTEGER NOT NULL DEFAULT 0",
  "prune_execution_stores INTEGER NOT NULL DEFAULT 0",
];

const SCHEDULE_COLUMNS = `execution_id, workflow_id, next_claim_at, lease_token,
  lease_expires_at, lease_slot, lease_duration`;

// The executions with a claim time that match `condition`, in the compact
// layout. `page` orders and limits the read of the cold executions, of which
// there can be many. The window is always read whole.
const scheduled = (condition: string, page = "") => `(
  SELECT * FROM (
    SELECT ${SCHEDULE_COLUMNS} FROM executions
    WHERE cold = 1 AND next_claim_at IS NOT NULL AND ${condition} ${page}
  )
  UNION ALL
  SELECT ${SCHEDULE_COLUMNS}
  FROM (SELECT * FROM executions ORDER BY rowid DESC LIMIT ${WINDOW})
  WHERE cold = 0 AND next_claim_at IS NOT NULL AND ${condition}
)`;

// Counts the writes that can change when an execution is due, for each
// database. The clients of a runtime each have their own DAO.
const scheduleVersions = new WeakMap<SqliteDriver, { value: number }>();

// In the compact layout, the step records of an execution hold the workflow
// version until the execution's row is next written. Every record holds it, so
// this reads one record. The outcome of an execution writes its row, so only an
// open execution needs this lookup.
const STEP_WORKFLOW_VERSION = `CASE WHEN executions.${OPEN} THEN (
  SELECT step.workflow_version FROM step_responses AS step
  WHERE step.execution_id = executions.execution_id AND step.workflow_version IS NOT NULL
  LIMIT 1
) END`;
const COMPACT_COLUMNS = `executions.*, CASE WHEN executions.workflow_version IS NULL
  THEN ${STEP_WORKFLOW_VERSION} END AS step_workflow_version`;

class PendingPruneRow {
  execution_id!: string;
  prune_execution_stores!: number;
}

class SequencedExecutionRow extends ExecutionRow {
  sequence!: number;
}

class ExecutionIdRow {
  execution_id!: string;
}

/**
 * Persists every ExecutionState field, plus `next_claim_at` (derived with
 * nextClaimAt) so claimDue can find due executions through an index. The
 * table's `rowid` is the admission sequence that orders `list`: SQLite
 * assigns it under the write lock, one more than the largest rowid in the
 * table. A cancellation request is stored in the `cancellation_*` columns;
 * `cancellation_requested_at` is NULL when there is none. A divergence is
 * stored in the `divergence_*` columns; `divergence_code` is NULL when there
 * is none. A tombstone has `pruned_at` set, and `prune_cleanup_pending` is 1
 * until its cleanup finishes. Callers own the surrounding transaction.
 */
export class ExecutionsDao {
  private db: SqliteDriver;
  private compact: boolean;
  /** The columns that `toState` reads. */
  private columns: string;
  private schedule: { value: number };

  constructor(db: SqliteDriver) {
    this.db = db;
    this.compact = usesCompactLayout(db);
    this.columns = this.compact ? COMPACT_COLUMNS : "executions.*";
    let schedule = scheduleVersions.get(db);
    if (!schedule) scheduleVersions.set(db, (schedule = { value: 0 }));
    this.schedule = schedule;
    this.setupDb();
  }

  /** Changes after each write that can change when an execution is due. */
  get scheduleVersion() {
    return this.schedule.value;
  }

  // `cold` is 1 for an open execution that has left the window. The columns
  // that schedule queries read come before `params`, `context` and `outcome`,
  // so SQLite does not have to read past long values to reach them.
  private setupCompactDb() {
    this.db.run(`
      CREATE TABLE IF NOT EXISTS executions (
        execution_id TEXT PRIMARY KEY,
        workflow_id TEXT NOT NULL,
        status TEXT NOT NULL,
        cold INTEGER NOT NULL DEFAULT 0,
        next_claim_at INTEGER,
        due_at INTEGER,
        claimed_due_at INTEGER,
        lease_token INTEGER NOT NULL DEFAULT 0,
        lease_expires_at INTEGER,
        begun_lease_token INTEGER,
        lease_slot INTEGER,
        lease_duration INTEGER,
        unacknowledged_delivery_count INTEGER NOT NULL DEFAULT 0,
        expired_delivery_count INTEGER NOT NULL DEFAULT 0,
        redeliver_at INTEGER,
        admitted_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        workflow_version INTEGER,
        pruned_at INTEGER,
        prune_cleanup_pending INTEGER NOT NULL DEFAULT 0,
        prune_execution_stores INTEGER NOT NULL DEFAULT 0,
        cancellation_forced INTEGER,
        cancellation_requested_at INTEGER,
        cancellation_delivered_at INTEGER,
        divergence_detected_at INTEGER,
        divergence_code TEXT,
        parent_detached INTEGER NOT NULL DEFAULT 0,
        parent_execution_id TEXT,
        parent_step_key TEXT,
        cancellation_reason TEXT,
        cancellation_source TEXT,
        divergence_step_key TEXT,
        divergence_message TEXT,
        params TEXT NOT NULL,
        context TEXT NOT NULL,
        outcome TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_executions_cold_next_claim_at
      ON executions(next_claim_at, execution_id) WHERE cold = 1 AND next_claim_at IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_executions_cold_open
      ON executions(status) WHERE cold = 1 AND ${OPEN};
      CREATE INDEX IF NOT EXISTS idx_executions_workflow_id
      ON executions(workflow_id);
      CREATE INDEX IF NOT EXISTS idx_executions_terminal_status
      ON executions(status) WHERE ${UNPRUNED_TERMINAL};
    `);
  }

  /**
   * Moves a Durable Object database from the layout of version 0.12 and
   * earlier to the compact layout. A later release removes this method.
   *
   * It copies no table. Each finished execution costs one row written, for its
   * entry in the index on the terminal status. The method runs again if an
   * earlier version has used the database since, such as after a deploy was
   * rolled back. That version creates its indexes again, and inserts
   * executions without marking the ones that leave the window as cold.
   */
  private migrateStandardLayout() {
    const columns = this.columnNames("executions");
    if (columns.length === 0) return;
    // Every earlier version creates these names. SQLite skips the creation if a
    // table of the application already has an index with the name, so the check
    // accepts any table and any case.
    const earlier = this.db
      .query(
        `SELECT 1 FROM sqlite_master WHERE type = 'index' AND name COLLATE NOCASE IN
           ('idx_executions_status', 'idx_executions_next_claim_at', 'idx_executions_parent')`
      )
      .get();
    if (columns.includes("cold") && !earlier) return;
    runTransaction(this.db, () => {
      addMissingColumns(this.db, "executions", [...ADDED_COLUMNS, "cold INTEGER NOT NULL DEFAULT 0"]);
      this.db.run(`
        UPDATE executions SET cold = 1
        WHERE cold = 0 AND ${OPEN} AND rowid <= (
          SELECT rowid FROM executions ORDER BY rowid DESC LIMIT 1 OFFSET ${WINDOW}
        );
      `);
      // Before version 0.12, steps were recorded without a workflow version. The
      // driver runs such an execution as version 1. Store that version now, or
      // each step write would search all of the steps for a version.
      if (this.columnNames("step_responses").length > 0) {
        addMissingColumns(this.db, "step_responses", ["workflow_version INTEGER"]);
        this.db.run(`
          UPDATE executions SET workflow_version = COALESCE(${STEP_WORKFLOW_VERSION}, 1)
          WHERE workflow_version IS NULL AND ${OPEN} AND EXISTS (
            SELECT 1 FROM step_responses AS step
            WHERE step.execution_id = executions.execution_id
          );
        `);
      }
      this.dropIndex("executions", "idx_executions_next_claim_at");
      this.dropIndex("executions", "idx_executions_parent");
      this.dropIndex("executions", "idx_executions_unpruned_terminal");
      this.dropIndex("executions", "idx_executions_status");
      this.dropIndex("stores", "idx_stores_store_id");
      // The two layouts have different keys for the receipts of store steps.
      // A table from an earlier version keeps its key, so it needs this index
      // to find the receipts of an execution. Version 0.12 added the index.
      const [firstKey] = this.db
        .query<{ name: string }>(
          `SELECT name FROM pragma_table_info('store_applied_steps') WHERE pk = 1`
        )
        .all();
      if (firstKey?.name === "store_name") {
        this.db.run(`
          CREATE INDEX IF NOT EXISTS idx_store_applied_steps_execution
          ON store_applied_steps(execution_id)
        `);
      } else {
        this.dropIndex("store_applied_steps", "idx_store_applied_steps_execution");
      }
    });
  }

  // The application can have an index with this name on a table of its own, so
  // this drops the index only if it belongs to `table`.
  private dropIndex(table: string, name: string) {
    const index = this.db
      .query(
        `SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = $name AND tbl_name = $table`
      )
      .get({ $name: name, $table: table });
    if (index) this.db.run(`DROP INDEX ${name}`);
  }

  private columnNames(table: string) {
    return this.db
      .query<{ name: string }>(`PRAGMA table_info(${table})`)
      .all()
      .map((column) => column.name);
  }

  setupDb() {
    if (this.compact) {
      this.migrateStandardLayout();
      this.setupCompactDb();
      this.setupAddedColumns();
      return;
    }
    this.db.run(`
      CREATE TABLE IF NOT EXISTS executions (
        execution_id TEXT PRIMARY KEY,
        workflow_id TEXT NOT NULL,
        params TEXT NOT NULL,
        context TEXT NOT NULL,
        status TEXT NOT NULL,
        outcome TEXT,
        admitted_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        due_at INTEGER,
        claimed_due_at INTEGER,
        lease_token INTEGER NOT NULL DEFAULT 0,
        lease_expires_at INTEGER,
        unacknowledged_delivery_count INTEGER NOT NULL DEFAULT 0,
        redeliver_at INTEGER,
        next_claim_at INTEGER,
        parent_execution_id TEXT,
        parent_step_key TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_executions_next_claim_at
      ON executions(next_claim_at) WHERE next_claim_at IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_executions_workflow_id
      ON executions(workflow_id);
      CREATE INDEX IF NOT EXISTS idx_executions_status
      ON executions(status);
    `);
    this.setupAddedColumns();
  }

  /**
   * Adds the columns added since the table was first created, and the child
   * and diverged indexes, if missing, under the write lock so processes
   * opening the file together add them once. Every process sharing the file
   * must support cancellation before anything calls `cancel`, must count
   * expired deliveries before any dispatcher sets a delivery limit, and must
   * support divergence before a diverged execution is parked, or it delivers
   * that execution again. Every process that shares the file must run a
   * version with retention support before anything prunes. A process on an
   * earlier version reads a tombstone as a terminal execution with an empty
   * event and no outcome, and fails to decode it.
   */
  private setupAddedColumns() {
    addMissingColumns(this.db, "executions", ADDED_COLUMNS);
    if (!this.compact) {
      this.db.run(`
        CREATE INDEX IF NOT EXISTS idx_executions_parent
        ON executions(parent_execution_id) WHERE parent_execution_id IS NOT NULL;
      `);
      this.setupRetentionIndex();
    }
    // Operators list diverged executions after each deploy, and few rows
    // have a divergence.
    this.db.run(`
      CREATE INDEX IF NOT EXISTS idx_executions_diverged
      ON executions(divergence_code) WHERE divergence_code IS NOT NULL;
    `);
    this.db.run(`
      CREATE INDEX IF NOT EXISTS idx_executions_prune_cleanup_pending
      ON executions(prune_cleanup_pending) WHERE prune_cleanup_pending = 1;
    `);
  }

  private setupRetentionIndex() {
    this.db.run(`
      CREATE INDEX IF NOT EXISTS idx_executions_unpruned_terminal
      ON executions(updated_at) WHERE ${UNPRUNED_TERMINAL};
    `);
  }

  getWorkflowVersion(executionId: string, lease?: ExecutionLease): number | undefined {
    const row = this.db
      .query<Pick<ExecutionRow, "workflow_version" | "lease_token" | "lease_expires_at">>(
        `SELECT ${this.compact ? `COALESCE(workflow_version, ${STEP_WORKFLOW_VERSION}) AS ` : ""}workflow_version,
           lease_token, lease_expires_at
         FROM executions WHERE execution_id = $executionId`
      )
      .get({ $executionId: executionId });
    if (
      lease &&
      (lease.executionId !== executionId ||
        row?.lease_expires_at == null ||
        Number(row.lease_token) !== lease.token)
    ) {
      throw new LeaseLostError(executionId);
    }
    return toNumberOrNull(row?.workflow_version ?? null) ?? undefined;
  }

  getState(executionId: string): ExecutionState | undefined {
    const row = this.db
      .query<ExecutionRow>(
        `SELECT ${this.columns} FROM executions WHERE execution_id = $executionId`
      )
      .get({ $executionId: executionId });
    return row ? toState(row) : undefined;
  }

  /** The children of an execution that are not detached, in admission order. */
  getAttachedChildStates(parentExecutionId: string): ExecutionState[] {
    // A start writes the child and its start request together, so the compact
    // layout finds the children through the requests and has no parent index.
    return this.db
      .query<ExecutionRow>(
        this.compact
          ? `SELECT ${this.columns} FROM start_requests AS request
             JOIN executions ON executions.execution_id = request.execution_id
             WHERE request.caller_execution_id = $parentExecutionId
               AND executions.parent_execution_id = $parentExecutionId
               AND executions.parent_detached = 0
             ORDER BY executions.rowid`
          : `SELECT ${this.columns} FROM executions
             WHERE parent_execution_id = $parentExecutionId AND parent_detached = 0
             ORDER BY rowid`
      )
      .all({ $parentExecutionId: parentExecutionId })
      .map(toState);
  }

  /**
   * Returns up to `limit` claimable execution IDs, earliest due first, or
   * latest due first when `order` is `"latest"`. `now` is a millisecond Unix
   * timestamp from the runtime clock. When `executionIds` or `workflowIds` is
   * given, only the executions that match are considered.
   */
  getClaimableIds(
    now: number,
    limit: number,
    filter: { executionIds?: readonly string[]; workflowIds?: readonly string[] } = {},
    order: "earliest" | "latest" = "earliest"
  ) {
    const direction = order === "latest" ? "DESC" : "ASC";
    const { executionIds, workflowIds } = filter;
    const due = `next_claim_at <= $now
      AND ($executionIds IS NULL
        OR execution_id IN (SELECT value FROM json_each($executionIds)))
      AND ($workflowIds IS NULL
        OR +workflow_id IN (SELECT value FROM json_each($workflowIds)))`;
    const page = `ORDER BY next_claim_at ${direction}, execution_id ${direction} LIMIT $limit`;
    return this.db
      .query<ExecutionIdRow>(
        `SELECT execution_id
         FROM ${this.compact ? scheduled(due, page) : "executions"}
         WHERE next_claim_at IS NOT NULL AND ${due}
         ${page}`
      )
      .all({
        $now: now,
        $limit: limit,
        $executionIds: executionIds ? JSON.stringify(executionIds) : null,
        $workflowIds: workflowIds ? JSON.stringify(workflowIds) : null,
      })
      .map((row) => row.execution_id);
  }

  /**
   * Up to `limit` IDs of unpruned terminal executions whose retention period
   * has passed at `now`, oldest outcome first. Executions with a join waiter
   * whose joiner exists and is not terminal are left out. Callers check each
   * again with `isExecutionExpired` before writing its tombstone.
   */
  getExpiredIds(retain: RetentionOptions, now: number, limit: number): string[] {
    const cutoffs = retentionCutoffs(retain, now);
    if (cutoffs.latest === null) return [];
    // In the compact layout, only a database that prunes pays for this index.
    if (this.compact) this.setupRetentionIndex();
    return this.db
      .query<ExecutionIdRow>(
        `SELECT execution_id FROM executions AS e
         WHERE pruned_at IS NULL
           AND status IN ('completed', 'failed', 'cancelled')
           AND updated_at <= $latest
           AND updated_at <= COALESCE(
             (SELECT json_extract(c.value, '$[2]') FROM json_each($workflowCutoffs) AS c
              WHERE json_extract(c.value, '$[0]') = e.workflow_id
                AND json_extract(c.value, '$[1]') = e.status),
             CASE
               WHEN e.workflow_id IN (SELECT value FROM json_each($policyWorkflowIds)) THEN NULL
               ELSE json_extract($defaultCutoffs, '$.' || e.status)
             END
           )
           AND NOT EXISTS (
             SELECT 1 FROM join_waiters AS w
             JOIN executions AS j ON j.execution_id = w.execution_id
             WHERE w.target_execution_id = e.execution_id
               AND j.status NOT IN ('completed', 'failed', 'cancelled')
           )
         ORDER BY updated_at, execution_id
         LIMIT $limit`
      )
      .all({
        $latest: cutoffs.latest,
        $workflowCutoffs: JSON.stringify(cutoffs.workflows),
        $policyWorkflowIds: JSON.stringify(cutoffs.policyWorkflowIds),
        $defaultCutoffs: JSON.stringify(cutoffs.default),
        $limit: limit,
      })
      .map((row) => row.execution_id);
  }

  /** Up to `limit` tombstones pending cleanup, in admission order. */
  getPendingPrunes(limit: number): { executionId: string; deleteExecutionStore: boolean }[] {
    return this.db
      .query<PendingPruneRow>(
        `SELECT execution_id, prune_execution_stores FROM executions
         WHERE prune_cleanup_pending = 1
         ORDER BY rowid
         LIMIT $limit`
      )
      .all({ $limit: limit })
      .map((row) => ({
        executionId: row.execution_id,
        deleteExecutionStore: Boolean(row.prune_execution_stores),
      }));
  }

  /**
   * Returns the leases that have not expired at `now`.
   *
   * An execution with a lease has a `next_claim_at` until it is terminal, so
   * the query walks the `next_claim_at` index. No index covers
   * `lease_expires_at`, so the query visits every execution that is not
   * terminal. This cost is acceptable because a dispatcher runs the query
   * only once, when it starts. An index on `lease_expires_at` would add a
   * row written to every claim and every renewal.
   */
  getLiveLeases(now: number) {
    return this.db
      .query<
        Pick<ExecutionRow, "execution_id" | "workflow_id" | "lease_token"> & {
          lease_expires_at: number;
          lease_slot: number | null;
          lease_duration: number | null;
        }
      >(
        `SELECT execution_id, workflow_id, lease_token, lease_expires_at, lease_slot,
           lease_duration
         FROM ${this.compact ? scheduled("lease_expires_at > $now") : "executions"}
         WHERE next_claim_at IS NOT NULL AND lease_expires_at > $now`
      )
      .all({ $now: now })
      .map((row) => ({
        executionId: row.execution_id,
        workflowId: row.workflow_id,
        token: Number(row.lease_token),
        expiresAt: Number(row.lease_expires_at),
        slot: toNumberOrNull(row.lease_slot),
        duration: toNumberOrNull(row.lease_duration),
      }));
  }

  /**
   * Returns the row's `lease_duration` if `token` is the row's current lease.
   * Otherwise returns null.
   */
  getLeaseDuration(executionId: string, token: number): number | null {
    const row = this.db
      .query<{ lease_duration: number | null }>(
        `SELECT lease_duration FROM executions
         WHERE execution_id = $executionId AND lease_token = $token`
      )
      .get({ $executionId: executionId, $token: token });
    return toNumberOrNull(row?.lease_duration ?? null);
  }

  /**
   * Records that the delivery under lease `token` has begun. Returns false
   * if `token` is not the current lease. Also returns false if a delivery
   * under this lease or a later lease has already begun.
   */
  markBegun(executionId: string, token: number): boolean {
    const { changes } = this.db
      .query(
        `UPDATE executions SET begun_lease_token = $token
         WHERE execution_id = $executionId AND lease_token = $token
           AND (begun_lease_token IS NULL OR begun_lease_token < $token)`
      )
      .run({ $executionId: executionId, $token: token });
    return Number(changes) > 0;
  }

  /**
   * Returns the earliest `next_claim_at` of all executions, or only of the
   * executions of `workflowIds`. Returns null if no execution is waiting to
   * be claimed.
   *
   * With `workflowIds`, the query walks the `next_claim_at` index and skips
   * the executions of other workflows. The `+` before `workflow_id` stops
   * SQLite from using the `workflow_id` index instead. That index also holds
   * finished executions, so it would be slower.
   */
  getEarliestClaimAt(workflowIds?: readonly string[]): number | null {
    if (this.compact) {
      const filter = workflowIds
        ? "+workflow_id IN (SELECT value FROM json_each($workflowIds))"
        : "TRUE";
      const row = this.db
        .query<{ next_claim_at: number | null }>(
          `SELECT MIN(next_claim_at) AS next_claim_at FROM (
             SELECT * FROM (
               SELECT next_claim_at FROM executions
               WHERE cold = 1 AND next_claim_at IS NOT NULL AND ${filter}
               ORDER BY next_claim_at LIMIT 1
             )
             UNION ALL
             SELECT next_claim_at
             FROM (SELECT * FROM executions ORDER BY rowid DESC LIMIT ${WINDOW})
             WHERE cold = 0 AND next_claim_at IS NOT NULL AND ${filter}
           )`
        )
        .get(workflowIds ? { $workflowIds: JSON.stringify(workflowIds) } : undefined);
      return row?.next_claim_at == null ? null : Number(row.next_claim_at);
    }
    const row = workflowIds
      ? this.db
          .query<{ next_claim_at: number | null }>(
            `SELECT next_claim_at FROM executions
             WHERE next_claim_at IS NOT NULL
               AND +workflow_id IN (SELECT value FROM json_each($workflowIds))
             ORDER BY next_claim_at
             LIMIT 1`
          )
          .get({ $workflowIds: JSON.stringify(workflowIds) })
      : this.db
          .query<{ next_claim_at: number | null }>(
            `SELECT MIN(next_claim_at) AS next_claim_at FROM executions
             WHERE next_claim_at IS NOT NULL`
          )
          .get();
    return row?.next_claim_at == null ? null : Number(row.next_claim_at);
  }

  /**
   * Up to `limit + 1` executions that match the request, newest first. `now`
   * is used to decide which executions are `running`. Tombstones match only
   * `status: "pruned"`. Only the conditions the request uses are added, so
   * SQLite can read a filter through the `workflow_id` or `status` index,
   * whose entries are in rowid order.
   */
  listStates(
    request: PreparedExecutionListRequest,
    now: number
  ): SequencedExecutionState[] {
    const conditions: string[] = [];
    let openPage = false;
    const bindings: SqliteParameters = { $limit: request.limit + 1 };
    if (request.workflowId !== undefined) {
      conditions.push("workflow_id = $workflowId");
      bindings.$workflowId = request.workflowId;
    }
    if (request.beforeSequence !== undefined) {
      conditions.push("rowid < $before");
      bindings.$before = request.beforeSequence;
    }
    // `running` is derived from a live lease, so the other statuses exclude
    // executions whose lease has not expired.
    if (request.status === "pruned") {
      conditions.push("pruned_at IS NOT NULL");
    } else {
      conditions.push("pruned_at IS NULL");
      if (request.status === "running") {
        conditions.push("lease_expires_at IS NOT NULL AND lease_expires_at > $now");
        bindings.$now = now;
      } else if (request.status !== undefined) {
        conditions.push(
          "status = $status AND (lease_expires_at IS NULL OR lease_expires_at <= $now)"
        );
        // SQLite uses a partial index only if the query repeats its condition.
        if (this.compact && isTerminalExecutionStatus(request.status)) {
          conditions.push(UNPRUNED_TERMINAL);
        }
        bindings.$status = request.status;
        bindings.$now = now;
      }
    }
    if (
      this.compact &&
      (request.status === "running" ||
        request.status === "admitted" ||
        request.status === "suspended")
    ) {
      openPage = true;
    }
    if (request.diverged !== undefined) {
      conditions.push(
        request.diverged ? "divergence_code IS NOT NULL" : "divergence_code IS NULL"
      );
    }
    if (openPage) {
      // The page is in the window or in the first matching cold executions.
      conditions.push(`rowid IN (
        SELECT * FROM (SELECT rowid FROM executions ORDER BY rowid DESC LIMIT ${WINDOW})
        UNION ALL
        SELECT * FROM (
          SELECT rowid FROM executions
          WHERE cold = 1 AND ${OPEN} AND ${conditions.join(" AND ")}
          ORDER BY rowid DESC LIMIT $limit
        )
      )`);
    }
    return this.db
      .query<SequencedExecutionRow>(
        // Without table statistics, the planner scans in rowid order for
        // the ORDER BY and LIMIT instead of using the divergence index.
        `SELECT ${this.columns}, rowid AS sequence FROM executions
         ${request.diverged === true ? "INDEXED BY idx_executions_diverged" : ""}
         ${conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : ""}
         ORDER BY rowid DESC
         LIMIT $limit`
      )
      .all(bindings)
      .map((row) => ({
        state: toState(row),
        admissionSequence: Number(row.sequence),
      }));
  }

  /**
   * Returns false when the execution ID is already in use. `claim` describes
   * the lease of a state that is inserted already claimed.
   */
  insertState(state: ExecutionState, claim?: { slot: number | null; duration: number }): boolean {
    const result = this.db
      .query(
        `INSERT INTO executions (
           execution_id, workflow_id, params, context, status, outcome,
           admitted_at, updated_at, due_at, claimed_due_at, lease_token,
           lease_expires_at, unacknowledged_delivery_count, expired_delivery_count, redeliver_at,
           next_claim_at, parent_execution_id, parent_step_key,
           parent_detached, cancellation_reason, cancellation_source,
           cancellation_forced, cancellation_requested_at,
           cancellation_delivered_at, workflow_version, divergence_code,
           divergence_step_key, divergence_message, divergence_detected_at,
           pruned_at, prune_cleanup_pending, prune_execution_stores,
           lease_slot, lease_duration
         ) VALUES (
           $executionId, $workflowId, $params, $context, $status, $outcome,
           $admittedAt, $updatedAt, $dueAt, $claimedDueAt, $leaseToken,
           $leaseExpiresAt, $unacknowledgedDeliveryCount, $expiredDeliveryCount, $redeliverAt,
           $nextClaimAt, $parentExecutionId, $parentStepKey,
           $parentDetached, $cancellationReason, $cancellationSource,
           $cancellationForced, $cancellationRequestedAt,
           $cancellationDeliveredAt, $workflowVersion, $divergenceCode,
           $divergenceStepKey, $divergenceMessage, $divergenceDetectedAt,
           $prunedAt, $pruneCleanupPending, $pruneExecutionStores,
           $leaseSlot, $leaseDuration
         )
         ON CONFLICT(execution_id) DO NOTHING`
      )
      .run({
        ...toBindings(state),
        $parentExecutionId: state.parent?.executionId ?? null,
        $parentStepKey: state.parent?.stepKey ?? null,
        $parentDetached: state.parent?.detached ? 1 : 0,
        $leaseSlot: claim?.slot ?? null,
        $leaseDuration: claim?.duration ?? null,
      });
    if (Number(result.changes) !== 1) return false;
    this.schedule.value++;
    if (this.compact) this.markCold();
    return true;
  }

  /**
   * Marks the execution that the last insert moved out of the window, if it is
   * still open. Every insert calls this and rows are never deleted, so no
   * execution leaves the window unchecked.
   */
  private markCold() {
    this.db
      .query(
        `UPDATE executions SET cold = 1
         WHERE rowid = (SELECT rowid FROM executions ORDER BY rowid DESC LIMIT 1 OFFSET ${WINDOW})
           AND cold = 0 AND ${OPEN}`
      )
      .run();
  }

  /**
   * Writes a tombstone state over the row, and clears the parent link, which
   * `updateState` leaves alone.
   */
  replaceWithTombstone(before: ExecutionState, after: ExecutionState) {
    if (after.pruned === null) {
      throw new Error(`Execution "${after.executionId}" is not a tombstone`);
    }
    this.updateState(before, after);
    this.db
      .query(
        `UPDATE executions SET
           parent_execution_id = NULL,
           parent_step_key = NULL,
           parent_detached = 0
         WHERE execution_id = $executionId`
      )
      .run({ $executionId: after.executionId });
  }

  /**
   * Writes only the columns whose values differ between `before` and
   * `after`. `before` is the state that was read from the row.
   *
   * An UPDATE writes every index on each column that it sets, even if the
   * value does not change. Durable Object storage bills each index entry as
   * a row written. So the update leaves out the columns that keep their
   * value, and runs no statement if no column changes. The parent link is
   * immutable, so it is never written.
   *
   * The same statement writes `claim` to `lease_slot` and `lease_duration`.
   * A null slot clears `lease_slot`. These columns have no index, so writing
   * them adds no row written.
   */
  updateState(
    before: ExecutionState,
    after: ExecutionState,
    claim?: { slot: number | null; duration: number }
  ) {
    const previous = toBindings(before);
    const next = toBindings(after);
    const changed = UPDATED_COLUMNS.filter(
      ([parameter]) => previous[parameter] !== next[parameter]
    );
    const bindings: SqliteParameters = { $executionId: after.executionId };
    for (const [parameter] of changed) bindings[parameter] = next[parameter];
    const columns = changed.map(([parameter, column]) => `${column} = ${parameter}`);
    if (claim) {
      bindings.$leaseSlot = claim.slot;
      bindings.$leaseDuration = claim.duration;
      columns.push("lease_slot = $leaseSlot", "lease_duration = $leaseDuration");
    }
    if (columns.length === 0) return;
    if ("$nextClaimAt" in bindings) this.schedule.value++;
    // The version can be on a step record only. Pruning deletes those records,
    // so copy the version when the row is written anyway.
    if (this.compact && after.workflowVersion !== null && !bindings.$workflowVersion) {
      bindings.$workflowVersion = after.workflowVersion;
      columns.push("workflow_version = COALESCE(workflow_version, $workflowVersion)");
    }
    this.db
      .query(
        `UPDATE executions SET ${columns.join(", ")}
         WHERE execution_id = $executionId`
      )
      .run(bindings);
  }
}

function toState(row: ExecutionRow): ExecutionState {
  return {
    executionId: row.execution_id,
    workflowId: row.workflow_id,
    params: row.params,
    context: row.context,
    status: row.status,
    outcome: row.outcome,
    admittedAt: Number(row.admitted_at),
    updatedAt: Number(row.updated_at),
    dueAt: toNumberOrNull(row.due_at),
    claimedDueAt: toNumberOrNull(row.claimed_due_at),
    leaseToken: Number(row.lease_token),
    leaseExpiresAt: toNumberOrNull(row.lease_expires_at),
    unacknowledgedDeliveryCount: Number(row.unacknowledged_delivery_count),
    expiredDeliveryCount: Number(row.expired_delivery_count),
    redeliverAt: toNumberOrNull(row.redeliver_at),
    parent:
      row.parent_execution_id !== null && row.parent_step_key !== null
        ? {
            executionId: row.parent_execution_id,
            stepKey: row.parent_step_key,
            detached: Boolean(row.parent_detached),
          }
        : null,
    cancellation:
      row.cancellation_requested_at !== null
        ? {
            reason: row.cancellation_reason,
            source: row.cancellation_source,
            forced: Boolean(row.cancellation_forced),
            requestedAt: Number(row.cancellation_requested_at),
            deliveredAt: toNumberOrNull(row.cancellation_delivered_at),
          }
        : null,
    workflowVersion: toNumberOrNull(row.workflow_version ?? row.step_workflow_version ?? null),
    divergence:
      row.divergence_code !== null
        ? {
            code: row.divergence_code as ExecutionDivergenceState["code"],
            stepKey: row.divergence_step_key,
            message: row.divergence_message ?? "",
            detectedAt: Number(row.divergence_detected_at ?? 0),
          }
        : null,
    pruned:
      row.pruned_at !== null
        ? {
            prunedAt: Number(row.pruned_at),
            cleanupPending: Boolean(row.prune_cleanup_pending),
            deleteExecutionStore: Boolean(row.prune_execution_stores),
          }
        : null,
  };
}

function toBindings(state: ExecutionState) {
  return {
    $executionId: state.executionId,
    $workflowId: state.workflowId,
    $params: state.params,
    $context: state.context,
    $status: state.status,
    $outcome: state.outcome,
    $admittedAt: state.admittedAt,
    $updatedAt: state.updatedAt,
    $dueAt: state.dueAt,
    $claimedDueAt: state.claimedDueAt,
    $leaseToken: state.leaseToken,
    $leaseExpiresAt: state.leaseExpiresAt,
    $unacknowledgedDeliveryCount: state.unacknowledgedDeliveryCount,
    $expiredDeliveryCount: state.expiredDeliveryCount,
    $redeliverAt: state.redeliverAt,
    $nextClaimAt: nextClaimAt(state),
    $cancellationReason: state.cancellation?.reason ?? null,
    $cancellationSource: state.cancellation?.source ?? null,
    $cancellationForced:
      state.cancellation === null ? null : state.cancellation.forced ? 1 : 0,
    $cancellationRequestedAt: state.cancellation?.requestedAt ?? null,
    $cancellationDeliveredAt: state.cancellation?.deliveredAt ?? null,
    $workflowVersion: state.workflowVersion,
    $divergenceCode: state.divergence?.code ?? null,
    $divergenceStepKey: state.divergence?.stepKey ?? null,
    $divergenceMessage: state.divergence?.message ?? null,
    $divergenceDetectedAt: state.divergence?.detectedAt ?? null,
    $prunedAt: state.pruned?.prunedAt ?? null,
    $pruneCleanupPending: state.pruned?.cleanupPending ? 1 : 0,
    $pruneExecutionStores: state.pruned?.deleteExecutionStore ? 1 : 0,
  };
}

const TERMINAL_STATUSES = ["completed", "failed", "cancelled"] as const;

/**
 * The latest `updated_at` at which each policy's executions have expired at
 * `now`. `latest` is the latest of them, or null when no policy has a period.
 */
function retentionCutoffs(retain: RetentionOptions, now: number) {
  let latest: number | null = null;
  const cutoffsOf = (policy: RetentionOptions["default"]) => {
    const cutoffs: Partial<Record<(typeof TERMINAL_STATUSES)[number], number>> = {};
    for (const status of TERMINAL_STATUSES) {
      const period = policy?.[status];
      if (period === undefined) continue;
      cutoffs[status] = now - period;
      latest = latest === null ? now - period : Math.max(latest, now - period);
    }
    return cutoffs;
  };
  const workflows: [string, string, number][] = [];
  const policyWorkflowIds = Object.keys(retain.workflows ?? {});
  for (const workflowId of policyWorkflowIds) {
    for (const [status, cutoff] of Object.entries(cutoffsOf(retain.workflows![workflowId]))) {
      workflows.push([workflowId, status, cutoff]);
    }
  }
  return {
    default: cutoffsOf(retain.default),
    workflows,
    policyWorkflowIds,
    latest: latest as number | null,
  };
}

type Bindings = ReturnType<typeof toBindings>;

// The columns that `updateState` can write, each with the parameter that
// binds it. The ID and the parent link never change, so they are not listed.
const UPDATED_COLUMNS: readonly (readonly [keyof Bindings, string])[] = [
  ["$workflowId", "workflow_id"],
  ["$params", "params"],
  ["$context", "context"],
  ["$status", "status"],
  ["$outcome", "outcome"],
  ["$admittedAt", "admitted_at"],
  ["$updatedAt", "updated_at"],
  ["$dueAt", "due_at"],
  ["$claimedDueAt", "claimed_due_at"],
  ["$leaseToken", "lease_token"],
  ["$leaseExpiresAt", "lease_expires_at"],
  ["$unacknowledgedDeliveryCount", "unacknowledged_delivery_count"],
  ["$expiredDeliveryCount", "expired_delivery_count"],
  ["$redeliverAt", "redeliver_at"],
  ["$nextClaimAt", "next_claim_at"],
  ["$cancellationReason", "cancellation_reason"],
  ["$cancellationSource", "cancellation_source"],
  ["$cancellationForced", "cancellation_forced"],
  ["$cancellationRequestedAt", "cancellation_requested_at"],
  ["$cancellationDeliveredAt", "cancellation_delivered_at"],
  ["$workflowVersion", "workflow_version"],
  ["$divergenceCode", "divergence_code"],
  ["$divergenceStepKey", "divergence_step_key"],
  ["$divergenceMessage", "divergence_message"],
  ["$divergenceDetectedAt", "divergence_detected_at"],
  ["$prunedAt", "pruned_at"],
  ["$pruneCleanupPending", "prune_cleanup_pending"],
  ["$pruneExecutionStores", "prune_execution_stores"],
];

function toNumberOrNull(value: number | null) {
  return value === null ? null : Number(value);
}
