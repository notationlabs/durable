# Results: the connection that a delivery gets from its dispatcher

Measured on 2026-12-31, between about 21:50 and 23:27 UTC, on deployed Workers on the Paid plan. Wrangler 4.165.0, compatibility date 2026-10-15.

`before` is the library at 8852c9b8. `after` is the library at 3c4f20c9, where the calls from a `toDurableObject` or `toService` delivery go through `DispatcherConnection`, an entrypoint in the dispatcher's Worker. Before, a delivery called the dispatcher's Durable Object directly. Both versions were deployed at the same time, as separate Workers in the same account. `inDispatcher` makes no such calls, so it is the control. The [raw results](./2026-12-31-delivery-connection-raw.md) have every figure.

## Summary

- **`toService` is slower by about 1.4 ms for each small step**, from 15.0 to 16.5 ms. For a step that returns 100 KB, it is slower by about 3.4 ms.
- **`toDurableObject` shows no difference that is larger than the noise.** The interval for a small step is −1.3 to +2.4 ms.
- **The cost rises by about 0.5% for `toService`**: from $128.38 to $129.07 for a million executions of 100 steps.
- **The control did not change**, in time or in cost.

## Time per step

The changes in the median time per step, in milliseconds, with the 95% interval of the last run. Runs 1 to 3 had 24 sets of objects, and run 4 had 72.

| Workflow | Destination | Before, run 4 | After, run 4 | Change, run 1 | Run 2 | Run 3 | Run 4 | 95% interval, run 4 |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 100 steps | `inDispatcher` | 0.15 | 0.16 | 0.00 | 0.00 | −0.01 | 0.00 | −0.01 to +0.02 |
| 100 steps | `toDurableObject` | 19.0 | 19.2 | +2.00 | −0.43 | +2.07 | +0.72 | −1.30 to +2.35 |
| 100 steps | `toService` | 15.0 | 16.5 | +4.14 | +2.61 | +0.24 | +1.42 | +0.85 to +2.53 |
| 20 steps of 100 KB | `inDispatcher` | 0.79 | 0.69 | +0.09 | +0.02 | +0.03 | 0.00 | −0.19 to +0.03 |
| 20 steps of 100 KB | `toDurableObject` | 32.5 | 31.1 | −1.42 | −2.74 | +3.14 | −3.39 | −8.45 to +1.31 |
| 20 steps of 100 KB | `toService` | 21.8 | 23.8 | +6.30 | +4.83 | +0.18 | +3.44 | +0.93 to +4.32 |

With `toService`, a caller of a one-step execution also got its result 8 ms later in run 4 (91 to 99 ms, interval +5 to +11).

The runs differ because Cloudflare places the objects of each set in different locations. In run 4, half of the `toService` sets took between 13.0 and 17.6 ms for a step before the change, which is a wider range than the change itself. So a run of 24 sets is too small to give the size of the change.

The change is the median of the differences between the two versions in each set. It can differ from the difference between the two medians.

## Cost

US dollars for a million executions, beyond the allowances of the Paid plan. Each figure is the mean of three runs, with the lowest and highest run in brackets.

