import {
  registerCancellationClientConformance,
  registerEffectClientConformance,
  registerExecutionClientConformance,
  registerJoinClientConformance,
  registerStoreClientConformance,
} from "../../../packages/runtime-conformance/src/index";
import type { SqliteRuntimeOptions } from "../../../packages/sqlite-runtime/src/index";
import type { RemoteStoreRuntime } from "../../../packages/cloudflare/src/remote";
import { connect } from "./helpers.mts";

// The runtime conformance suites against `connectRemoteRuntime`, over
// WebSockets to the deployed Worker. In workerd the tests set the object's
// clock to the suite's clock directly. Here each call carries the suite's
// clock as `probeNow`, and the probe's object uses it.
const name = "deployed-remote-store";

async function create(options?: SqliteRuntimeOptions) {
  const deploymentId = `suite-${crypto.randomUUID()}`;
  const clock = options?.clock;
  const runtimes: RemoteStoreRuntime[] = [];
  const open = async () => {
    const runtime = await connect(deploymentId, clock ? { clock, objectClock: clock } : {});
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
