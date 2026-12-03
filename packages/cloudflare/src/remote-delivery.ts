import type { Logger } from "pino";
import {
  InfrastructureError,
  LeaseLostError,
  WorkflowRunner,
  decodeExecutionEvent,
  decodeWorkflowRunOutcome,
  encodeExecutionEvent,
  encodeWorkflowRunOutcome,
  type EncodedWorkflowRunOutcome,
  type ExecutionCancellation,
  type ExecutionLease,
  type HeapRecord,
  type WorkflowEvent,
  type WorkflowRouter,
} from "@durable/core";
import type { LeaseStatus, SqliteRuntime } from "@durable/sqlite-runtime";
import type { ClaimLoop } from "./claim-loop";
import type { Delivery, DeliveryReport } from "./destination";
import type { DurableObjectNamespaceLike } from "./storage";
import {
  RemoteRuntime,
  decodeError,
  encodeError,
  serveRuntime,
  type EncodedError,
  type RuntimeCall,
  type RuntimeReply,
  type StepRecords,
} from "./remote-runtime";

/**
 * What the dispatcher sends to start a delivery that it does not wait for.
 * The delivery calls the dispatcher back through `DispatcherDeliveryMethods`.
 */
export type StartDeliveryRequest = {
  /** `params` and `context` as encoded by `encodeExecutionEvent`. */
  event: Omit<WorkflowEvent, "params" | "context"> & {
    params: string;
    context: string;
  };
  lease: ExecutionLease;
  cancellation?: ExecutionCancellation;
  /** The execution's step records, when the dispatcher sends them. */
  steps?: StepRecords;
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

/**
 * How a delivery ended. `outcome` reports a finished delivery. `error`
 * reports an infrastructure error, which is not an outcome.
 */
export type DeliveryReply =
  | { status: "outcome"; outcome: EncodedWorkflowRunOutcome }
  | ({ status: "error" } & EncodedError);

/** The method that a destination outside the dispatcher serves to start a delivery. */
export interface DeliveryStarter {
  /**
   * Starts the delivery and returns without waiting for it. The delivery
   * reports its outcome with `durableReportDelivery`.
   */
  durableStartDelivery(request: StartDeliveryRequest): Promise<void>;
}

/**
 * The dispatcher's reply to one call of a delivery. `lease` says whether the
 * delivery's lease is still current. When it is not, the dispatcher has not
 * run the call, and the delivery must run no more workflow code.
 */
export type DeliveryCallReply = RuntimeReply & { lease: LeaseStatus };

/**
 * The methods that the dispatcher serves to a delivery that runs elsewhere.
 * The replies to the calls that a delivery makes while it runs say whether
 * its lease is still current, so that a delivery that the dispatcher cannot
 * stop, such as one in a stateless Worker, stops itself.
 */
export interface DispatcherDeliveryMethods {
  /**
   * Begins the delivery under `lease`, for a destination that sends only the
   * lease, such as a Queue. Resolves with the delivery to run, which renews
   * its lease. Resolves with null when a delivery under this lease has begun
   * already, when the lease is lost, or when the execution has finished.
   */
  durableBeginDelivery(lease: ExecutionLease): Promise<StartDeliveryRequest | null>;
  /**
   * Runs one call of the delivery under `lease` on the dispatcher's runtime,
   * such as a step write, if the lease is current.
   */
  durableDeliveryCall(
    lease: ExecutionLease,
    ...args: Parameters<RuntimeCall>
  ): Promise<DeliveryCallReply>;
  /**
   * Extends `lease` by its destination's lease duration. Resolves with
   * `current` when it did, and otherwise with why the lease is not current.
   */
  durableRenewDelivery(lease: ExecutionLease): Promise<LeaseStatus>;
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
  dispatcherId: string,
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

/** Returns the dispatcher's side of the methods in `DispatcherDeliveryMethods`. */
export function serveDeliveries(
  runtime: SqliteRuntime,
  dispatcherId: string,
  loop: Pick<ClaimLoop, "begin" | "renew" | "settle" | "leaseStatus">
): DispatcherDeliveryMethods {
  const call = serveRuntime(runtime);
  return {
    async durableBeginDelivery(lease) {
      const begun = await loop.begin(lease);
      if (!begun) return null;
      return {
        ...createStartRequest(runtime, dispatcherId, begun.delivery),
        renewEvery: begun.leaseDuration / 3,
      };
    },
    async durableDeliveryCall(lease, client, method, args) {
      const status = loop.leaseStatus(lease);
      if (status !== "current") {
        const error = new InfrastructureError(new LeaseLostError(lease.executionId));
        return { ok: false, ...encodeError(error), lease: status };
      }
      return { ...(await call(client, method, args)), lease: status };
    },
    durableRenewDelivery: (lease) => loop.renew(lease),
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
 * The delivery stops itself, as the dispatcher cannot stop it:
 *
 * - With `handOverAfter`, a delivery that has run that long ends at its next
 *   step boundary as suspended until now. The dispatcher then claims the
 *   execution again at once, and starts a new delivery that replays the
 *   recorded steps and carries on.
 * - When the reply to a call or a renewal says that the lease is lost, or
 *   that the execution was cancelled, the delivery's signal aborts, so the
 *   workflow code stops at its next step, and the delivery reports nothing.
 *
 * With `request.renewEvery`, the delivery renews its lease on that interval.
 *
 * `namespace` is the namespace of the dispatcher's class. The delivery gets
 * a new stub of the dispatcher for each call, because a stub stays broken
 * after its object is reset.
 *
 * Resolves after the report, and never rejects. When the report fails, the
 * delivery's lease expires and the dispatcher starts the execution again.
 */
export async function runRemoteDelivery(
  request: StartDeliveryRequest,
  options: {
    router: WorkflowRouter;
    namespace: DurableObjectNamespaceLike;
    logger: Logger;
    /**
     * How long the delivery runs before it hands over, in milliseconds.
     * @default the delivery does not hand over
     */
    handOverAfter?: number;
    /** The clock the delivery reads, such as for the end of a delay. @default Date.now */
    clock?: () => number;
    /**
     * Called once when a reply says that the lease is lost or that the
     * execution was cancelled, after the delivery's signal has aborted.
     * Workflow code that does not watch the signal runs on until its next
     * step, so a destination that can stop it at once, such as by aborting
     * its Durable Object, does that here.
     */
    onStopped?: () => void;
    /**
     * Stops the delivery when it aborts, as a reply that says that the lease
     * is lost does, but without calling `onStopped`.
     */
    signal?: AbortSignal;
  }
): Promise<void> {
  const { event, lease, cancellation } = request;
  const { namespace, logger, handOverAfter } = options;
  const dispatcher = () =>
    namespace.get(namespace.idFromString(request.dispatcherId)) as DispatcherDeliveryMethods;
  const clock = options.clock ?? Date.now;
  const deadline = handOverAfter === undefined ? undefined : clock() + handOverAfter;
  const controller = new AbortController();
  const stopUnlessCurrent = (status: LeaseStatus) => {
    if (status === "current" || controller.signal.aborted) return;
    logger.warn(
      { executionId: lease.executionId, token: lease.token },
      status === "cancelled"
        ? "The execution was cancelled; this delivery stops without an outcome"
        : "Lease was lost; this delivery stops without an outcome"
    );
    controller.abort(new LeaseLostError(lease.executionId));
    options.onStopped?.();
  };
  options.signal?.addEventListener(
    "abort",
    () => controller.abort(new LeaseLostError(lease.executionId)),
    { once: true }
  );
  const call: RuntimeCall = async (client, method, args) => {
    const reply = await dispatcher().durableDeliveryCall(lease, client, method, args);
    stopUnlessCurrent(reply.lease);
    return reply;
  };
  const steps = request.steps && { executionId: event.executionId, records: request.steps };
  const runtime = new RemoteRuntime(call, { steps, clock });
  const runner = new WorkflowRunner(runtime, { router: options.router, logger });
  let renewing: Promise<void> | undefined;
  const renew = async () => {
    try {
      stopUnlessCurrent(await dispatcher().durableRenewDelivery(lease));
    } catch (err) {
      // The lease stays current until another claim takes the execution, so
      // the next renewal tries again.
      logger.error({ executionId: lease.executionId, err }, "Failed to renew lease");
    }
  };
  const timer = request.renewEvery
    ? setInterval(() => {
        if (renewing || controller.signal.aborted) return;
        renewing = renew().finally(() => {
          renewing = undefined;
        });
      }, request.renewEvery)
    : undefined;
  let reply: DeliveryReply;
  try {
    const outcome = await runner.run(
      { ...event, ...decodeExecutionEvent(event) },
      {
        lease,
        signal: controller.signal,
        ...(cancellation ? { cancellation } : {}),
        ...(deadline !== undefined ? { deadline } : {}),
      }
    );
    reply = { status: "outcome", outcome: encodeWorkflowRunOutcome(outcome) };
  } catch (error) {
    reply = { status: "error", ...encodeError(error) };
  } finally {
    clearInterval(timer);
  }
  // A renewal that replied after the report would find the lease ended by
  // the report, and would stop the delivery as if its lease were lost.
  await renewing;
  // The dispatcher has freed the slot of a lease that is not current, and
  // would refuse the report.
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
