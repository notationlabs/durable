import { DurableObject } from "cloudflare:workers";
import { InfrastructureError, durableValueCodec } from "@durable/core";
import { SqliteRuntime } from "@durable/sqlite-runtime";
import { createSqliteDb } from "./do-sqlite-driver";
import {
  SERVED_METHODS,
  encodeError,
  serveRuntime,
  type RuntimeCall,
  type RuntimeReply,
} from "./remote-runtime";
import {
  PING,
  PONG,
  REFUSED_CLOSE_CODE,
  RUNTIME_PROTOCOL,
  RUNTIME_PROTOCOL_PARAM,
  isRead,
  type CallMessage,
  type ObjectMessage,
  type ProcessMessage,
} from "./runtime-protocol";
import {
  requireBinding,
  type DurableObjectNamespaceLike,
  type DurableObjectStateLike,
  type DurableObjectStorageLike,
} from "./storage";

/**
 * The storage of a runtime object. `transaction` is the asynchronous
 * transaction of Durable Object storage: it rolls back every write made in
 * `closure`, SQL included, when `closure` rejects.
 */
export type RuntimeObjectStorage = DurableObjectStorageLike & {
  transaction<R>(closure: () => Promise<R>): Promise<R>;
};

// How long the object keeps a reply that the process has not confirmed, in
// milliseconds. A process that sends the call again after this time runs the
// call again.
//
// A process sends a call again only after it reconnects, and by default it
// stops reconnecting after 90 seconds (`reconnectTimeout`). A process that
// ends never confirms its last replies, so a long retention only keeps rows
// that nobody reads. One hour is far longer than any resend.
const REPLY_RETENTION = 60 * 60_000;

// The most bytes that the object writes in one reply row. A row on
// Cloudflare holds at most 2 MB. Local workerd does not enforce that limit,
// so the object checks the size itself, with some room for the other
// columns.
const MAX_REPLY_ROW_BYTES = 2_000_000;

// For each method whose reply can hold a large value, returns the reply that
// the call's own arguments describe. When the reply equals it, the object
// stores the reply without its value, and builds the value again from the
// arguments of a repeated call. A reply that differs is stored in full: a
// `writeStep` that finds a different record, or an `insertStore` that finds
// a store that another process created.
const REBUILT_REPLIES: Record<string, (args: any[]) => unknown> = {
  "heap.writeStep": ([params]) => ({
    stepResponseJson: params.stepResponseJson,
    meta: { attempt: params.stepAttempt, done: params.done },
  }),
  "stores.insertStore": ([params]) => params.snapshot,
};

// The most execution IDs that the object reads for one wake.
const WAKE_LIMIT = 100;

/** Hooks for tests. Each hook runs inside the transaction of a call that writes. */
export type RuntimeHostHooks = {
  /** Runs after the call and before the reply row is written. */
  beforeReplyWrite?(call: CallMessage): void;
  /** Runs after the reply row is written, before the transaction commits. */
  afterReplyWrite?(call: CallMessage): void;
};

/**
 * Answers the messages of the processes that are connected to one runtime
 * object. It does not depend on the WebSocket API, so tests can run it
 * without workerd.
 *
 * It runs one call at a time. A call that writes runs in a transaction
 * together with the write of its reply row, so the call and its reply commit
 * together or not at all. The reply row stays until the process confirms the
 * reply, and a repeated call gets the stored reply. A call that only reads
 * runs again when it is repeated.
 *
 * After each call that writes, the host reads which executions can be
 * claimed. It sends a wake to every process for each execution that was not
 * claimable after the previous call. The set of announced executions is kept
 * in memory only, so an object that wakes from hibernation can send a wake
 * again for an execution that is still due.
 */
export class RuntimeHost {
  readonly runtime: SqliteRuntime;
  hooks: RuntimeHostHooks = {};
  /** The clock of every lease and due time. Tests replace it. */
  clock: () => number = () => Date.now();
  #serve: RuntimeCall;
  #queue: Promise<unknown> = Promise.resolve();
  #announced = new Set<string>();

