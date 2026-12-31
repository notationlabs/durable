# Cloudflare probes

These probes observe how Cloudflare's platform behaves. They do not test Notation Durable. Each `RESULTS.md` is a dated observation of Cloudflare's behaviour on the day of the run. Cloudflare can change this behaviour at any time, so a result can become wrong without any change in this repository.

The probes are not part of `pok test` or CI. To run a probe, you need a Cloudflare account. You deploy the probe's Workers with Wrangler, call them with the scripts, and delete the Workers afterwards.

## What each probe observes

`pool-probe` ran on 2026-12-01. It observes:

- Cloudflare's subrequest depth limit. A chain of Durable Object calls fails at the 15th hop with `Subrequest depth limit exceeded`.
- The start latency of a new Durable Object and of a reused Durable Object, after different idle times.
- Whether an idle Durable Object records invocations or wall time between deliveries.

`alarm-probe` ran on 2026-12-01. It observes:

- That a Durable Object's outgoing call counts as part of the newest incoming request that is still open, for the subrequest depth limit.
- That deliveries started in the first turn of the dispatcher's alarm handler do not hit the depth limit.
- How late Cloudflare fires an alarm, and what happens to an alarm that is set while the alarm handler runs.

`ws-probe` ran on 2026-12-03. It observes:

- The latency of a message with a SQL write on a hibernating WebSocket, against an HTTP POST, and the time to open the socket.
- That a Worker sees the `Authorization` header of a WebSocket upgrade from Node 22 and Bun.
- Which of a data row and a reply row are committed when the object is reset or a statement fails.
- That a message reaches a hibernated object, and that the object can send to its other sockets.
- That an object with idle sockets records no active time.

`rollback-probe` ran on 2026-12-04. Unlike the other probes, it tests Notation Durable: it runs the tests of `test/cloudflare-e2e/remote` against a runtime object deployed on Cloudflare. It observes:

- That `storage.transaction` undoes the writes of each runtime method that writes, when the reply row write throws and when the commit fails.
- That wakes, stored replies, large replies and the size limit of replies behave on Cloudflare as in local workerd.
- That the runtime conformance suites pass over WebSockets to the deployed Worker.

`rollback-probe/RESULTS.md` says how to deploy and run it.

`connection-probe` ran on 2026-12-31. It observes:

- That a stub from `ctx.exports`, which a Durable Object passes to another Worker, still works after the object is reset or its Worker is deployed again.
- How many calls an invocation can make through such a stub on the Workers Free plan.

The raw output of `ws-probe` was not kept either, but `ws-probe/RESULTS.md` holds its numbers. Deploy it with `wrangler deploy --var KEY:<key>`, and put `<account-id>` in `gql.sh`.

## Before you deploy

The scripts and the Wrangler configs hold two placeholders:

- `<subdomain>` is the `workers.dev` subdomain of your account.
- `<key>` is a shared key that each Worker checks on every request. Choose a random value and put the same value in the scripts, in the Wrangler configs and in `alarm-probe/a/worker.js`, which holds the key in its code.

The raw output of the runs (the `out` folders) was not kept. The scripts write new output to an `out` folder next to them, so create that folder first.

## What can be run again

`pool-probe/min`, `alarm-probe/min` and `alarm-probe/a` do not use the library. You can deploy them as they are with `wrangler deploy` in their folder.

`pool-probe/engine` and `alarm-probe/w` use the built library, and they cannot be run again as they are:

- `pool-probe/engine/worker.js` imports `packages/durable/dist` of this repository. The probe ran against the library at commit `f017777`. The library has changed since then, so the current build does not reproduce the probe.
- `alarm-probe/w/core.js` imports a copy of the built library in `alarm-probe/durable-dist`, which was not kept. `alarm-probe/patch.py` changed that copy's `cloudflare.js` to add the start modes. `patch.py` replaces exact strings and fails if a string is not found, so it only works on the build that it was written for. That build was most likely the library at commit `f017777`, but this was not checked. `alarm-probe/gen.py` writes `w/worker.js` and `w/wrangler.jsonc`.

The scripts `obs.py` and `tq.py` read Workers Observability with the `cf` CLI, so they need `cf auth login` for the same account.
