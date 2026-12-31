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
  // Gets a new stub for each call, because a stub stays broken after its object is reset.
  #dispatcher(): DispatcherDeliveryMethods {
    const { id } = this.#props();
    for (const namespace of namespacesOf(this.ctx.exports)) {
      try {
        return namespace.get(namespace.idFromString(id)) as DispatcherDeliveryMethods;
      } catch {
        // `idFromString` throws for the ID of another class.
      }
    }
    throw new Error("The dispatcher's class is not exported from the main module of its Worker");
  }

  #props(): ConnectionProps {
    const props = this.ctx.props as Partial<ConnectionProps> | undefined;
    if (!props?.id || !props.lease) {
      throw new Error("Only a dispatcher can make a DispatcherConnection");
    }
    return props as ConnectionProps;
  }

  // Keeps only the protocol version of the lease that the delivery sent.
  #lease(sent: DeliveryLease): DeliveryLease {
    return { ...this.#props().lease, protocol: sent?.protocol };
  }

  durableDeliveryCall(lease: DeliveryLease, ...args: Parameters<RuntimeCall>) {
    return this.#dispatcher().durableDeliveryCall(this.#lease(lease), ...args);
  }

  durableRenewDelivery(lease: DeliveryLease) {
    return this.#dispatcher().durableRenewDelivery(this.#lease(lease));
  }

  durableReportDelivery(lease: DeliveryLease, reply: DeliveryReply) {
    return this.#dispatcher().durableReportDelivery(this.#lease(lease), reply);
  }
}

/** Returns the Durable Object namespaces in `ctx.exports`. */
function namespacesOf(exports: object = {}): DurableObjectNamespaceLike[] {
  // A service stub answers to every method name, so look at the prototype,
  // which has only the real methods.
  return Object.values(exports).filter((value) => "idFromString" in Object.getPrototypeOf(value));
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
  if (!connect) {
    throw new TypeError(
      "The dispatcher's Worker does not export DispatcherConnection. Add " +
        '`export { DispatcherConnection } from "@notation/durable/cloudflare"` to its main ' +
        "module, and use a compatibility date of 2025-11-17 or later."
    );
  }
  const id = ctx.id.toString();
  return (lease) => connect({ props: { id, lease } });
}
