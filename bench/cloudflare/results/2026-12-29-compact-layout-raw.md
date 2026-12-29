# Raw results of the compact layout, 2026-12-29

Released version 0.12.1 (`before`) and the code of this change (`after`), deployed at the same time as separate Workers and measured in parallel. Wrangler 4.165.0. The estimates use the prices in `cost.ts`, without storage and without CPU time.

## Billed usage of one execution

`inline` is `inDispatcher`, `object` is `toDurableObject`, `service` is `toService` and `queue` is `toQueue`. Rows include alarm writes. One run in each new object came first and is not counted, because it creates the tables.

| System | Workflow | Rows before | Rows after | Read before | Read after | $/M before | $/M after |
|---|---|--:|--:|--:|--:|--:|--:|
| inline | start | 13.0 | 6.0 | 40 | 51 | 13.21 | 6.22 |
| inline | chain | 114.0 | 107.0 | 242 | 241 | 114.41 | 107.41 |
| inline | sleep | 59.7 | 41.0 | 520 | 558 | 61.34 | 42.68 |
| inline | fanout | 35.0 | 28.0 | 88 | 95 | 35.41 | 28.42 |
| inline | signal | 29.0 | 16.0 | 92 | 103 | 29.42 | 16.44 |
| inline | children | 122.0 | 72.0 | 318 | 968 | 122.50 | 73.19 |
| inline | burst | 15.0 | 11.6 | 111 | 202 | 15.30 | 11.91 |
| object | start | 15.0 | 10.0 | 25 | 44 | 16.17 | 11.16 |
| object | chain | 116.0 | 111.0 | 447 | 574 | 137.50 | 130.49 |
| object | sleep | 61.0 | 45.0 | 474 | 505 | 68.82 | 52.64 |
| object | fanout | 37.0 | 32.0 | 100 | 146 | 41.90 | 36.94 |
| object | signal | 33.0 | 22.0 | 65 | 89 | 35.95 | 25.08 |
| object | children | 129.7 | 91.7 | 297 | 732 | 141.93 | 104.49 |
| object | burst | 15.6 | 13.3 | 104 | 219 | 17.43 | 15.36 |
| service | start | 15.0 | 10.0 | 25 | 45 | 15.93 | 10.95 |
| service | chain | 116.0 | 111.0 | 419 | 659 | 132.47 | 127.71 |
| service | sleep | 61.0 | 45.0 | 467 | 508 | 66.87 | 50.91 |
| service | fanout | 37.0 | 32.0 | 97 | 143 | 41.30 | 36.34 |
| service | signal | 33.0 | 22.0 | 66 | 87 | 35.47 | 24.49 |
| service | children | 128.0 | 89.0 | 288 | 687 | 137.59 | 98.99 |
| service | burst | 15.4 | 13.0 | 87 | 143 | 16.61 | 14.18 |
| queue | start | 18.0 | 12.0 | 171 | 147 | 20.42 | 14.40 |
| queue | chain | 119.0 | 113.0 | 659 | 859 | 137.06 | 131.26 |
| queue | sleep | 79.0 | 57.0 | 583 | 641 | 93.08 | 71.14 |
| queue | fanout | 40.0 | 34.0 | 311 | 303 | 45.86 | 39.85 |
| queue | signal | 33.7 | 22.0 | 123 | 109 | 38.09 | 26.41 |
| queue | children | 152.7 | 104.7 | 479 | 963 | 171.95 | 124.43 |
| queue | burst | 18.9 | 16.2 | 192 | 271 | 21.56 | 18.93 |

A live object that moved from 0.12.1 to this version wrote 6 rows for `start`, 41 for `sleep`, 18 for `signal` and 72.4 for `children`. The signal costs 2 more than in a new object, because a migrated database keeps its earlier store tables.

## Speed

Each scenario ran as its own process. The first table is the median and the second the 90th percentile. All reported failures were rate limits on creating Cloudflare Workflows instances.

### start, before

| Workflow | Measured | Cloudflare Workflows | `inDispatcher` | `toDurableObject` | `toService` | `toQueue` |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: |
| One step | Trigger call returns | 261 ms | 25 ms | 37 ms | 47 ms | 40 ms |
|  | Trigger to the step function starting | 586 ms | 23 ms | 48 ms | 52 ms | 259 ms |
|  | Trigger to the caller holding the result | 771 ms | 37 ms | 109 ms | 115 ms | 343 ms |

