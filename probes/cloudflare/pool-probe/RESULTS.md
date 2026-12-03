# Pool probe: start latency, the burst stall, and idle pool objects

Date: 2026-12-01, about 10:40 to 11:08 UTC. All Workers ran on the account's `workers.dev` subdomain, called from London.

## Summary

- **The stall is caused by Cloudflare's subrequest depth limit, not by new objects.** Each delivery that starts the next delivery from inside its own report call makes the call chain two hops deeper. After about 7 deliveries in a row on one chain, the next call fails with `Error: Subrequest depth limit exceeded`. A pool of reused objects stalls in the same way as an object per lease.
- **Starting the next delivery from a new call chain removes the stall.** A start from the dispatcher's alarm, or a delivery that runs from its own object's alarm, never stalled.
- **A new object costs about 230 ms more to start.** A reused object starts in about 22 ms, also after it has hibernated. After 3 minutes idle it starts in about 79 ms.
- **An idle pool object records no invocations and no wall time between deliveries.**

## What was deployed

| Worker | Contents |
| :--- | :--- |
| `poolprobe-min` | A minimal probe without the engine. `Disp` is a dispatcher object. `Del` is a delivery object. `Disp` starts a delivery with one RPC call `start`, and `Del` runs it under `ctx.waitUntil`: some `step` calls back to `Disp`, then one `report` call. `Disp` records every delivery in its storage. |
| `poolprobe-engine` | The real engine, from `packages/durable/dist` of branch `cloudflare-stateless-deliveries` as built in the bench worktree (`cloudflare-bench-stateless`). `LeaseDispatcher` uses `toDurableObject` unchanged. `PoolDispatcher` uses `toDurableObject` with a namespace wrapper that maps each lease name to one of 10 slot names, from an in-memory free list. The workflow is the bench's `burst` workflow: 3 steps, and the last step writes a mark to a `Marks` object. |

The code is in `min` and `engine` in this folder. The raw results were in the `out` folder of each. They were not kept.

## 1. Start latency

Method: the `Disp` object calls `start` on a `Del` object for a delivery with one step. "Start call" is the time until the `start` call resolves, measured in `Disp`. "First line" is the time from the start call until the delivery's first step call arrives back at `Disp` (same clock). "Entry" is the object's own clock at the start of `start`, minus the time of the call (two clocks, so it is approximate). 30 samples for each case. Milliseconds, median with the 90th percentile in brackets.

| Case | Start call | Start to first line | Entry | Constructor ran again |
| :--- | ---: | ---: | ---: | ---: |
| (a) new object name | 252 (363) | 252 (362) | 203 (292) | 30 of 30 |
| (a) new object name, second run | 239 (317) | 239 (316) | 192 (260) | 30 of 30 |
| (b) same object, about 0.8 s after its last delivery ended | 22 (31) | 22 (31) | 10 (15) | 0 of 30 |
| (c) same object, 20 to 25 s idle | 24 (45) | 24 (45) | 13 (19) | 30 of 30 |
| (c) same object, 61 to 63 s idle | 24 (49) | 24 (34) | 12 (20) | 30 of 30 |
| (d) same object, 186 s idle | 79 (158) | 79 (159) | 40 (98) | 30 of 30 |

- The first step arrives at the dispatcher at about the same time as the reply to `start`, so the delivery's first line runs at once after the object has been reached.
- An object that has hibernated runs its constructor again, but this costs only 2 ms at the median. The cost of a new object is about 230 ms and comes before the object's code runs: the "Entry" column holds most of it.
- After 3 minutes the cost rises to about 79 ms. This is probably the object being placed again after it was evicted from memory.
- A delivery that runs from its own object's alarm (see section 2) adds about 18 ms on a reused object: start to first line 41 (66) ms against 22 (31) ms. For a new object it changes nothing: 258 (332) ms.

## 2. The stall

### The cause

On Cloudflare a request may loop back into the Workers runtime only a limited number of times. A chain test called `Disp` → `Del` → `Disp` → … from a Worker. In 3 of 3 runs the 14th hop succeeded and the 15th failed with:

