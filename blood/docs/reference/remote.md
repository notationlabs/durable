# durable_remote

Use this package to run a native workflow against a [Cloudflare RuntimeObject](../environments/cloudflare-coordination.md). The TypeScript Worker serves protocol version 1.

## Options

Pass `durable_remote.Options` to `durable_remote.Connect`.

| Field | Default | Meaning |
| :--- | :--- | :--- |
| `url` | Required | Worker URL with a deployment ID in the path. Supply no query or fragment. `https` becomes `wss` and `http` becomes `ws`. |
| `token` | Required | Nonempty bearer token for `runtimeFetch`. |
| `dial` | `http.WsDialConfig {}` | WebSocket dial settings. By default cleartext and private addresses are refused. |
| `heartbeat_ms` | `10_000` | Positive interval for checking an idle connection. Also limits the wait for a greeting or reply. |
| `reconnect_ms` | `90_000` | Time from the start of a call during which the client can reconnect. Time asleep counts. Must be under an hour. Use zero to disable reconnect attempts. |

For a local `workerd` test on loopback, enable both `dial.allow_insecure` and `dial.allow_private_ips`. Use the default transport policy and a secure URL for a remote Worker. Keep the heartbeat short enough to detect connection loss before a lease expires.

## Layers

| Layer or bundle | What it supplies |
| :--- | :--- |
| `durable_remote.Connect(options)` | A shareable `Connection`. Connects on entry and closes on exit. Needs network services and `http.HostLookup`, for example `durable.host.Live` and `http.DnsLookup`. |
| `durable_remote.Client` | `Runtime`, `Stores`, `Effects`, `Pruning` and `Heap` over that connection |
| `durable_remote.Runtime` | `durable.Executions`, `durable.Leases` and `durable.Clock`. The clock estimates the time of the object from the most recent greeting. |
| `durable_remote.Steps(lease_ms)` | `durable.StoreSteps`, `durable.EffectSteps` and `durable.Children`. Provide after `Client` and the step layers, with `std.Log` available. |

The connection serializes requests. Use a separate connection for an independent program. Provide `durable.Step.Live` separately for each worker task. It keeps the replay state of its current delivery.

## Connection lifecycle

| Operation | Result |
| :--- | :--- |
| `durable_remote.watch()?` | Checks the connection until its task is cancelled or it fails. Run alongside `durable.work` in a race. |
| `Connection.ping()?` | Checks the socket immediately and receives pending wakes. |
| `Connection.maintain()?` | Checks a quiet socket after the heartbeat interval or reconnects a closed socket. |
| `Connection.generation()` | Changes on an observed wake or connection change. A dispatcher uses it to interrupt an idle poll. |
| `Connection.now()` | Estimated object time in milliseconds |
| `Connection.closed()` | The terminal error message if retries have stopped, otherwise `.None` |
| `Connection.call(client, method, args)?` | Low-level request with a durable-encoded argument array. Returns a `Reply`. Application code normally uses the services above. |

A failed initial connection raises `durable.Infrastructure`. After a disconnect the client retries the outstanding call with its original ID. If the retry window closes, create a new connection and look up the execution before deciding whether to retry. Use `.once(id)` to make an admission safe to repeat.

## Storage guarantees

A lease token fences replay, child starts, heap writes and acknowledgement on the matching runtime. A store mutation uses a receipt, an effect uses its effect ID, and a child start uses its parent's execution ID and step key. These operations can take separate round trips. The worker can lose its lease between calls. Keep external operations idempotent even if you have only one worker.

The HTTP client `durable_http.Remote` exposes admission and observation through [HTTP routes](./http.md). Only the runtime connection supplies all the storage services needed by a dispatcher.
