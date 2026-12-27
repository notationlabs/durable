import assert from "node:assert/strict";
import { connectRemoteRuntime, type RemoteStoreRuntime } from "../../../packages/cloudflare/src/remote";
import { WorkflowRunner } from "../../../packages/core/src/index";
import { createWorkflowRouter, defineStore, workflow } from "../../../packages/sdk/src/index";

type Gate = { open: boolean; visits: number };

const gate = defineStore(
  "gates",
  {
    "~standard": {
      version: 1 as const,
      vendor: "probe",
      types: undefined as { input: Gate; output: Gate } | undefined,
      validate: (value: unknown) => ({ value: value as Gate }),
    },
  },
  { initial: () => ({ open: false, visits: 0 }) },
);

// Both implementations return the name of the language that ran the first
// step. Running it again in the new language changes the result.
const router = createWorkflowRouter({
  handoff: workflow(async function* (step) {
    const first = yield* step.run("begin", () => "TypeScript");
    yield* step.store(gate).when("go", (state) => state.open);
    return first;
  }),
});

async function deliver(runtime: RemoteStoreRuntime, executionId: string) {
  const [lease] = await runtime.executions.claimDue({
    duration: 30_000, limit: 1, filter: { executionIds: [executionId] },
  });
  assert.ok(lease);
  const event = await runtime.executions.get(executionId);
  assert.ok(event && event.status !== "pruned");
  const logger = { info() {}, warn() {}, debug() {}, error: console.error };
  type Logger = ConstructorParameters<typeof WorkflowRunner>[1]["logger"];
  const runner = new WorkflowRunner(runtime, { router, logger: logger as unknown as Logger });
  const outcome = await runner.run(event, { lease, signal: new AbortController().signal });
  await runtime.executions.acknowledge({ lease, outcome });
  return outcome;
}

export async function handoff(url: string, runNative: () => Promise<void>) {
  const runtime = await connectRemoteRuntime({ url, token: "secret", heartbeat: 2_000, reconnectTimeout: 5_000 });
  try {
    const admitted = await runtime.executions.admit({
      executionId: "from-ts", workflowId: "handoff", params: undefined, context: new Map(),
    });
    assert.equal(admitted.status, "accepted");
    assert.equal((await deliver(runtime, "from-ts")).status, "suspended");
    await runNative();
    const first = await runtime.executions.get("from-ts");
    assert.ok(first && first.status === "completed");
    assert.deepEqual(first.outcome, { status: "completed", result: "TypeScript" });
    await runtime.stores.store(gate, "from-blood").update((draft) => { draft.open = true; });
    assert.deepEqual(await deliver(runtime, "from-blood"), { status: "completed", result: "Blood" });
    console.log("ok TypeScript to native Blood and back on the same RuntimeObject");
  } finally {
    runtime.close();
  }
}
