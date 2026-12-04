import pino from "pino";
import {
  ExecutionDispatcher,
  WorkflowRunner,
  createInProcessInvoker,
  createLocalSdk,
  createWorkflowRouter,
} from "@notation/durable";
import { connectRemoteRuntime } from "@notation/durable/remote";
import { simpleWorkflow } from "../workflows/simple";

// Start the Worker first:
//   cd examples/cloudflare-worker
//   pnpm exec wrangler dev -c remote-store.wrangler.jsonc --var STATE_TOKEN:local
// Then run `bun examples/remote-store/app.ts`.
const url = process.env.STATE_URL ?? "http://localhost:8787/example:local";
const token = process.env.STATE_TOKEN ?? "local";

const logger = pino();
const router = createWorkflowRouter({ "simple-workflow": simpleWorkflow });

const runtime = await connectRemoteRuntime({ url, token });
// The worker invoker of `@notation/durable/worker` also works, but each of its
// worker processes would open its own socket to the runtime object.
const invoker = createInProcessInvoker({
  logger,
  runner: new WorkflowRunner(runtime, { router, logger }),
});
// The dispatcher claims when the store sends a wake, so its poll is only a
// fallback. The SDK waits with a slow poll, because the dispatcher tells it
// when the execution ends.
const dispatcher = new ExecutionDispatcher(runtime, { invoker, logger });
const sdk = createLocalSdk<typeof router>(runtime, { invoker, pollInterval: 5_000 });
dispatcher.start();

try {
  const result = await sdk.triggerAndWait({ workflowId: "simple-workflow", params: undefined });
  console.log(result);
} finally {
  await dispatcher.stop();
  runtime.close();
}
