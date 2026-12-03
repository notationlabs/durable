import { DurableObject } from "cloudflare:workers";
export class A extends DurableObject {
  async begin(mode, n, hold) {
    this.ctx.storage.kv.put("cfg", { mode, n, hold, i: 0, log: [] });
    const at = Date.now() + 1;
    this.ctx.storage.kv.put("target", at);
    await this.ctx.storage.setAlarm(at);
  }
  // A call from outside that sets the alarm to the clock, as the earlier probe's `report` did.
  async poke(plus) {
    const at = Date.now() + plus;
    this.ctx.storage.kv.put("target", at);
    await this.ctx.storage.setAlarm(at);
    return at;
  }
  async alarm() {
    const now = Date.now();
    const cfg = this.ctx.storage.kv.get("cfg");
    const target = this.ctx.storage.kv.get("target");
    cfg.log.push([target, now, now - target]);
    cfg.i++;
    this.ctx.storage.kv.put("cfg", cfg);
    if (cfg.mode === "ext") {
      if (cfg.hold) await scheduler.wait(cfg.hold);
      return;
    }
    if (cfg.i >= cfg.n) return;
    if (cfg.hold) await scheduler.wait(cfg.hold);
    const at = cfg.mode === "now" ? Date.now() : cfg.mode === "same" ? target : cfg.mode === "past" ? target - 1000 : Date.now() + 1;
    this.ctx.storage.kv.put("target", at);
    await this.ctx.storage.setAlarm(at);
  }
  read() {
    return this.ctx.storage.kv.get("cfg");
  }
}
export default {
  async fetch(req, env) {
    const u = new URL(req.url); const q = Object.fromEntries(u.searchParams);
    if (q.k !== "<key>") return new Response("no", { status: 403 });
    const a = env.A.get(env.A.idFromName(q.id));
    if (u.pathname === "/begin") { await a.begin(q.mode, Number(q.n), Number(q.hold || 0)); return new Response("ok"); }
    if (u.pathname === "/poke") return Response.json(await a.poke(Number(q.plus || 0)));
    if (u.pathname === "/read") return Response.json(await a.read());
    return new Response("?", { status: 404 });
  },
};