| Workflow | Measured | Cloudflare Workflows | `inDispatcher` | `toDurableObject` | `toService` | `toQueue` |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: |
| One step | Trigger call returns | 308 ms | 28 ms | 50 ms | 58 ms | 53 ms |
|  | Trigger to the step function starting | 821 ms | 26 ms | 76 ms | 65 ms | 701 ms |
|  | Trigger to the caller holding the result | 1.00 s | 47 ms | 168 ms | 131 ms | 788 ms |

### start, after

| Workflow | Measured | Cloudflare Workflows | `inDispatcher` | `toDurableObject` | `toService` | `toQueue` |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: |
| One step | Trigger call returns | 279 ms | 23 ms | 45 ms | 38 ms | 46 ms |
|  | Trigger to the step function starting | 906 ms | 22 ms | 53 ms | 46 ms | 233 ms |
|  | Trigger to the caller holding the result | 1.25 s | 36 ms | 125 ms | 98 ms | 356 ms |

| Workflow | Measured | Cloudflare Workflows | `inDispatcher` | `toDurableObject` | `toService` | `toQueue` |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: |
| One step | Trigger call returns | 325 ms | 32 ms | 54 ms | 55 ms | 62 ms |
|  | Trigger to the step function starting | 1.54 s | 31 ms | 72 ms | 67 ms | 633 ms |
|  | Trigger to the caller holding the result | 1.88 s | 52 ms | 166 ms | 142 ms | 752 ms |

### chain, before

| Workflow | Measured | Cloudflare Workflows | `inDispatcher` | `toDurableObject` | `toService` | `toQueue` |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: |
| 100 steps in sequence | Time per step | 26 ms | 0.21 ms | 22 ms | 18 ms | 45 ms |

| Workflow | Measured | Cloudflare Workflows | `inDispatcher` | `toDurableObject` | `toService` | `toQueue` |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: |
| 100 steps in sequence | Time per step | 34 ms | 0.35 ms | 26 ms | 21 ms | 54 ms |

### chain, after

| Workflow | Measured | Cloudflare Workflows | `inDispatcher` | `toDurableObject` | `toService` | `toQueue` |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: |
| 100 steps in sequence | Time per step | 27 ms | 0.17 ms | 19 ms | 15 ms | 51 ms |

| Workflow | Measured | Cloudflare Workflows | `inDispatcher` | `toDurableObject` | `toService` | `toQueue` |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: |
| 100 steps in sequence | Time per step | 31 ms | 0.25 ms | 27 ms | 23 ms | 54 ms |

### payload, before

| Workflow | Measured | Cloudflare Workflows | `inDispatcher` | `toDurableObject` | `toService` | `toQueue` |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: |
| 20 steps that each return 100 KB | Time per step | 34 ms | 1.5 ms | 35 ms | 23 ms | 121 ms |

| Workflow | Measured | Cloudflare Workflows | `inDispatcher` | `toDurableObject` | `toService` | `toQueue` |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: |
| 20 steps that each return 100 KB | Time per step | 41 ms | 1.8 ms | 41 ms | 27 ms | 182 ms |

### payload, after

| Workflow | Measured | Cloudflare Workflows | `inDispatcher` | `toDurableObject` | `toService` | `toQueue` |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: |
| 20 steps that each return 100 KB | Time per step | 39 ms | 1.2 ms | 32 ms | 22 ms | 140 ms |

| Workflow | Measured | Cloudflare Workflows | `inDispatcher` | `toDurableObject` | `toService` | `toQueue` |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: |
| 20 steps that each return 100 KB | Time per step | 50 ms | 2.0 ms | 35 ms | 26 ms | 226 ms |

### sleep, before

| Workflow | Measured | Cloudflare Workflows | `inDispatcher` | `toDurableObject` | `toService` | `toQueue` |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: |
| 5 sleeps of 1 s | Time beyond 1 s until the next step starts | 34 ms | 31 ms | 72 ms | 55 ms | 647 ms |

| Workflow | Measured | Cloudflare Workflows | `inDispatcher` | `toDurableObject` | `toService` | `toQueue` |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: |
| 5 sleeps of 1 s | Time beyond 1 s until the next step starts | 53 ms | 36 ms | 111 ms | 79 ms | 4.70 s |

