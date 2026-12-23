import {
  connectRemoteRuntime,
  type ConnectRemoteRuntimeOptions,
  type RemoteSocket,
  type RemoteStoreRuntime,
} from "../packages/cloudflare/src/remote";
import { RuntimeHost, type RuntimeObjectStorage } from "../packages/cloudflare/src/runtime-object";
import { PING, PONG } from "../packages/cloudflare/src/runtime-protocol";
import type { RetentionOptions } from "@durable/core";
import { createFakeStorage } from "./durable-object-storage";

type Listener = (event: any) => void;

/**
 * Creates a runtime object in this process, over the fake storage, and a fake
 * network between it and the clients. Each message crosses the network in a
 * later task, as on a real socket.
 */
export function createRemoteStore(
  options: { clock?: () => number; retain?: RetentionOptions } = {}
) {
  const fake = createFakeStorage();
  const storage = fake.storage as RuntimeObjectStorage;
  const sockets = new Set<FakeSocket>();
  const broadcast = (message: string) => {
    for (const socket of sockets) socket.deliver(message);
  };
  let host = createHost();
  let protocol: string | undefined;
  let dropReplies = false;
  let connections = 0;
  const attempts: number[] = [];
  let refuseConnections = false;
  let disposed = false;

  function createHost() {
    const created = new RuntimeHost(storage, broadcast);
    if (options.clock) created.clock = options.clock;
    return created;
  }

  class FakeSocket implements RemoteSocket {
    #listeners = new Map<string, Listener[]>();
    open = true;

    addEventListener(type: string, listener: Listener) {
      this.#listeners.set(type, [...(this.#listeners.get(type) ?? []), listener]);
    }

    deliver(data: string) {
      setTimeout(() => {
        if (this.open) for (const listener of this.#listeners.get("message") ?? []) listener({ data });
      }, 0);
    }

    send(text: string) {
      if (!this.open) throw new Error("The socket is closed");
      if (text === PING) return this.deliver(PONG);
      const receiving = host;
      setTimeout(async () => {
        if (disposed) return;
        const reply = await receiving.receive(text);
        if (reply !== undefined && !dropReplies) this.deliver(reply);
      }, 0);
    }

    close() {
      if (!this.open) return;
      this.open = false;
      sockets.delete(this);
      setTimeout(() => {
        for (const listener of this.#listeners.get("close") ?? []) listener({ code: 1006 });
      }, 0);
    }
  }

  const connect: ConnectRemoteRuntimeOptions["connect"] = (url) => {
    attempts.push(Date.now());
    if (refuseConnections) throw new Error("The network is down");
    connections++;
    const socket = new FakeSocket();
    const opening = host.open(protocol ?? new URL(url).searchParams.get("protocol"));
    sockets.add(socket);
    socket.deliver(opening.message);
    if (!opening.accepted) setTimeout(() => socket.close(), 1);
    return socket;
  };

  return {
    fake,
    get host() {
      return host;
    },
    get connections() {
      return connections;
    },
    /** The time of each attempt to connect, refused or not. */
    attempts,
    connect: (extra: Partial<ConnectRemoteRuntimeOptions> = {}): Promise<RemoteStoreRuntime> =>
      connectRemoteRuntime({
        url: "wss://state.example.com/app:production",
        token: "secret",
        connect,
        ...(options.clock ? { clock: options.clock } : {}),
        ...(options.retain ? { retain: options.retain } : {}),
        ...extra,
      }),
    /** Closes every socket, as a dropped network does. */
    drop() {
      for (const socket of [...sockets]) socket.close();
    },
    /** Builds the object again over the same storage, as after an eviction. */
    restart() {
      this.drop();
      host = createHost();
    },
    /** When set, the network drops every reply on its way to the client. */
    set dropReplies(value: boolean) {
      dropReplies = value;
    },
    set refuseConnections(value: boolean) {
      refuseConnections = value;
    },
    /** Makes the object read this protocol version instead of the client's. */
    set protocol(value: string | undefined) {
      protocol = value;
    },
    dispose() {
      disposed = true;
      this.drop();
      fake.close();
    },
    replyCount() {
      return Number(
        storage.sql.exec("SELECT COUNT(*) AS count FROM runtime_replies").toArray()[0].count
      );
    },
  };
}
