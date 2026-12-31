import { createHash } from "crypto";
import { EventEmitter } from "node:events";
import {
  DispatcherObject,
  WorkflowObject,
  inDispatcher,
  toDurableObject,
} from "../../packages/durable/dist/cloudflare.js";
import type { MiddlewareFunction } from "../../packages/durable/dist/runtime.js";
import { padding } from "./padding";
import { createTables, isolateId, live, router, scope, type Recorder, type Scope } from "./workflows";

export { DispatcherConnection } from "../../packages/durable/dist/cloudflare.js";

type Storage = {
  sql: {
    exec(query: string, ...bindings: unknown[]): { toArray(): any[]; rowsWritten?: number };
    databaseSize: number;
  };
  transactionSync<R>(closure: () => R): R;
  setAlarm(at: number | Date): Promise<void>;
  deleteAlarm(): Promise<void>;
  getAlarm(): Promise<number | null>;
  sync(): Promise<void>;
};
type AlarmInfo = { retryCount: number; isRetry: boolean };
type AlarmProbe = { case: string; t: number; peek: boolean; hold: number; n: number };
type State = {
  storage: Storage;
  waitUntil(promise: Promise<unknown>): void;
  abort(reason?: string): void;
  id: Scope["id"];
  exports?: object;
};
type Stub = { fetch(request: Request | string, init?: RequestInit): Promise<Response> };
type Namespace = {
  idFromName(name: string): unknown;
  get(id: unknown): Stub;
  jurisdiction(jurisdiction: string): Namespace;
};
type Env = Record<Binding | "PROBE", Namespace> & { E2E_SECRET?: string };

// For each isolated mode, the binding of the `WorkflowObject` class that runs
// its deliveries.
const DELIVERIES = { WORKFLOWS: "WORKFLOW_DELIVERIES", LIMITED: "LIMITED_DELIVERIES" } as const;

// `?mode=` selects the dispatcher class. Each mode has its own namespace, so
// the same object name can be used in every mode.
const MODES = {
  isolated: "WORKFLOWS",
  inline: "INLINE",
  "isolated-limit": "LIMITED",
  "inline-limit": "INLINE_LIMITED",
} as const;
type Binding = (typeof MODES)[keyof typeof MODES];
const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value, null, 2), {
    status,
    headers: { "content-type": "application/json" },
  });

function log(storage: Storage, instance: string, event: string, detail?: unknown) {
  storage.sql.exec(
    "INSERT INTO e2e_log (at, isolate, instance, event, detail) VALUES (?, ?, ?, ?, ?)",
    Date.now(),
    isolateId(),
    instance,
    event,
    detail === undefined ? null : JSON.stringify(detail)
  );
}

function captureStack(): string[] {
  const holder: { stack?: string } = {};
  Error.captureStackTrace(holder, captureStack);
  return (holder.stack ?? "").split("\n");
}

function describe(value: unknown): unknown {
  if (value instanceof Error) return { name: value.name, message: value.message, stack: value.stack };
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, v instanceof Error ? describe(v) : v]));
  }
  return value;
}

// Also write warnings and errors to the debug log of the object that logged
// them. Then a run can count them afterwards without a tail session. A
// delivery in a `WorkflowObject` instance logs only to the console, because
// its scope has no recorder and its storage has no log table.
const record = (level: string, method: "log" | "warn" | "error") => (...args: unknown[]) => {
  console[method](...args);
  const object = scope.getStore();
  if (level !== "info" && object?.recorder) log(object.storage as Storage, object.instance, `log-${level}`, args.map(describe));
};
const logger = { info: record("info", "log"), warn: record("warn", "warn"), error: record("error", "error") };

// Record in the context which object admitted the execution. A step can
// then send its evidence to that object, from any instance.
const tagObject = (binding: Binding): MiddlewareFunction => async (req, event, next) => {
  event.context.set("binding", binding);
  const { searchParams } = new URL(req.url);
  event.context.set("object", searchParams.get("object") ?? "default");
  const jurisdiction = searchParams.get("jurisdiction");
  if (jurisdiction) event.context.set("jurisdiction", jurisdiction);
  return next();
};