  constructor(
    private readonly storage: RuntimeObjectStorage,
    private readonly broadcast: (message: string) => void
  ) {
    this.runtime = new SqliteRuntime(createSqliteDb(storage), { clock: () => this.clock() });
    this.#serve = serveRuntime(this.runtime, SERVED_METHODS);
    // `value` is the reply's `value`, or its `error` when `ok` is 0. It is
    // stored as it is, not inside a JSON text of the reply, which would
    // escape every quote in it a second time. When `rebuilt` is 1, `value`
    // is empty, and the reply is built from the call's arguments (see
    // `REBUILT_REPLIES`).
    storage.sql.exec(`CREATE TABLE IF NOT EXISTS runtime_replies (
      call_id TEXT PRIMARY KEY,
      ok INTEGER NOT NULL,
      value TEXT NOT NULL,
      infrastructure INTEGER NOT NULL,
      rebuilt INTEGER NOT NULL DEFAULT 0,
      stored_at INTEGER NOT NULL
    )`);
    storage.sql.exec(
      "CREATE INDEX IF NOT EXISTS runtime_replies_stored_at ON runtime_replies (stored_at)"
    );
  }

  /**
   * Returns the first message for a new socket, and whether the socket is
   * accepted. `protocol` is the value of the `protocol` query parameter.
   */
  open(protocol: string | null): { message: string; accepted: boolean } {
    if (protocol !== String(RUNTIME_PROTOCOL)) {
      const message =
        `The runtime object uses protocol ${RUNTIME_PROTOCOL}, and the process ` +
        `uses protocol ${protocol ?? "(none)"}. Use the same version of @notation/durable in both.`;
      return { message: send({ type: "refused", protocol: RUNTIME_PROTOCOL, message }), accepted: false };
    }
    this.storage.sql.exec(
      "DELETE FROM runtime_replies WHERE stored_at < ?",
      Date.now() - REPLY_RETENTION
    );
    const now = this.clock();
    const message = send({
      type: "hello",
      protocol: RUNTIME_PROTOCOL,
      now,
      capabilities: ["delivery-leases"],
    });
    return { message, accepted: true };
  }

  /** Handles one message from a process, and returns the message to send back, if any. */
  receive(text: string): Promise<string | undefined> {
    const result = this.#queue.then(() => this.#handle(text));
    this.#queue = result.catch(() => {});
    return result;
  }

