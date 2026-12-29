import type { Logger } from "pino";
import type { WorkflowGenerator } from "../base/workflow";
import type { DeliveryEvent, EventParams } from "../base/event";
import type { ExecutionLease, WorkflowRunOutcome } from "../base/execution";
import {
  InfrastructureError,
  ReplayDivergenceError,
  WorkflowCancelledError,
} from "../base/execution";
import {
  StepDelay,
  StepEffectWait,
  StepJoinWait,
  StepStoreWait,
  WorkflowResult,
} from "../base/step";
import type { Runtime } from "../base/runtime";
import type { HeapClient } from "../base/heap";
import { cachedHeap } from "./cached-heap";
import type { DeliveryOptions } from "../base/invoker";
import { EventContext } from "../base/event";

export class WorkflowRunner<
  Router extends Record<string, WorkflowGenerator<any, any, any>>
> {
  private runtime: Runtime;
  private router: Router;
  private logger: Logger;

  constructor(runtime: Runtime, options: { router: Router; logger: Logger }) {
    this.runtime = runtime;
    this.router = options.router;
    this.logger = options.logger;
  }

  /**
   * Runs one delivery under `options.lease` and resolves with its outcome.
   * Rejects only with an infrastructure error, which must not be acknowledged
   * as an outcome; a lost lease is one, and so is an aborted `options.signal`.
   *
   * A workflow that throws `WorkflowCancelledError` ends `cancelled` only when
   * the delivery carried a cancellation request; otherwise it ends `failed`.
   * A replay that diverges from the recorded history ends `diverged`.
   *
   * If the delivery is still running at `options.deadline`, it stops at the
   * next step boundary and ends `suspended`, with `wakeAt` set to the current
   * time. See `DeliveryOptions.deadline`.
   *
   * When the runtime has `readStepRecords`, the delivery reads its step
   * records once at the start and answers later step reads from that copy.
   */
  run = async (
    event: DeliveryEvent,
    options: DeliveryOptions & { logger?: Logger }
  ): Promise<WorkflowRunOutcome> => {
    const { lease, signal, cancellation, deadline, logger = this.logger } = options;
    const workflow = this.router[event.workflowId];

    if (!workflow) {
      return {
        status: "failed",
        error: new Error(`No workflow registered for "${event.workflowId}"`),
      };
    }

    let heap = this.runtime.heap;
    if (this.runtime.readStepRecords) {
      try {
        const records = await this.runtime.readStepRecords(event.executionId);
        heap = cachedHeap(heap, event.executionId, records);
      } catch (err) {
        throw InfrastructureError.is(err) ? err : new InfrastructureError(err);
      }
    }

    let response:
      | WorkflowResult<unknown>
      | StepDelay
      | StepEffectWait
      | StepStoreWait
      | StepJoinWait;
    try {
      response = await this.runWorkflows({
        workflow,
        logger,
        event,
        heap,
        lease,
        signal,
        cancellation,
        deadline,
      });
    } catch (err) {
      if (InfrastructureError.is(err)) throw err;
      if (ReplayDivergenceError.is(err)) {
        logger.warn(
          { executionId: event.executionId, code: err.code, stepKey: err.stepKey, err },
          `Replay diverged from the recorded history; the execution is parked until its divergence is cleared: ${err.message}`
        );
        return {
          status: "diverged",
          code: err.code,
          ...(err.stepKey !== undefined ? { stepKey: err.stepKey } : {}),
          message: err.message,
        };
      }
      if (cancellation && err instanceof WorkflowCancelledError) {
        return { status: "cancelled" };
      }
      return { status: "failed", error: toError(err) };
    }

    switch (response.type) {
      case "workflow-result":
        return { status: "completed", result: response.result };
      case "step-delay":
      case "effect-wait":
      case "store-wait":
      case "join-wait":
        return { status: "suspended", wakeAt: response.wakeAt };
    }
  };

  private async runWorkflows<
    Params extends EventParams,
    Result,
    Context extends EventContext
  >(params: {
    workflow: WorkflowGenerator<Params, Result, Context>;
    event: DeliveryEvent<Params, Context>;
    heap: HeapClient;
    lease: ExecutionLease;
    signal: AbortSignal;
    cancellation: DeliveryOptions["cancellation"];
    deadline: DeliveryOptions["deadline"];
    logger: Logger;
  }): Promise<
    WorkflowResult<Result> | StepDelay | StepEffectWait | StepStoreWait | StepJoinWait
  > {
    const { workflow, event, heap, lease, signal, cancellation, deadline, logger } = params;

    const workflowIterator = workflow({
      event,
      lease,
      signal,
      ...(cancellation ? { cancellation } : {}),
      requireStepKeys: this.runtime.requireStepKeys,
      storesResultWithOutcome: this.runtime.storesResultWithOutcome,
      ...(deadline !== undefined ? { deadline } : {}),
      heapClient: heap,
      storeClient: this.runtime.stores,
      executionClient: this.runtime.executions,
      effectClient: this.runtime.effects,
      joinClient: this.runtime.joins,
      clock: this.runtime.clock,
      logger,
    });

    const iteratorResult = await workflowIterator.next();
    const stageResponse = iteratorResult.value;

    if (iteratorResult.done) {
      return stageResponse as WorkflowResult<Result>;
    }

    // A delay's `wakeAt` is the absolute time it elapses, which is exactly
    // the `wakeAt` the suspended outcome reports.
    if (stageResponse instanceof StepDelay) {
      return stageResponse;
    }

    if (
      stageResponse instanceof StepEffectWait ||
      stageResponse instanceof StepStoreWait ||
      stageResponse instanceof StepJoinWait
    ) {
      return stageResponse;
    }

    throw new Error(
      "Workflow runner critical error. This is likely because your workflow and worker are referencing different versions of @notation/durable."
    );
  }
}

function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}