// Wraps `ctx` so that every SQL query adds its `rowsWritten` to `counter`.
// A cursor's `rowsWritten` is final only after the cursor is read to the end.
// The runtime reads every cursor with `toArray`, so the count is taken there.
function countRows(ctx: State, counter: { rows: number }): State {
  const { storage } = ctx;
  return {
    storage: {
      sql: {
        exec: (query, ...bindings) => {
          const cursor = storage.sql.exec(query, ...bindings);
          return {
            toArray: () => {
              const rows = cursor.toArray();
              counter.rows += cursor.rowsWritten ?? 0;
              return rows;
            },
          };
        },
        get databaseSize() {
          return storage.sql.databaseSize;
        },
      },
      transactionSync: (closure) => storage.transactionSync(closure),
      setAlarm: (at) => storage.setAlarm(at),
      deleteAlarm: () => storage.deleteAlarm(),
      getAlarm: () => storage.getAlarm(),
      sync: () => storage.sync(),
    },
    waitUntil: (promise) => ctx.waitUntil(promise),
    abort: (reason) => ctx.abort(reason),
    exports: ctx.exports,
    id: ctx.id,
  };
}

function createClass(binding: Binding, limits: { maxExpiredDeliveries?: number } = {}) {
  const deliveries = DELIVERIES[binding as keyof typeof DELIVERIES];
  const Base = DispatcherObject({
    workflows: deliveries
      ? toDurableObject((env) => env[deliveries], limits)
      : inDispatcher(router, limits),
    basePath: "/durable",
    logger: logger as never,
    middleware: [tagObject(binding)],
    observationMiddleware: [],
  });
  return class extends Base {
    private instance = crypto.randomUUID().slice(0, 8);
    private constructedAt = Date.now();
    private alarms = 0;
    private ready = false;
    // The state without the row counter. The e2e scenarios write their own
    // tables through it, so their rows are not counted.
    private readonly state: State;
    private readonly written = { rows: 0 };

    constructor(ctx: State, env: unknown) {
      super(ctx, env);
      this.state = ctx;
      // The workerd base class accepts only the real state. So `ctx` is
      // replaced after `super()` with a copy that counts the rows the runtime
      // writes. The host reads `ctx` for the first time after the constructor.
      Object.defineProperty(this, "ctx", { value: countRows(ctx, this.written) });
    }

    private enter<R>(fn: () => R): R {
      const { storage } = this.state;
      if (!this.ready) {
        this.ready = true;
        createTables(storage.sql);
        log(storage, this.instance, "constructed");
      }
      return scope.run({ ...this.scope, recorder: this.recorder }, fn);
    }

    private get scope(): Scope {
      const { storage, id } = this.state;
      return { storage, isolate: isolateId(), instance: this.instance, id };
    }

    private recorder: Recorder = {
      e2eBump: async (name) => this.e2eBump(name),
      e2eMark: async (event, detail) => this.e2eMark(event, detail),
      e2eLive: async (delta) => this.e2eLive(delta),
    };

    fetch(request: Request) {
      return this.enter(() => this.handle(request));
    }

    // Step functions call this method. The caller can be this instance or
    // the `WorkflowObject` instance that runs the delivery.
    e2eBump(name: string) {
      return this.enter(() => {
        const [row] = this.state.storage.sql
          .exec(
            "INSERT INTO e2e_counters (name, count) VALUES (?, 1) ON CONFLICT (name) DO UPDATE SET count = count + 1 RETURNING count",
            name
          )
          .toArray();
        return { count: row.count as number, instance: this.instance };
      });
    }

    e2eMark(event: string, detail: unknown) {
      this.enter(() => log(this.state.storage, this.instance, event, detail));
    }

    e2eLive(delta: number) {
      live.active += delta;
      live.maxActive = Math.max(live.maxActive, live.active);
    }

    private async handle(request: Request) {
      const url = new URL(request.url);
      if (url.pathname.startsWith("/durable/")) return super.fetch(request);
      const { storage } = this.state;
      switch (url.pathname) {
        case "/debug/state":
          return json({
            isolateId: isolateId(),
            instance: this.instance,
            constructedAt: this.constructedAt,
            id: { name: this.state.id.name, jurisdiction: this.state.id.jurisdiction },
            padding,
            now: Date.now(),
            alarm: await storage.getAlarm(),
            nextClaimAt: this.durable.runtime.executions.nextClaimAt(),
            databaseSize: storage.sql.databaseSize,
            rowsWritten: this.written.rows,
            live,
          });
        case "/debug/sql": {
          const { query, bindings = [] } = (await request.json()) as {
            query: string;
            bindings?: unknown[];
          };
          try {
            return json(storage.sql.exec(query, ...bindings).toArray());
          } catch (err) {
            return json({ error: String(err) }, 400);
          }
        }
        case "/debug/log":
          return json(
            storage.sql
              .exec("SELECT * FROM e2e_log WHERE id > ? ORDER BY id", Number(url.searchParams.get("after") ?? 0))
              .toArray()
          );
        case "/debug/reset-live":
          live.active = 0;
          live.maxActive = 0;
          return json(live);
        case "/debug/abort":
          log(storage, this.instance, "abort");
          this.state.abort("e2e abort");
          return json({ aborted: true });
      }
      return new Response("Not found", { status: 404 });
    }

    alarm() {
      return this.enter(async () => {
        const { storage } = this.state;
        const n = ++this.alarms;
        log(storage, this.instance, "alarm-start", { n });
        try {
          await super.alarm();
        } finally {
          log(storage, this.instance, "alarm-end", {
            n,
            alarm: await storage.getAlarm(),
          });
        }
      });
    }
  };
}

