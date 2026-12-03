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
 * `DispatcherDeliveryMethods`. Change it by hand when the shape or the
 * meaning of these calls changes, and not for other releases, as a change
 * stops the deliveries in flight during a deploy.
 *
 * A dispatcher and a delivery work together only when their versions are
 * equal. When they differ, the side that receives the call throws a
 * `DeliveryProtocolError`, runs nothing, and makes sure that the lease is
 * released, so the execution is delivered again later.
 *
 * So that two versions can still release a lease, every version keeps these
 * shapes and rules:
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

  // An error that crosses a call between Workers keeps only its message.
  static is(error: unknown): boolean {
    return error instanceof Error && error.message.startsWith("Delivery protocol mismatch:");
  }
}

/** A lease that a delivery sends to the dispatcher, with its protocol version. */
export type DeliveryLease = ExecutionLease & { protocol: number };

/**
 * Throws a `DeliveryProtocolError` and logs it when the start request
 * `request` comes from a dispatcher with another protocol version.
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
 * What the dispatcher sends to start a delivery that it does not wait for.
 * The delivery calls the dispatcher back through `DispatcherDeliveryMethods`.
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
 *
 * Each `lease` carries the delivery's `DELIVERY_PROTOCOL`. When it is not the
 * dispatcher's, the call rejects with a `DeliveryProtocolError`, runs
 * nothing, and releases the lease.
 */
export interface DispatcherDeliveryMethods {
  /**
   * Begins the delivery under `lease`, for a destination that sends only the
   * lease, such as a Queue. Resolves with the delivery to run, which renews
   * its lease. Resolves with null when a delivery under this lease has begun
   * already, when the lease is lost, or when the execution has finished.
   *
   * When the protocol versions differ, the call rejects and releases the
   * lease only if no delivery under it has begun. A delivery that began from
   * another copy of the Queue message keeps its lease.
   */
  durableBeginDelivery(lease: DeliveryLease): Promise<StartDeliveryRequest | null>;
  /**
   * Runs one call of the delivery under `lease` on the dispatcher's runtime,
   * such as a step write, if the lease is current.
   */
  durableDeliveryCall(
    lease: DeliveryLease,
    ...args: Parameters<RuntimeCall>
  ): Promise<DeliveryCallReply>;
  /**
   * Extends `lease` by the duration that its claim stored. Resolves with
   * `current` when it did, and otherwise with why the lease is not current.
   */
  durableRenewDelivery(lease: DeliveryLease): Promise<LeaseStatus>;
  /** Reports how the delivery under `lease` ended. */
  durableReportDelivery(lease: DeliveryLease, reply: DeliveryReply): Promise<void>;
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
    protocol: DELIVERY_PROTOCOL,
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
  loop: Pick<ClaimLoop, "begin" | "renew" | "settle" | "leaseStatus" | "refuse">
): DispatcherDeliveryMethods {
  const call = serveRuntime(runtime);
  // Returns the lease without the protocol version, or refuses the lease and
  // throws when the version is not this dispatcher's. `begin` says that the
  // call is the one that begins the delivery.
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
 * When a call rejects with a `DeliveryProtocolError`, the dispatcher uses
 * another protocol version and has released the lease. The delivery stops as
 * it does for a lost lease.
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
    await dispatcher().durableReportDelivery(sent, reply);
  } catch (err) {
    logger.error(
      { executionId: lease.executionId, err },
      "Failed to report the delivery; its lease will expire and the execution will be delivered again"
    );
  }
}
