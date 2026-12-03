import { DurableObject } from "cloudflare:workers";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class Disp extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.recs = new Map();
    this.pendingSlots = [];
    this.waiters = new Map();
    this.alog = [];
    this.bornAt = Date.now();
  }

  apush(e) {
    this.alog.push(e);
    this.ctx.storage.kv.put("alog", this.alog);
  }

  async burst(cfg) {
    this.cfg = cfg;
    this.runId = cfg.runId;
    this.queue = Array.from({ length: cfg.n }, (_, i) => `e${i}`);
    this.recs = new Map();
    this.t0 = Date.now();
    this.ctx.storage.kv.put("meta", { cfg, t0: this.t0 });
    const fills = [];
    for (let s = 0; s < cfg.conc; s++) fills.push(this.startNext(s));
    await Promise.all(fills);
    return { ok: true };
  }

  async startNext(slot) {
    const exec = this.queue.shift();
    if (!exec) return;
    const token = crypto.randomUUID().slice(0, 8);
    const lease = `${exec}/${token}`;
    const name =
      this.cfg.mode === "pool" ? `${this.runId}/slot${slot}` : `${this.runId}/${exec}/${token}`;
    const rec = { exec, slot, name, t0: Date.now() - this.t0, steps: 0 };
    this.recs.set(lease, rec);
    const stub = this.env.DEL.get(this.env.DEL.idFromName(name));
    const t = Date.now();
    try {
      await stub.start({
        disp: this.ctx.id.toString(),
        lease,
        steps: this.cfg.steps,
        gap: this.cfg.gap ?? 0,
        wait: this.cfg.wait ?? "waitUntil",
        callsBack: this.cfg.callsBack ?? true,
        holdMs: this.cfg.holdMs ?? 300,
      });
      rec.startMs = Date.now() - t;
    } catch (e) {
      rec.startErr = String(e);
    }
    this.save(lease, rec);
  }

  save(lease, rec) {
    if (!this.cfg?.latency) this.ctx.storage.kv.put(`r/${lease}`, rec);
  }

  async step(lease, i) {
    const rec = this.recs.get(lease);
    if (!rec) return;
    const now = Date.now() - this.t0;
    rec.steps++;
    rec.lastAt = now;
    rec.firstAt ??= now;
    this.save(lease, rec);
  }

  async report(lease) {
    const rec = this.recs.get(lease);
    if (!rec) return;
    rec.reportAt = Date.now() - this.t0;
    this.save(lease, rec);
    this.waiters.get(lease)?.();
    if (!this.cfg || this.cfg.latency) return;
    if (this.cfg.startFrom === "alarm") {
      this.pendingSlots.push(rec.slot);
      const at = Date.now();
      this.apush(["set", at - this.t0, this.inAlarm ? 1 : 0]);
      await this.ctx.storage.setAlarm(at);
    } else {
      void this.startNext(rec.slot);
    }
  }

  async alarm(info) {
    this.inAlarm = true;
    this.apush(["alarm", Date.now() - this.t0, info?.retryCount ?? 0, this.pendingSlots.length]);
    try {
      const slots = this.pendingSlots.splice(0);
      await Promise.all(slots.map((s) => this.startNext(s)));
    } catch (e) {
      this.apush(["throw", Date.now() - this.t0, String(e).slice(0, 100)]);
      throw e;
    } finally {
      this.inAlarm = false;
      this.apush(["end", Date.now() - this.t0]);
    }
  }

  async pong(n, delName) {
    if (n >= 100) return n;
    try {
      return await this.env.DEL.get(this.env.DEL.idFromName(delName)).ping(n + 1, this.ctx.id.toString(), delName);
    } catch (e) {
      return { reached: n, err: String(e).slice(0, 80) };
    }
  }

  status() {
    const meta = this.ctx.storage.kv.get("meta");
    if (!meta) return { started: 0, done: 0, open: [], startMs: [] };
    this.cfg ??= meta.cfg;
    this.t0 ??= meta.t0;
    const recs = [...this.ctx.storage.kv.list({ prefix: "r/" }).map(([, v]) => v)];
    const done = recs.filter((r) => r.reportAt !== undefined);
    const open = recs.filter((r) => r.reportAt === undefined);
    return {
      cfg: this.cfg,
      elapsed: Date.now() - this.t0,
      started: recs.length,
      done: done.length,
      lastDone: Math.max(0, ...done.map((r) => r.reportAt)),
      startMs: done.map((r) => r.startMs),
      open,
      perSlot: Object.fromEntries(
        [...new Set(recs.map((r) => r.slot))].map((s) => [s, done.filter((r) => r.slot === s).length])
      ),
      left: this.queue?.length,
      alog: this.ctx.storage.kv.get("alog") ?? [],
      bornAt: this.bornAt - (this.t0 ?? 0),
      reportAts: done.map((r) => r.reportAt).sort((a, b) => a - b),
      hibernatedSinceBurst: this.queue === undefined,
    };
  }

  // One delivery to `name`, for the latency cases. Resolves when it reports.
  async lat(name, wait = "waitUntil") {
    this.cfg = { latency: true };
    this.t0 = Date.now();
    const lease = `lat/${crypto.randomUUID().slice(0, 8)}`;
    const rec = { name, steps: 0 };
    this.recs.set(lease, rec);
    const done = new Promise((r) => this.waiters.set(lease, r));
    const stub = this.env.DEL.get(this.env.DEL.idFromName(name));
    const t = Date.now();
    const res = await stub.start({ disp: this.ctx.id.toString(), lease, steps: 1, gap: 0, wait, callsBack: true, sentAt: t });
    rec.startMs = Date.now() - t;
    await Promise.race([done, sleep(10000)]);
    this.waiters.delete(lease);
    this.recs.delete(lease);
    return {
      startMs: rec.startMs,
      firstMs: rec.firstAt,
      reportMs: rec.reportAt,
      entryMs: res.entry - t,
      constructed: res.bornAt >= t,
    };
  }
}

