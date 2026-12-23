import { env, runInDurableObject } from "cloudflare:test";
import { beforeEach } from "vitest";
import {
  registerCancellationClientConformance,
  registerEffectClientConformance,
  registerExecutionClientConformance,
  registerJoinClientConformance,
  registerReplayStabilityClientConformance,
  registerRetentionClientConformance,
  registerStoreClientConformance,
} from "@durable/runtime-conformance";
import { createSqliteDb, type DurableObjectStorageLike } from "@durable/cloudflare";
import { SqliteRuntime, type SqliteRuntimeOptions } from "@durable/sqlite-runtime";

const name = "workerd-durable-object";

// In this case, the object awaits a promise that the test created. When the
// promise belongs to another I/O context, workerd resumes the two awaits in
// the reverse order, so the second updater commits first.
// cas-race.workerd.mts runs this case entirely inside the object, where it
// passes.
const CROSS_CONTEXT_CASE = "retries an updater after an interleaved CAS conflict";

beforeEach(({ task, skip }) => {
  if (task.name === CROSS_CONTEXT_CASE) skip();
});

type Namespace = { newUniqueId(): unknown; get(id: unknown): any };

type Enter = <R>(fn: () => R) => Promise<Awaited<R>>;

// Durable Object storage can only be used inside the object's own I/O
// context. So each harness keeps one `runInDurableObject` call open, and that
// call runs the queued calls. Calls queued in the same turn start in the same
// turn, as they would in one process. With a separate `runInDurableObject`
// for each call, each call would start one hop later, and the races that the
// suites set up would not happen.
function openContext(stub: unknown) {
  const queue: (() => void)[] = [];
  let wake: (() => void) | undefined;
  let open = true;
  const done = runInDurableObject(stub as never, async () => {
    while (open) {
      while (queue.length) queue.shift()!();
      await new Promise<void>((resolve) => (wake = resolve));
    }
  });
  const enter: Enter = (fn) =>
    new Promise((resolve, reject) => {
      queue.push(() => {
        try {
          Promise.resolve(fn()).then(resolve as never, reject);
        } catch (err) {
          reject(err);
        }
      });
      wake?.();
    });
  const close = async () => {
    open = false;
    wake?.();
    await done;
  };
  return { enter, close };
}

// Forwards every call on the runtime and its clients through `enter`.
// Synchronous methods then return promises. `clock` stays synchronous,
// because it does no I/O.
function forward<T extends object>(enter: Enter, target: T): T {
  return new Proxy(target, {
    get(object, key, receiver) {
      const value = Reflect.get(object, key, receiver);
      if (key === "clock" || typeof key === "symbol") return value;
      if (typeof value === "function") {
        return (...args: unknown[]) => enter(() => value.apply(object, args));
      }
      if (value && typeof value === "object") return forward(enter, value);
      return value;
    },
  });
}

async function create(options?: SqliteRuntimeOptions) {
  const namespace = (env as unknown as { CONFORMANCE: Namespace }).CONFORMANCE;
  const stub = namespace.get(namespace.newUniqueId());
  let storage: DurableObjectStorageLike | undefined;
  await runInDurableObject(stub as never, (_instance: unknown, state: { storage: DurableObjectStorageLike }) => {
    storage = state.storage;
  });
  const context = openContext(stub);
  const open = async () =>
    forward(context.enter, await context.enter(() => new SqliteRuntime(createSqliteDb(storage!), options)));
  return { runtime: await open(), createPeer: open, restart: open, dispose: context.close };
}

registerExecutionClientConformance({ name, create });
registerStoreClientConformance({ name, create: () => create() });
registerEffectClientConformance({ name, create });
registerJoinClientConformance({ name, create });
registerCancellationClientConformance({ name, create });
registerReplayStabilityClientConformance({ name, create });
registerRetentionClientConformance({ name, create });