### sleep, after

| Workflow | Measured | Cloudflare Workflows | `inDispatcher` | `toDurableObject` | `toService` | `toQueue` |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: |
| 5 sleeps of 1 s | Time beyond 1 s until the next step starts | 39 ms | 28 ms | 53 ms | 55 ms | 475 ms |

| Workflow | Measured | Cloudflare Workflows | `inDispatcher` | `toDurableObject` | `toService` | `toQueue` |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: |
| 5 sleeps of 1 s | Time beyond 1 s until the next step starts | 53 ms | 33 ms | 100 ms | 68 ms | 3.78 s |

### fanout, before

| Workflow | Measured | Cloudflare Workflows | `inDispatcher` | `toDurableObject` | `toService` | `toQueue` |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: |
| 20 concurrent steps that each wait 100 ms | Time beyond 100 ms until the next step starts | 121 ms | 8.0 ms | 94 ms | 76 ms | 164 ms |

| Workflow | Measured | Cloudflare Workflows | `inDispatcher` | `toDurableObject` | `toService` | `toQueue` |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: |
| 20 concurrent steps that each wait 100 ms | Time beyond 100 ms until the next step starts | 133 ms | 10 ms | 153 ms | 94 ms | 230 ms |

### fanout, after

| Workflow | Measured | Cloudflare Workflows | `inDispatcher` | `toDurableObject` | `toService` | `toQueue` |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: |
| 20 concurrent steps that each wait 100 ms | Time beyond 100 ms until the next step starts | 113 ms | 8.5 ms | 129 ms | 71 ms | 249 ms |

| Workflow | Measured | Cloudflare Workflows | `inDispatcher` | `toDurableObject` | `toService` | `toQueue` |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: |
| 20 concurrent steps that each wait 100 ms | Time beyond 100 ms until the next step starts | 138 ms | 17 ms | 141 ms | 85 ms | 335 ms |

### signal, before

| Workflow | Measured | Cloudflare Workflows | `inDispatcher` | `toDurableObject` | `toService` | `toQueue` |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: |
| A wait for a signal from outside | Signal sent to the next step starting | 40 ms | 16 ms | 97 ms | 58 ms | 455 ms |

| Workflow | Measured | Cloudflare Workflows | `inDispatcher` | `toDurableObject` | `toService` | `toQueue` |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: |
| A wait for a signal from outside | Signal sent to the next step starting | 48 ms | 38 ms | 126 ms | 64 ms | 1.18 s |

### signal, after

| Workflow | Measured | Cloudflare Workflows | `inDispatcher` | `toDurableObject` | `toService` | `toQueue` |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: |
| A wait for a signal from outside | Signal sent to the next step starting | 37 ms | 24 ms | 70 ms | 62 ms | 593 ms |

| Workflow | Measured | Cloudflare Workflows | `inDispatcher` | `toDurableObject` | `toService` | `toQueue` |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: |
| A wait for a signal from outside | Signal sent to the next step starting | 51 ms | 34 ms | 116 ms | 77 ms | 6.29 s |

### children, before

| Workflow | Measured | Cloudflare Workflows | `inDispatcher` | `toDurableObject` | `toService` | `toQueue` |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: |
| A parent that runs 5 one-step children | Children started to all results joined | 962 ms | 34 ms | 301 ms | 221 ms | 843 ms |

| Workflow | Measured | Cloudflare Workflows | `inDispatcher` | `toDurableObject` | `toService` | `toQueue` |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: |
| A parent that runs 5 one-step children | Children started to all results joined | 11.05 s | 41 ms | 338 ms | 255 ms | 953 ms |

### children, after

| Workflow | Measured | Cloudflare Workflows | `inDispatcher` | `toDurableObject` | `toService` | `toQueue` |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: |
| A parent that runs 5 one-step children | Children started to all results joined | 1.20 s | 36 ms | 270 ms | 243 ms | 845 ms |

| Workflow | Measured | Cloudflare Workflows | `inDispatcher` | `toDurableObject` | `toService` | `toQueue` |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: |
| A parent that runs 5 one-step children | Children started to all results joined | 1.50 s | 70 ms | 306 ms | 252 ms | 1.23 s |

### burst, before

