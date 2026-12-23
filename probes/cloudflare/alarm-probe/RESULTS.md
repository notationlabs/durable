# Alarm probe: start deliveries only from the dispatcher's alarm

Date: 2026-12-01, about 11:20 to 12:06 UTC. All Workers ran on the account's `workers.dev` subdomain, called from London.

## Summary

- **Starting deliveries from the alarm removes the stall for all three destinations.** With the fix, no run had an expired lease, and every burst finished at the speed of its destination.
- **The simple version is not enough on its own.** If the alarm handler keeps claiming while deliveries call in, Cloudflare still raises `Subrequest depth limit exceeded` on some start calls. This happened in 2 of 19 runs of `toDurableObject` that used the pump (16 in `alarm` mode, 3 in `alarmfetch` mode). Those deliveries were started again after the redelivery delay, so there was no stall, but the chain still grows.
- **The cause: Cloudflare counts a Durable Object's outgoing call as part of the newest incoming request that is still open,** not as part of the code path that made the call. A start call that the alarm handler made after an `await` was logged by Cloudflare under a `durableDeliveryCall` invocation.
- **The version that held in every run:** the alarm handler claims and starts in its first turn, before any I/O, and then returns without claiming again. Every other path only sets the alarm. This is called "claim once" below. It had no depth error in 23 runs, up to 1,000 executions.
- **Without the fix:** `toDurableObject` (pool) stalled in 3 of 3 runs of 100. `toService` did not stall with 100 executions, but stalled in 2 of 2 runs of 300. `toQueue` never hit the depth limit.
- **The 15 s run was not reproduced.** The same minimal probe ran 17 more times and took 1.5 to 2.8 s each time. No alarm in about 4,100 alarms was late by more than 1.5 s.
- **Latency cost:** about 20 ms from a report to the next start, and 20 to 45 ms from a trigger to its start when triggers also go through the alarm. Steps inside a delivery do not change.
- **Row cost:** in a burst, the fix writes the alarm less often than today (0.7 to 1.0 writes for each delivery, against 1.6 to 1.9). For one delivery at a time it writes 1.5 more (3 against 1.5), and the alarm fires once for each delivery. One of those writes is easy to remove.

## What was deployed

| Worker | Contents |
| :--- | :--- |
| `alarmprobe` | The real engine: `packages/durable/dist` of the bench worktree (`cloudflare-bench-stateless`), copied to a folder `durable-dist`, which was not kept, and patched in `cloudflare.js` (see `patch.py`). It holds a dispatcher class for each destination and each start mode, with concurrency 10 and 1. `toDurableObject` uses a pool of 10 reused objects, as in the pool probe. `toService` uses a service binding to an entrypoint in the same Worker. `toQueue` uses the Queue `alarmprobe-deliveries`, created with `--jurisdiction eu`, and its consumer is in the same Worker. The workflow is the bench's `burst` workflow: 3 steps, and the last step writes a mark. A `Relay` object adds one hop in front of the trigger, which reproduced the stall in the pool probe. Each dispatcher keeps an event log in memory: starts, start errors, reports, step calls, lease ends, alarm writes and alarm runs. |
| `alarmprobe-alarm` | A Durable Object that tests alarm timing on its own. |
| `alarmprobe-min` | The minimal probe from `../pool-probe/min`, with a log of its alarms, to look for the 15 s run. |

The start modes:

| Mode | Who claims and starts | What other paths do |
| :--- | :--- | :--- |
| `base` | Any call, as the branch does now | – |
| `alarm` | The alarm handler and the dispatcher's `fetch`. The handler runs the existing pump: it claims again each time a start call returns. | A delivery's step write, renewal or report only makes the alarm cover what is due. A due execution sets the alarm to now + 1 ms. |
| `alarmfetch` | Only the alarm handler, with the pump | The same, and `fetch` also only sets the alarm. |
| `once` | Only the alarm handler, and only in its first turn: it claims what is due, calls `start` for each lease, and returns without waiting for the start calls | Everything else, including `fetch`, only sets the alarm. |

