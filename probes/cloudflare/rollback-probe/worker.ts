import { RuntimeObject, runtimeFetch } from "../../../packages/cloudflare/src/runtime-object";
import type { CallMessage } from "../../../packages/cloudflare/src/runtime-protocol";

type Env = { STATE: any; RUNTIME_TOKEN: string };

const IGNORED_TABLES = ["runtime_replies", "commit_breaker", "commit_parent"];

// The faults of test/cloudflare-e2e/remote/rollback.workerd.mts, and the
// marker of its test of a reply that is too large.
const FAULTS: Record<string, { hook: "beforeReplyWrite" | "afterReplyWrite"; fail(sql: any, call: CallMessage): void }> = {
  replyRowThrows: {
    hook: "beforeReplyWrite",
    fail(sql, call) {
      sql.exec(
        "INSERT INTO runtime_replies (call_id, ok, value, infrastructure, stored_at) VALUES (?, 1, '', 0, 0)",
        call.id
      );
    },
  },
  commitFails: {
    hook: "afterReplyWrite",
    fail(sql) {
      sql.exec("INSERT INTO commit_breaker (parent) VALUES ('missing')");
    },
  },
  marker: {
    hook: "beforeReplyWrite",
    fail(sql) {
      sql.exec("INSERT INTO marker (id) VALUES ('written')");
    },
  },
};

const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

// The runtime object with a control endpoint, `POST /__probe/<deployment ID>`.
// The endpoint does what the workerd tests do with `runInDurableObject`.
//
// The object's clock can follow the driver's clock: the driver adds
// `probeNow` to each call message and to the URL of each socket. Messages
// are handled one at a time here, so the clock of a call is the `probeNow`
// of that call.
export class State extends RuntimeObject() {
  #now: number | undefined;
  #queue: Promise<unknown> = Promise.resolve();

  constructor(ctx: any, env: any) {
    super(ctx, env);
    this.host.clock = () => this.#now ?? Date.now();
  }

  async fetch(request: Request) {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/__probe/")) return this.#control(await request.json());
    const now = url.searchParams.get("probeNow");
    if (now !== null) this.#now = Number(now);
    return super.fetch(request);
  }

  webSocketMessage(socket: any, message: string | ArrayBuffer) {
    const result = this.#queue.then(() => {
      if (typeof message === "string" && message.startsWith("{")) {
        const now = JSON.parse(message).probeNow;
        if (typeof now === "number") this.#now = now;
      }
      return super.webSocketMessage(socket, message);
    });
    this.#queue = result.catch(() => {});
    return result;
  }

  async #control(body: any): Promise<Response> {
    const sql = (this.ctx as any).storage.sql;
    switch (body.op) {
      case "sql":
        return json(sql.exec(body.query, ...(body.bindings ?? [])).toArray());
      case "breaker":
        sql.exec("CREATE TABLE commit_parent (id TEXT PRIMARY KEY)");
        sql.exec(
          `CREATE TABLE commit_breaker (
            parent TEXT REFERENCES commit_parent (id) DEFERRABLE INITIALLY DEFERRED
          )`
        );
        return json(null);
      case "snapshot": {
        const tables = sql
          .exec(
            `SELECT name FROM sqlite_master WHERE type = 'table'
             AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'
             ORDER BY name`
          )
          .toArray()
          .map((row: { name: string }) => row.name)
          .filter((name: string) => !IGNORED_TABLES.includes(name));
        return json(
          Object.fromEntries(tables.map((name: string) => [name, sql.exec(`SELECT * FROM "${name}"`).toArray()]))
        );
      }
      case "receive": {
        // The hook is set and cleared within this request, so it does not
        // depend on the object staying in memory between requests.
        const failed: string[] = [];
        const fault = body.fault ? FAULTS[body.fault] : undefined;
        if (fault) {
          this.host.hooks = {
            [fault.hook](call: CallMessage) {
              if (`${call.client}.${call.method}` !== body.method) return;
              failed.push(call.id);
              // A failed commit resets the object before it can reply, so
              // the log is the only record that the hook ran.
              console.log(`probe fault ${body.fault} on ${body.method} in ${call.id}`);
              fault.fail(sql, call);
            },
          };
        }
        try {
          const reply = await this.host.receive(body.message);
          return json({ reply, failed });
        } finally {
          this.host.hooks = {};
        }
      }
      default:
        return json({ error: `Unknown op ${body.op}` }, 400);
    }
  }
}

const serve = runtimeFetch({
  namespace: (env: Env) => env.STATE,
  token: (env: Env) => env.RUNTIME_TOKEN,
});

export default {
  async fetch(request: Request, env: Env) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/__probe/")) return serve(request, env);
    if (!env.RUNTIME_TOKEN || request.headers.get("Authorization") !== `Bearer ${env.RUNTIME_TOKEN}`) {
      return new Response("Unauthorized", { status: 401 });
    }
    const deploymentId = decodeURIComponent(url.pathname.slice("/__probe/".length));
    const stub = env.STATE.get(env.STATE.idFromName(deploymentId));
    try {
      return await stub.fetch(request);
    } catch (err) {
      // A failed commit resets the object, and the call into it rejects.
      return json({ thrown: String(err) }, 500);
    }
  },
};
