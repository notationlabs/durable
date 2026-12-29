import type { SqliteDriver } from "../sqlite-driver";
import { addMissingColumns, usesCompactLayout } from "../sqlite-transaction";

class StepReponseRow {
  execution_id!: string;
  step_key!: string;
  step_attempt!: number;
  step_done!: 0 | 1;
  step_response!: string;
  step_kind!: string | null;
}

export class StepResponsesDao {
  private db: SqliteDriver;
  /** Whether each step record also holds the workflow version of its execution. */
  readonly storesVersion: boolean;

  constructor(db: SqliteDriver) {
    this.db = db;
    this.storesVersion = usesCompactLayout(db);
    this.setupDb();
  }

  // WITHOUT ROWID stores each record in the primary key's index, so each
  // record costs one row written. This does not change a table that an
  // earlier version created. That table keeps its rowid, and a second index
  // that repeats the primary key.
  setupDb() {
    this.db.run(`
      CREATE TABLE IF NOT EXISTS step_responses (
        execution_id TEXT NOT NULL,
        step_key TEXT NOT NULL,
        step_attempt INTEGER NOT NULL,
        step_done BOOL NOT NULL,
        step_response TEXT NOT NULL,
        PRIMARY KEY (execution_id, step_key, step_attempt)
      ) WITHOUT ROWID;
    `);
    // Rows from before `step_kind` have no kind, so a delivery does not
    // compare their kind on replay.
    addMissingColumns(this.db, "step_responses", ["step_kind TEXT"]);
    if (this.storesVersion) {
      addMissingColumns(this.db, "step_responses", ["workflow_version INTEGER"]);
    }
  }

  listStepKeys(executionId: string) {
    return this.db
      .query<{ step_key: string }>(
        `SELECT DISTINCT step_key FROM step_responses WHERE execution_id = $executionId`
      )
      .all({ $executionId: executionId })
      .map((row) => row.step_key);
  }

  getAllSteps() {
    const query = this.db.query(`SELECT * FROM step_responses`);
    return query.all();
  }

  deleteAll() {
    const query = this.db.query(`DELETE FROM step_responses`);
    query.run();
  }

  deleteExecutionSteps(executionId: string) {
    this.db
      .query(`DELETE FROM step_responses WHERE execution_id = $executionId`)
      .run({ $executionId: executionId });
  }

  getLatestStepResponse(executionId: string, stepKey: string) {
    const query = this.db.query<StepReponseRow>(
      `SELECT * FROM step_responses
       WHERE execution_id = $executionId
       AND step_key = $stepKey
       ORDER BY step_attempt DESC LIMIT 1`
    );

    const result = query.get({
      $executionId: executionId,
      $stepKey: stepKey,
    });

    return result;
  }

  /** The latest attempt of every step of an execution. */
  getLatestStepResponses(executionId: string) {
    return this.db
      .query<StepReponseRow>(
        `SELECT * FROM step_responses AS latest
         WHERE execution_id = $executionId
         AND step_attempt = (
           SELECT MAX(step_attempt) FROM step_responses
           WHERE execution_id = latest.execution_id AND step_key = latest.step_key
         )`
      )
      .all({ $executionId: executionId });
  }

  getStepResponse(executionId: string, stepKey: string, stepAttempt: number) {
    return this.db
      .query<StepReponseRow>(
        `SELECT * FROM step_responses
         WHERE execution_id = $executionId
         AND step_key = $stepKey
         AND step_attempt = $stepAttempt`
      )
      .get({
        $executionId: executionId,
        $stepKey: stepKey,
        $stepAttempt: stepAttempt,
      });
  }

  insertStepResponse(
    executionId: string,
    stepKey: string,
    stepAttempt: number,
    stepDone: boolean,
    stepResponseJson: string,
    stepKind: string | null,
    workflowVersion?: number
  ) {
    const versioned = workflowVersion !== undefined;
    const query = this.db.query(
      `INSERT INTO step_responses (execution_id, step_key, step_attempt, step_done, step_response, step_kind${versioned ? ", workflow_version" : ""})
        VALUES ($executionId, $stepKey, $stepAttempt, $stepDone, $stepResponse, $stepKind${versioned ? ", $workflowVersion" : ""})`
    );

    query.run({
      $executionId: executionId,
      $stepKey: stepKey,
      $stepAttempt: stepAttempt,
      $stepDone: stepDone,
      $stepResponse: stepResponseJson,
      $stepKind: stepKind,
      ...(versioned ? { $workflowVersion: workflowVersion } : {}),
    });
  }
}