The code is in this folder: `w/core.js` (the Worker), `patch.py` (the change to the dispatcher), `run.sh`, `analyze.py`, `latall.py`, `late.py`, `obs.py`. The raw logs were in `out`. They were not kept.

Errors were read from Workers Observability with `obs.py`, by searching for "depth" and "fail".

## 1. Does the fix remove the stall?

Each run triggers 100 executions through the extra `Relay` hop. Concurrency is 10. "Last mark" is the time from the trigger to the last execution's last step.

### Without the fix

| Destination | Executions | Runs | Last mark (s) | Expired leases | Depth errors |
| :--- | ---: | ---: | :--- | :--- | :--- |
| `toDurableObject` (pool) | 100 | 3 | 63.1, 63.2, 63.4 | 9, 9, 8 | 30 × "Failed to report the delivery" in the delivery objects |
| `toService` | 100 | 3 | 1.3, 1.8, 1.4 | 0 | none |
| `toService` | 300 | 2 | 75.8, 74.6 | 8, 18 | 40 × "Failed to report the delivery" in the entrypoint |
| `toQueue` | 100 | 3 | 11.4, 5.5, 13.0 | 0 | none |
| `toQueue` | 300 | 4 | 22.7, 19.2, 19.0, 12.8 | 0 | none |

- `toService` hits the depth limit too, only later. Its stall is 35 s for each failed report, which is its lease.
- `toQueue` does not hit the limit. A Queue consumer starts a new call chain.
- The third pool run lost part of its in-memory log, because the dispatcher was evicted during the 60 s stall. The expired count of that run is from the part that was kept.

### With the fix

| Destination | Mode | Executions | Runs | Last mark (s) | Expired leases | Depth errors |
| :--- | :--- | ---: | ---: | :--- | :--- | :--- |
| `toDurableObject` (pool) | `alarm` | 100 | 11 | 2.9 to 3.6, and 5.6, 6.4 | 0 | 2 start calls, in 1 run |
| `toDurableObject` (pool) | `alarmfetch` | 100 | 3 | 2.8, 3.8, 3.2 | 0 | 0 |
| `toDurableObject` (pool) | `once` | 100 | 3 | 3.6, 3.4, 3.4 | 0 | 0 |
| `toService` | `alarm` | 100 | 8 | 1.9 to 3.1 | 0 | 0 |
| `toService` | `alarmfetch` | 100 | 3 | 5.5, 2.9, 4.1 | 0 | 0 |
| `toService` | `once` | 100 | 3 | 2.8, 2.3, 2.9 | 0 | 0 |
| `toQueue` | `alarm` | 100 | 8 | 7.0 to 13.0 | 0 | 0 |
| `toQueue` | `alarmfetch` | 100 | 3 | 8.7, 6.2, 6.7 | 0 | 0 |
| `toQueue` | `once` | 100 | 3 | 6.4, 5.7, 4.8 | 0 | 0 |
| `toDurableObject` (pool) | `alarm` | 300 | 4 | 10.9, 7.7, 10.9, 8.0 | 0 | 14 start calls, in 1 run |
| `toDurableObject` (pool) | `once` | 300 | 2 | 7.7, 9.5 | 0 | 0 |
| `toService` | `alarm` | 300 | 3 | 6.7, 7.6, 8.1 | 0 | 0 |
| `toService` | `once` | 300 | 3 | 6.8, 8.0, 7.4 | 0 | 0 |
| `toQueue` | `alarm` | 300 | 2 | 18.5, 77.1 | 0 | 0 |
| `toQueue` | `once` | 300 | 5 | 111.7, 28.9, 60.0, 15.1, 14.1 | 0 | 0 |
| `toDurableObject` (pool) | `alarm` | 1,000 | 1 | 26.9 | 0 | 0 |
| `toDurableObject` (pool) | `once` | 1,000 | 2 | 28.7, 35.0 | 0 | 0 |
| `toService` | `alarm` | 1,000 | 1 | 32.4 | 0 | 0 |
| `toService` | `once` | 1,000 | 2 | 21.9, 25.4 | 0 | 0 |

