import type { Logger } from "pino";
import {
  WorkflowRunner,
  decodeExecutionEvent,
  decodeWorkflowRunOutcome,
  encodeExecutionEvent,
  encodeWorkflowRunOutcome,
  type ExecutionLease,
  type HeapRecord,
  type Runtime,
  type WorkflowRouter,
} from "@durable/core";
import type { SqliteRuntime } from "@durable/sqlite-runtime";
import type { Delivery, DeliveryReport } from "./destination";
import type { DeliveryReply, DeliveryRequest } from "./delivery";
import {
  RemoteRuntime,
  decodeError,
  encodeError,
  serveRuntime,
  type RuntimeCall,
  type RuntimeReply,
  type StepRecords,
} from "./remote-runtime";

/**
 * What the dispatcher sends to start a delivery that it does not wait for.
 * The delivery calls the dispatcher back through `DispatcherDeliveryMethods`.
 */
export type StartDeliveryRequest = Omit<DeliveryRequest, "heartbeat"> & {
  /**
   * The ID of the dispatcher's Durable Object. The delivery calls back the
   * object with this ID, so one delivery Worker serves any number of
   * dispatchers.
   */
  dispatcherId: string;
};

/** The method that a destination outside the dispatcher serves to start a delivery. */
export interface DeliveryStarter {
  /**
   * Starts the delivery and returns without waiting for it. The delivery
   * reports its outcome with `durableReportDelivery`.
   */
  durableStartDelivery(request: StartDeliveryRequest): Promise<void>;
}

/** The methods that the dispatcher serves to a delivery that runs elsewhere. */
export interface DispatcherDeliveryMethods {
  /** Runs one call of the delivery on the dispatcher's runtime, such as a step write. */
  durableDeliveryCall(...args: Parameters<RuntimeCall>): Promise<RuntimeReply>;
  /** Reports how the delivery under `lease` ended. */
  durableReportDelivery(lease: ExecutionLease, reply: DeliveryReply): Promise<void>;
}

/**
 * The most step record text sent with a delivery. A delivery reads the
 * records beyond it from the runtime, one call each.
 */
const MAX_STEP_RECORD_CHARACTERS = 1_000_000;

export function collectSteps(records: Iterable<[string, HeapRecord]>): StepRecords {
  const steps: StepRecords = {};
  let characters = 0;
  for (const [stepKey, record] of records) {
    characters += record.stepResponseJson.length;
    steps[stepKey] = characters <= MAX_STEP_RECORD_CHARACTERS ? record : null;
  }
  return steps;
}

/**
 * Builds the request that starts `delivery` elsewhere, with the execution's
 * step records. Call it while the delivery's lease is held, with no wait
 * between the call and the start, so that the records are those of the
 * lease holder.
 */
export function createStartRequest(
  dispatcherId: string,
  runtime: SqliteRuntime,
  { event, lease, cancellation }: Delivery
): StartDeliveryRequest {
  return {
    dispatcherId,
    event: { ...event, ...encodeExecutionEvent(event) },
    lease,
    ...(cancellation ? { cancellation } : {}),
    steps: collectSteps(runtime.heap.readSteps(event.executionId)),
  };
}

/**
 * Returns the dispatcher's side of the methods in `DispatcherDeliveryMethods`.
 * `settle` is the claim loop's, which acknowledges the outcome and frees the
 * delivery's slot.
 */
export function serveDeliveries(
  runtime: Runtime,
  settle: (lease: ExecutionLease, report: DeliveryReport) => Promise<void>
): DispatcherDeliveryMethods {
  const call = serveRuntime(runtime);
  return {
    durableDeliveryCall: call,
    async durableReportDelivery(lease, reply) {
      let report: DeliveryReport;
      try {
        report =
          reply.status === "outcome"
            ? { status: "outcome", outcome: decodeWorkflowRunOutcome(reply.outcome) }
            : { status: "error", error: decodeError(reply) };
      } catch (error) {
        report = { status: "error", error };
      }
      await settle(lease, report);
    },
  };
}

/**
 * Runs one delivery in this isolate and reports its outcome to the
 * dispatcher. Every read and write of the execution's records is a call to
 * the dispatcher.
 *
 * `dispatcher` returns a stub for the dispatcher's object. It is called for
 * each call, because a stub stays broken after its object is reset.
 *
 * Resolves after the report, and never rejects. When the report fails, the
 * delivery's lease expires and the dispatcher starts the execution again.
 */
export async function runRemoteDelivery(
  request: StartDeliveryRequest,
  options: {
    router: WorkflowRouter;
    dispatcher: () => DispatcherDeliveryMethods;
    logger: Logger;
    /** The clock the delivery reads, such as for the end of a delay. @default Date.now */
    clock?: () => number;
  }
): Promise<void> {
  const { event, lease, cancellation } = request;
  const { dispatcher, logger } = options;
  const call: RuntimeCall = (client, method, args) =>
    dispatcher().durableDeliveryCall(client, method, args);
  const steps = request.steps && { executionId: event.executionId, records: request.steps };
  const runtime = new RemoteRuntime(call, { steps, clock: options.clock });
  const runner = new WorkflowRunner(runtime, { router: options.router, logger });
  const { signal } = new AbortController();
  let reply: DeliveryReply;
  try {
    const outcome = await runner.run(
      { ...event, ...decodeExecutionEvent(event) },
      { lease, signal, ...(cancellation ? { cancellation } : {}) }
    );
    reply = { status: "outcome", outcome: encodeWorkflowRunOutcome(outcome) };
  } catch (error) {
    reply = { status: "error", ...encodeError(error) };
  }
  try {
    await dispatcher().durableReportDelivery(lease, reply);
  } catch (err) {
    logger.error(
      { executionId: lease.executionId, err },
      "Failed to report the delivery; its lease will expire and the execution will be delivered again"
    );
  }
}
