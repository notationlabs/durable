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
import type { RemoteStoreRuntime } from "@durable/cloudflare/remote";
import { connect, inObject } from "./helpers.mts";

// The runtime conformance suites against `connectRemoteRuntime`. Each call
// goes over a WebSocket through the Worker's `runtimeFetch` to a runtime
// object. The object's clock is set to the suite's clock, which works
// because local workerd runs the tests and the object in one isolate.
const name = "workerd-remote-store";

async function create(options?: SqliteRuntimeOptions) {
  const deploymentId = crypto.randomUUID();
  const clock = options?.clock;
  if (clock) {
    await inObject(deploymentId, (host) => {
      host.clock = clock;
    });
  }
  const runtimes: RemoteStoreRuntime[] = [];
  const open = async () => {
    const runtime = await connect(deploymentId, {
      ...(clock ? { clock } : {}),
      ...(options?.retain ? { retain: options.retain } : {}),
    });
    runtimes.push(runtime);
    return runtime;
  };
  return {
    runtime: await open(),
    createPeer: open,
    restart: open,
    dispose: async () => {
      for (const runtime of runtimes) await runtime.close();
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