Notes:

- With the fix, `toService` takes about 2.5 s for 100 executions instead of about 1.5 s. Each round of starts waits for an alarm. The pool takes about 3.4 s, against 2.7 to 3.4 s for the pool without the extra hop in the pool probe.
- The slow `toQueue` runs of 300 (60 to 112 s) came from the Queue, not from the dispatcher. In those runs many messages took 3 to 36 s from `send` to the consumer's first call. The slowest single message took 35.6 s. In the same period an `alarm` run was also slow (77 s). Runs of `base` and `once` taken in turn a few minutes later took 19.0 and 12.8 s (`base`) and 15.1 and 14.1 s (`once`).
- The depth errors in `alarm` mode were on start calls. The dispatcher saw each error, released the lease, and the execution was delivered again. So they did not cause a stall, but they show that the chain still grows in that mode.

### Why `alarm` mode still hits the limit

Cloudflare logged the start errors of the `alarm` mode under an invocation with `rpcMethod: durableDeliveryCall`, a step write of a delivery. But the code that made those start calls was the alarm handler's pump. Each error happened 60 to 84 ms into an alarm handler, after the pump had waited for earlier start calls to return.

So in a Durable Object, Cloudflare counts an outgoing call as part of the newest incoming request that is still open. It does not follow the code path that made the call. While the pump waits, step writes and reports arrive. When the pump then calls `start`, that call belongs to one of those step writes. The new delivery is then one level deeper than the delivery that made the step write, and the chain grows as before, only more slowly.

The `once` mode avoids this. When the alarm handler starts, it is the newest open request. It claims and calls `start` before any I/O, so no other request can arrive in between, and every start call belongs to the alarm. After that, the handler makes no more start calls.

The pool probe's minimal "alarm" variant worked for the same reason: its handler called every `start` in its first turn.

## 2. Why did one run take 15 s?

The cause was not found, and the slow run did not happen again.

- **The same code again:** the minimal probe with "start from the alarm" ran 17 more times and took 1.5 to 2.8 s each time. Each run fired 25 to 35 alarms. No alarm handler was retried and none threw. In the first 7 runs the alarm log was lost, because the object hibernated before it was read. The next 10 runs saved the log to storage.
- **The engine:** about 60 runs with alarms, in all modes. Apart from Queue latency, the slowest run of 100 took 6.4 s. In that run every alarm fired about 200 ms after it was set, instead of the usual 50 ms. The run of 5.6 s had one alarm that fired 852 ms late.
- **Alarm timing over all runs:** "Late" means the time from `setAlarm(now + 1)`, or from the end of the previous handler if that came later, until the handler began.

  | Mode | Alarms | Median | 90th percentile | 99th percentile | Most |
  | :--- | ---: | ---: | ---: | ---: | ---: |
  | `alarm` and `alarmfetch` | 1,625 | 47 ms | 93 ms | 222 ms | 1,480 ms |
  | `once` | 2,491 | 48 ms | 80 ms | 133 ms | 495 ms |

  For one delivery at a time, on an idle dispatcher, an alarm fired 15 to 25 ms after it was set.

- **Alarms set inside the handler** (the `alarmprobe-alarm` Worker): an alarm set to `Date.now()`, to `Date.now() + 1`, or to the handler's own scheduled time fired 15 to 45 ms later. This was 12 times for each case, and 6 times for the scheduled time. No minute-long delay was seen.
- **Alarms set while the handler runs:** a handler that waited 400 ms was poked 12 times from outside with `setAlarm(Date.now())`. Each new alarm fired 100 to 315 ms after it was set, right after the running handler ended. Cloudflare runs one handler at a time, and an alarm that is set again before it fires replaces the earlier one. No alarm was lost.