  // Every call gets a reply, also when its handling throws. Without a reply
  // the process waits for ever, because the heartbeat keeps the socket open.
  async #handle(text: string): Promise<string | undefined> {
    let message: Partial<ProcessMessage>;
    try {
      message = JSON.parse(text);
    } catch {
      return undefined;
    }
    if (typeof message !== "object" || message === null) return undefined;
    if (message.type === "confirm") {
      this.#confirm(message.ids);
      return undefined;
    }
    if (message.type !== "call" || typeof message.id !== "string") return undefined;
    if (message.confirm) this.#confirm(message.confirm);
    let reply: RuntimeReply;
    try {
      reply = await this.#call(message as CallMessage);
    } catch (err) {
      reply = { ok: false, ...encodeError(new InfrastructureError(err)) };
    }
    return send({ type: "reply", id: message.id, reply });
  }

  // A row that is not deleted here is deleted after `REPLY_RETENTION`, so a
  // failed delete does not fail the call that carries the confirmation.
  #confirm(ids: unknown) {
    if (!Array.isArray(ids)) return;
    try {
      for (const id of ids) {
        if (typeof id === "string") {
          this.storage.sql.exec("DELETE FROM runtime_replies WHERE call_id = ?", id);
        }
      }
    } catch {
      // See above.
    }
  }

  async #call(call: CallMessage): Promise<RuntimeReply> {
    if (isRead(call.client, call.method)) {
      return this.#serve(call.client, call.method, call.args);
    }
    const [stored] = this.storage.sql
      .exec("SELECT ok, value, infrastructure, rebuilt FROM runtime_replies WHERE call_id = ?", call.id)
      .toArray();
    if (stored) return storedReply(stored, call);
    let reply: RuntimeReply;
    try {
      // `transaction` rolls back the call's writes if the reply row cannot be
      // written. Without it, Cloudflare would commit the call's writes
      // without the reply, because a failed statement does not undo the
      // earlier statements of the same turn. The call must not wait for I/O
      // inside the transaction.
      reply = await this.storage.transaction(async () => {
        const reply = await this.#serve(call.client, call.method, call.args);
        this.hooks.beforeReplyWrite?.(call);
        const rebuilt = reply.ok && reply.value === rebuiltValue(call);
        const value = rebuilt ? "" : reply.ok ? reply.value : reply.error;
        const bytes = oversizedRow(call.id, value);
        if (bytes !== undefined) throw new ReplyTooLarge(call, bytes);
        this.storage.sql.exec(
          "INSERT INTO runtime_replies (call_id, ok, value, infrastructure, rebuilt, stored_at) VALUES (?, ?, ?, ?, ?, ?)",
          call.id,
          reply.ok ? 1 : 0,
          value,
          !reply.ok && reply.infrastructure ? 1 : 0,
          rebuilt ? 1 : 0,
          Date.now()
        );
        this.hooks.afterReplyWrite?.(call);
        return reply;
      });
    } catch (err) {
      // Nothing of the call was committed, so this reply is not stored. A
      // repeated call runs again. A reply that is too large would be too
      // large again, so it is an ordinary error, which the dispatcher does
      // not retry.
      if (err instanceof ReplyTooLarge) return { ok: false, ...encodeError(new Error(err.message)) };
      return { ok: false, ...encodeError(new InfrastructureError(err)) };
    }
    // The call has committed, so a failed wake must not change its reply. A
    // process that misses the wake claims at its next poll.
    try {
      this.#wake();
    } catch {
      // See above.
    }
    return reply;
  }

  #wake() {
    const ids = this.runtime.executions.claimableIds(WAKE_LIMIT);
    const woken = ids.filter((id) => !this.#announced.has(id));
    this.#announced = new Set(ids);
    if (woken.length > 0) this.broadcast(send({ type: "wake", executionIds: woken }));
  }
}

class ReplyTooLarge extends Error {
  constructor(call: CallMessage, bytes: number) {
    super(
      `The reply of ${call.client}.${call.method} is too large to store in the runtime ` +
        `object: it needs ${bytes} bytes, and a reply can have at most ${MAX_REPLY_ROW_BYTES} ` +
        "bytes. The call was undone."
    );
  }
}

// Returns the bytes of a reply row that is over the limit, or `undefined`
// when the row fits. A UTF-16 code unit takes at most 3 bytes in UTF-8, so
// the texts are encoded only when they might not fit.
function oversizedRow(...texts: string[]): number | undefined {
  if (texts.reduce((sum, text) => sum + text.length * 3, 0) <= MAX_REPLY_ROW_BYTES) {
    return undefined;
  }
  const encoder = new TextEncoder();
  const bytes = texts.reduce((sum, text) => sum + encoder.encode(text).length, 0);
  return bytes > MAX_REPLY_ROW_BYTES ? bytes : undefined;
}

// The encoded reply that the call's arguments describe, or `undefined` when
// the method has none or the arguments cannot be read.
function rebuiltValue(call: CallMessage): string | undefined {
  const build = REBUILT_REPLIES[`${call.client}.${call.method}`];
  if (!build) return undefined;
  try {
    const args = durableValueCodec.decode(call.args);
    if (args.status !== "decoded" || !Array.isArray(args.value)) return undefined;
    const encoding = durableValueCodec.encode(build(args.value));
    return encoding.status === "encoded" ? encoding.canonical : undefined;
  } catch {
    return undefined;
  }
}

