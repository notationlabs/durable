import {
  connectRemoteRuntime,
  type ConnectRemoteRuntimeOptions,
  type RemoteSocket,
} from "../../../packages/cloudflare/src/remote";
import {
  RUNTIME_METHODS,
  RemoteRuntime,
  type RuntimeCall,
} from "../../../packages/cloudflare/src/remote-runtime";
import type { CallMessage } from "../../../packages/cloudflare/src/runtime-protocol";

const base = process.env.PROBE_URL;
const token = process.env.PROBE_TOKEN;
if (!base || !token) throw new Error("Set PROBE_URL and PROBE_TOKEN");

export const BASE = base.replace(/\/$/, "");
export const TOKEN = token;

export function urlOf(deploymentId: string) {
  return `${BASE}/${encodeURIComponent(deploymentId)}`;
}

/** Sends one operation to the control endpoint of the object of `deploymentId`. */
export async function control(deploymentId: string, body: Record<string, unknown>) {
  const response = await fetch(`${BASE}/__probe/${encodeURIComponent(deploymentId)}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const result = (await response.json()) as any;
  if (!response.ok) throw new Error(`The probe call failed with ${response.status}: ${JSON.stringify(result)}`);
  return result;
}

// Returns a socket opener using the global WebSocket of Node. With `clock`,
// each call message and the URL carry `probeNow`, and the object uses it as
// its clock.
function opener(clock?: () => number) {
  return (url: string, headers: Record<string, string>): RemoteSocket => {
    const target = clock ? `${url}&probeNow=${clock()}` : url;
    const socket = new (globalThis as any).WebSocket(target, { headers });
    if (!clock) return socket;
    return {
      send(message: string) {
        if (message.startsWith("{")) {
          const parsed = JSON.parse(message);
          if (parsed.type === "call") message = JSON.stringify({ ...parsed, probeNow: clock() });
        }
        socket.send(message);
      },
      close: (code?: number, reason?: string) => socket.close(code, reason),
      addEventListener: (type: string, listener: any) => socket.addEventListener(type, listener),
    } as RemoteSocket;
  };
}

export function connect(
  deploymentId: string,
  options: Partial<ConnectRemoteRuntimeOptions> & { objectClock?: () => number } = {}
) {
  const { objectClock, ...rest } = options;
  return connectRemoteRuntime({
    url: urlOf(deploymentId),
    token: TOKEN,
    connect: opener(objectClock),
    ...rest,
  });
}

/**
 * Returns a runtime that sends each call to the object's host through the
 * control endpoint. With `times: 2` it sends each call twice with the same
 * ID, as a process does after it lost the reply, and checks that both
 * replies are equal.
 */
export function direct(
  deploymentId: string,
  { times = 1, fault, method }: { times?: number; fault?: string; method?: string } = {}
) {
  let sequence = 0;
  const failed: string[] = [];
  const call: RuntimeCall = async (client, name, args) => {
    const message: CallMessage = { type: "call", id: `call-${++sequence}`, client, method: name, args };
    let reply: unknown;
    for (let i = 0; i < times; i++) {
      const result = await control(deploymentId, {
        op: "receive",
        message: JSON.stringify(message),
        fault: runtime.fault,
        method: runtime.method,
      });
      failed.push(...result.failed);
      const next = JSON.parse(result.reply).reply;
      if (i > 0 && JSON.stringify(next) !== JSON.stringify(reply)) {
        throw new Error(`The repeated call ${message.id} got another reply`);
      }
      reply = next;
    }
    return reply as any;
  };
  const runtime = Object.assign(new RemoteRuntime(call, { methods: RUNTIME_METHODS }), {
    fault,
    method,
    failed,
  });
  return runtime;
}