What is left: Cloudflare's alarm delay varies between objects and over time (one run had every alarm about 200 ms late, and the most seen was 1.5 s). A 15 s run would need more than that. One cause that fits 15 s is a handler that throws three times, because Cloudflare retries an alarm after 2, 4 and 8 s. But the minimal probe's handler catches errors from `start`, and no retry was seen in 10 logged runs. The run is 1 of 20 for that code and 0 of about 60 for the engine.

## 3. What does the alarm cost in latency?

Concurrency 1, 6 executions in a row, with no `Relay`. "Report to next start" is the time from a delivery's report arriving at the dispatcher to the dispatcher's next `start` call. Medians, with the 90th percentile in brackets, in milliseconds. 3 runs for each row.

| Destination | `base` | `alarm` | `once` |
| :--- | ---: | ---: | ---: |
| `toDurableObject` (pool) | 0 (0) | 20 (24) | 26 (30) |
| `toService` | 0 (0) | 18 (33) | 19 (24) |
| `toQueue` | 0 (0) | 19 (29) | 23 (27) |

In a burst the alarm waits longer, about 48 ms at the median (see the table in section 2), because the dispatcher is busy.

One execution of the 3-step workflow, 4 runs for each row. "Trigger to start" is the time from the trigger's `fetch` arriving at the dispatcher to the `start` call. "End to end" runs to the report. Milliseconds, median.

| Destination | Mode | Trigger to start | End to end |
| :--- | :--- | ---: | ---: |
| `toDurableObject` (pool) | `base` / `alarm` | 0 | 600 / 597 |
| `toDurableObject` (pool) | `alarmfetch` / `once` | 22 / 19 | 477 / 371 |
| `toService` | `base` / `alarm` | 0 | 123 / 126 |
| `toService` | `alarmfetch` / `once` | 28 / 22 | 132 / 176 |
| `toQueue` | `base` / `alarm` | 0 | 3,058 / 1,500 |
| `toQueue` | `alarmfetch` / `once` | 45 / 31 | 996 / 1,690 |

- With `base` and `alarm`, `fetch` starts the delivery itself, so the trigger costs nothing. With `alarmfetch` and `once`, the trigger costs one alarm: 19 to 45 ms.
- The end-to-end times of the pool and the Queue vary more than the alarm's cost. Each run used a new dispatcher, so each pool delivery started a new object (about 200 to 400 ms), and the Queue added 0.1 to 5 s.
- **Step to step does not change.** The time between a delivery's step calls had a median of 25 to 40 ms for the pool, 13 to 26 ms for `toService` and 39 to 71 ms for `toQueue`, in every mode. Steps inside a delivery never wait for the alarm.

## 4. What does it cost in rows?

Each alarm write is billed as a row written. Each alarm that fires is also one request to the dispatcher. The table counts alarm writes (`setAlarm` and `deleteAlarm`) and alarms fired, for each delivery.

| Case | Mode | Alarm writes for each delivery | Alarms fired for each delivery |
| :--- | :--- | ---: | ---: |
| Burst of 100, pool (these runs stalled) | `base` | 1.6 | 0.1 |
| Burst of 100 to 1,000, pool | `alarm` | 0.9 to 1.05 | 0.16 |
| Burst, pool | `once` | 0.9 to 1.0 | 0.33 |
| Burst, `toService` | `base` | 1.8 to 1.9 | 0 |
| Burst, `toService` | `alarm` | 0.5 to 0.9 | 0.2 to 0.3 |
| Burst, `toService` | `once` | 0.7 to 0.8 | 0.25 |
| Burst, `toQueue` | `base` | 1.8 to 1.9 | 0 |
| Burst, `toQueue` | `alarm` | 0.5 to 1.4 | 0.12 |
| Burst, `toQueue` | `once` | 1.8 to 1.9 | 0.6 |
| 6 in a row, concurrency 1, any destination | `base` | 1.5 | 0 |
| 6 in a row, concurrency 1, any destination | `alarm` | 2.67 | 0.83 |
| 6 in a row, concurrency 1, any destination | `once` | 3.0 | 1.0 |
| One execution alone, any destination | `base` / `alarm` | 1.0 | 0 |
| One execution alone, any destination | `alarmfetch` / `once` | 3.0 | 1.0 |