function storedReply(row: Record<string, unknown>, call: CallMessage): RuntimeReply {
  if (row.rebuilt) {
    const value = rebuiltValue(call);
    if (value === undefined) {
      throw new Error(`The stored reply of ${call.id} cannot be built from the call's arguments`);
    }
    return { ok: true, value };
  }
  const value = row.value as string;
  return row.ok
    ? { ok: true, value }
    : { ok: false, error: value, infrastructure: Boolean(row.infrastructure) };
}

function send(message: ObjectMessage) {
  return JSON.stringify(message);
}

/** A WebSocket as the Hibernation API hands it to the object. */
interface HibernatingSocket {
  send(message: string): void;
  close(code?: number, reason?: string): void;
}

interface HibernationState extends DurableObjectStateLike {
  storage: RuntimeObjectStorage;
  acceptWebSocket(socket: HibernatingSocket): void;
  getWebSockets(): HibernatingSocket[];
  setWebSocketAutoResponse(pair: unknown): void;
}

declare const WebSocketPair: new () => { 0: HibernatingSocket; 1: HibernatingSocket };
declare const WebSocketRequestResponsePair: new (request: string, response: string) => unknown;

function isUpgrade(request: Request) {
  return request.headers.get("Upgrade")?.toLowerCase() === "websocket";
}

export type RuntimeObjectClass = new (ctx: any, env: any) => DurableObject & {
  fetch(request: Request): Promise<Response>;
  webSocketMessage(socket: unknown, message: string | ArrayBuffer): Promise<void>;
  webSocketClose(socket: unknown, code: number, reason: string): Promise<void>;
  webSocketError(socket: unknown, error: unknown): Promise<void>;
};

/**
 * Returns the Durable Object class of a runtime object. The object keeps the
 * records of a `SqliteRuntime` in its own SQLite storage, and answers the
 * runtime calls of the processes that `connectRemoteRuntime` connects. It
 * does not run workflow code, set an alarm or claim executions. Export it
 * under the `class_name` that the Worker's binding names, in a
 * `new_sqlite_classes` migration:
 *
 * ```ts
 * export class State extends RuntimeObject() {}
 * ```
 *
 * The object accepts each WebSocket with the Hibernation API, so Cloudflare
 * does not bill the object while its sockets are idle. Leases are timed
 * with the object's clock. A closed socket does not release the leases of
 * its process: a lease ends when it expires, as it does with any runtime.
 *
 * The object stores the reply of each call that writes in a row, until the
 * process confirms it. A row on Cloudflare holds at most 2 MB. Some replies
 * can hold a large value:
 *
 * - The reply of `heap.writeStep` holds the step's result. When the reply is
 *   the record that the call wrote, the object does not store the result,
 *   and takes it from the arguments of a repeated call.
 * - The reply of `stores.insertStore` holds the store's state. When the
 *   reply is the snapshot that the call inserted, the object does not store
 *   the state, and takes it from the arguments of a repeated call.
 * - Other replies are stored in full, as the durable value encoding of the
 *   result. Examples are a `commitStoreMutation` that conflicts or was
 *   already applied, an `insertStore` that finds a store that another
 *   process created, and a `writeStep` that finds a different record.
 *
 * When the row of a reply would be over 2 MB, the object undoes the call,
 * and the call rejects with an ordinary error, which says that the reply is
 * too large to store. It is not an `InfrastructureError`, because the same
 * call would fail again.
 *
 * It is a function without options, as `DispatcherObject(options)` is a
 * function, so that options can be added later.
 */