| Workflow | Destination | Before | After | Change in the mean | `DispatcherConnection` CPU |
| :--- | :--- | ---: | ---: | ---: | ---: |
| One step | `inDispatcher` | 6.22 (6.21–6.22) | 6.23 (6.22–6.24) | +0.01 | 0.00 |
| 100 steps in sequence | `inDispatcher` | 107.46 (107.45–107.46) | 107.48 (107.46–107.51) | +0.02 | 0.00 |
| 20 steps of 100 KB | `inDispatcher` | 27.39 (27.39–27.40) | 27.44 (27.39–27.54) | +0.05 | 0.00 |
| 20 concurrent steps that wait 100 ms | `inDispatcher` | 28.72 (28.64–28.76) | 28.71 (28.60–28.76) | -0.01 | 0.00 |
| A parent with 5 children | `inDispatcher` | 73.93 (73.79–74.20) | 73.82 (73.80–73.85) | -0.11 | 0.00 |
| 100 three-step executions at once | `inDispatcher` | 11.91 (11.91–11.91) | 11.91 (11.91–11.91) | 0.00 | 0.00 |
| One step that waits 1 s | `inDispatcher` | 8.28 (8.14–8.36) | 8.22 (8.14–8.36) | -0.07 | 0.00 |
| One step | `toDurableObject` | 11.19 (11.16–11.25) | 11.24 (11.19–11.30) | +0.05 | 0.03 |
| 100 steps in sequence | `toDurableObject` | 130.29 (129.85–131.03) | 131.83 (130.66–133.71) | +1.54 | 0.72 |
| 20 steps of 100 KB | `toDurableObject` | 36.37 (36.13–36.81) | 37.26 (36.29–38.82) | +0.90 | 0.17 |
| 20 concurrent steps that wait 100 ms | `toDurableObject` | 36.96 (36.91–37.02) | 37.17 (37.09–37.30) | +0.21 | 0.18 |
| A parent with 5 children | `toDurableObject` | 105.50 (103.91–106.50) | 110.23 (106.26–117.96) | +4.73 | 0.44 |
| 100 three-step executions at once | `toDurableObject` | 16.08 (15.54–16.61) | 15.49 (15.27–15.74) | -0.59 | 0.04 |
| One step that waits 1 s | `toDurableObject` | 13.00 (12.95–13.04) | 13.08 (13.04–13.14) | +0.08 | 0.03 |
| One step | `toService` | 10.98 (10.98–10.98) | 11.03 (11.01–11.06) | +0.04 | 0.03 |
| 100 steps in sequence | `toService` | 128.38 (128.18–128.53) | 129.07 (129.02–129.15) | +0.69 | 0.72 |
| 20 steps of 100 KB | `toService` | 35.54 (35.47–35.58) | 35.77 (35.74–35.82) | +0.23 | 0.17 |
| 20 concurrent steps that wait 100 ms | `toService` | 36.48 (36.47–36.48) | 36.70 (36.63–36.77) | +0.22 | 0.18 |
| A parent with 5 children | `toService` | 99.68 (99.57–99.82) | 100.11 (99.96–100.37) | +0.43 | 0.40 |
| 100 three-step executions at once | `toService` | 14.67 (14.41–15.00) | 14.79 (14.44–15.36) | +0.12 | 0.04 |
| One step that waits 1 s | `toService` | 11.26 (11.23–11.30) | 11.25 (11.24–11.25) | -0.01 | 0.03 |

- **CPU time explains the increase for `toService`.** A call through the connection takes about 0.33 to 0.37 ms of CPU time, and an execution of 100 steps makes 105 calls.
- **For `toDurableObject`, most of the variation is the wall time of the `WorkflowObject` instances**, which Cloudflare bills. It varied between 1.3 and 3.2 s for an execution of 100 steps. For 100 steps, the ranges of the two versions overlap, so only the CPU time, $0.72 of the $1.54, can be put down to the change.
- **The counts did not change with the connection.** The requests to objects and the rows written are the same in both versions, apart from small differences in the bursts. One `after` run of the parent with 5 children had more requests than the others (83 instead of 73 with `toDurableObject`), which raised its mean.

## What `cost.ts` missed

`cost.ts` read the CPU time of the service and Queue Workers only. `DispatcherConnection` runs in the dispatcher's Worker, so its CPU time was not counted. `cost.ts` now counts it.

`cost.ts` also added up the CPU time of the sampled events of a short period. That sum was up to 20 times too high, and in other periods it was 0. It now multiplies the mean CPU time of a call by the number of calls that the bench counted.

## What the figures leave out

- **Requests to `DispatcherConnection` are taken to be free.** Cloudflare's pricing page says that requests through a service binding have no request fee, and its docs call `ctx.exports` a loopback service binding. The page does not name `ctx.exports`. If Cloudflare did bill these calls as Worker requests, a million executions of 100 steps would cost $31.50 more.
- **The time that the dispatcher is active with `toDurableObject` and `toService`** is not in the figures of either version. The dispatcher's clock does not move during its short calls, so the bench measures 0 ms.
- **`toQueue` and Cloudflare Workflows** were not measured. A Queue delivery does not use the connection.
- **Other cost workflows** were not run: `sleep`, `signal`, `longWait`, `waits` and `waitBurst`.

## Failures

One `toService` execution of `before` in a burst was still `running` after 120 s. This was in a cost run that was stopped and is not in the results. `before` does not have the connection, and the cause was not investigated. No request of the timing runs failed.
