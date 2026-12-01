import {
  decodeWorkflowRunOutcome,
  encodeExecutionEvent,
  isTerminalExecutionStatus,
  type ExecutionLease,
} from "@durable/core";
import type { DeliveryReply, DeliveryRequest } from "./delivery";
import { collectSteps } from "./remote-delivery";
import type { DeliveryReport, DispatcherContext } from "./destination";
import { decodeError, serveRuntime, type RuntimeCall } from "./remote-runtime";
import type { DurableObjectNamespaceLike } from "./storage";

/** The calls that a delivery in another isolate makes to the dispatcher that claimed it. */
export type DeliveryCalls = {
  /**
   * Resolves with the delivery to run, or with null when a delivery under
   * this lease has already begun, or the lease is lost.
   */
  begin(lease: ExecutionLease): Promise<DeliveryRequest | null>;
  /** Reads and writes the dispatcher's runtime, such as to record a step. */
  call: RuntimeCall;
  /** Extends the lease. Resolves with whether the lease is still current. */
  renew(lease: ExecutionLease): Promise<boolean>;
  /** Reports how the delivery ended, and frees its slot. */
  settle(lease: ExecutionLease, reply: DeliveryReply): Promise<void>;
};

/** The RPC methods of the dispatcher's class that serve `DeliveryCalls`. */
export interface DeliveryCallsHost {
  durableBeginDelivery: DeliveryCalls["begin"];
  durableRuntimeCall: DeliveryCalls["call"];
  durableRenewDelivery: DeliveryCalls["renew"];
  durableSettleDelivery: DeliveryCalls["settle"];
}

// The token of the last lease whose delivery has begun. A Queue delivers a
// message at least once, so `begin` sets it, and refuses a lease whose token
// it already holds.
const BEGUN_COLUMN = "begun_lease_token";

/**
 * Serves `DeliveryCalls` from the dispatcher. `begin` keeps the guard against
 * a second start on the execution's row, so it holds when the dispatcher is
 * evicted between two deliveries of the same message.
 */
export function serveDeliveryCalls(dispatcher: DispatcherContext): DeliveryCalls {
  const { runtime, leaseDuration } = dispatcher;
  const { sql } = dispatcher.ctx.storage;
  const columns = sql.exec("PRAGMA table_info(executions)").toArray();
  if (!columns.some((column) => column.name === BEGUN_COLUMN)) {
    sql.exec(`ALTER TABLE executions ADD COLUMN ${BEGUN_COLUMN} INTEGER`).toArray();
  }

  return {
    async begin(lease) {
      const { executionId } = lease;
      const first =
        sql
          .exec(
            `UPDATE executions SET ${BEGUN_COLUMN} = ?
             WHERE execution_id = ? AND lease_token = ?
               AND (${BEGUN_COLUMN} IS NULL OR ${BEGUN_COLUMN} < ?)
             RETURNING execution_id`,
            lease.token,
            executionId,
            lease.token,
            lease.token
          )
          .toArray().length > 0;
      if (!first) return null;
      // The message may have waited in the queue for part of the lease.
      const renewed = await dispatcher.renew(lease);
      if (renewed.status === "lost") return null;
      const record = await runtime.executions.get(executionId);
      // A finished execution's lease has ended, and its slot frees when the
      // lease would have expired.
      if (!record || isTerminalExecutionStatus(record.status)) return null;
      const event = {
        workflowId: record.workflowId,
        executionId,
        params: record.params,
        context: record.context,
      };
      return {
        event: { ...event, ...encodeExecutionEvent(event) },
        lease: renewed.lease,
        ...(record.cancellation ? { cancellation: record.cancellation } : {}),
        heartbeat: leaseDuration / 3,
        steps: collectSteps(runtime.heap.readSteps(executionId)),
      };
    },

    call: serveRuntime(runtime),

    async renew(lease) {
      const renewed = await dispatcher.renew(lease);
      return renewed.status !== "lost";
    },

    async settle(lease, reply) {
      let report: DeliveryReport;
      try {
        report =
          reply.status === "error"
            ? { status: "error", error: decodeError(reply) }
            : { status: "outcome", outcome: decodeWorkflowRunOutcome(reply.outcome) };
      } catch (error) {
        report = { status: "error", error };
      }
      await dispatcher.settle(lease, report);
    },
  };
}

/**
 * Returns `DeliveryCalls` that reach the dispatcher with the ID `id` in
 * `namespace`, from the isolate that runs the delivery.
 */
export function callDispatcher(namespace: DurableObjectNamespaceLike, id: string): DeliveryCalls {
  const connect = () => namespace.get(namespace.idFromString(id)) as DeliveryCallsHost;
  let host = connect();
  // A stub stays broken after its object aborts, so a failed call replaces it.
  const call = async <Result>(fn: (host: DeliveryCallsHost) => Promise<Result>) => {
    try {
      return await fn(host);
    } catch (err) {
      host = connect();
      throw err;
    }
  };
  return {
    begin: (lease) => call((host) => host.durableBeginDelivery(lease)),
    call: (client, method, args) => call((host) => host.durableRuntimeCall(client, method, args)),
    renew: (lease) => call((host) => host.durableRenewDelivery(lease)),
    settle: (lease, reply) => call((host) => host.durableSettleDelivery(lease, reply)),
  };
}
