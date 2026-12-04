// usage: node run.mjs <mode> ; needs WSPROBE_URL (https://wsprobe.<subdomain>.workers.dev) and WSPROBE_KEY
import { writeFileSync } from "node:fs";

const base = process.env.WSPROBE_URL;
const key = process.env.WSPROBE_KEY;
const wsBase = base.replace(/^http/, "ws");
const auth = { Authorization: `Bearer ${key}` };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const runId = Date.now().toString(36);

function stats(xs) {
  const s = [...xs].sort((a, b) => a - b);
  const q = (p) => s[Math.min(s.length - 1, Math.floor(p * s.length))];
  return { n: s.length, min: s[0], p50: q(0.5), p90: q(0.9), p99: q(0.99), max: s[s.length - 1] };
}
const r1 = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, typeof v === "number" ? Math.round(v * 10) / 10 : v]));

// Opens a socket. Resolves with the socket, the time to open it, and a
// function that waits for the next message with a given id.
function open(name, { headers = auth, tag } = {}) {
  return new Promise((resolve, reject) => {
    const t0 = performance.now();
    const ws = new WebSocket(`${wsBase}/${name}${tag ? `?tag=${tag}` : ""}`, { headers });
    const waiting = new Map();
    const inbox = [];
    ws.onmessage = (e) => {
      const m = JSON.parse(e.data);
      const w = waiting.get(m.id);
      if (w) { waiting.delete(m.id); w(m); } else inbox.push(m);
    };
    ws.onopen = () => resolve({
      ws, openMs: performance.now() - t0, inbox,
      call(msg) { return new Promise((res) => { waiting.set(msg.id, res); ws.send(JSON.stringify(msg)); }); },
    });
    ws.onerror = (e) => reject(new Error(`open failed: ${e.message ?? e.type}`));
    ws.onclose = () => { for (const w of waiting.values()) w({ closed: true }); waiting.clear(); };
  });
}

async function post(name, body) {
  const t0 = performance.now();
  const res = await fetch(`${base}/${name}`, { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify(body) });
  const text = await res.text();
  return { ms: performance.now() - t0, status: res.status, text };
}

const modes = {
  async auth() {
    const out = {};
    try { const c = await open(`auth-${runId}`, { headers: {} }); out.withoutHeader = "opened"; c.ws.close(); }
    catch (e) { out.withoutHeader = e.message; }
    const c = await open(`auth-${runId}`);
    out.withHeader = "opened"; c.ws.close();
    return out;
  },

  async latency() {
    const N = Number(process.env.N ?? 300);
    const out = {};
    // Connection open: to a new object each time, then to one existing object.
    const fresh = [], warm = [];
    for (let i = 0; i < 15; i++) { const c = await open(`lat-${runId}-new${i}`); fresh.push(c.openMs); c.ws.close(); }
    const w0 = await open(`lat-${runId}`); await w0.call({ op: "info", id: "x" }); w0.ws.close();
    for (let i = 0; i < 15; i++) { const c = await open(`lat-${runId}`); warm.push(c.openMs); await c.call({ op: "info", id: "x" }); c.ws.close(); }
    out.openNewObject = r1(stats(fresh));
    out.openExistingObject = r1(stats(warm));
    // Message round trip with a SQL write, on one socket.
    const c = await open(`lat-${runId}`);
    for (let i = 0; i < 10; i++) await c.call({ op: "write", id: `warm${i}` });
    const rt = [];
    for (let i = 0; i < N; i++) { const t = performance.now(); await c.call({ op: "write", id: `m${i}` }); rt.push(performance.now() - t); }
    out.wsWriteRoundTrip = r1(stats(rt));
    c.ws.close();
    // The same write as an HTTP POST. fetch keeps the connection alive.
    const first = await post(`lat-${runId}`, { op: "write", id: "p-first" });
    out.httpFirstPost = r1({ ms: first.ms, status: first.status });
    for (let i = 0; i < 10; i++) await post(`lat-${runId}`, { op: "write", id: `pw${i}` });
    const pt = [];
    for (let i = 0; i < N; i++) { const r = await post(`lat-${runId}`, { op: "write", id: `p${i}` }); if (r.status !== 200) throw new Error(r.text); pt.push(r.ms); }
    out.httpWritePost = r1(stats(pt));
    return out;
  },

  async commit() {
    const name = `commit-${runId}`;
    const out = {};
    for (const op of ["abort-same-turn", "abort-after-io", "abort-before-reply-after-io"]) {
      const k = `${op}-${runId}`;
      const c = await open(name);
      const reply = await Promise.race([c.call({ op, id: op, key: k }), sleep(5000).then(() => ({ timeout: true }))]);
      try { c.ws.close(); } catch {}
      await sleep(500);
      const check = await open(name);
      const rows = await check.call({ op: "rows", id: "r", key: k });
      check.ws.close();
      out[op] = { replyOrClose: reply, data: rows.data, reply: rows.reply };
    }
    for (const op of ["fail-reply", "fail-reply-txn"]) {
      const k = `${op}-${runId}`;
      const c = await open(name);
      const reply = await c.call({ op, id: op, key: k });
      const rows = await c.call({ op: "rows", id: "r", key: k });
      c.ws.close();
      out[op] = { error: reply.error, data: rows.data };
    }
    return out;
  },

  async hibernate() {
    const IDLE = Number(process.env.IDLE ?? 30000);
    const name = `hib-${runId}`;
    const a = await open(name, { tag: "a" });
    const b = await open(name, { tag: "b" });
    const before = await a.call({ op: "info", id: "i0" });
    const out = { before: r1(before), idleMs: IDLE, rounds: [] };
    for (let round = 0; round < 3; round++) {
      await sleep(IDLE);
      const t = performance.now();
      const bc = await a.call({ op: "broadcast", id: `b${round}` });
      const ms = performance.now() - t;
      await sleep(300);
      const got = b.inbox.splice(0).filter((m) => m.broadcast === `b${round}`);
      out.rounds.push({ firstMessageMs: Math.round(ms), instance: bc.instance, newInstance: bc.instance !== before.instance, sent: bc.sent, otherSocketReceived: got.length === 1 });
      before.instance = bc.instance;
    }
    a.ws.close(); b.ws.close();
    return out;
  },

  // Holds two sockets open and idle, with no messages, for IDLE ms. The
  // billing is then read from GraphQL analytics for the minutes in `window`.
  async idle() {
    const IDLE = Number(process.env.IDLE ?? 300000);
    const name = `idle-${runId}`;
    const a = await open(name, { tag: "a" });
    const b = await open(name, { tag: "b" });
    await a.call({ op: "write", id: "start" });
    const start = new Date().toISOString();
    await sleep(IDLE);
    const end = new Date().toISOString();
    const after = await a.call({ op: "info", id: "end" });
    a.ws.close(); b.ws.close();
    return { name, start, end, idleMs: IDLE, endInstance: after.instance };
  },
};

const mode = process.argv[2];
const result = { mode, runId, at: new Date().toISOString(), node: process.version, ...(await modes[mode]()) };
console.log(JSON.stringify(result, null, 2));
writeFileSync(new URL(`./out/${mode}-${runId}.json`, import.meta.url), JSON.stringify(result, null, 2));
process.exit(0);
