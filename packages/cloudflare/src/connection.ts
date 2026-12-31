import { WorkerEntrypoint } from "cloudflare:workers";
import type { ExecutionLease } from "@durable/core";
import type {
  DeliveryConnection,
  DeliveryLease,
  DeliveryReply,
  DispatcherDeliveryMethods,
} from "./remote-delivery";
import type { RuntimeCall } from "./remote-runtime";
import type { DurableObjectNamespaceLike, DurableObjectStateLike } from "./storage";

/**
 * A connection keeps its props when the dispatcher's Worker is deployed
 * again, and the new version of `DispatcherConnection` reads them. So a
 * change to these props stops the deliveries that are in flight.
 */
type ConnectionProps = {
  /** The ID of the dispatcher's Durable Object. */
  id: string;
  /** The lease of the delivery that the connection was made for. */
  lease: ExecutionLease;
};

/**
 * The connection from a delivery to its dispatcher. The main module of the
 * dispatcher's Worker must export this class under its own name, if a
 * workflow uses `toDurableObject` or `toService`:
 *
 * ```ts
 * export { DispatcherConnection } from "@notation/durable/cloudflare";
 * ```
 *
 * The dispatcher sends a new connection with each delivery. The connection
 * calls only the dispatcher that sent it, and only for the lease of that
 * delivery. The code of the delivery cannot read or change this, because
 * Cloudflare keeps the connection's `props` out of its reach. A connection
 * keeps working after the dispatcher is reset.
 */
export class DispatcherConnection extends WorkerEntrypoint implements DeliveryConnection {
  // Makes a new stub for each call, because a stub stays broken after its
  // object is reset. Of the lease that the delivery sent, it keeps only the
  // protocol version.
  #target(sent: DeliveryLease): { dispatcher: DispatcherDeliveryMethods; lease: DeliveryLease } {
    const { id, lease } = (this.ctx.props ?? {}) as Partial<ConnectionProps>;
    if (!id || !lease) throw new Error("Only a dispatcher can make a DispatcherConnection");
    return {
      dispatcher: getDispatcher(this.ctx.exports, id),
      lease: { ...lease, protocol: sent?.protocol },
    };
  }

  durableDeliveryCall(sent: DeliveryLease, ...args: Parameters<RuntimeCall>) {
    const { dispatcher, lease } = this.#target(sent);
    return dispatcher.durableDeliveryCall(lease, ...args);
  }

  durableRenewDelivery(sent: DeliveryLease) {
    const { dispatcher, lease } = this.#target(sent);
    return dispatcher.durableRenewDelivery(lease);
  }

  durableReportDelivery(sent: DeliveryLease, reply: DeliveryReply) {
    const { dispatcher, lease } = this.#target(sent);
    return dispatcher.durableReportDelivery(lease, reply);
  }
}

/** Finds the namespace of the dispatcher's class in `ctx.exports`, and returns a stub of the object. */
function getDispatcher(exports: object = {}, id: string): DispatcherDeliveryMethods {
  for (const value of Object.values(exports)) {
    // A service stub answers to every method name, so look at the prototype,
    // which has only the real methods.
    if (!("idFromString" in Object.getPrototypeOf(value))) continue;
    const namespace = value as DurableObjectNamespaceLike;
    let objectId: unknown;
    try {
      objectId = namespace.idFromString(id);
    } catch {
      // The ID belongs to another class.
      continue;
    }
    return namespace.get(objectId) as DispatcherDeliveryMethods;
  }
  throw new Error("The dispatcher's class is not exported from the main module of its Worker");
}

/**
 * Returns a function that makes the connection of each delivery. Throws a
 * `TypeError` if the dispatcher's Worker does not export
 * `DispatcherConnection`.
 */
export function createConnections(
  ctx: DurableObjectStateLike
): (lease: ExecutionLease) => DeliveryConnection {
  const { DispatcherConnection: connect } = (ctx.exports ?? {}) as {
    DispatcherConnection?: (options: { props: ConnectionProps }) => DeliveryConnection;
  };
  if (typeof connect !== "function") {
    throw new TypeError(
      "The dispatcher's Worker does not export DispatcherConnection. Add " +
        '`export { DispatcherConnection } from "@notation/durable/cloudflare"` to its main ' +
        "module, and use a compatibility date of 2025-11-17 or later."
    );
  }
  const id = ctx.id.toString();
  return (lease) => connect({ props: { id, lease } });
}