export class Workflows extends createClass("WORKFLOWS") {}
export class InlineWorkflows extends createClass("INLINE") {}
// The `spin-neighbours` scenario uses this class: a CPU-bound step fails at
// its third expired delivery.
export class LimitedWorkflows extends createClass("LIMITED", { maxExpiredDeliveries: 3 }) {}
export class InlineLimitedWorkflows extends createClass("INLINE_LIMITED", { maxExpiredDeliveries: 3 }) {}

// Returns a class that runs the deliveries of a dispatcher class. The steps
// read their instance from the async context. The class does not use its own
// storage.
function createDeliveryClass() {
  const Base = WorkflowObject({ router, logger: logger as never });
  const start = Base.prototype.durableStartDelivery;
  return class extends Base {
    private instance = crypto.randomUUID().slice(0, 8);

    durableStartDelivery(...args: Parameters<typeof start>) {
      const { storage, id } = this.ctx as unknown as State;
      const scoped: Scope = { storage, isolate: isolateId(), instance: this.instance, id };
      return scope.run(scoped, () => start.apply(this, args));
    }
  };
}

export class WorkflowDeliveries extends createDeliveryClass() {}
export class LimitedWorkflowDeliveries extends createDeliveryClass() {}

function attempt(fn: () => unknown) {
  try {
    return { ok: true, value: fn() };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
}

export class Probe {
  private instance = crypto.randomUUID().slice(0, 8);

  constructor(private ctx: State) {
    ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS e2e_log (id INTEGER PRIMARY KEY, at INTEGER, isolate TEXT, instance TEXT, event TEXT, detail TEXT)"
    );
  }

  async fetch(request: Request) {
    const url = new URL(request.url);
    const { storage } = this.ctx;
    const sql = storage.sql;
    switch (url.pathname) {
      case "/probe/sql": {
        sql.exec("DROP TABLE IF EXISTS p; DROP TABLE IF EXISTS q");
        const r: Record<string, unknown> = {};
        r.multiStatement = attempt(() =>
          sql.exec(
            "CREATE TABLE p (id INTEGER PRIMARY KEY, v TEXT, n INTEGER DEFAULT 0); CREATE INDEX p_v ON p (v); CREATE TABLE q (k TEXT PRIMARY KEY, n INTEGER)"
          ).toArray()
        );
        r.namedDollar = attempt(() => sql.exec("SELECT $a AS a", 1).toArray());
        r.namedDollarObject = attempt(() => sql.exec("SELECT $a AS a", { $a: 1 }).toArray());
        r.namedColon = attempt(() => sql.exec("SELECT :a AS a", 1).toArray());
        r.numbered = attempt(() => sql.exec("SELECT ?1 AS a, ?1 AS b", 7).toArray());
        r.positional = attempt(() => sql.exec("SELECT ? AS a, ? AS b", 1, "x").toArray());
        r.booleanBinding = attempt(() => sql.exec("SELECT ? AS a", true).toArray());
        r.undefinedBinding = attempt(() => sql.exec("SELECT ? AS a", undefined).toArray());
        r.nullBinding = attempt(() => sql.exec("SELECT ? AS a", null).toArray());
        r.insert3 = attempt(() => {
          const c = sql.exec("INSERT INTO p (v) VALUES ('a'), ('b'), ('c')");
          c.toArray();
          return { rowsWritten: c.rowsWritten, changes: sql.exec("SELECT changes() AS changes").toArray() };
        });
        r.updateNone = attempt(() => {
          sql.exec("UPDATE p SET n = 1 WHERE v = 'zzz'").toArray();
          return sql.exec("SELECT changes() AS changes").toArray();
        });
        r.updateTwo = attempt(() => {
          const c = sql.exec("UPDATE p SET v = v || '!' WHERE v IN ('a', 'b')");
          c.toArray();
          return { rowsWritten: c.rowsWritten, changes: sql.exec("SELECT changes() AS changes").toArray() };
        });
        r.changesInTransaction = attempt(() =>
          storage.transactionSync(() => {
            sql.exec("UPDATE p SET n = n + 1").toArray();
            const a = sql.exec("SELECT changes() AS changes").toArray();
            sql.exec("DELETE FROM p WHERE v = 'c'").toArray();
            const b = sql.exec("SELECT changes() AS changes").toArray();
            return { afterUpdateAll: a, afterDeleteOne: b };
          })
        );
        r.changesAfterSelect = attempt(() => {
          sql.exec("UPDATE p SET n = 5").toArray();
          sql.exec("SELECT * FROM p").toArray();
          return sql.exec("SELECT changes() AS changes").toArray();
        });
        r.onConflict = attempt(() => {
          sql.exec("INSERT INTO q (k, n) VALUES ('x', 1) ON CONFLICT (k) DO UPDATE SET n = n + 1").toArray();
          sql.exec("INSERT INTO q (k, n) VALUES ('x', 1) ON CONFLICT (k) DO UPDATE SET n = n + 1").toArray();
          const d = sql.exec("INSERT INTO q (k, n) VALUES ('x', 1) ON CONFLICT DO NOTHING");
          d.toArray();
          return {
            row: sql.exec("SELECT * FROM q").toArray(),
            changesAfterDoNothing: sql.exec("SELECT changes() AS changes").toArray(),
          };
        });
        r.returning = attempt(() => sql.exec("INSERT INTO q (k, n) VALUES ('y', 9) RETURNING k, n").toArray());
        r.tableInfo = attempt(() => sql.exec("PRAGMA table_info(p)").toArray());
        r.tableInfoFn = attempt(() => sql.exec("SELECT name FROM pragma_table_info('p')").toArray());
        r.alterAddColumn = attempt(() => sql.exec("ALTER TABLE p ADD COLUMN extra TEXT").toArray());
        r.jsonEach = attempt(() =>
          sql.exec("SELECT value FROM json_each(?)", JSON.stringify(["a", "b", 3])).toArray()
        );
        r.jsonExtract = attempt(() => sql.exec("SELECT json_extract(?, '$.a.b') AS v", '{"a":{"b":5}}').toArray());
        r.begin = attempt(() => sql.exec("BEGIN").toArray());
        r.beginImmediate = attempt(() => sql.exec("BEGIN IMMEDIATE").toArray());
        r.savepoint = attempt(() => sql.exec("SAVEPOINT s1").toArray());
        r.commit = attempt(() => sql.exec("COMMIT").toArray());
        r.rollbackOnThrow = attempt(() => {
          const before = sql.exec("SELECT count(*) AS c FROM q").toArray()[0].c;
          let thrown: string | undefined;
          try {
            storage.transactionSync(() => {
              sql.exec("INSERT INTO q (k, n) VALUES ('rollback-me', 1)").toArray();
              throw new Error("closure threw");
            });
          } catch (err) {
            thrown = String(err);
          }
          const after = sql.exec("SELECT count(*) AS c FROM q").toArray()[0].c;
          return { before, after, thrown };
        });
        r.nestedTransactionSync = attempt(() =>
          storage.transactionSync(() => {
            let inner: string | undefined;
            try {
              storage.transactionSync(() => {
                sql.exec("INSERT INTO q (k, n) VALUES ('nested', 1)").toArray();
                throw new Error("inner threw");
              });
            } catch (err) {
              inner = String(err);
            }
            return { inner, nestedRows: sql.exec("SELECT count(*) AS c FROM q WHERE k = 'nested'").toArray() };
          })
        );
        r.sqliteVersion = attempt(() => sql.exec("SELECT sqlite_version() AS v").toArray());
        r.bigint = attempt(() => sql.exec("SELECT 9007199254740993 AS big, typeof(9007199254740993) AS t").toArray());
        r.blob = attempt(() => {
          const out = sql.exec("SELECT ? AS b", new Uint8Array([1, 2, 3])).toArray();
          return { type: Object.prototype.toString.call(out[0].b) };
        });
        r.lastInsertRowid = attempt(() => sql.exec("SELECT last_insert_rowid() AS id").toArray());
        return json(r);
      }
      case "/probe/node": {
        const emitter = new EventEmitter();
        let got: unknown;
        emitter.on("x", (v) => (got = v));
        emitter.emit("x", 42);
        function stepLike() {
          return captureStack();
        }
        const lines = [stepLike(), stepLike()];
        return json({
          sha1: createHash("sha1").update("abc").digest("hex"),
          eventEmitter: got,
          stacks: lines,
        });
      }
      case "/probe/alarm-write": {
        // Write, then set the alarm without awaiting it, in the same turn.
        sql.exec("CREATE TABLE IF NOT EXISTS w (at INTEGER)");
        sql.exec("INSERT INTO w (at) VALUES (?)", Date.now());
        const at = Number(url.searchParams.get("at") ?? Date.now() + 60_000);
        void storage.setAlarm(at);
        if (url.searchParams.has("abort")) this.ctx.abort("after write and setAlarm");
        return json({ setTo: at });
      }
      case "/probe/alarm-past": {
        log(storage, this.instance, "set-past");
        await storage.setAlarm(Date.now() - 5_000);
        return json({ alarm: await storage.getAlarm() });
      }
      case "/probe/alarm-overlap": {
        // The alarm handler waits for `hold` ms and sets the alarm again at once.
        sql.exec("CREATE TABLE IF NOT EXISTS cfg (k TEXT PRIMARY KEY, v TEXT)");
        sql.exec(
          "INSERT INTO cfg (k, v) VALUES ('overlap', ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v",
          url.searchParams.get("rounds") ?? "3"
        );
        await storage.setAlarm(Date.now());
        return json({ ok: true });
      }
      case "/probe/alarm-case": {
        // Set the alarm `delay` ms ahead. On its first run, the alarm handler
        // does what `case` says. On later runs, it does nothing.
        sql.exec("CREATE TABLE IF NOT EXISTS cfg (k TEXT PRIMARY KEY, v TEXT)");
        const probe: AlarmProbe = {
          case: url.searchParams.get("case") ?? "untouched",
          t: Date.now() + Number(url.searchParams.get("delay") ?? 2000),
          peek: url.searchParams.has("peek"),
          hold: Number(url.searchParams.get("hold") ?? 0),
          n: 0,
        };
        sql.exec(
          "INSERT INTO cfg (k, v) VALUES ('probe', ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v",
          JSON.stringify(probe)
        );
        log(storage, this.instance, "probe-armed", probe);
        await storage.setAlarm(probe.t);
        return json(probe);
      }
      case "/probe/state":
        return json({
          now: Date.now(),
          isolateId: isolateId(),
          instance: this.instance,
          alarm: await storage.getAlarm(),
          log: sql.exec("SELECT * FROM e2e_log ORDER BY id").toArray(),
          w: attempt(() => sql.exec("SELECT * FROM w").toArray()),
        });
      case "/probe/clear":
        sql.exec("DELETE FROM e2e_log");
        await storage.deleteAlarm();
        return json({ ok: true });
    }
    return new Response("Not found", { status: 404 });
  }

  // Returns false when no alarm probe is configured.
  private async runAlarmProbe(info: AlarmInfo | undefined): Promise<boolean> {
    const { storage } = this.ctx;
    const sql = storage.sql;
    const now = Date.now();
    let probe: AlarmProbe | undefined;
    try {
      const row = sql.exec("SELECT v FROM cfg WHERE k = 'probe'").toArray()[0];
      probe = row && JSON.parse(row.v);
    } catch {}
    if (!probe) return false;
    const n = ++probe.n;
    sql.exec("UPDATE cfg SET v = ? WHERE k = 'probe'", JSON.stringify(probe));
    const { t } = probe;
    const detail: Record<string, unknown> = {
      case: probe.case,
      n,
      t,
      now,
      retryCount: info?.retryCount,
      isRetry: info?.isRetry,
    };
    if (probe.peek) detail.before = await storage.getAlarm();
    const fail = async () => {
      log(storage, this.instance, "probe-run", detail);
      await storage.sync();
      throw new Error(`alarm probe ${probe.case} run ${n}`);
    };
    switch (probe.case) {
      case "fail":
        return fail();
      case "fail-once":
        if (n === 1) return fail();
        break;
      case "fail-set":
        if (n <= 8) {
          detail.setTo = now + 5000;
          await storage.setAlarm(now + 5000);
          return fail();
        }
        break;
    }
    if (n === 1) {
      const set = async (at: number) => {
        detail.setTo = at;
        await storage.setAlarm(at);
      };
      switch (probe.case) {
        case "same":
          await set(t);
          break;
        case "same-unawaited":
          // Do what the workflow object does: do not await `setAlarm`, and
          // write after it.
          detail.setTo = t;
          void storage.setAlarm(t);
          storage.transactionSync(() => log(storage, this.instance, "probe-write"));
          break;
        case "same-plus-1":
          await set(t + 1);
          break;
        case "max-t-now":
          await set(Math.max(t, Date.now()));
          break;
        case "now":
          await set(Date.now());
          break;
        case "now-plus-1000":
          await set(Date.now() + 1000);
          break;
        case "past":
          await set(Date.now() - 5000);
          break;
        case "writes-only":
          storage.transactionSync(() => {
            log(storage, this.instance, "probe-write");
            log(storage, this.instance, "probe-write");
          });
          await new Promise((resolve) => setTimeout(resolve, 50));
          log(storage, this.instance, "probe-write");
          break;
        case "same-then-later":
          await set(t);
          await set(Date.now() + 2000);
          break;
      }
      if (probe.peek) detail.after = await storage.getAlarm();
      if (probe.hold) await new Promise((resolve) => setTimeout(resolve, probe.hold));
      detail.end = Date.now();
    }
    log(storage, this.instance, "probe-run", detail);
    return true;
  }

  async alarm(info?: AlarmInfo) {
    if (await this.runAlarmProbe(info)) return;
    const { storage } = this.ctx;
    const sql = storage.sql;
    log(storage, this.instance, "alarm-start");
    const cfg = (() => {
      try {
        return sql.exec("SELECT v FROM cfg WHERE k = 'overlap'").toArray()[0]?.v;
      } catch {
        return undefined;
      }
    })();
    const rounds = Number(cfg ?? 0);
    if (rounds > 0) {
      sql.exec("UPDATE cfg SET v = ? WHERE k = 'overlap'", String(rounds - 1));
      // Set a new alarm in the past while this handler is still running.
      await storage.setAlarm(Date.now() - 1);
      log(storage, this.instance, "alarm-rearmed", { alarm: await storage.getAlarm() });
      await new Promise((resolve) => setTimeout(resolve, 3000));
      await storage.deleteAlarm();
      log(storage, this.instance, "alarm-deleted", { alarm: await storage.getAlarm() });
      await storage.setAlarm(Date.now() + 100);
    }
    log(storage, this.instance, "alarm-end", { alarm: await storage.getAlarm() });
  }
}

export default {
  async fetch(request: Request, env: Env) {
    // If no secret is configured, refuse every request.
    if (!env.E2E_SECRET || request.headers.get("x-e2e-secret") !== env.E2E_SECRET) {
      return new Response("Forbidden", { status: 403 });
    }
    const url = new URL(request.url);
    const name = url.searchParams.get("object") ?? "default";
    if (url.pathname.startsWith("/probe/")) {
      return env.PROBE.get(env.PROBE.idFromName(name)).fetch(request);
    }
    const binding = env[MODES[(url.searchParams.get("mode") ?? "isolated") as keyof typeof MODES]];
    if (!binding) return new Response("Unknown mode", { status: 400 });
    const jurisdiction = url.searchParams.get("jurisdiction");
    const namespace = jurisdiction ? binding.jurisdiction(jurisdiction) : binding;
    try {
      return await namespace.get(namespace.idFromName(name)).fetch(request);
    } catch (err) {
      // Cloudflare sets these flags when it resets the object or refuses the request.
      const { retryable, overloaded, durableObjectReset } = err as Record<string, unknown>;
      return json({ objectError: String(err), retryable, overloaded, durableObjectReset }, 503);
    }
  },
};
