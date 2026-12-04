import { env, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import {
  connectRemoteRuntime,
  type ConnectRemoteRuntimeOptions,
  type RemoteSocket,
} from "@durable/cloudflare/remote";
import type { RuntimeHost } from "../../../packages/cloudflare/src/runtime-object";

export const TOKEN = "test-token";

type Namespace = { idFromName(name: string): unknown; get(id: unknown): any };

const fetchWorker = (url: string, init?: RequestInit): Promise<Response> =>
  (exports as any).default.fetch(url, init);

/**
 * Opens a WebSocket to the test Worker. workerd cannot open a socket to its
 * own Worker with `new WebSocket`, so this sends the upgrade request through
 * the Worker's `fetch` and accepts the socket of the response.
 */
export async function openSocket(url: string, headers: Record<string, string>) {
  const response = await fetchWorker(url.replace(/^ws/, "http"), {
    headers: { ...headers, Upgrade: "websocket" },
  });
  const socket = (response as Response & { webSocket?: WebSocket & { accept(): void } }).webSocket;
  if (!socket) throw new Error(`The upgrade failed with status ${response.status}`);
  socket.accept();
  return socket as unknown as RemoteSocket;
}

export { fetchWorker };

export function urlOf(deploymentId: string) {
  return `https://runtime.test/${encodeURIComponent(deploymentId)}`;
}

export function connect(deploymentId: string, options: Partial<ConnectRemoteRuntimeOptions> = {}) {
  return connectRemoteRuntime({
    url: urlOf(deploymentId),
    token: TOKEN,
    connect: openSocket,
    ...options,
  });
}

export function stateStub(deploymentId: string) {
  const namespace = (env as unknown as { STATE: Namespace }).STATE;
  return namespace.get(namespace.idFromName(deploymentId));
}

/** Runs `fn` inside the runtime object of `deploymentId`, with its host and storage. */
export function inObject<R>(
  deploymentId: string,
  fn: (host: RuntimeHost, storage: any) => R
): Promise<Awaited<R>> {
  return runInDurableObject(stateStub(deploymentId), (instance: any, state: any) =>
    fn(instance.host, state.storage)
  ) as Promise<Awaited<R>>;
}