```
Error: Subrequest depth limit exceeded. This request looped back into the Workers runtime too many times.
```

A delivery's calls are part of the call chain of the `start` call that began it. When the dispatcher starts the next delivery while it handles the report of the previous delivery, the new `start` call is a child of that report call. So each delivery in a row adds two hops: `start` and the report call. In the minimal probe each slot ran 7 deliveries (perSlot counts of 6 to 7 for an object per lease), and then the 8th start failed.

In the real engine the claim loop is started by a commit. After a start call has resolved, `loop.waiting` is 0 and the pump stops. The next pump is then started by the commit of a report or a step write of a delivery, so it runs in that delivery's call chain, and the chain grows. While a start call is in flight the pump keeps running in its old chain. So with the engine the depth grows more slowly and less evenly than in the minimal probe, and the point where it fails depends on timing.

Which call fails depends on how deep the chain was at the start:

- If the `start` call fails, the dispatcher sees the error. It logs `Delivery failed without an outcome; releasing its lease for redelivery` and delivers the execution again after the redelivery delay. The burst slows down but does not stop for 60 s.
- If the `start` call succeeds and the delivery's calls back fail, the delivery cannot write a step and cannot report. It logs `Failed to report the delivery; its lease will expire and the execution will be delivered again`. The dispatcher hears nothing until the lease expires after 60 s. This is the stall that the benchmark saw. The benchmark's `Bench` object adds one hop between the caller and the dispatcher, which moves the failure from the start call to the calls back.

The benchmark searched `wrangler tail` for "fail" in lower case. The messages start with "Failed" and "Delivery failed", and `wrangler tail` also drops events under load (it showed 85 of several hundred events in one run). The messages were found with Workers Observability (`cf observability telemetry query`).

### Minimal probe, 100 executions

| Variant | Runs | Stalled | Deliveries done before the stall |
| :--- | ---: | ---: | :--- |
| Object per lease, next start from the report call | 5 | 5 | 58, 61, 62, 63, 67 |
| Pool of 10, next start from the report call | 4 | 4 | 41, 50, 52, 54 |
| Object per lease, floating promise instead of `waitUntil` | 2 | 2 | 62, 64 |
| Pool, deliveries that make no step calls (wait 200 ms, then report) | 2 | 2 | 70, 71 |
| Pool, 1 at a time | 2 | 2 | 7, 7 |
| Pool, 2 at a time | 2 | 2 | 11, 12 |
| Pool, 30 at a time (300 executions) | 2 | 2 | 167, 169 |
| Object per lease, next start from the dispatcher's alarm | 3 | 0 | all 100, last at 6.0 to 6.5 s |
| Pool, next start from the dispatcher's alarm | 3 | 0 | all 100, last at 1.9, 2.2 and 15.2 s |
| Object per lease, delivery runs from its own object's alarm | 2 | 0 | all 100, last at 3.7 and 4.1 s |
| Pool, delivery runs from its own object's alarm | 2 | 0 | all 100, last at 1.9 and 2.5 s |

In every stalled run, every open delivery had the depth error on its start call, and no step had run. The number of deliveries before the stall is about 7 for each slot, whatever the concurrency. The pool stalls a little earlier than the object per lease. The likely reason is that its starts take 22 ms instead of 250 ms, so the chains are less often broken by timing.

One run with the dispatcher's alarm took 15.2 s instead of about 2 s. The cause was not investigated; it may be the delay of an alarm set many times in a row.

### Real engine, 100 executions of the `burst` workflow, 10 at a time

"Last mark" is the time from the trigger to the last execution's last step.

