# WebSocket probe: a runtime object behind a hibernating WebSocket

Date: 2026-12-03, about 22:50 to 23:10 UTC. The Worker ran on the account's `workers.dev` subdomain, and it was called from London with Node 22.18.0. Cloudflare served the requests from its London location (LHR).

## Summary

- **A message with a SQL write takes 62 ms at the median and 73 ms at the 90th percentile.** The same write as an HTTP POST on a kept-alive connection takes 70 ms and 87 ms.
- **Opening the connection takes 239 ms to an existing object and 448 ms to a new object, at the median.**
- **The token check works in the Worker.** Node 22 and Bun send the `Authorization` header on the upgrade request. Without the header, the Worker answers 401, and the request does not reach the object.
- **A write and a reply row that are made without I/O between them are committed together, but only when the object is reset.** If the write of the reply row throws an error, the earlier write stays. `transactionSync` removes the earlier write too. See section 3.
- **A message reaches a hibernated object.** After 30 s idle, the constructor ran again before each message, and the sockets stayed open.
- **The object can send to its other sockets from `webSocketMessage` with `ctx.getWebSockets()`**, also right after it wakes from hibernation.
- **An object with open, idle sockets is billed no duration.** In the GraphQL analytics, the object had no rows for the 4 minutes in which its 2 sockets were idle.

## What was deployed

`wsprobe` (`worker.js`, `wrangler.jsonc`) has a SQLite-backed Durable Object class `State`. The Worker checks `Authorization: Bearer <key>` and forwards the request to the object that the path names. The object accepts a WebSocket with `ctx.acceptWebSocket`, so the socket can hibernate. It answers these messages:

| Message | What the object does |
| :--- | :--- |
| `write` | Inserts a data row and a reply row, with no I/O between them, and sends the reply. A POST with `{"op":"write"}` does the same. |
| `info`, `rows` | Returns the instance ID, which is new each time the constructor runs, and the number of rows for a key. |
| `broadcast` | Sends a message to every other socket of the object from `ctx.getWebSockets()`. |
| `abort-*`, `fail-reply*` | The commit tests in section 3. |

`run.mjs <mode>` runs each test and writes its output to `out/`. It reads the Worker's URL from `WSPROBE_URL` and the key from `WSPROBE_KEY`. Deploy with `wrangler deploy --var KEY:<key>`. `gql.sh` (section 5) reads the GraphQL analytics.

## 1. Latency

Mode `latency`. Each number is in milliseconds, measured on this machine.

| Measurement | n | min | median | p90 | p99 | max |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: |
| Open a socket to a new object | 15 | 384 | 448 | 519 | 524 | 524 |
| Open a socket to an existing object | 15 | 152 | 239 | 256 | 264 | 264 |
| Message with a SQL write, on one socket | 300 | 34 | 62 | 73 | 96 | 104 |
| First HTTP POST, with a new TLS connection | 1 | | 204 | | | |
| HTTP POST with a SQL write, kept-alive connection | 300 | 43 | 70 | 87 | 121 | 170 |

The time to open a socket includes DNS, TCP, TLS and the upgrade request. A new object costs about 210 ms more, which agrees with the pool probe.

## 2. Token

Mode `auth`, run with Node 22.18.0 and Bun 1.4.4. Both runtimes opened the socket when `new WebSocket(url, { headers: { Authorization } })` sent the key. Without the header, Node reported "Received network error or non-101 status code", and Bun reported "Expected 101 status code: 401". `curl` without the header received 401. The 401 comes from the Worker, before `stub.fetch`.

## 3. Commit of a write and a reply row

Mode `commit`. Each test writes a data row and a reply row for a new key. Then a new socket reads which rows exist.

