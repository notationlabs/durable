import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import { createWorkflowRouter, workflow } from "../durable-dist/index.js";
import { createHttpSdkFactory } from "../durable-dist/client.js";
import {
  DispatcherObject,
  WorkflowObject,
  WorkflowService,
  toDurableObject,
  toService,
  toQueue,
  workflowQueueConsumer,
} from "../durable-dist/cloudflare.js";

let envRef;
const mark = async (run, index) => {
  await envRef.MARKS.get(envRef.MARKS.idFromName(run)).mark(index, Date.now());
  return index;
};

const burst = workflow(async function* (step, event) {
  yield* step.run("one", () => 1);
  yield* step.run("two", () => 2);
  yield* step.run("done", () => mark(event.params.run, event.params.index));
});
export const router = createWorkflowRouter({ burst });

const logger = {
  info: (...a) => console.log(...a),
  warn: (obj, msg) => console.warn(msg, obj?.executionId),
  error: (obj, msg) => console.error(msg, obj?.executionId, String(obj?.err)),
};

// In-memory event log of each dispatcher instance, read by `probeLog`.
const RECS = new Map();
globalThis.__probeRec = (id) => {
  let r = RECS.get(id);
  if (!r) {
    const ev = [];
    r = { t0: Date.now(), ev: (k, a, b) => ev.length < 40000 && ev.push([Date.now(), k, a ?? null, b ?? null]), list: ev };
    RECS.set(id, r);
  }
  return r;
};
const recOf = (ctx) => globalThis.__probeRec(ctx.id.toString());

function instrument(dest) {
  return {
    limits: dest.limits,
    deliveryLimitHint: dest.deliveryLimitHint,
    connect(d) {
      const inner = dest.connect(d);
      const r = recOf(d.ctx);
      return {
        ...inner,
        outlivesDispatcher: inner.outlivesDispatcher,
        async start(del) {
          r.ev("start", del.lease.executionId);
          try {
            await inner.start(del);
            r.ev("startOk", del.lease.executionId);
          } catch (e) {
            r.ev("startErr", del.lease.executionId, String(e).slice(0, 160));
            throw e;
          }
        },
        ended(lease, reason) {
          r.ev("ended", lease.executionId, reason);
          inner.ended?.(lease, reason);
        },
      };
    },
  };
}

// A namespace whose names map to the slots of a pool (from pool-probe/engine).
function pooled(namespace, size) {
  const free = Array.from({ length: size }, (_, i) => i);
  const bySlot = new Map();
  let extra = 0;
  return {
    jurisdiction: undefined,
    get: (id) => namespace.get(id),
    idFromString: (s) => namespace.idFromString(s),
    idFromName(name) {
      const [dispatcherId] = name.split("/");
      let slot = bySlot.get(name);
      if (slot === undefined) {
        slot = free.shift() ?? size + extra++;
        bySlot.set(name, slot);
      }
      return namespace.idFromName(`${dispatcherId}/slot${slot}`);
    },
    release(name) {
      const slot = bySlot.get(name);
      if (slot === undefined) return;
      bySlot.delete(name);
      free.push(slot);
    },
  };
}
function toPool(binding, limits) {
  const size = limits.concurrency;
  return {
    limits,
    connect(dispatcher) {
      const pool = pooled(binding(dispatcher.env), size);
      const dispatcherId = dispatcher.ctx.id.toString();
      const inner = toDurableObject(() => pool, limits).connect(dispatcher);
      return {
        ...inner,
        outlivesDispatcher: true,
        start: (d) => inner.start(d),
        ended(lease, reason) {
          inner.ended?.(lease, reason);
          pool.release(`${dispatcherId}/${lease.executionId}/${lease.token}`);
        },
      };
    },
  };
}

