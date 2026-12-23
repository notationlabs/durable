import {
  registerCancellationClientConformance,
  registerEffectClientConformance,
  registerExecutionClientConformance,
  registerJoinClientConformance,
  registerReplayStabilityClientConformance,
  registerRetentionClientConformance,
  registerStoreClientConformance,
} from "@durable/runtime-conformance";
import type { SqliteRuntimeOptions } from "@durable/sqlite-runtime";
import type { RemoteStoreRuntime } from "../packages/cloudflare/src/remote";
import { createRemoteStore } from "./remote-store-harness";

// These suites test `connectRemoteRuntime` against a runtime object in this
// process. Every call crosses a fake WebSocket as a message. The suites in
// test/cloudflare-e2e/remote run the same suites over real sockets in workerd.
const name = "remote-store";

async function create(options?: SqliteRuntimeOptions) {
  const store = createRemoteStore(options);
  const runtimes: RemoteStoreRuntime[] = [];
  const open = async () => {
    const runtime = await store.connect();
    runtimes.push(runtime);
    return runtime;
  };
  return {
    runtime: await open(),
    createPeer: open,
    restart: async () => {
      store.restart();
      return open();
    },
    dispose: async () => {
      for (const runtime of runtimes) await runtime.close();
      store.dispose();
    },
  };
}

registerExecutionClientConformance({ name, create });
registerStoreClientConformance({ name, create: () => create() });
registerEffectClientConformance({ name, create });
registerJoinClientConformance({ name, create });
registerCancellationClientConformance({ name, create });
registerReplayStabilityClientConformance({ name, create });
registerRetentionClientConformance({ name, create });