export class Del extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.bornAt = Date.now();
    this.log = [];
  }

  async start(req) {
    const entry = Date.now();
    this.log.push({ lease: req.lease, entry, phase: "entered", bornAt: this.bornAt });
    this.ctx.storage.kv.put("log", this.log);
    if (req.wait === "alarm") {
      // The delivery runs from this object's own alarm, which starts a new call chain.
      this.ctx.storage.kv.put("req", req);
      await this.ctx.storage.setAlarm(Date.now());
      return { entry, bornAt: this.bornAt };
    }
    const p = this.run(req);
    if (req.wait === "waitUntil") this.ctx.waitUntil(p);
    else void p;
    return { entry, bornAt: this.bornAt };
  }

  async alarm() {
    const req = this.ctx.storage.kv.get("req");
    if (!req) return;
    this.ctx.storage.kv.delete("req");
    this.log.push({ lease: req.lease, at: Date.now(), phase: "alarm" });
    await this.run(req);
  }

  async run(req) {
    const disp = this.env.DISP.get(this.env.DISP.idFromString(req.disp));
    const mark = (phase, extra) => {
      const e = { lease: req.lease, at: Date.now(), phase, ...extra };
      this.log.push(e);
      if (this.log.length > 50) this.log.shift();
      this.ctx.storage.kv.put("log", this.log);
    };
    try {
      if (!req.callsBack) {
        await sleep(req.holdMs);
        mark("held");
        await disp.report(req.lease);
        mark("reported");
        return;
      }
      for (let i = 0; i < req.steps; i++) {
        if (req.gap) await sleep(req.gap);
        await disp.step(req.lease, i);
        mark(`step${i}`);
      }
      await disp.report(req.lease);
      mark("reported");
    } catch (e) {
      mark("error", { err: String(e), stack: e?.stack });
      console.error("delivery error", req.lease, String(e));
    }
  }

  async ping(n, dispId, delName) {
    try {
      return await this.env.DISP.get(this.env.DISP.idFromString(dispId)).pong(n + 1, delName);
    } catch (e) {
      return { reached: n, err: String(e).slice(0, 80) };
    }
  }

  inspect() {
    return { bornAt: this.bornAt, log: this.log, stored: this.ctx.storage.kv.get("log") };
  }
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.searchParams.get("k") !== env.KEY) return new Response("no", { status: 403 });
    const q = Object.fromEntries(url.searchParams);
    const disp = env.DISP.get(env.DISP.idFromName(q.disp ?? "d"));
    let out;
    if (url.pathname === "/burst") {
      out = await disp.burst(JSON.parse(q.cfg));
    } else if (url.pathname === "/status") {
      out = await disp.status();
    } else if (url.pathname === "/lat") {
      out = await disp.lat(q.name, q.wait ?? "waitUntil");
    } else if (url.pathname === "/inspect") {
      out = await env.DEL.get(env.DEL.idFromName(q.name)).inspect();
    } else if (url.pathname === "/chain") {
      out = await disp.pong(0, q.name ?? "chain");
    } else if (url.pathname === "/did") {
      out = { id: env.DISP.idFromName(q.disp ?? "d").toString() };
    } else return new Response("?", { status: 404 });
    return Response.json(out);
  },
};