// set: { name, kind: "P" | "S" | "Q", mode, conc }
export function dispatcherClass(set) {
  const { name, kind, mode, conc } = set;
  const limits = { concurrency: conc };
  const dest =
    kind === "P"
      ? toPool((env) => env[`W_${name}`], limits)
      : kind === "S"
        ? toService((env) => env[`E_${name}`], limits)
        : toQueue((env) => ({ send: (body) => env.QUEUE.send({ ...body, set: name }) }), limits);
  const Base = DispatcherObject({ workflows: instrument(dest), basePath: "/durable", logger, startMode: mode });
  return class extends Base {
    constructor(ctx, env) {
      super(ctx, env);
      envRef = env;
    }
    fetch(req) {
      recOf(this.ctx).ev("fetch");
      return super.fetch(req);
    }
    durableBeginDelivery(lease) {
      recOf(this.ctx).ev("begin", lease.executionId);
      return super.durableBeginDelivery(lease);
    }
    durableDeliveryCall(lease, ...args) {
      recOf(this.ctx).ev("call", lease.executionId, args[1]);
      return super.durableDeliveryCall(lease, ...args);
    }
    durableRenewDelivery(lease) {
      recOf(this.ctx).ev("renew", lease.executionId);
      return super.durableRenewDelivery(lease);
    }
    async durableReportDelivery(lease, reply) {
      const r = recOf(this.ctx);
      r.ev("report", lease.executionId, reply.status);
      try {
        return await super.durableReportDelivery(lease, reply);
      } finally {
        r.ev("reported", lease.executionId);
      }
    }
    probeLog() {
      const r = recOf(this.ctx);
      return { t0: r.t0, ev: r.list };
    }
  };
}

export function deliveryObjectClass(set) {
  return class extends WorkflowObject({ router, dispatcher: (env) => env[`D_${set.name}`], logger }) {
    constructor(ctx, env) {
      super(ctx, env);
      envRef = env;
    }
  };
}

export function entrypointClass(set) {
  const Base = WorkflowService({ router, dispatcher: (env) => env[`D_${set.name}`], logger });
  return class extends Base {
    durableStartDelivery(request) {
      envRef = this.env;
      return super.durableStartDelivery(request);
    }
  };
}

const consumers = new Map();
export async function consumeQueue(batch, env) {
  envRef = env;
  const bySet = new Map();
  for (const m of batch.messages) {
    const s = m.body.set;
    if (!bySet.has(s)) bySet.set(s, []);
    bySet.get(s).push(m);
  }
  await Promise.all(
    [...bySet].map(([s, messages]) => {
      let c = consumers.get(s);
      if (!c) {
        c = workflowQueueConsumer({ router, dispatcher: (e) => e[`D_${s}`], logger });
        consumers.set(s, c);
      }
      return c({ ...batch, messages }, env);
    })
  );
}

export class Marks extends DurableObject {
  mark(index, at) {
    const k = `m/${index}`;
    if (this.ctx.storage.kv.get(k) === undefined) this.ctx.storage.kv.put(k, at);
    else this.ctx.storage.kv.put(`dup/${index}/${at}`, at);
  }
  begin(t0) {
    this.ctx.storage.kv.put("t0", t0);
  }
  read() {
    const t0 = this.ctx.storage.kv.get("t0");
    const marks = [...this.ctx.storage.kv.list({ prefix: "m/" })].map(([, v]) => v - t0);
    const dups = [...this.ctx.storage.kv.list({ prefix: "dup/" })].length;
    marks.sort((a, b) => a - b);
    return { done: marks.length, dups, marks, t0 };
  }
}

// Adds one hop between the caller and the dispatcher, like the `Bench` object in the bench.
export class Relay extends DurableObject {
  async go(u) {
    const res = await handler.fetch(new Request(u), this.env);
    return res.json();
  }
}

export const handler = {
  async fetch(req, env) {
    envRef = env;
    const url = new URL(req.url);
    const q = Object.fromEntries(url.searchParams);
    if (q.k !== env.KEY) return new Response("no", { status: 403 });
    if (url.pathname === "/burst" && q.relay && !q.relayed) {
      const r = env.RELAY.get(env.RELAY.idFromName(q.run));
      return Response.json(await r.go(url.toString() + "&relayed=1"));
    }
    const ns = env[`D_${q.set}`];
    if (url.pathname === "/burst") {
      const stub = ns.get(ns.idFromName(q.run));
      const sdk = createHttpSdkFactory()({
        url: "http://workflows/durable",
        fetch: (input, init) => stub.fetch(input, init),
      });
      const marks = env.MARKS.get(env.MARKS.idFromName(q.run));
      await marks.begin(Date.now());
      const n = Number(q.n ?? 100);
      for (let b = 0; b < n; b += 50) {
        await Promise.all(
          Array.from({ length: Math.min(50, n - b) }, (_, i) =>
            sdk.trigger({ workflowId: "burst", params: { run: q.run, index: b + i } })
          )
        );
      }
      return Response.json({ ok: true });
    }
    if (url.pathname === "/read") {
      return Response.json(await env.MARKS.get(env.MARKS.idFromName(q.run)).read());
    }
    if (url.pathname === "/log") {
      return Response.json(await ns.get(ns.idFromName(q.run)).probeLog());
    }
    return new Response("?", { status: 404 });
  },
};