- In a burst, many reports share one alarm, and the fix writes the alarm less often than `base` does. The `base` mode writes more because each claim in a delivery's call sets the alarm again.
- When deliveries run one at a time, the fix costs about 1.5 more alarm writes and one more alarm for each delivery. A lone trigger costs 2 more writes and one alarm.
- **One write in each alarm can be removed.** At the start of the handler the code sets `armedAt` to null. The claim's commit then calls `arm()`, which writes the alarm before the claim is counted, and the handler writes it again after the claim. In `once` mode a lone execution writes: the wake (now + 1 ms), the claim's commit, and the end of the lease. Without the middle write the cost is 2 writes for each delivery, against 1 today for a lone execution and 1.5 for a chain.

## What the build should do

1. **Start remote deliveries only from the alarm handler, in its first turn.** The handler claims what is due and calls `start` for each lease, with no `await` on I/O before the calls. It does not claim again in the same run: no pump that waits for start calls and then claims again. It need not wait for the start calls to return. A failed start call settles the lease as now, and the settle only sets the alarm.
2. **Every other path only sets the alarm:** the trigger's `fetch`, a step write, a renewal, `durableBeginDelivery`, a report, and `onSlotFreed`. If something is due and a slot is free, set the alarm to now + 1 ms (never to the clock itself, as the code already says).
3. **Triggers go through the alarm too.** It costs 20 to 45 ms for each trigger. A start from `fetch` is only safe if it is made in the same turn that the request arrived, and `fetch` reads its body first. A trigger can also come from a deep chain, such as a workflow in another Worker.
4. **Do not write the alarm from the claim's commit inside the handler.** Write it once after the claim. This saves one write for each alarm.
5. `inDispatcher` deliveries make no calls back to the dispatcher, so their pump can stay as it is. A dispatcher with both kinds of route needs the rule above for the remote routes.
6. Add a test that runs 300 or more executions with an extra hop in front, on a deployed Worker. Local workerd does not enforce the depth limit in the same way, and 100 executions were not enough to show the limit for `toService` or for the `alarm` mode.

If the cost of one alarm for each delivery matters for workflows that run one at a time, the other way from the pool probe is still open: the delivery object runs its delivery from its own alarm. That only works for `toDurableObject`. `toService` has no alarm, so the dispatcher must break the chain for it, and the dispatcher's alarm is the way to do that.

## How sure

- That the fix removes the stall: very sure. There were 0 expired leases in 70 runs with the fix, against a 60 s stall in 3 of 3 pool runs and a 35 s stall in 2 of 2 `toService` runs of 300 without it.
- That `once` mode stops the chain from growing: fairly sure. There were 0 depth errors in 23 runs and about 7,900 deliveries, against 16 errors in 2 of 16 runs of the pool in `alarm` mode. The reason, that Cloudflare counts a call as part of the newest open request, is inferred from the invocation that Cloudflare logged the errors under. It is not documented.
- That the 15 s run came from Cloudflare's alarm timing: not sure. It was not reproduced.

## Clean-up

Deleted at about 12:06 UTC: the Workers `alarmprobe`, `alarmprobe-alarm` and `alarmprobe-min`, and the Queue `alarmprobe-deliveries` (its consumer was removed first). Their `workers.dev` URLs return 404. The account's list of Durable Object namespaces has no `alarmprobe` entry. The branch `cloudflare-stateless-deliveries`, the main repository and the bench worktree were not changed.
