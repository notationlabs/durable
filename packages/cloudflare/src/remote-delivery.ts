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
 * The version of the calls between the dispatcher and a delivery that runs
 * outside it: the start request, the Queue message and the calls in
 * `DispatcherDeliveryMethods`. Change it by hand only when the shape or the
 * meaning of these calls changes. Do not change it for other releases: a
 * change stops the deliveries that are in flight during a deploy.
 *
 * A dispatcher and a delivery work together only when their versions are
 * equal. When the versions differ, the side that receives the call throws a
 * `DeliveryProtocolError` and runs nothing. It also makes sure that the
 * lease is released, so that the execution is delivered again later.
 *
 * Every version must keep the following shapes and rules. They let a
 * dispatcher and a delivery with different versions still release a lease:
 *
 * - The first argument of each call from a delivery is the lease with
 *   `protocol` on it.
 * - A Queue message has `dispatcherId` and `lease`. The Queue's consumer
 *   reads nothing else from it, and calls `durableBeginDelivery` with its own
 *   version.
 * - The dispatcher releases the lease of every call that it refuses, except
 *   a refused `durableBeginDelivery` when a delivery under the lease has
 *   begun already.
 * - The message of a `DeliveryProtocolError` starts with
 *   "Delivery protocol mismatch:".
 */
export const DELIVERY_PROTOCOL = 1;

/**
 * Thrown when the dispatcher and a delivery use different versions of the
 * delivery protocol, `DELIVERY_PROTOCOL`. Nothing ran for the call. The
 * lease is released, and the execution is delivered again later.
 */
export class DeliveryProtocolError extends Error {
  constructor(versions: { dispatcher: unknown; delivery: unknown }) {
    const version = (value: unknown) =>
      typeof value === "number" ? `version ${value}` : "no version";
    super(
      `Delivery protocol mismatch: the dispatcher uses ${version(versions.dispatcher)}, ` +
        `and the delivery uses ${version(versions.delivery)}. Nothing ran, and the execution ` +
        "will be delivered again. Deploy the same version of @notation/durable to the " +
        "dispatcher's Worker and to the Worker that runs the deliveries."
    );
    this.name = "DeliveryProtocolError";
  }

  // An error that crosses a call between Workers keeps only its message, so
  // match the message and not the class.
  static is(error: unknown): boolean {
    return error instanceof Error && error.message.startsWith("Delivery protocol mismatch:");
  }
}

/** `protocol` is the delivery's `DELIVERY_PROTOCOL`. */
export type DeliveryLease = ExecutionLease & { protocol: number };

/**
 * Logs and throws a `DeliveryProtocolError` if `request` comes from a
 * dispatcher with a different protocol version.
 */
export function checkStartProtocol(
  request: { protocol?: unknown; lease?: Partial<ExecutionLease> },
  logger: Logger
): void {
  if (request.protocol === DELIVERY_PROTOCOL) return;
  const error = new DeliveryProtocolError({
    dispatcher: request.protocol,
    delivery: DELIVERY_PROTOCOL,
  });
  logger.error({ executionId: request.lease?.executionId, err: error }, error.message);
  throw error;
}

/**
 * The dispatcher sends this request to start a delivery outside its isolate.
 * The delivery then calls the dispatcher through `DispatcherDeliveryMethods`.
 */
