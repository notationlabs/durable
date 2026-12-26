import type { ClientName, RuntimeReply } from "./remote-runtime";

/**
 * The version of the messages between a process and a runtime object. The
 * process sends it in the `protocol` query parameter of the WebSocket URL.
 * The object refuses a process whose version differs from its own. Change it
 * only when the shape or the meaning of the messages changes.
 */
export const RUNTIME_PROTOCOL = 1;

/** The name of the query parameter that carries `RUNTIME_PROTOCOL`. */
export const RUNTIME_PROTOCOL_PARAM = "protocol";

/** The close code of a socket that the object refused. */
export const REFUSED_CLOSE_CODE = 4000;

/**
 * The text that the process sends to check that the socket is alive. The
 * object answers it with `PONG` without waking from hibernation.
 */
export const PING = "ping";
export const PONG = "pong";

export type CallMessage = {
  type: "call";
  /** Unique across every process. A repeated call has the same ID. */
  id: string;
  client: ClientName;
  method: string;
  /** The durable value encoding of the arguments. */
  args: string;
  /** IDs of earlier replies that the process received. */
  confirm?: string[];
};

/** Tells the object that the process received these replies. */
export type ConfirmMessage = { type: "confirm"; ids: string[] };

export type ProcessMessage = CallMessage | ConfirmMessage;

export type ObjectMessage =
  /** The first message on an accepted socket. `now` is the object's clock. */
  | { type: "hello"; protocol: number; now: number; capabilities: string[] }
  /** The only message on a refused socket. The object then closes it. */
  | { type: "refused"; protocol: number; message: string }
  | { type: "reply"; id: string; reply: RuntimeReply }
  /** These executions became due. */
  | { type: "wake"; executionIds: string[] };

// The calls that only read. Their replies are not stored, and a repeated
// call runs again. Every other call writes.
const READS: ReadonlySet<string> = new Set([
  "executions.get",
  "executions.list",
  "executions.listPendingPrunes",
  "effects.getEffect",
  "heap.readStep",
  "heap.readHistory",
  "heap.readSteps",
  "joins.getWaiters",
  "stores.readStore",
  "stores.getAppliedStoreStep",
  "stores.listStores",
]);

export function isRead(client: string, method: string) {
  return READS.has(`${client}.${method}`);
}
