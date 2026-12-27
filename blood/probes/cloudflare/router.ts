import { defineStore, workflow } from "@notation/durable";
import type { WorkflowRouter } from "@notation/durable/runtime";
import { bloodWorkflows } from "@notation/durable-blood-cloudflare";
import module from "./probe.wasm";

type Steps = AsyncGenerator<any, any, any>;

const calls = new Map<string, number>();
const logs = new Map<string, unknown[]>();

const blood = bloodWorkflows(module, {
  functions: {
    /** Counts the calls of an execution, also in later deliveries. */
    call: (name: string, { executionId }) => {
      const key = `${executionId} ${name}`;
      calls.set(key, (calls.get(key) ?? 0) + 1);
      return calls.get(key);
    },
    logs: (_, { executionId }) => {
      const lines = logs.get(executionId);
      logs.delete(executionId);
      return JSON.stringify(lines);
    },
    change: () => "",
    sleep: (ms: number) => new Promise((resolve) => setTimeout(resolve, ms)),
    echo: (input: unknown) => input,
    refuse: async (name: string) => {
      throw Object.assign(new RangeError(`${name} is not allowed`), { code: "E_LIMIT", limit: 7 });
    },
  },
});

const Gate = defineStore(
  "gate",
  { "~standard": { version: 1, vendor: "probe", validate: (value: any) => ({ value }) } } as any,
  { initial: () => ({ opener: null }) } as any
) as any;

const typescript: WorkflowRouter = {
  shares: workflow(async function* (step: any): Steps {
    let who = "";
    for (let i = 0; i < 6; i++) {
      who += yield* step.run(`step-${i}`, () => "t");
      if (i === 2) yield* step.delay("pause", 20);
    }
    return who;
  }),
  sharesBranches: workflow(async function* (step: any): Steps {
    const parts = yield* step.all("both", [0, 1, 2].map(async function* (n): Steps {
      const before = yield* step.run(`before-${n}`, () => "t");
      yield* step.race(`race-${n}`, [step.delay(`pause-${n}`, 10 + 5 * n), step.delay(`never-${n}`, 1_000_000)]);
      return before + (yield* step.run(`after-${n}`, () => "t"));
    }));
    return parts.join("");
  }),
  asks: workflow(async function* (step: any, event: any): Steps {
    return yield* step.call("child", { workflowId: event.params.child });
  }),
  waits: workflow(async function* (step: any, event: any): Steps {
    return yield* step.store(Gate, { id: event.params.gate }).when("open", (state: any) => state.opener);
  }),
  opens: workflow(async function* (step: any, event: any): Steps {
    yield* step.store(Gate, { id: event.params.gate }).update("open", (draft: any) => void (draft.opener = "t"));
  }),
};

/**
 * Both languages. The letters in the context value `plan` say which one runs each delivery,
 * and start again after the last. It is what a deploy does between two deliveries.
 */
export const router: WorkflowRouter = Object.fromEntries(
  Object.keys({ ...blood, ...typescript }).map((id) => [
    id,
    (params: any) => {
      const plan: string = params.event.context.get("plan") ?? "b";
      const isBlood = plan[(params.lease.token - 1) % plan.length] === "b";
      if (id === "logs") {
        const lines: unknown[] = [];
        const capture = (level: string) => ({ executionId, ...fields }: Record<string, unknown>, message: string) => {
          lines.push([level, message, fields, executionId === params.lease.executionId]);
        };
        logs.set(params.lease.executionId, lines);
        const logger = Object.fromEntries(["debug", "info", "warn", "error"].map((level) => [level, capture(level)]));
        return blood[id]!({ ...params, logger });
      }
      return (isBlood ? blood : typescript)[id]!(params);
    },
  ])
);