export type StartDeliveryRequest = {
  /** The dispatcher's `DELIVERY_PROTOCOL`. */
  protocol: number;
  /** `params` and `context` as encoded by `encodeExecutionEvent`. */
  event: Omit<WorkflowEvent, "params" | "context"> & {
    params: string;
    context: string;
  };
  lease: ExecutionLease;
  cancellation?: ExecutionCancellation;
  /** Optional. Without it, the delivery reads every step record from the dispatcher. */
  steps?: StepRecords;
  /**
   * How often the delivery renews its lease with `durableRenewDelivery`, in
   * milliseconds.
   * @default the delivery does not renew its lease
   */
  renewEvery?: number;
  /**
   * The ID of the dispatcher's Durable Object. The delivery calls the
   * dispatcher with this ID, so one delivery Worker can serve many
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

/** A destination outside the dispatcher implements this method to start deliveries. */
export interface DeliveryStarter {
  /**
   * Starts the delivery and returns without waiting for it. The delivery
   * reports its outcome with `durableReportDelivery`.
   */
  durableStartDelivery(request: StartDeliveryRequest): Promise<void>;
}

/**
 * `lease` says whether the delivery's lease is still current. If the lease
 * is not current, the dispatcher did not run the call, and the delivery must
 * not run any more workflow code.
 */
export type DeliveryCallReply = RuntimeReply & { lease: LeaseStatus };

/**
 * The dispatcher serves these methods to deliveries that run outside its
 * isolate. The dispatcher cannot stop such a delivery, for example a
 * delivery in a stateless Worker. So each reply says whether the lease is
 * still current, and the delivery stops itself when the lease is not
 * current.
 *
 * Each `lease` carries the delivery's `DELIVERY_PROTOCOL`. If this version
 * differs from the dispatcher's version, the call runs nothing, releases the
 * lease, and rejects with a `DeliveryProtocolError`.
 */
export interface DispatcherDeliveryMethods {
  /**
   * Begins the delivery under `lease`. A destination that sends only the
   * lease, such as a Queue, uses this method. Resolves with the start request
   * of the delivery, with `renewEvery` set. Resolves with null if a delivery
   * under this lease has already begun, if the lease is lost, or if the
   * execution has finished.
   *
   * If the protocol versions differ, the call rejects. It releases the lease
   * only if no delivery under the lease has begun. So a delivery that began
   * from another copy of the Queue message keeps its lease.
   */
  durableBeginDelivery(lease: DeliveryLease): Promise<StartDeliveryRequest | null>;
  /**
   * Runs one runtime call of the delivery, such as a step write, on the
   * dispatcher's runtime. The call runs only if `lease` is current.
   */
  durableDeliveryCall(
    lease: DeliveryLease,
    ...args: Parameters<RuntimeCall>
  ): Promise<DeliveryCallReply>;
  /**
   * Extends `lease` by the lease duration that the claim stored. Resolves
   * with `current` on success. Otherwise resolves with the reason why the
   * lease is not current.
   */
  durableRenewDelivery(lease: DeliveryLease): Promise<LeaseStatus>;
  /** Reports how the delivery under `lease` ended. */
  durableReportDelivery(lease: DeliveryLease, reply: DeliveryReply): Promise<void>;
}

/**
 * The maximum total length, in characters, of the step records in a start
 * request. The delivery reads each record beyond this limit with a separate
 * call to the runtime.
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
 * Builds the request that starts `delivery` outside the dispatcher, with the
 * execution's step records. Call it while the delivery's lease is held, and
 * start the delivery without awaiting anything in between. Otherwise the
 * records may not be those of the lease holder.
 */
export function createStartRequest(
  runtime: SqliteRuntime,
  dispatcherId: string,
  { event, lease, cancellation }: Delivery
): StartDeliveryRequest {
  return {
    protocol: DELIVERY_PROTOCOL,
    dispatcherId,
    event: { ...event, ...encodeExecutionEvent(event) },
    lease,
    ...(cancellation ? { cancellation } : {}),
    steps: collectSteps(runtime.heap.readSteps(event.executionId)),
  };
}

/** Implements `DispatcherDeliveryMethods` for the dispatcher. */
export function serveDeliveries(
  runtime: SqliteRuntime,
  dispatcherId: string,
  loop: Pick<ClaimLoop, "begin" | "renew" | "settle" | "leaseStatus" | "refuse">
): DispatcherDeliveryMethods {
  const call = serveRuntime(runtime);
  // Returns the lease without the protocol version. If the version is not
  // this dispatcher's version, refuses the lease and throws. Set `begin` for
  // the call that begins the delivery.
  const accept = async (sent: DeliveryLease, begin = false): Promise<ExecutionLease> => {
    const { protocol, ...lease } = sent;
    if (protocol === DELIVERY_PROTOCOL) return lease;
    const error = new DeliveryProtocolError({ dispatcher: DELIVERY_PROTOCOL, delivery: protocol });
    if (typeof lease.executionId === "string" && typeof lease.token === "number") {
      await loop.refuse(lease, error, { begin });
    }
    throw error;
  };
  return {
    async durableBeginDelivery(sent) {
      const lease = await accept(sent, true);
      const begun = await loop.begin(lease);
      if (!begun) return null;
      return {
        ...createStartRequest(runtime, dispatcherId, begun.delivery),
        renewEvery: begun.leaseDuration / 3,
      };
    },
    async durableDeliveryCall(sent, client, method, args) {
      const lease = await accept(sent);
      const status = loop.leaseStatus(lease);
      if (status !== "current") {
        const error = new InfrastructureError(new LeaseLostError(lease.executionId));
        return { ok: false, ...encodeError(error), lease: status };
      }
      return { ...(await call(client, method, args)), lease: status };
    },
    durableRenewDelivery: async (sent) => loop.renew(await accept(sent)),
    async durableReportDelivery(sent, reply) {
      const lease = await accept(sent);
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
 * The dispatcher cannot stop this delivery, so the delivery stops itself:
 *
 * - If `handOverAfter` is set, the delivery ends at the first step boundary
 *   after that time, as suspended until now. The dispatcher then claims the
 *   execution again at once. The new delivery replays the recorded steps
 *   and continues.
 * - If the reply to a call or a renewal says that the lease is lost or that
 *   the execution was cancelled, the delivery's signal aborts. The workflow
 *   code stops at its next step, and the delivery reports nothing.
 * - If a call rejects with a `DeliveryProtocolError`, the dispatcher uses a
 *   different protocol version and has released the lease. The delivery
 *   stops in the same way as for a lost lease.
 *
 * If `request.renewEvery` is set, the delivery renews its lease at that
 * interval.
 *
 * `namespace` is the namespace of the dispatcher's class. The delivery gets
 * a new stub of the dispatcher for each call, because a stub stays broken
 * after its object is reset.
 *
 * The returned promise resolves after the report and never rejects. If the
 * report fails, the lease expires, and the dispatcher delivers the execution
 * again.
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
    /** Used, for example, to find the end of a delay. @default Date.now */
    clock?: () => number;
    /**
     * Called once, after the delivery's signal aborts because a reply said
     * that the lease is lost or that the execution was cancelled. Workflow
     * code that does not watch the signal keeps running until its next step.
     * A destination that can stop the code at once, for example by aborting
     * its Durable Object, does so in this callback.
     */
    onStopped?: () => void;
    /**
     * When this signal aborts, the delivery stops in the same way as for a
     * lost lease, but `onStopped` is not called.
     */
    signal?: AbortSignal;
  }
): Promise<void> {
  const { event, lease, cancellation } = request;
  const sent: DeliveryLease = { ...lease, protocol: DELIVERY_PROTOCOL };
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
  const stopOnProtocolError = (err: unknown) => {
    if (!DeliveryProtocolError.is(err) || controller.signal.aborted) return false;
    logger.error({ executionId: lease.executionId, err }, (err as Error).message);
    controller.abort(new LeaseLostError(lease.executionId));
    options.onStopped?.();
    return true;
  };
  options.signal?.addEventListener(
    "abort",
    () => controller.abort(new LeaseLostError(lease.executionId)),
    { once: true }
  );
  const call: RuntimeCall = async (client, method, args) => {
    let reply: DeliveryCallReply;
    try {
      reply = await dispatcher().durableDeliveryCall(sent, client, method, args);
    } catch (err) {
      stopOnProtocolError(err);
      throw err;
    }
    stopUnlessCurrent(reply.lease);
    return reply;
  };
  const steps = request.steps && { executionId: event.executionId, records: request.steps };
  const runtime = new RemoteRuntime(call, { steps, clock });
  const runner = new WorkflowRunner(runtime, { router: options.router, logger });
  let renewing: Promise<void> | undefined;
  const renew = async () => {
    try {
      stopUnlessCurrent(await dispatcher().durableRenewDelivery(sent));
    } catch (err) {
      if (stopOnProtocolError(err)) return;
      // An expired lease stays current until another claim takes the
      // execution, so let the next renewal try again.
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
  // Wait for a pending renewal before the report. If the renewal replied
  // after the report, the reply would say that the lease has ended. The
  // delivery would then stop as if its lease were lost.
  await renewing;
  // If the lease is not current, the dispatcher has already freed its slot
  // and would refuse the report.
  if (controller.signal.aborted) return;
  try {
    await dispatcher().durableReportDelivery(sent, reply);
  } catch (err) {
    logger.error(
      { executionId: lease.executionId, err },
      "Failed to report the delivery; its lease will expire and the execution will be delivered again"
    );
  }
}
