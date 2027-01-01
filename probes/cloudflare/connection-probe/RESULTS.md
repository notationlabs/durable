# Connection probe: a stub from `ctx.exports` that outlives its Durable Object

Date: 2026-12-31. The Workers ran on the Workers Free plan from about 20:50 to 21:05 UTC, and on the Workers Paid plan from about 21:40 to 21:50 UTC. They were called from London.

## Summary

- **The stub works after the Durable Object that sent it is reset.** This was the same when the receiver was a `WorkerEntrypoint` in another Worker when it was another Durable Object, and when it was a Worker from the Worker Loader. No call failed.
- **The stub also works after a new version of both Workers is deployed**, while the receiver is still running.
- **On the Free plan, one invocation can make 50 calls through the stub.** It can make 1,000 calls to a Durable Object through a namespace binding. The calls after that fail with `Too many subrequests by single Worker invocation`.
- **On the Paid plan, one invocation can make 10,000 calls**, through the stub or through a namespace binding.
- **Cloudflare's documented limit of 32 Worker invocations for each request did not apply** to these calls.
- **In local workerd, a Worker from `LOADER.load` stops when the Durable Object that loaded it is reset. A Worker from `LOADER.get` does not.** On Cloudflare, both continued. `LOADER.get` with a new ID works in both places.

## What was deployed

`dispatcher.js` has a Durable Object `Dispatcher` and a `WorkerEntrypoint` called `Connection`. `Dispatcher.start` makes a stub with `ctx.exports.Connection({ props: { id, run } })` and passes it as an RPC argument to the receiver. `Connection` reads `props`, gets a new stub of the `Dispatcher` and saves a row. The row has the ID of the running `Dispatcher` instance, which changes on every reset.

The receivers are `Delivery` and `Objects` in `delivery.js`, and `loaded.txt`, which a Worker Loader runs. Each returns from the RPC call at once, and makes its calls one after another under `ctx.waitUntil`.

`run.sh` starts a run, resets the `Dispatcher` with `ctx.abort`, and prints the rows of each instance.

## 1. After a reset

Each run made 40 calls. In the Worker Loader runs on Cloudflare there was one call every 500 ms, and the reset was 6 s after the start. In the other runs there was one every 200 or 250 ms, and the reset was 3 s after the start.

| Receiver | Where | Calls before the reset | Calls after the reset |
| :--- | :--- | ---: | ---: |
| `WorkerEntrypoint` | Cloudflare | 12 | 28 |
| Durable Object | Cloudflare | 13 | 27 |
| `LOADER.get`, with a new ID | Cloudflare | 12 | 28 |
| `LOADER.load` | Cloudflare | 12 | 28 |
| `WorkerEntrypoint` | Local | 15 | 25 |
| `LOADER.get`, with a new ID | Local | 15 | 25 |
| `LOADER.load` | Local | 15 | 0 |

## 2. After a deploy

Both Workers were deployed again during the runs. The Durable Object receiver made all of its 40 calls, to three instances of the `Dispatcher`. The `WorkerEntrypoint` reached the limit of 50 calls after 16 s, and none of the 50 calls failed.

## 3. How many calls an invocation can make

On the Free plan, each run tried to make 1,200 calls without a pause, one after another.

| Calls | `WorkerEntrypoint` | Durable Object |
| :--- | ---: | ---: |
| Through the connection | 50 | 50 |
| Through a namespace binding (`DIRECT=1`) | 1,000 | 1,000 |
| On an object that one call to the connection returned (`SESSION=1`) | 1,000 | 731 when the report was read |

With `SESSION=1`, a reset made the call that was running at the time fail. The later calls succeeded.

On the Paid plan, each run tried to make 12,000 calls, 50 at a time (`PARALLEL=50`), because a `WorkerEntrypoint` is stopped 30 s after its call returns.

| Calls | `WorkerEntrypoint` | Durable Object | `LOADER.get` |
| :--- | ---: | ---: | ---: |
| Through the connection | 10,000 | 10,000 | 10,000 |
| Through a namespace binding (`DIRECT=1`) | 10,000 | 10,000 | – |
| On an object that one call to the connection returned (`SESSION=1`) | 10,000 | – | – |

Cloudflare documents 10,000 as the default. The limit can be raised in the Wrangler config.

## 4. How a namespace in `ctx.exports` can be recognised

`Dispatcher.names` lists `ctx.exports`. A service stub answers to every method name, so `"idFromString" in stub` is true for it. `idFromString` throws for the ID of another class of the same Worker.