export function RuntimeObject(): RuntimeObjectClass {
  class RuntimeObject extends DurableObject {
    protected readonly host: RuntimeHost;

    constructor(ctx: any, env: any) {
      super(ctx, env);
      const state = ctx as HibernationState;
      this.host = new RuntimeHost(state.storage, (message) => {
        for (const socket of state.getWebSockets()) {
          try {
            socket.send(message);
          } catch {
            // The socket is closing.
          }
        }
      });
      // Cloudflare answers the process's ping without waking the object.
      state.setWebSocketAutoResponse(new WebSocketRequestResponsePair(PING, PONG));
    }

    async fetch(request: Request) {
      if (!isUpgrade(request)) {
        return new Response("Expected a WebSocket upgrade", { status: 426 });
      }
      const state = this.ctx as HibernationState;
      const { 0: client, 1: server } = new WebSocketPair();
      state.acceptWebSocket(server);
      const protocol = new URL(request.url).searchParams.get(RUNTIME_PROTOCOL_PARAM);
      const { message, accepted } = this.host.open(protocol);
      server.send(message);
      if (!accepted) server.close(REFUSED_CLOSE_CODE, "Protocol mismatch");
      return new Response(null, { status: 101, webSocket: client } as ResponseInit);
    }

    async webSocketMessage(socket: HibernatingSocket, message: string | ArrayBuffer) {
      const text = typeof message === "string" ? message : new TextDecoder().decode(message);
      const reply = await this.host.receive(text);
      if (reply === undefined) return;
      try {
        socket.send(reply);
      } catch {
        // The socket closed during the call. The process sends the call
        // again, and gets the stored reply.
      }
    }

    async webSocketClose(socket: HibernatingSocket, code: number, reason: string) {
      try {
        socket.close(code, reason);
      } catch {
        // The socket is already closed.
      }
    }

    async webSocketError() {}
  }

  return RuntimeObject as unknown as RuntimeObjectClass;
}

export type RuntimeFetchOptions = {
  /** Returns the namespace of the `RuntimeObject` class from the Worker's `env`. */
  namespace: (env: any) => DurableObjectNamespaceLike;
  /** Returns the token that every process must send, from the Worker's `env`. */
  token: (env: any) => string | undefined;
};

/**
 * Returns the `fetch` handler of a Worker that routes each process to its
 * runtime object. The path of the URL is the deployment ID, and each
 * deployment ID has its own object. A `/` in the deployment ID must be
 * encoded as `%2F`: the handler answers 400 to a path with a `/` after the
 * leading one. The handler answers 401 to a request
 * without `Authorization: Bearer <token>`, before the request reaches an
 * object. The same token protects every object of the Worker.
 *
 * ```ts
 * export default {
 *   fetch: runtimeFetch({
 *     namespace: (env) => env.STATE_DO,
 *     token: (env) => env.STATE_TOKEN,
 *   }),
 * };
 * ```
 */
export function runtimeFetch(options: RuntimeFetchOptions) {
  return async (request: Request, env: any): Promise<Response> => {
    const token = options.token(env);
    if (!token) {
      return new Response("The runtime token is not set in the Worker", { status: 500 });
    }
    if (!sameText(request.headers.get("Authorization") ?? "", `Bearer ${token}`)) {
      return new Response("Unauthorized", { status: 401 });
    }
    if (!isUpgrade(request)) {
      return new Response("Expected a WebSocket upgrade", { status: 426 });
    }
    const path = new URL(request.url).pathname.slice(1);
    // Without this check, `/app/` and `/app` would open different objects.
    if (path.includes("/")) {
      return new Response("The path must hold only the deployment ID, without another /", {
        status: 400,
      });
    }
    let deploymentId: string;
    try {
      deploymentId = decodeURIComponent(path);
    } catch {
      return new Response("The path is not a valid deployment ID", { status: 400 });
    }
    if (deploymentId === "") {
      return new Response("The path must name a deployment", { status: 404 });
    }
    const namespace = requireBinding(
      options.namespace(env),
      "idFromName",
      "The Durable Object namespace of runtimeFetch"
    );
    const stub = namespace.get(namespace.idFromName(deploymentId)) as {
      fetch(request: Request): Promise<Response>;
    };
    return stub.fetch(request);
  };
}

// Compares in a time that does not depend on where the texts differ, so the
// time of a refusal does not tell how much of a guessed token was right.
function sameText(a: string, b: string) {
  const left = new TextEncoder().encode(a);
  const right = new TextEncoder().encode(b);
  let difference = left.length ^ right.length;
  for (let i = 0; i < right.length; i++) difference |= (left[i] ?? 0) ^ right[i];
  return difference === 0;
}
