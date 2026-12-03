import { DurableObject } from "cloudflare:workers";
import { createWorkflowRouter, workflow } from "../../../../packages/durable/dist/index.js";
import { createHttpSdkFactory } from "../../../../packages/durable/dist/client.js";
import { DispatcherObject, WorkflowObject, toDurableObject } from "../../../../packages/durable/dist/cloudflare.js";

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
const router = createWorkflowRouter({ burst });

const logs = [];
const logger = {
  info: (...a) => console.log(...a),
  warn: (...a) => console.warn(...a),
  error: (obj, msg) => {
    console.error(msg, obj?.executionId, String(obj?.err));
  },
};

// A namespace that maps names to the slots of a pool. A new lease name takes
// a free slot. `release` frees the slot when the lease ends.
function pooled(namespace, size) {
  const free = Array.from({ length: size }, (_, i) => i);
  const bySlot = new Map();
  let extra = 0;
  const wrapper = {
    jurisdiction: undefined,
    get: (id) => namespace.get(id),
    idFromString: (s) => namespace.idFromString(s),
    idFromName(name) {
      const [dispatcherId] = name.split("/");
      let slot = bySlot.get(name);
      if (slot === undefined) {
        // The claim loop can hold one lease more than `concurrency` for a while.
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
  return wrapper;
}

function toPool(binding, size = 10) {
  return {
    connect(dispatcher) {
      const pool = pooled(binding(dispatcher.env), size);
      const dispatcherId = dispatcher.ctx.id.toString();
      const inner = toDurableObject(() => pool).connect(dispatcher);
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

class Counting {
  static wrap(Base) {
    return class extends Base {
      constructor(ctx, env) {
        super(ctx, env);
        envRef = env;
      }
    };
  }
}

export class LeaseDispatcher extends Counting.wrap(
  DispatcherObject({ workflows: toDurableObject((env) => env.WF), basePath: "/durable", logger })
) {}
export class PoolDispatcher extends Counting.wrap(
  DispatcherObject({ workflows: toPool((env) => env.WF_POOL, 10), basePath: "/durable", logger })
) {}
export class Workflows extends WorkflowObject({
  router,
  dispatcher: (env) => env.LEASE,
  logger,
}) {
  constructor(ctx, env) {
    super(ctx, env);
    envRef = env;
  }
}
export class PoolWorkflows extends WorkflowObject({ router, dispatcher: (env) => env.POOL, logger }) {
  constructor(ctx, env) {
    super(ctx, env);
    envRef = env;
  }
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
    return { done: marks.length, dups, marks };
  }
}

// Adds one hop between the caller and the dispatcher, like the `Bench` object in the bench.
export class Relay extends DurableObject {
  async go(u) {
    const res = await handler.fetch(new Request(u), this.env);
    return res.json();
  }
}

const handler = {
  async fetch(req, env) {
    envRef = env;
    const url = new URL(req.url);
    const q = Object.fromEntries(url.searchParams);
    if (q.k !== env.KEY) return new Response("no", { status: 403 });
    if (url.pathname === "/burst" && q.relay && !q.relayed) {
      const r = env.RELAY.get(env.RELAY.idFromName(q.run));
      return Response.json(await r.go(url.toString() + "&relayed=1"));
    }
    if (url.pathname === "/burst") {
      const ns = q.mode === "pool" ? env.POOL : env.LEASE;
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
    return new Response("?", { status: 404 });
  },
};
export default handler;
