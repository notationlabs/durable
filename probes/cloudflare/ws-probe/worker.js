import { DurableObject } from "cloudflare:workers";

// The instance ID changes each time the constructor runs. A message that
// arrives with a new instance ID reached an object that had hibernated or
// had been evicted.
let constructed = 0;

export class State extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    constructed++;
    this.instance = crypto.randomUUID().slice(0, 8);
    this.constructedAt = Date.now();
    ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS data (id TEXT PRIMARY KEY, v TEXT)"
    );
    ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS replies (id TEXT PRIMARY KEY, reply TEXT)"
    );
  }

  info() {
    return { instance: this.instance, constructedAt: this.constructedAt, constructed, now: Date.now() };
  }

  // The write that each latency message and each POST makes: a data row and
  // a reply row, with no I/O between them.
  write(id) {
    const reply = JSON.stringify({ id, ok: true });
    this.ctx.storage.sql.exec("INSERT OR REPLACE INTO data VALUES (?, ?)", id, "x");
    this.ctx.storage.sql.exec("INSERT OR REPLACE INTO replies VALUES (?, ?)", id, reply);
    return reply;
  }

  rows(id) {
    const d = this.ctx.storage.sql.exec("SELECT count(*) AS n FROM data WHERE id = ?", id).one().n;
    const r = this.ctx.storage.sql.exec("SELECT count(*) AS n FROM replies WHERE id = ?", id).one().n;
    return { data: d, reply: r };
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (request.headers.get("Upgrade") === "websocket") {
      const pair = new WebSocketPair();
      this.ctx.acceptWebSocket(pair[1], [url.searchParams.get("tag") ?? "default"]);
      return new Response(null, { status: 101, webSocket: pair[0] });
    }
    const body = await request.json();
    if (body.op === "write") return new Response(this.write(body.id));
    if (body.op === "rows") return Response.json({ ...this.rows(body.id), ...this.info() });
    return new Response("unknown op", { status: 400 });
  }

  async webSocketMessage(ws, message) {
    const msg = JSON.parse(message);
    const sql = this.ctx.storage.sql;
    switch (msg.op) {
      case "write":
        ws.send(this.write(msg.id));
        return;
      case "info":
        ws.send(JSON.stringify({ id: msg.id, ...this.info(), sockets: this.ctx.getWebSockets().length }));
        return;
      case "rows":
        ws.send(JSON.stringify({ id: msg.id, ...this.rows(msg.key), ...this.info() }));
        return;
      case "broadcast": {
        let sent = 0;
        for (const other of this.ctx.getWebSockets()) {
          if (other === ws) continue;
          other.send(JSON.stringify({ broadcast: msg.id, from: this.instance }));
          sent++;
        }
        ws.send(JSON.stringify({ id: msg.id, sent, ...this.info() }));
        return;
      }
      // Commit tests. Each variant writes a data row and a reply row for
      // `key`, then resets the object before the turn ends. A later "rows"
      // call shows which rows were committed.
      case "abort-same-turn":
        sql.exec("INSERT INTO data VALUES (?, 'x')", msg.key);
        sql.exec("INSERT INTO replies VALUES (?, 'r')", msg.key);
        this.ctx.abort("probe: abort after both writes, same turn");
        return;
      case "abort-after-io":
        sql.exec("INSERT INTO data VALUES (?, 'x')", msg.key);
        await fetch("https://example.com/", { method: "HEAD" });
        sql.exec("INSERT INTO replies VALUES (?, 'r')", msg.key);
        this.ctx.abort("probe: abort after I/O between the writes");
        return;
      case "abort-before-reply-after-io":
        sql.exec("INSERT INTO data VALUES (?, 'x')", msg.key);
        await fetch("https://example.com/", { method: "HEAD" });
        this.ctx.abort("probe: abort after I/O, before the reply write");
        return;
      // The reply write fails. Without a transaction, the data row stays.
      case "fail-reply":
        sql.exec("INSERT INTO replies VALUES (?, 'r')", msg.key + "-dup");
        try {
          sql.exec("INSERT INTO data VALUES (?, 'x')", msg.key);
          sql.exec("INSERT INTO replies VALUES (?, 'r')", msg.key + "-dup");
        } catch (e) {
          ws.send(JSON.stringify({ id: msg.id, error: String(e) }));
        }
        return;
      case "fail-reply-txn":
        sql.exec("INSERT INTO replies VALUES (?, 'r')", msg.key + "-dup");
        try {
          this.ctx.storage.transactionSync(() => {
            sql.exec("INSERT INTO data VALUES (?, 'x')", msg.key);
            sql.exec("INSERT INTO replies VALUES (?, 'r')", msg.key + "-dup");
          });
        } catch (e) {
          ws.send(JSON.stringify({ id: msg.id, error: String(e) }));
        }
        return;
    }
    ws.send(JSON.stringify({ id: msg.id, error: "unknown op" }));
  }

  async webSocketClose(ws, code) {
    ws.close(code, "closing");
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    // The token check runs in the Worker, before the request reaches an object.
    if (request.headers.get("Authorization") !== `Bearer ${env.KEY}`) {
      return new Response("unauthorized", { status: 401 });
    }
    const name = url.pathname.slice(1);
    if (!name) return new Response("missing object name", { status: 400 });
    const stub = env.STATE.get(env.STATE.idFromName(name));
    return stub.fetch(request);
  },
};
