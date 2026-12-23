import {
  InfrastructureError,
  type Runtime,
  type ExecutionWakeListener,
  type RuntimeWakes,
  type RetentionOptions,
  type StepRecordCopy,
} from "@durable/core";
import {
  RUNTIME_METHODS,
  RemoteRuntime,
  invoke,
  type RuntimeCall,
  type RuntimeReply,
  type StepRecords,
} from "./remote-runtime";
import {
  PING,
  PONG,
  RUNTIME_PROTOCOL,
  RUNTIME_PROTOCOL_PARAM,
  isRead,
  type CallMessage,
  type ObjectMessage,
} from "./runtime-protocol";

/** The part of the WebSocket API that the client uses. */
export interface RemoteSocket {
  send(message: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
  addEventListener(type: "close" | "error", listener: (event: unknown) => void): void;
}

export type ConnectRemoteRuntimeOptions = {
  /**
   * The URL of the runtime object: the Worker's URL, with the deployment ID
   * as the path. `https://` and `http://` are changed to `wss://` and `ws://`.
   */
  url: string;
  /** The token that the Worker checks. It is sent as `Authorization: Bearer <token>`. */
  token: string;
  /**
   * Opens a WebSocket. By default the client uses the global `WebSocket` of
   * Node 22 or later, or of Bun, which can send headers.
   */
  connect?: (url: string, headers: Record<string, string>) => RemoteSocket | Promise<RemoteSocket>;
  /**
   * How often the client checks that the connection is alive, in
   * milliseconds. The client sends a ping at each interval, and closes and
   * opens the connection again when the ping has no answer by the next
   * interval. So it finds a dead connection within two intervals. Keep two
   * intervals well under the dispatcher's `leaseDuration`, so that the
   * client finds a dead connection before the leases it holds expire. A new
   * connection that does not send its first message within one interval is
   * also closed and opened again.
   * @default 10000
   */
  heartbeat?: number;
  /**
   * How long the client tries to connect again after the connection drops,
   * in milliseconds. It waits 100 ms before the first attempt, and doubles
   * the wait after each failed attempt, up to 10 seconds, with a random part
   * so that many processes do not connect at the same moment. When it has
   * no connection after this time, it stops: every call without a reply
   * rejects with an `InfrastructureError`, and `closed` resolves with that
   * error. Keep it under one hour: the object keeps the reply of a call that
   * writes for one hour, and a call sent again after that runs again.
   * @default 90000
   */
  reconnectTimeout?: number;
  /**
   * The clock of the runtime. Leases are always timed with the object's
   * clock. This clock gives the wake times of delays, and the dispatcher's
   * timers.
   * @default the object's clock, estimated when the socket opens
   */
  clock?: () => number;
  /**
   * How long to keep terminal executions before pruning them. `Runtime.prune`
   * on the connected runtime uses this policy. Without it, a pass only
   * finishes cleanups that are already pending.
   */
  retain?: RetentionOptions;
};

const DEFAULT_HEARTBEAT = 10_000;

const DEFAULT_RECONNECT_TIMEOUT = 90_000;

// The first wait before the client connects again, in milliseconds. Each failure doubles it.
const RECONNECT_DELAY = 100;
const MAX_RECONNECT_DELAY = 10_000;

// How long the client collects confirmations before it sends them alone, in milliseconds.
const CONFIRM_DELAY = 1_000;

function defaultConnect(url: string, headers: Record<string, string>): RemoteSocket {
  const WebSocket = (globalThis as { WebSocket?: new (url: string, init: unknown) => RemoteSocket })
    .WebSocket;
  if (!WebSocket) {
    throw new Error("connectRemoteRuntime needs a global WebSocket: use Node 22 or later, or Bun");
  }
  // Node and Bun accept headers in the second argument. Browsers do not.
  return new WebSocket(url, { headers });
}

function socketUrl(url: string) {
  const parsed = new URL(url);
  if (parsed.protocol === "https:") parsed.protocol = "wss:";
  if (parsed.protocol === "http:") parsed.protocol = "ws:";
  parsed.searchParams.set(RUNTIME_PROTOCOL_PARAM, String(RUNTIME_PROTOCOL));
  return parsed.toString();
}

type PendingCall = {
  message: CallMessage;
  write: boolean;
  resolve: (reply: RuntimeReply) => void;
  reject: (error: Error) => void;
};

/**
 * One WebSocket to a runtime object, opened again after it drops. A call
 * waits until it has a reply. After a reconnect, the client sends again
 * every call that has no reply, with the same ID, so the object answers a
 * call that already ran with its stored reply.
 */
class Connection {
  #socket: RemoteSocket | undefined;
  #ready = false;
  #stopped = false;
  #failures = 0;
  #connections = 0;
  #pending = new Map<string, PendingCall>();
  #confirm: string[] = [];
  #confirmTimer: ReturnType<typeof setTimeout> | undefined;
  #reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  // Runs out `reconnectTimeout` after the connection drops. Set only while
  // the client has no connection.
  #giveUpTimer: ReturnType<typeof setTimeout> | undefined;
  #lastFailure: unknown;
  // The heartbeat's interval, or before `hello` the timer that waits for it.
  #heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  #heard = true;
  #prefix = crypto.randomUUID();
  #sequence = 0;
  #listeners = new Set<ExecutionWakeListener>();
  #first: { resolve: () => void; reject: (error: Error) => void } | undefined;
  #resolveClosed!: (error: Error | undefined) => void;
  /** The object's clock minus this process's clock, in milliseconds. */
  offset = 0;
  /** Resolves when the client stops. See `RemoteStoreRuntime.closed`. */
  readonly closed = new Promise<Error | undefined>((resolve) => {
    this.#resolveClosed = resolve;
  });

