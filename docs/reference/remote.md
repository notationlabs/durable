# @notation/durable/remote

`@notation/durable/remote` exports `connectRemoteRuntime`, the client for a Notation Durable remote store backed by a Cloudflare `RuntimeObject` behind [`runtimeFetch`](./cloudflare.md#runtimefetch). For Worker deployment and process setup, read [Cloudflare Coordination](../environments/cloudflare-coordination.md).

```ts [src/runtime.ts]
import { connectRemoteRuntime } from "@notation/durable/remote";

export const runtime = await connectRemoteRuntime({
  url: "https://durable-state.example.workers.dev/my-app:production",
  token: process.env.STATE_TOKEN!,
});
```

## connectRemoteRuntime

Opens a WebSocket connection to a remote `RuntimeObject` and returns a `RemoteStoreRuntime`:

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

| Option | Description |
| :--- | :--- |
| `url` | Worker URL with the deployment ID as its path |
| `token` | Shared bearer token sent as `Authorization: Bearer <token>` |
| `connect` | Custom WebSocket factory accepting URL and request headers |
| `heartbeat` | Interval in milliseconds between heartbeat pings |
| `reconnectTimeout` | Maximum milliseconds without a connection before stopping |
| `clock` | Clock function used for delay wake times and [dispatcher]{term} timers |

`url` and `token` are required; HTTP URLs convert to WebSocket schemes automatically. `connect` defaults to the global `WebSocket` in Node 22+ and Bun.

Default timers are 10,000 ms for `heartbeat` (keep two intervals well below `leaseDuration`) and 90,000 ms for `reconnectTimeout` (keep below one hour). The clock defaults to an estimate of the runtime object's clock taken on connect, while [leases]{term} always use the runtime object's clock.

Resolves once the first connection is accepted. Rejects with an `Error` (with the underlying failure in `cause`) if the initial connection fails or if the runtime object refuses the protocol version.

After the initial connection, dropped sockets reconnect automatically with randomized exponential backoff from 100 ms up to 10 seconds, holding pending calls open and resending unacknowledged calls once reconnected.

## RemoteStoreRuntime

Implements all five [`Runtime`]{term} clients over WebSocket and adds connection lifecycle and wake members:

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
| `clock` | Clock function configured or estimated from the runtime object |
| `wakes` | Notifies listeners when an execution becomes due and once without an ID after reconnect |
| `readStepRecords` | Fetches all step records of an execution in one call up to 1,000,000 characters |
| `close` | Closes the socket, stops reconnecting, and rejects pending calls with `InfrastructureError` |
| `closed` | Resolves with `undefined` after `close` or `InfrastructureError` on unrecoverable stop |

Step records beyond the 1,000,000-character copy budget are returned as `null` in `readStepRecords` and fetched individually on demand. Calling `close()` does not release active leases; they expire on the runtime object.

`closed` never rejects. When the client stops due to `reconnectTimeout` or a protocol mismatch on reconnect, pending and subsequent calls reject with the same `InfrastructureError`.

## RemoteSocket

Minimal WebSocket interface required when supplying a custom `connect` option:

```ts [@notation/durable/remote]
export interface RemoteSocket {
  send(message: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
  addEventListener(type: "close" | "error", listener: (event: unknown) => void): void;
}
```
