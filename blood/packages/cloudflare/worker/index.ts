import {
  InfrastructureError,
  LeaseLostError,
  ReplayDivergenceError,
  StepJoinWait,
  WorkflowCancelledError,
  WorkflowResult,
  decodeThrownValue,
  type WorkflowGenerator,
  type WorkflowGeneratorParams,
  type WorkflowRouter,
} from "@notation/durable/runtime";
import { Instance } from "./instance";
import { Runtime, decode, encodeEvent } from "./runtime";

/** What a function gets besides its input. */
export type FunctionCall = {
  workflowId: string;
  executionId: string;
  /** Aborted when the delivery has lost its lease. Pass it to `fetch`. */
  signal: AbortSignal;
};

/**
 * A function that Blood code calls by its name. Input and result are JSON
 * values. What it throws is raised in Blood as `durable.Thrown`.
 */
export type HostFunction = (input: any, call: FunctionCall) => unknown;

export type BloodWorkflowsOptions = {
  /**
   * The functions that the layers of the module call with
   * `durable_cloudflare.Js.call`. `fetch` is there already.
   */
  functions?: Record<string, HostFunction>;
  /**
   * How many steps in branches one delivery runs at the same time. Each of
   * them uses an instance of the module, which has memory of its own.
   * @default 6
   */
  branchConcurrency?: number;
};

/**
 * Returns a router with the workflows of a WebAssembly module that was built
 * with Durable for Blood. Use it wherever a router of TypeScript workflows
 * goes. It can also be a part of one:
 *
 * ```ts
 * import module from "./workflows.wasm";
 *
 * const router = { ...typescriptWorkflows, ...bloodWorkflows(module, { functions: { sendEmail } }) };
 * ```
 *
 * Every delivery runs in a new instance of the module, so workflows share no
 * memory.
 */
export function bloodWorkflows(
  module: WebAssembly.Module,
  options: BloodWorkflowsOptions = {}
): WorkflowRouter {
  const router: WorkflowRouter = {};
  for (const id of JSON.parse(Instance.list(module)) as string[]) {
    if (id in router) throw new Error(`Two workflows of the module have the ID "${id}"`);
    router[id] = generatorOf(module, options);
  }
  return router;
}

type Answer = {
  status: "completed" | "failed" | "cancelled" | "suspended" | "diverged" | "lease-lost" | "infrastructure";
  value: string | null;
  reason: string | null;
  source: string | null;
  wake_at: number | null;
  code: string | null;
  step_key: string | null;
  message: string;
};

/** A workflow that runs to the end of the delivery before it yields. */
function generatorOf(
  module: WebAssembly.Module,
  options: BloodWorkflowsOptions
): WorkflowGenerator<any, any, any> {
  return async function* (params) {
    const answer = await deliver(module, options, params);
    if (answer.status === "suspended") {
      // The runner treats every kind of wait alike. Only this one can be without a time.
      yield new StepJoinWait(answer.wake_at ?? undefined);
    }
    return new WorkflowResult(answer.value === null ? undefined : decode(answer.value));
  };
}

async function deliver(
  module: WebAssembly.Module,
  options: BloodWorkflowsOptions,
  params: WorkflowGeneratorParams<any, any>
): Promise<Answer> {
  const { event, lease, cancellation } = params;
  const task = JSON.stringify({
    delivery: {
      workflow_id: event.workflowId,
      execution_id: lease.executionId,
      ...encodeEvent(event),
      cancellation: cancellation
        ? {
            reason: cancellation.reason ?? null,
            source: cancellation.source ?? null,
            forced: cancellation.forced,
            requested_at: cancellation.requestedAt,
            delivered_at: cancellation.deliveredAt ?? null,
          }
        : null,
    },
  });
  const runtime = new Runtime(module, task, params, {
    functions: options.functions ?? {},
    branchConcurrency: options.branchConcurrency ?? 6,
  });
  const answer = JSON.parse(await runtime.run()) as Answer;
  switch (answer.status) {
    case "completed":
    case "suspended":
      return answer;
    case "failed":
      throw decodeThrownValue(answer.value!);
    case "cancelled":
      throw new WorkflowCancelledError({
        reason: answer.reason ?? undefined,
        source: answer.source ?? undefined,
      });
    case "diverged":
      throw new ReplayDivergenceError(
        answer.code as ReplayDivergenceError["code"],
        answer.message,
        answer.step_key ?? undefined
      );
    case "lease-lost":
      throw new InfrastructureError(new LeaseLostError(lease.executionId));
    case "infrastructure":
      throw runtime.failure ?? new InfrastructureError(new Error(answer.message));
  }
}
