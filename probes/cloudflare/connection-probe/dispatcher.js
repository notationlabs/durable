import { DurableObject, RpcTarget, WorkerEntrypoint } from "cloudflare:workers";
import loaded from "./loaded.txt";

/** `Connection.open` returns this. The calls on it run in the `Connection` invocation that opened it. */
class Session extends RpcTarget {
  #save;
  constructor(save) {
    super();
    this.#save = save;
  }
  save(call) {
    return this.#save(call);
  }
}

/** The connection that a delivery gets. `props` names one object and one run. */
export class Connection extends WorkerEntrypoint {
  save(call) {
    const { id, run } = this.ctx.props;
    return this.env.DISPATCHER.get(this.env.DISPATCHER.idFromString(id)).save(run, call);
  }

  open() {
    return new Session((call) => this.save(call));
  }
}

/** Lets `names` show what `idFromString` does with the ID of another class. */
export class Other extends DurableObject {}

export class Dispatcher extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.started = crypto.randomUUID().slice(0, 8);
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS calls (run TEXT, call INTEGER, started TEXT, at INTEGER)");
  }

  async start(run, kind, options) {
    const connection = this.ctx.exports.Connection({ props: { id: this.ctx.id.toString(), run } });
    const target = {
      service: () => this.env.DELIVERY,
      object: () => this.env.OBJECTS.getByName(run),
      loader: () => {
        const { LOADER } = this.env;
        const code = {
          compatibilityDate: "2026-10-15",
          mainModule: "loaded.js",
          modules: { "loaded.js": loaded },
          globalOutbound: null,
        };
        const worker = options.load ? LOADER.load(code) : LOADER.get(crypto.randomUUID(), () => code);
        return worker.getEntrypoint("Delivery");
      },
    }[kind]();
    await target.start(
      { ...options, direct: options.direct && { id: this.ctx.id.toString(), run } },
      connection
    );
    return this.started;
  }

  save(run, call) {
    this.ctx.storage.sql.exec("INSERT INTO calls VALUES (?, ?, ?, ?)", run, call, this.started, Date.now());
  }

  reset() {
    this.ctx.abort("reset by the probe");
  }

  report(run) {
    return this.ctx.storage.sql
      .exec("SELECT started, COUNT(*) AS calls, MIN(call) AS first, MAX(call) AS last, MAX(at) - MIN(at) AS ms FROM calls WHERE run = ? GROUP BY started ORDER BY first", run)
      .toArray();
  }

  /** Lists `ctx.exports`, and says for each export whether its `idFromString` accepts this object's ID. */
  names() {
    const { exports } = this.ctx;
    const id = this.ctx.id.toString();
    const found = Object.keys(exports).map((name) => {
      const value = exports[name];
      let owns;
      try {
        value.idFromString(id);
        owns = true;
      } catch (err) {
        owns = String(err).slice(0, 90);
      }
      return { name, type: typeof value, class: value?.constructor?.name, owns };
    });
    return { constructor: this.constructor.name, found };
  }
}

export default {
  async fetch(request, env) {
    if (request.headers.get("x-probe-key") !== env.KEY) return new Response("Not found", { status: 404 });
    const url = new URL(request.url);
    const q = Object.fromEntries(url.searchParams);
    const object = env.DISPATCHER.getByName(q.object ?? "probe");
    try {
      if (url.pathname === "/start") {
        const started = await object.start(q.run, q.kind, { calls: Number(q.calls), every: Number(q.every), parallel: Number(q.parallel || 1), direct: q.direct === "1", session: q.session === "1", load: q.load === "1" });
        return Response.json({ started });
      }
      if (url.pathname === "/reset") {
        await object.reset().catch(() => {});
        return Response.json({ reset: true });
      }
      if (url.pathname === "/names") return Response.json(await object.names());
      return Response.json(await object.report(q.run));
    } catch (err) {
      return Response.json({ error: String(err) }, { status: 500 });
    }
  },
};