| Workflow | Measured | Cloudflare Workflows | `inDispatcher` | `toDurableObject` | `toService` | `toQueue` |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: |
| 100 three-step executions triggered at once | Trigger calls return | 831 ms | 182 ms | 117 ms | 127 ms | 147 ms |
|  | Trigger to the median execution's last step | 969 ms | 498 ms | 1.47 s | 1.67 s | 3.67 s |
|  | Trigger to the last execution's last step | 4.11 s | 806 ms | 2.88 s | 2.84 s | 6.52 s |

| Workflow | Measured | Cloudflare Workflows | `inDispatcher` | `toDurableObject` | `toService` | `toQueue` |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: |
| 100 three-step executions triggered at once | Trigger calls return | 939 ms | 283 ms | 221 ms | 221 ms | 257 ms |
|  | Trigger to the median execution's last step | 3.73 s | 584 ms | 1.65 s | 2.02 s | 11.02 s |
|  | Trigger to the last execution's last step | 4.95 s | 1.02 s | 3.08 s | 3.36 s | 31.18 s |

### burst, after

| Workflow | Measured | Cloudflare Workflows | `inDispatcher` | `toDurableObject` | `toService` | `toQueue` |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: |
| 100 three-step executions triggered at once | Trigger calls return | 797 ms | 178 ms | 119 ms | 102 ms | 118 ms |
|  | Trigger to the median execution's last step | 1.24 s | 405 ms | 1.84 s | 1.08 s | 6.94 s |
|  | Trigger to the last execution's last step | 6.24 s | 669 ms | 3.46 s | 1.93 s | 15.99 s |

| Workflow | Measured | Cloudflare Workflows | `inDispatcher` | `toDurableObject` | `toService` | `toQueue` |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: |
| 100 three-step executions triggered at once | Trigger calls return | 964 ms | 210 ms | 143 ms | 142 ms | 239 ms |
|  | Trigger to the median execution's last step | 4.62 s | 456 ms | 2.52 s | 1.21 s | 14.53 s |
|  | Trigger to the last execution's last step | 8.03 s | 736 ms | 4.70 s | 2.28 s | 26.66 s |

## Bursts of 1,000 executions with `inDispatcher`

Milliseconds, sorted. Two of the 12 `before` runs gave no result.

```json
{"side":"before","runs":10,"done":10000,"expiredOrLost":0,"accepted":[1282,1316,1335,1379,1438,1507,1571,1619,1681,1876],"median":[3475,3659,3671,3826,4221,4677,4747,4965,5633,6046],"last":[5953,6351,6378,6605,7371,8383,8659,8666,9666,10861]}
{"side":"after","runs":12,"done":12000,"expiredOrLost":0,"accepted":[1267,1316,1384,1409,1421,1431,1551,1563,1575,1631,1635,1660],"median":[3639,3696,3742,3850,3869,3934,4058,4125,4361,4755,5256,5558],"last":[6148,6232,6303,6502,6575,6964,7007,7265,7333,8090,9355,10408]}
```

## Live upgrades

A Worker ran workflows on a released version. The Worker was then deployed again with this version while the workflows were running. `wrong` lists the executions that ended with a wrong result, and `stepResultsChanged` counts the recorded step results that a workflow saw change.

```
liveup12-first
{"executions":360,"expected":360,"open":0,"wrong":[],"wrongCount":0,"stepResultsSeen":560,"stepResultsChanged":0,"versionsSeen":{"r0 slow 7":20,"r1 slow 7":20}}
liveup12b
0.12.1: compact false, 12 indexes
  started 120 executions
  160 still open
new: compact true, 10 indexes
  started 120 executions
  280 still open
0.12.1: compact false, 15 indexes
  started 120 executions
  320 still open
new2: compact true, 10 indexes
  started 120 executions
  356 still open
{"executions":720,"expected":720,"open":0,"wrong":[],"wrongCount":0,"stepResultsSeen":1120,"stepResultsChanged":0,"versionsSeen":{"r0 slow 7":20,"r1 slow 7":20,"r2 slow 7":20,"r3 slow 7":20}}
liveup10c
0.10.0: compact false, 7 indexes
  started 120 executions
  160 still open
new: compact true, 10 indexes
  started 120 executions
  280 still open
{"executions":360,"expected":360,"open":0,"wrong":[],"wrongCount":0,"stepResultsSeen":560,"stepResultsChanged":0,"versionsSeen":{"r0 slow none":20,"r1 slow 7":20}}
```
