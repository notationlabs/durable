import type { Logger } from "pino";
import {
  LeaseLostError,
  WorkflowRunner,
  decodeExecutionEvent,
  decodeWorkflowRunOutcome,
  encodeExecutionEvent,
  encodeWorkflowRunOutcome,
  type ExecutionLease,
  type HeapRecord,
  type WorkflowRouter,
} from "@durable/core";
import type { SqliteRuntime } from "@durable/sqlite-runtime";
import type { ClaimLoop } from "./claim-loop";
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
   * How often the delivery renews its lease with `durableRenewDelivery`, in
   * milliseconds.
   * @default the delivery does not renew its lease
   */
  renewEvery?: number;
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
  /**
   * Begins the delivery under `lease`, for a destination that sends only the
   * lease, such as a Queue. Resolves with the delivery to run, which renews
   * its lease. Resolves with null when a delivery under this lease has begun
   * already, when the lease is lost, or when the execution has finished.
   */
  durableBeginDelivery(
    lease: ExecutionLease
  ): Promise<Omit<StartDeliveryRequest, "dispatcherId"> | null>;
  /** Runs one call of the delivery on the dispatcher's runtime, such as a step write. */
  durableDeliveryCall(...args: Parameters<RuntimeCall>): Promise<RuntimeReply>;
  /**
   * Extends `lease` by its destination's lease duration. Resolves with false
   * when the lease is lost: the delivery must then run no more workflow code.
   */
  durableRenewDelivery(lease: ExecutionLease): Promise<boolean>;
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
  runtime: SqliteRuntime,
  { event, lease, cancellation }: Delivery
): Omit<StartDeliveryRequest, "dispatcherId"> {
  return {
    event: { ...event, ...encodeExecutionEvent(event) },
    lease,
    ...(cancellation ? { cancellation } : {}),
    steps: collectSteps(runtime.heap.readSteps(event.executionId)),
  };
}

/** Returns the dispatcher's side of the methods in `DispatcherDeliveryMethods`. */
export function serveDeliveries(
  runtime: SqliteRuntime,
  loop: Pick<ClaimLoop, "begin" | "renew" | "settle">
): DispatcherDeliveryMethods {
  return {
    async durableBeginDelivery(lease) {
      const begun = await loop.begin(lease);
      if (!begun) return null;
      return {
        ...createStartRequest(runtime, begun.delivery),
        renewEvery: begun.leaseDuration / 3,
      };
    },
    durableDeliveryCall: serveRuntime(runtime),
    async durableRenewDelivery(lease) {
      const result = await loop.renew(lease);
      return result.status !== "lost";
    },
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
      await loop.settle(lease, report);
    },
  };
}

/**
 * Runs one delivery in this isolate and reports its outcome to the
 * dispatcher. Every read and write of the execution's records is a call to
 * the dispatcher.
 *
 * With `request.renewEvery`, the delivery renews its lease on that interval.
 * When a renewal finds the lease lost, the delivery's signal aborts, so the
 * workflow code stops at its next step, and the delivery reports nothing.
 *
 * `dispatcher` returns a stub for the dispatcher's object. It is called for
 * each call, because a stub stays broken after its object is reset.
 *
 * Resolves after the report, and never rejects. When the report fails, the
 * delivery's lease expires and the dispatcher starts the execution again.
 */
export async function runRemoteDelivery(
  request: Omit<StartDeliveryRequest, "dispatcherId">,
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
  const controller = new AbortController();
  let renewing = false;
  const renew = async () => {
    if (renewing || controller.signal.aborted) return;
    renewing = true;
    try {
      if (!(await dispatcher().durableRenewDelivery(lease))) {
        controller.abort(new LeaseLostError(lease.executionId));
      }
    } catch (err) {
      // The lease stays current until another claim takes the execution, so
      // the next renewal tries again.
      logger.error({ executionId: lease.executionId, err }, "Failed to renew lease");
    } finally {
      renewing = false;
    }
  };
  const timer = request.renewEvery ? setInterval(renew, request.renewEvery) : undefined;
  let reply: DeliveryReply;
  try {
    const outcome = await runner.run(
      { ...event, ...decodeExecutionEvent(event) },
      { lease, signal: controller.signal, ...(cancellation ? { cancellation } : {}) }
    );
    reply = { status: "outcome", outcome: encodeWorkflowRunOutcome(outcome) };
  } catch (error) {
    reply = { status: "error", ...encodeError(error) };
  } finally {
    clearInterval(timer);
  }
  // The dispatcher freed the slot of a lost lease, and would refuse the report.
  if (controller.signal.aborted) return;
  try {
    await dispatcher().durableReportDelivery(lease, reply);
  } catch (err) {
    logger.error(
      { executionId: lease.executionId, err },
      "Failed to report the delivery; its lease will expire and the execution will be delivered again"
    );
  }
}
