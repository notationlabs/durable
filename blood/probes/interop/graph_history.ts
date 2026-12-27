import type { SqliteDriver } from "../../../packages/sqlite-runtime/src/sqlite-driver";

type RecordRow = {
  execution_id: string;
  step_key: string;
  step_attempt: number;
  step_response: string;
};

/**
 * The TypeScript join runs through an extra async generator. The timer can start
 * first, whereas a single Blood slot can register the join first. At a crash the
 * saved waits determine which branch can beat the timer on the next delivery.
 */
export class GraphHistory {
  private records = new Map<string, string>();
  private expected?: number;
  decision?: { delivery: number; index: number; calls: string };

  constructor(private crash: number, private approves: boolean) {}

  observe(db: SqliteDriver, delivery: number, target: string | undefined, calls: string) {
    const rows = db.query<RecordRow>("SELECT * FROM step_responses").all();
    const current = new Map(rows.map((row) => [
      JSON.stringify([row.execution_id, row.step_key, row.step_attempt]),
      JSON.stringify(row),
    ]));
    for (const [key, record] of this.records) {
      if (current.get(key) !== record) {
        throw new Error(`Delivery ${delivery} lost or changed ${key}`);
      }
    }
    this.records = current;
    const step = (key: string) => rows.find((r) => r.execution_id === "x" && r.step_key === key);
    if (delivery === this.crash) {
      if (!target) throw new Error("The graph finished before the crash");
      // A child that has already started can finish during the parent's lost
      // lease. An elapsed timer beats a join that had yet to register.
      const childReady = target === "x" && step("send");
      const timerFirst = step("ten") && !step("done");
      this.expected = this.approves ? 0 : childReady && !timerFirst ? 1 : 2;
    }
    const decision = step("ways");
    if (decision) {
      const { index } = JSON.parse(decision.step_response);
      if (this.expected === undefined || index !== this.expected) {
        throw new Error(`Expected branch ${this.expected}, recorded ${index} in delivery ${delivery}`);
      }
      this.decision ??= { delivery, index, calls };
      if (calls !== this.decision.calls) throw new Error("A payment ran again after the race ended");
    }
    if (target) return;
    if (!decision || this.expected === undefined) throw new Error("Missing race decision");
    const executions = db.query<{ execution_id: string; status: string; outcome: string }>(
      "SELECT execution_id, status, outcome FROM executions"
    ).all();
    if (executions.length !== 2 || executions.some((row) => row.status !== "completed")) {
      throw new Error("Parent or child did not finish");
    }
    const result = JSON.parse(executions.find((row) => row.execution_id === "x")!.outcome).result;
    if (result !== ["0 true", "1 waits 951782400123", "2 undefined"][this.expected]) {
      throw new Error(`Result ${result} disagrees with branch ${this.expected}`);
    }
    for (const table of ["store_waiters", "join_waiters", "effect_waiters"]) {
      if (db.query(`SELECT 1 FROM ${table} LIMIT 1`).get()) throw new Error(`Stale rows in ${table}`);
    }
  }
}
