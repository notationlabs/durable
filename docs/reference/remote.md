# @notation/durable/remote

`@notation/durable/remote` exports `connectRemoteRuntime`, the client of a remote store. It returns a `Runtime` whose records are kept in a runtime object on Cloudflare, behind a Worker that [`runtimeFetch`](./cloudflare.md#runtimefetch) routes. See [Remote Store](../core/remote-store.md) for the setup.

```ts [src/runtime.ts]
import { connectRemoteRuntime } from "@notation/durable/remote";

export const runtime = await connectRemoteRuntime({
  url: "https://durable-state.example.workers.dev/my-app:production",
  token: process.env.STATE_TOKEN!,
});
```

## connectRemoteRuntime

```ts [@notation/durable/remote]
export function connectRemoteRuntime(
  options: ConnectRemoteRuntimeOptions
): Promise<RemoteStoreRuntime>;

export type ConnectRemoteRuntimeOptions = {
  url: string;
  token: string;
  connect?: (url: string, headers: Record<string, string>) => RemoteSocket | Promise<RemoteSocket>;
  heartbeat?: number;
  reconnectTimeout?: number;
  clock?: () => number;
};
```

Resolves when the runtime object accepts the first connection. Rejects with an `Error` when the first connection fails, with the message `Could not connect to the runtime object at <url>. Check the URL and the token.` and the reason in `cause`. Also rejects when the object refuses the protocol version.

| Option | Default | Purpose |
| :--- | :--- | :--- |
| `url` | required | The Worker's URL, with the deployment ID as the path. `https://` and `http://` are changed to `wss://` and `ws://` |
| `token` | required | The token that the Worker checks. It is sent as `Authorization: Bearer <token>` |
| `connect` | the global `WebSocket` | Opens a WebSocket with these headers. The global `WebSocket` of Node 22 and later, and of Bun, can send headers. Browsers cannot |
| `heartbeat` | `10000` | Milliseconds between pings. The client reconnects when a ping has no answer by the next ping. A new socket that does not send its first message within one interval is also opened again. Keep two intervals well under the dispatcher's `leaseDuration` |
| `reconnectTimeout` | `90000` | Milliseconds without a connection after which the client stops. Keep it under one hour, the time for which the object keeps the reply of a call that writes |
| `clock` | the object's clock | The runtime's `clock`. The default is estimated from the object's clock when the socket opens. Leases are always timed with the object's clock. This clock gives the wake times of delays and the dispatcher's timers |

After the first connection, the client opens the socket again each time it drops. It waits about 100 ms before the first attempt, and doubles the wait after each failed attempt, up to 10 seconds. Each wait is a random time between half and all of that value. Calls wait while the client reconnects, and the client sends every call without a reply again after the reconnect.

## RemoteStoreRuntime

```ts [@notation/durable/remote]
export type RemoteStoreRuntime = Runtime & {
  readonly wakes: RuntimeWakes;
  readStepRecords(executionId: string): Promise<StepRecordCopy>;
  close(): void;
  readonly closed: Promise<Error | undefined>;
};
```

| Member | Behavior |
| :--- | :--- |
| `executions`, `heap`, `stores`, `effects`, `joins` | The five runtime clients. Each call is one message on the WebSocket |
| `clock` | See the `clock` option |
| `wakes` | Calls each listener when the object reports that an execution became due, with its ID. After each reconnect, it calls each listener once without an ID |
| `readStepRecords` | Reads the step records of one execution in one call. When the records are over 1,000,000 characters in total, the records beyond that are `null`, and a read of such a step makes its own call |
| `close` | Closes the socket and stops reconnecting. Calls without a reply reject with an `InfrastructureError`. Leases that the process holds are not released, and end when they expire |
| `closed` | Resolves when the client stops, and never rejects. See below |

`closed` resolves with:

- **`undefined`** after `close()`.
- **An `InfrastructureError`** when the client stops by itself: when it has no connection for `reconnectTimeout`, or when the object refuses the protocol version on a reconnect. Every call without a reply, and every later call, rejects with the same error.

## RemoteSocket

The part of the WebSocket API that the client uses. A `connect` function returns an object of this shape:

```ts [@notation/durable/remote]
export interface RemoteSocket {
  send(message: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
  addEventListener(type: "close" | "error", listener: (event: unknown) => void): void;
}
```