| Variant | Runs | Stalled for about 60 s | Last mark |
| :--- | ---: | ---: | :--- |
| Object per lease, triggered from the Worker | 9 | 0 | 4.5 to 6.4 s |
| Pool, triggered from the Worker | 6 | 0 | 2.7 to 3.4 s |
| Object per lease, one more hop (a `Relay` object, as the bench's `Bench`) | 5 | 4 | 63.0 to 65.2 s, and 5.7 s in the run without a stall |
| Pool, one more hop | 5 | 5 | 63.0 to 69.2 s; the first 2 runs had a slot leak in the probe's pool and are not counted for time |

With 300 executions and no extra hop, the depth error also showed. The object per lease had gaps of 25 and 30 s between marks (last mark at 52 and 86 s). The pool had gaps of about 3.5 s (last mark at 10.7 and 11.3 s), where failed start calls were delivered again.

The observability logs for these runs held more than 2,000 lines of `Delivery failed without an outcome; ... Subrequest depth limit exceeded` from both dispatchers, and 30 lines of `Failed to report the delivery; ... Subrequest depth limit exceeded` from `Workflows` and `PoolWorkflows`.

### Why local `wrangler dev` did not stall

The depth limit is not enforced in the same way in local workerd. This was not tested here.

### How sure

Very sure. The error text names the cause. The chain test gives the limit directly. The count of deliveries before the stall matches two hops for each delivery. Breaking the chain with an alarm removes the stall in every run. The engine logs carry the same error, and adding one hop to the engine reproduces the benchmark's 60 s stall.

### What would fix it

The next delivery must start from a call chain that does not grow. The probe showed two ways:

- The dispatcher starts deliveries only from its alarm handler or from the trigger's request, never from inside a delivery's call. An alarm costs one alarm write for each wake.
- The delivery object runs the delivery from its own alarm: `start` stores the request and sets the alarm. This costs one row write and one alarm for each delivery, and about 18 ms of latency on a reused object.

The second way is also needed for `toService` and `toQueue` if their dispatchers start deliveries from inside a delivery's call. This was not tested here. A Queue consumer probably starts a new chain, and a service binding probably does not.

## 3. Billing of an idle pool

Three pool objects each ran a delivery of about 3 s (3 steps with 1 s between them), then idled for 65 s, then ran another delivery. Workers Observability recorded one `jsrpc` invocation for each delivery, with these wall times:

| Object | Delivery 1 | Idle | Delivery 2 |
| :--- | ---: | ---: | ---: |
| `98a3dc45…` | 3,280 ms | about 62 s, no invocation | 3,212 ms |
| `94da46d1…` | 3,342 ms | about 62 s, no invocation | 3,188 ms |
| `9033b4cf…` | 3,322 ms | about 62 s, no invocation | 3,158 ms |

Each invocation covers the `start` call and the `waitUntil` work: `start`, 3 × `step`, `report`. Nothing was recorded while the objects were idle. The latency test agrees: after 20 s idle the constructor ran again in 30 of 30 objects, so the objects had hibernated.

Limits of this check: Workers Observability gives the wall time of each invocation, not the billed duration. `events.durableObjectsInvocations` had no rows for the probe Workers within 30 minutes, so it could not be checked. The `activeTime` field of the GraphQL `durableObjectsPeriodicGroups` dataset was not read.

## What the data favours

A pool. The stall is not a reason to choose either design, because both designs stall in the same way, and the fix (start from a new call chain) is the same for both. The latency favours a pool: a reused object starts in about 22 ms against about 245 ms for a new one, at every idle time up to at least 1 minute, and in 79 ms after 3 minutes. An idle pool object showed no wall time. With a pool, the dispatcher's wait for each start call also falls from about 250 ms to about 22 ms, which is billed duration on the dispatcher.

Things that a pool must handle, seen in the probe: the claim loop can hold one lease more than `concurrency` for a while (the code says so in `renewOn`), so a pool must not fail when every slot is taken. The probe's first pool did fail with "pool exhausted" until it allowed extra slots. A stopped delivery aborts its slot's object, and the next delivery in that slot then pays the start of a new isolate.

## Clean-up

Deleted at about 11:08 UTC: the Workers `poolprobe-min` and `poolprobe-engine`. Their `workers.dev` URLs return 404. The account's list of Durable Object namespaces has no `poolprobe` entry. No Queue was created.
