import {
  registerCancellationClientConformance,
  registerEffectClientConformance,
  registerExecutionClientConformance,
  registerJoinClientConformance,
  registerStoreClientConformance,
} from "@durable/runtime-conformance";
import { createSqliteDb } from "@durable/cloudflare";
import { SqliteRuntime, type SqliteRuntimeOptions } from "@durable/sqlite-runtime";
import { RemoteRuntime, serveRuntime } from "./remote-runtime-full";
import { createFakeStorage } from "../../test/durable-object-storage";

const name = "remote-full";

function create(options?: SqliteRuntimeOptions) {
  const fake = createFakeStorage();
  const local = new SqliteRuntime(createSqliteDb(fake.storage), options);
  const open = () => new RemoteRuntime(serveRuntime(local), options);
  return {
    runtime: open(),
    createPeer: open,
    restart: () => new RemoteRuntime(serveRuntime(new SqliteRuntime(createSqliteDb(fake.storage), options)), options),
    dispose: () => fake.close(),
  };
}

registerExecutionClientConformance({ name, create });
registerStoreClientConformance({ name, create: () => create() });
registerEffectClientConformance({ name, create });
registerJoinClientConformance({ name, create });
registerCancellationClientConformance({ name, create });