  constructor(private readonly options: ConnectRemoteRuntimeOptions) {}

  /** Resolves when the first connection is accepted. */
  open() {
    return new Promise<void>((resolve, reject) => {
      this.#first = { resolve, reject };
      void this.#connect();
    });
  }

  call: RuntimeCall = (client, method, args) => {
    if (this.#stopped) {
      return Promise.reject(new InfrastructureError(new Error("The remote runtime is closed")));
    }
    return new Promise<RuntimeReply>((resolve, reject) => {
      const message: CallMessage = {
        type: "call",
        id: `${this.#prefix}:${++this.#sequence}`,
        client,
        method,
        args,
      };
      this.#pending.set(message.id, { message, write: !isRead(client, method), resolve, reject });
      if (this.#ready) this.#send(message);
    });
  };

  subscribe(listener: ExecutionWakeListener) {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  close() {
    if (this.#socket && this.#confirm.length > 0) this.#sendConfirm();
    this.#stop(new InfrastructureError(new Error("The remote runtime was closed")), undefined);
  }

  // Closes the socket, stops reconnecting and rejects every pending call
  // with `error`. `closed` resolves with `reason`.
  #stop(error: Error, reason: Error | undefined) {
    this.#stopped = true;
    this.#ready = false;
    this.#resolveClosed(reason);
    clearTimeout(this.#reconnectTimer);
    clearTimeout(this.#giveUpTimer);
    clearTimeout(this.#confirmTimer);
    clearInterval(this.#heartbeatTimer);
    const socket = this.#socket;
    this.#socket = undefined;
    try {
      socket?.close(1000, "Closed by the process");
    } catch {
      // The socket is already closed.
    }
    this.#rejectAll(error);
  }

  #send(message: CallMessage) {
    if (this.#confirm.length > 0) {
      message = { ...message, confirm: this.#confirm };
      this.#confirm = [];
      clearTimeout(this.#confirmTimer);
    }
    this.#write(JSON.stringify(message));
  }

  #sendConfirm() {
    const ids = this.#confirm;
    this.#confirm = [];
    this.#write(JSON.stringify({ type: "confirm", ids }));
  }

  // A message that cannot be sent is not lost: its call stays pending and is
  // sent again after the reconnect.
  #write(text: string) {
    const socket = this.#socket;
    if (!socket) return;
    try {
      socket.send(text);
    } catch (err) {
      this.#dropped(socket, err);
    }
  }

  async #connect() {
    const url = socketUrl(this.options.url);
    const headers = { Authorization: `Bearer ${this.options.token}` };
    let socket: RemoteSocket;
    try {
      socket = await (this.options.connect ?? defaultConnect)(url, headers);
    } catch (err) {
      this.#dropped(undefined, err);
      return;
    }
    if (this.#stopped) {
      socket.close(1000, "Closed by the process");
      return;
    }
    this.#socket = socket;
    this.#heard = true;
    // The heartbeat starts only after `hello`. Without this timer, a socket
    // that opens and never sends `hello` would leave every call waiting.
    clearInterval(this.#heartbeatTimer);
    this.#heartbeatTimer = setTimeout(() => {
      if (this.#socket === socket && !this.#ready) {
        this.#dropped(socket, new Error("The runtime object did not send its first message"));
      }
    }, this.#heartbeatInterval);
    unref(this.#heartbeatTimer);
    socket.addEventListener("message", (event) => {
      if (this.#socket !== socket) return;
      this.#heard = true;
      const text = typeof event.data === "string" ? event.data : String(event.data);
      if (text === PONG) return;
      let message: ObjectMessage;
      try {
        message = JSON.parse(text);
      } catch {
        return;
      }
      this.#receive(message);
    });
    const dropped = (event: unknown) => {
      if (this.#socket === socket) this.#dropped(socket, event);
    };
    socket.addEventListener("close", dropped);
    socket.addEventListener("error", dropped);
  }

  #receive(message: ObjectMessage) {
    switch (message.type) {
      case "hello": {
        // The object read its clock before this message left it, so this
        // clock stays a little behind the object's clock. A wake time from
        // this clock is then never later than the object's time for it, and
        // a claim at that time finds the execution due.
        this.offset = message.now - Date.now();
        this.#ready = true;
        this.#failures = 0;
        clearTimeout(this.#giveUpTimer);
        this.#giveUpTimer = undefined;
        this.#connections++;
        this.#startHeartbeat();
        for (const { message } of this.#pending.values()) this.#send(message);
        if (this.#confirm.length > 0) this.#sendConfirm();
        // Wakes may have been lost while the socket was closed.
        if (this.#connections > 1) this.#wake(undefined);
        this.#first?.resolve();
        this.#first = undefined;
        return;
      }
      case "refused": {
        // Before the first connection, `connectRemoteRuntime` rejects with
        // a plain error. After it, a pending call may belong to a delivery,
        // which must not record the refusal as a failure of the workflow.
        const error = new Error(message.message);
        const stopped = this.#first ? error : new InfrastructureError(error);
        this.#stop(stopped, stopped);
        return;
      }
      case "reply": {
        const pending = this.#pending.get(message.id);
        if (!pending) return;
        this.#pending.delete(message.id);
        if (pending.write) {
          this.#confirm.push(message.id);
          clearTimeout(this.#confirmTimer);
          this.#confirmTimer = setTimeout(() => {
            if (this.#ready && this.#confirm.length > 0) this.#sendConfirm();
          }, CONFIRM_DELAY);
          unref(this.#confirmTimer);
        }
        pending.resolve(message.reply);
        return;
      }
      case "wake": {
        for (const id of message.executionIds) this.#wake(id);
        return;
      }
    }
  }

  #wake(executionId: string | undefined) {
    for (const listener of this.#listeners) {
      try {
        listener(executionId);
      } catch {
        // A listener must not throw. One that does must not stop the others.
      }
    }
  }

  #startHeartbeat() {
    clearInterval(this.#heartbeatTimer);
    const socket = this.#socket;
    this.#heartbeatTimer = setInterval(() => {
      if (this.#socket !== socket || !socket) return;
      if (!this.#heard) {
        this.#dropped(socket, new Error("The runtime object did not answer"));
        return;
      }
      this.#heard = false;
      this.#write(PING);
    }, this.#heartbeatInterval);
    unref(this.#heartbeatTimer);
  }

  get #heartbeatInterval() {
    return this.options.heartbeat ?? DEFAULT_HEARTBEAT;
  }

  #dropped(socket: RemoteSocket | undefined, reason: unknown) {
    if (socket) {
      try {
        socket.close();
      } catch {
        // The socket is already closed.
      }
    }
    this.#socket = undefined;
    this.#ready = false;
    clearInterval(this.#heartbeatTimer);
    if (this.#stopped) return;
    if (this.#first) {
      const error = new Error(
        `Could not connect to the runtime object at ${this.options.url}. ` +
          "Check the URL and the token.",
        { cause: reason }
      );
      this.#stop(error, error);
      return;
    }
    this.#lastFailure = reason;
    if (this.#giveUpTimer === undefined) {
      const timeout = this.options.reconnectTimeout ?? DEFAULT_RECONNECT_TIMEOUT;
      this.#giveUpTimer = setTimeout(() => {
        const error = new InfrastructureError(
          new Error(
            `Lost the connection to the runtime object at ${this.options.url}, ` +
              `and could not connect again within ${timeout / 1000} seconds`,
            { cause: this.#lastFailure }
          )
        );
        this.#stop(error, error);
      }, timeout);
      unref(this.#giveUpTimer);
    }
    // The wait is between half and all of the doubled delay.
    const delay = Math.min(RECONNECT_DELAY * 2 ** this.#failures, MAX_RECONNECT_DELAY);
    this.#failures++;
    this.#reconnectTimer = setTimeout(
      () => void this.#connect(),
      delay * (0.5 + Math.random() / 2)
    );
  }

  #rejectAll(error: Error) {
    for (const { reject } of this.#pending.values()) reject(error);
    this.#pending.clear();
    this.#first?.reject(error);
    this.#first = undefined;
  }
}

// A timer of the client must not keep the process running. In workerd and
// browsers, timers have no `unref`.
function unref(timer: unknown) {
  (timer as { unref?: () => void }).unref?.();
}

/**
 * A runtime whose records are kept in a runtime object on Cloudflare. Every
 * call of its clients is a message on one WebSocket. `wakes` tells the
 * dispatcher when the object finds that an execution became due, and
 * `readStepRecords` reads the step records of an execution in one call. The
 * clock follows the object's clock, as measured when the socket opened.
 */
export type RemoteStoreRuntime = Runtime & {
  readonly wakes: RuntimeWakes;
  readStepRecords(executionId: string): Promise<StepRecordCopy>;
  /**
   * Closes the socket and stops reconnecting. Calls without a reply reject
   * with an `InfrastructureError`. Leases that this process holds are not
   * released: they end when they expire. `closed` then resolves with
   * `undefined`.
   */
  close(): void;
  /**
   * Resolves when the client stops. It resolves with `undefined` after
   * `close()`. It resolves with an `InfrastructureError` when the client
   * stops by itself: when it could not connect again within
   * `reconnectTimeout`, or when the object refused it on a reconnect. Every
   * later call rejects with the same error. It never rejects.
   *
   * A CLI can wait on it, stop the dispatcher and exit with the error:
   *
   * ```ts
   * const error = await runtime.closed;
   * if (error) {
   *   await dispatcher.stop();
   *   console.error(error.message);
   *   process.exit(1);
   * }
   * ```
   */
  readonly closed: Promise<Error | undefined>;
};

class ConnectedRuntime extends RemoteRuntime implements RemoteStoreRuntime {
  readonly wakes: RuntimeWakes;
  readonly closed: Promise<Error | undefined>;
  readonly #connection: Connection;

  constructor(
    connection: Connection,
    clock: (() => number) | undefined,
    retain: ConnectRemoteRuntimeOptions["retain"]
  ) {
    super(connection.call, {
      methods: RUNTIME_METHODS,
      clock: clock ?? (() => Date.now() + connection.offset),
      retain,
    });
    this.#connection = connection;
    this.closed = connection.closed;
    this.wakes = { subscribe: (listener) => connection.subscribe(listener) };
  }

  async readStepRecords(executionId: string): Promise<StepRecordCopy> {
    const call = this.#connection.call;
    const records = (await invoke(call, "heap", "readSteps", [executionId])) as StepRecords;
    return new Map(Object.entries(records));
  }

  close() {
    this.#connection.close();
  }
}

/**
 * Connects to a runtime object and returns a runtime that keeps its records
 * there. It resolves when the object accepts the connection, and rejects if
 * the first connection fails or the object refuses the protocol version.
 * After that, the client opens the socket again each time it drops. When it
 * has no connection for `reconnectTimeout` (90 seconds by default), it
 * stops: every call rejects with an `InfrastructureError`, and `closed`
 * resolves with that error.
 *
 * ```ts
 * const runtime = await connectRemoteRuntime({
 *   url: "wss://notation-state.example.workers.dev/my-app:production",
 *   token: process.env.NOTATION_STATE_TOKEN!,
 * });
 * ```
 */
export async function connectRemoteRuntime(
  options: ConnectRemoteRuntimeOptions
): Promise<RemoteStoreRuntime> {
  const connection = new Connection(options);
  await connection.open();
  return new ConnectedRuntime(connection, options.clock, options.retain);
}