| Test | Data row | Reply row |
| :--- | ---: | ---: |
| `abort-same-turn`: data write, reply write, `ctx.abort()`, all in one turn | 0 | 0 |
| `abort-after-io`: data write, `await fetch`, reply write, `ctx.abort()` | 1 | 0 |
| `abort-before-reply-after-io`: data write, `await fetch`, `ctx.abort()` | 1 | 0 |
| `fail-reply`: data write, then a reply write that fails with a primary key conflict, in one turn | 1 | – |
| `fail-reply-txn`: the same two writes inside `ctx.storage.transactionSync` | 0 | – |

When the object is reset, writes from the same turn are lost together, and a write before an `await` was already committed. This agrees with the local result.

A failed statement is different. The writes before it stay, and Cloudflare commits them at the end of the turn. So a runtime object that writes the reply row after the call's own transaction can commit the call without its reply, for example when the reply is larger than the 2 MB row limit of SQLite in a Durable Object. To commit both or neither, the object must write the reply row inside the same `transactionSync` as the call, or check the reply's size before the call writes.

## 4. Hibernation and sending to other sockets

Mode `hibernate`. Two sockets, `a` and `b`, were open to one object. Three times, both sockets were idle for 30 s, and then `a` sent `broadcast`.

| Round | Round trip of the first message | Constructor ran again | `b` received the broadcast |
| ---: | ---: | :--- | :--- |
| 1 | 40 ms | yes | yes |
| 2 | 28 ms | yes | yes |
| 3 | 44 ms | yes | yes |

The sockets stayed open across each restart of the object, so the object had hibernated and was not evicted with its sockets. Waking the object did not make the message slower.

## 5. Billing of idle sockets

Mode `idle`. Two sockets were open to one object from 22:52:05 to 22:57:05 UTC. The client sent one `write` at the start, then nothing for 300 s, then one `info`. `gql.sh` read `durableObjectsPeriodicGroups` from the GraphQL analytics API, by minute and by object. The analytics for these minutes appeared about 10 to 25 minutes later.

| Minute (UTC) | `activeTime` | `duration` (GB-s) | Outgoing messages |
| ---: | ---: | ---: | ---: |
| 22:52 | 64 ms | 0.0082 | 1 |
| 22:53 to 22:56 | no row | no row | |
| 22:57 | 2 ms | 0.0003 | 1 |

The object recorded no active time and no duration in the 4 minutes when its sockets were idle, so Cloudflare billed no duration for idle sockets. `duration` equals `activeTime` times 128 MB. For example, the latency object was active for 6.1 s in minute 22:52 and recorded 0.78 GB-s. The hibernation object of section 4 also had rows only in the minutes with messages.

`inboundWebsocketMsgCount` was 0 in every row, also for the objects that received hundreds of messages. So that field cannot be used to count the requests that Cloudflare bills for incoming messages.

## Estimate for a Notation deploy

The call counts come from a run of Notation's deploys with every runtime call counted (`/tmp/notation-callcount`, not kept). The counts include the store's compare-and-swap calls, which a remote store client sends in place of the public store methods. They do not include the 10 ms claim poll or the 25 ms poll of `executions.get` in `NodeDurableRuntime.run`. A remote runtime must replace both of these polls.

If each call waits for the one before it, at the median round trip of 62 ms:

| Deploy | Calls | Time added by the calls |
| :--- | ---: | ---: |
| 1 static site, create | 71 | 4.4 s |
| 1 static site, no change | 53 | 3.3 s |
| 50 static sites, create | 1,793 | 111 s |
| 50 static sites, no change | 937 | 58 s |
| 50 static sites, update | 1,489 | 92 s |

The connection adds 0.24 to 0.45 s once. Each resource adds about 1.9 s to a create and 1.1 s to a deploy with no change. Every `heap.readStep` call in these deploys had a matching `writeStep`. A local cache of the execution's steps, like `cachedHeap` in `remote-runtime.ts`, would remove the 559 `readStep` calls of the 50-site create and lower that deploy to about 76 s. These times are an upper bound. If Notation deploys resources in parallel, calls overlap on the socket, and the object answers each call in a few milliseconds. The round trip depends on the distance to the object, and a CI runner in another region will see a different time.
