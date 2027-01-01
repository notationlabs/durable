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
 * What a dispatcher puts in each connection. If the dispatcher's Worker is
 * deployed during a delivery, the new version of `DispatcherConnection` reads
 * the props that the old version wrote. So a change to the shape of these
 * props stops the deliveries that are in flight.
 */
type ConnectionProps = {
  /** The ID of the dispatcher's Durable Object. */
  id: string;
  /** The lease of the delivery that the connection was made for. */
  lease: ExecutionLease;
};

/**
 * The connection from a delivery to its dispatcher. The main module of the
 * dispatcher's Worker must export this class under its own name if a workflow
 * uses `toDurableObject` or `toService`. The Worker also needs a
 * compatibility date of 2025-11-17 or later:
 *
 * ```ts
 * export { DispatcherConnection } from "@notation/durable/cloudflare";
 * ```
 *
 * The dispatcher sends a new connection with each delivery. The connection
 * calls only the dispatcher that sent it, and only for the lease of that
 * delivery. The code of the delivery cannot read or change the dispatcher's
 * ID or the lease in the connection. A connection keeps working after the
 * dispatcher is reset.
 */
export class DispatcherConnection extends WorkerEntrypoint implements DeliveryConnection {
  // Returns the dispatcher and the lease to call it with. Call this for each
  // call to the dispatcher, because a stub stays broken after its object is
  // reset. The lease comes from the props, so that a delivery cannot use the
  // lease of another delivery. Only the protocol version comes from `sent`, so
  // that the dispatcher can refuse a delivery with a different version.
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

/**
 * Returns a new stub of the dispatcher with this `id`. `exports` is the
 * `ctx.exports` of the dispatcher's Worker. The name of the dispatcher's class
 * is not known here, so this tries the namespace of each exported class.
 */
function getDispatcher(exports: object = {}, id: string): DispatcherDeliveryMethods {
  for (const value of Object.values(exports)) {
    // Skip the exports that are not Durable Object namespaces. A service stub
    // appears to have a method of every name, so `in` on the stub is always
    // true. Its prototype has only the real methods.
    if (!("idFromString" in Object.getPrototypeOf(value))) continue;
    const namespace = value as DurableObjectNamespaceLike;
    let objectId: unknown;
    try {
      objectId = namespace.idFromString(id);
    } catch {
      // `idFromString` throws if the ID belongs to another class.
      continue;
    }
    return namespace.get(objectId) as DispatcherDeliveryMethods;
  }
  throw new Error("The dispatcher's class is not exported from the main module of its Worker");
}

/**
 * Returns a function that makes the connection for the delivery under
 * `lease`. `ctx` is the state of the dispatcher's Durable Object. Throws a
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
