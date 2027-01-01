# Raw results of the delivery connection, 2026-12-31

See [the summary](./2026-12-31-delivery-connection.md) for what was compared and how.

## Time

`compare.ts`, four runs. A figure is the median of the sets, and the figure of a set is the median of its rounds.

### Run 1

| Measured, ms | System | Before | Middle half of sets | After | Middle half of sets | Change | 95% interval of the change |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: |
| One step: trigger to the step starting | `inDispatcher` | 19.8 | 18.0–24.5 | 22.0 | 19.5–25.5 | +2.25 | -1.00 to +4.00 |
| One step: trigger to the step starting | `toDurableObject` | 52.3 | 47.5–56.5 | 48.3 | 44.5–56.0 | +1.50 | -7.50 to +4.00 |
| One step: trigger to the step starting | `toService` | 46.8 | 42.5–54.5 | 48.3 | 45.5–52.5 | +2.25 | -4.50 to +7.00 |
| One step: trigger to the result | `inDispatcher` | 35.0 | 32.0–43.0 | 39.0 | 33.0–45.0 | +4.50 | -2.00 to +8.00 |
| One step: trigger to the result | `toDurableObject` | 109.0 | 100.0–119.0 | 107.5 | 94.0–126.0 | +9.00 | -12.0 to +14.0 |
| One step: trigger to the result | `toService` | 91.0 | 85.0–107.0 | 107.0 | 99.0–121.0 | +14.0 | +6.00 to +23.0 |
| 100 steps: time per step | `inDispatcher` | 0.17 | 0.14–0.19 | 0.17 | 0.15–0.20 | 0.00 | -0.02 to +0.02 |
| 100 steps: time per step | `toDurableObject` | 17.2 | 15.2–20.2 | 18.4 | 16.3–23.2 | +2.00 | +0.47 to +5.25 |
| 100 steps: time per step | `toService` | 13.7 | 13.2–17.1 | 18.9 | 16.9–20.3 | +4.14 | +2.38 to +5.81 |
| 20 steps of 100 KB: time per step | `inDispatcher` | 1.25 | 0.55–1.45 | 1.27 | 0.60–1.52 | +0.09 | -0.08 to +0.41 |
| 20 steps of 100 KB: time per step | `toDurableObject` | 31.5 | 24.5–36.4 | 28.7 | 24.4–37.4 | -1.42 | -5.27 to +6.55 |
| 20 steps of 100 KB: time per step | `toService` | 20.0 | 18.8–24.1 | 26.6 | 24.7–30.0 | +6.30 | +2.70 to +9.10 |

24 sets, 5 rounds each. Failed requests that ran again: 0.

### Run 2

| Measured, ms | System | Before | Middle half of sets | After | Middle half of sets | Change | 95% interval of the change |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: |
| One step: trigger to the step starting | `inDispatcher` | 22.0 | 20.0–25.5 | 23.0 | 19.0–26.0 | 0.00 | -2.50 to +4.00 |
| One step: trigger to the step starting | `toDurableObject` | 52.5 | 46.5–60.0 | 54.3 | 49.0–65.5 | +0.75 | -3.25 to +7.50 |
| One step: trigger to the step starting | `toService` | 42.8 | 37.0–47.5 | 46.0 | 43.5–51.5 | +4.75 | +0.50 to +8.00 |
| One step: trigger to the result | `inDispatcher` | 38.5 | 34.0–44.0 | 40.5 | 33.0–46.0 | +2.00 | -5.00 to +6.50 |
| One step: trigger to the result | `toDurableObject` | 106.0 | 103.0–128.0 | 113.5 | 107.0–152.0 | +1.00 | -9.00 to +12.0 |
| One step: trigger to the result | `toService` | 93.5 | 78.0–101.0 | 104.0 | 90.0–113.0 | +18.0 | 0.00 to +27.0 |
| 100 steps: time per step | `inDispatcher` | 0.16 | 0.14–0.18 | 0.15 | 0.13–0.17 | +0.00 | -0.03 to +0.02 |
| 100 steps: time per step | `toDurableObject` | 18.6 | 16.6–22.1 | 19.0 | 15.5–29.4 | -0.43 | -3.38 to +4.47 |
| 100 steps: time per step | `toService` | 14.7 | 13.2–17.7 | 18.7 | 15.7–20.3 | +2.61 | +1.21 to +5.46 |
| 20 steps of 100 KB: time per step | `inDispatcher` | 0.64 | 0.60–1.45 | 0.70 | 0.57–1.45 | +0.02 | -0.13 to +0.42 |
| 20 steps of 100 KB: time per step | `toDurableObject` | 33.2 | 27.6–57.0 | 29.8 | 25.9–57.9 | -2.74 | -10.0 to +5.75 |
| 20 steps of 100 KB: time per step | `toService` | 21.4 | 19.1–23.8 | 26.6 | 23.4–28.8 | +4.83 | +3.38 to +6.82 |

24 sets, 5 rounds each. Failed requests that ran again: 0.

### Run 3

| Measured, ms | System | Before | Middle half of sets | After | Middle half of sets | Change | 95% interval of the change |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: |
| One step: trigger to the step starting | `inDispatcher` | 19.8 | 17.5–22.0 | 20.5 | 19.0–23.5 | 0.00 | -1.25 to +3.00 |
| One step: trigger to the step starting | `toDurableObject` | 52.0 | 42.5–62.5 | 53.8 | 49.5–60.5 | +1.75 | -4.00 to +10.0 |
| One step: trigger to the step starting | `toService` | 48.3 | 42.5–52.0 | 49.0 | 45.0–56.0 | +3.00 | -3.50 to +8.00 |
| One step: trigger to the result | `inDispatcher` | 35.0 | 31.0–38.0 | 36.0 | 33.0–42.0 | 0.00 | -4.00 to +6.00 |
| One step: trigger to the result | `toDurableObject` | 102.0 | 93.0–133.0 | 114.0 | 109.0–131.0 | +9.50 | -2.00 to +23.0 |
| One step: trigger to the result | `toService` | 101.0 | 92.0–114.0 | 107.5 | 98.0–114.0 | +0.50 | -8.00 to +16.0 |
| 100 steps: time per step | `inDispatcher` | 0.16 | 0.15–0.17 | 0.15 | 0.14–0.17 | -0.01 | -0.03 to +0.01 |
| 100 steps: time per step | `toDurableObject` | 16.3 | 14.5–21.1 | 19.6 | 16.9–24.8 | +2.07 | -0.82 to +4.98 |
| 100 steps: time per step | `toService` | 17.4 | 13.4–20.6 | 17.3 | 15.5–19.7 | +0.24 | -2.65 to +2.88 |
| 20 steps of 100 KB: time per step | `inDispatcher` | 1.00 | 0.55–1.43 | 1.31 | 0.63–1.48 | +0.03 | -0.20 to +0.65 |
| 20 steps of 100 KB: time per step | `toDurableObject` | 32.3 | 25.9–79.4 | 32.2 | 25.6–62.3 | +3.14 | -9.72 to +6.63 |
| 20 steps of 100 KB: time per step | `toService` | 24.1 | 19.8–29.2 | 25.1 | 22.8–27.7 | +0.18 | -2.51 to +4.03 |

24 sets, 5 rounds each. Failed requests that ran again: 0.

### Run 4

| Measured, ms | System | Before | Middle half of sets | After | Middle half of sets | Change | 95% interval of the change |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: |
| One step: trigger to the step starting | `inDispatcher` | 20.5 | 18.5–22.5 | 20.5 | 18.5–23.5 | 0.00 | -1.50 to +1.25 |
| One step: trigger to the step starting | `toDurableObject` | 51.8 | 47.5–60.5 | 53.3 | 49.0–60.5 | +1.75 | -1.75 to +7.00 |
| One step: trigger to the step starting | `toService` | 42.8 | 40.0–48.0 | 45.5 | 41.0–50.5 | +1.00 | +0.50 to +2.50 |
| One step: trigger to the result | `inDispatcher` | 35.5 | 32.0–40.0 | 36.0 | 33.0–42.0 | +1.00 | -2.00 to +3.00 |
| One step: trigger to the result | `toDurableObject` | 114.0 | 100.0–138.0 | 113.0 | 106.0–131.0 | +0.50 | -7.50 to +12.0 |
| One step: trigger to the result | `toService` | 91.0 | 82.0–101.0 | 99.0 | 90.0–108.0 | +8.00 | +5.00 to +11.0 |
| 100 steps: time per step | `inDispatcher` | 0.15 | 0.14–0.18 | 0.16 | 0.14–0.18 | 0.00 | -0.01 to +0.02 |
| 100 steps: time per step | `toDurableObject` | 19.0 | 16.3–23.1 | 19.2 | 16.2–22.6 | +0.72 | -1.30 to +2.35 |
| 100 steps: time per step | `toService` | 15.0 | 13.0–17.6 | 16.5 | 14.8–18.5 | +1.42 | +0.85 to +2.53 |
| 20 steps of 100 KB: time per step | `inDispatcher` | 0.79 | 0.55–1.38 | 0.69 | 0.53–1.32 | 0.00 | -0.19 to +0.03 |
| 20 steps of 100 KB: time per step | `toDurableObject` | 32.5 | 27.1–71.5 | 31.1 | 26.5–37.5 | -3.39 | -8.45 to +1.31 |
| 20 steps of 100 KB: time per step | `toService` | 21.8 | 18.6–25.4 | 23.8 | 22.0–26.9 | +3.44 | +0.93 to +4.32 |

72 sets, 5 rounds each. Failed requests that ran again: 0.

## Cost

`cost.ts start chain payload fanout children burst wait`, three runs of each version. Each figure is for one execution, and the dollars are for a million.

| Version | Run | Destination | Workflow | $ per million | Requests to objects | Rows written | Duration of objects, ms | Worker CPU, ms | of it, `DispatcherConnection`, ms |
| :--- | ---: | :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: |
| before | 1 | `inDispatcher` | One step | 6.21 | 1.00 | 6.00 | 7 | 0.00 | 0.00 |
| before | 2 | `inDispatcher` | One step | 6.22 | 1.00 | 6.00 | 12 | 0.00 | 0.00 |
| before | 3 | `inDispatcher` | One step | 6.22 | 1.00 | 6.00 | 9 | 0.00 | 0.00 |
| after | 1 | `inDispatcher` | One step | 6.22 | 1.00 | 6.00 | 10 | 0.00 | 0.00 |
| after | 2 | `inDispatcher` | One step | 6.22 | 1.00 | 6.00 | 13 | 0.00 | 0.00 |
| after | 3 | `inDispatcher` | One step | 6.24 | 1.00 | 6.00 | 21 | 0.00 | 0.00 |
| before | 1 | `inDispatcher` | 100 steps in sequence | 107.45 | 1.00 | 107.00 | 7 | 0.00 | 0.00 |
| before | 2 | `inDispatcher` | 100 steps in sequence | 107.46 | 1.00 | 107.00 | 13 | 0.00 | 0.00 |
| before | 3 | `inDispatcher` | 100 steps in sequence | 107.46 | 1.00 | 107.00 | 8 | 0.00 | 0.00 |
| after | 1 | `inDispatcher` | 100 steps in sequence | 107.46 | 1.00 | 107.00 | 10 | 0.00 | 0.00 |
| after | 2 | `inDispatcher` | 100 steps in sequence | 107.46 | 1.00 | 107.00 | 13 | 0.00 | 0.00 |
| after | 3 | `inDispatcher` | 100 steps in sequence | 107.51 | 1.00 | 107.00 | 8 | 0.00 | 0.00 |
| before | 1 | `inDispatcher` | 20 steps of 100 KB | 27.39 | 1.00 | 27.00 | 8 | 0.00 | 0.00 |
| before | 2 | `inDispatcher` | 20 steps of 100 KB | 27.40 | 1.00 | 27.00 | 13 | 0.00 | 0.00 |
| before | 3 | `inDispatcher` | 20 steps of 100 KB | 27.39 | 1.00 | 27.00 | 8 | 0.00 | 0.00 |
| after | 1 | `inDispatcher` | 20 steps of 100 KB | 27.39 | 1.00 | 27.00 | 11 | 0.00 | 0.00 |
| after | 2 | `inDispatcher` | 20 steps of 100 KB | 27.40 | 1.00 | 27.00 | 13 | 0.00 | 0.00 |
| after | 3 | `inDispatcher` | 20 steps of 100 KB | 27.54 | 1.00 | 27.20 | 11 | 0.00 | 0.00 |
| before | 1 | `inDispatcher` | 20 concurrent steps that wait 100 ms | 28.64 | 1.20 | 28.00 | 107 | 0.00 | 0.00 |
| before | 2 | `inDispatcher` | 20 concurrent steps that wait 100 ms | 28.76 | 1.00 | 28.20 | 116 | 0.00 | 0.00 |
| before | 3 | `inDispatcher` | 20 concurrent steps that wait 100 ms | 28.75 | 1.00 | 28.20 | 114 | 0.00 | 0.00 |
| after | 1 | `inDispatcher` | 20 concurrent steps that wait 100 ms | 28.76 | 1.00 | 28.20 | 114 | 0.00 | 0.00 |
| after | 2 | `inDispatcher` | 20 concurrent steps that wait 100 ms | 28.76 | 1.00 | 28.20 | 118 | 0.00 | 0.00 |
| after | 3 | `inDispatcher` | 20 concurrent steps that wait 100 ms | 28.60 | 1.00 | 28.00 | 108 | 0.00 | 0.00 |
| before | 1 | `inDispatcher` | A parent with 5 children | 74.20 | 1.00 | 72.40 | 23 | 0.00 | 0.00 |
| before | 2 | `inDispatcher` | A parent with 5 children | 73.81 | 1.00 | 72.00 | 32 | 0.00 | 0.00 |
| before | 3 | `inDispatcher` | A parent with 5 children | 73.79 | 1.00 | 72.00 | 18 | 0.00 | 0.00 |
| after | 1 | `inDispatcher` | A parent with 5 children | 73.80 | 1.00 | 72.00 | 23 | 0.00 | 0.00 |
| after | 2 | `inDispatcher` | A parent with 5 children | 73.81 | 1.00 | 72.00 | 31 | 0.00 | 0.00 |
| after | 3 | `inDispatcher` | A parent with 5 children | 73.85 | 1.00 | 72.00 | 19 | 0.00 | 0.00 |
| before | 1 | `inDispatcher` | 100 three-step executions at once | 11.91 | 1.01 | 11.55 | 2 | 0.00 | 0.00 |
| before | 2 | `inDispatcher` | 100 three-step executions at once | 11.91 | 1.01 | 11.55 | 3 | 0.00 | 0.00 |
| before | 3 | `inDispatcher` | 100 three-step executions at once | 11.91 | 1.01 | 11.55 | 2 | 0.00 | 0.00 |
| after | 1 | `inDispatcher` | 100 three-step executions at once | 11.91 | 1.01 | 11.55 | 2 | 0.00 | 0.00 |
| after | 2 | `inDispatcher` | 100 three-step executions at once | 11.91 | 1.01 | 11.55 | 2 | 0.00 | 0.00 |
| after | 3 | `inDispatcher` | 100 three-step executions at once | 11.91 | 1.01 | 11.55 | 2 | 0.00 | 0.00 |
| before | 1 | `inDispatcher` | One step that waits 1 s | 8.14 | 1.00 | 6.00 | 1007 | 0.00 | 0.00 |
| before | 2 | `inDispatcher` | One step that waits 1 s | 8.36 | 1.00 | 6.20 | 1016 | 0.00 | 0.00 |
| before | 3 | `inDispatcher` | One step that waits 1 s | 8.35 | 1.00 | 6.20 | 1014 | 0.00 | 0.00 |
| after | 1 | `inDispatcher` | One step that waits 1 s | 8.15 | 1.00 | 6.00 | 1010 | 0.00 | 0.00 |
| after | 2 | `inDispatcher` | One step that waits 1 s | 8.36 | 1.00 | 6.20 | 1017 | 0.00 | 0.00 |
| after | 3 | `inDispatcher` | One step that waits 1 s | 8.14 | 1.00 | 6.00 | 1008 | 0.00 | 0.00 |
| before | 1 | `toDurableObject` | One step | 11.17 | 7.00 | 10.00 | 46 | 0.00 | 0.00 |
| before | 2 | `toDurableObject` | One step | 11.25 | 7.00 | 10.00 | 93 | 0.00 | 0.00 |
| before | 3 | `toDurableObject` | One step | 11.16 | 7.00 | 10.00 | 42 | 0.00 | 0.00 |
| after | 1 | `toDurableObject` | One step | 11.22 | 7.00 | 10.00 | 62 | 1.33 | 1.33 |
| after | 2 | `toDurableObject` | One step | 11.19 | 7.00 | 10.00 | 43 | 1.48 | 1.48 |
| after | 3 | `toDurableObject` | One step | 11.30 | 7.00 | 10.00 | 109 | 1.33 | 1.33 |
| before | 1 | `toDurableObject` | 100 steps in sequence | 130.00 | 108.00 | 111.00 | 1389 | 0.00 | 0.00 |
| before | 2 | `toDurableObject` | 100 steps in sequence | 131.03 | 108.00 | 111.00 | 1999 | 0.00 | 0.00 |
| before | 3 | `toDurableObject` | 100 steps in sequence | 129.85 | 108.00 | 111.00 | 1296 | 0.00 | 0.00 |
| after | 1 | `toDurableObject` | 100 steps in sequence | 131.13 | 108.00 | 111.00 | 1641 | 34.93 | 34.93 |
| after | 2 | `toDurableObject` | 100 steps in sequence | 130.66 | 108.00 | 111.00 | 1319 | 38.74 | 38.74 |
| after | 3 | `toDurableObject` | 100 steps in sequence | 133.71 | 108.00 | 111.00 | 3180 | 34.91 | 34.91 |
| before | 1 | `toDurableObject` | 20 steps of 100 KB | 36.15 | 28.00 | 31.00 | 432 | 0.00 | 0.00 |
| before | 2 | `toDurableObject` | 20 steps of 100 KB | 36.81 | 28.00 | 31.00 | 825 | 0.00 | 0.00 |
| before | 3 | `toDurableObject` | 20 steps of 100 KB | 36.13 | 28.00 | 31.00 | 419 | 0.00 | 0.00 |
| after | 1 | `toDurableObject` | 20 steps of 100 KB | 36.68 | 28.00 | 31.00 | 645 | 8.32 | 8.32 |
| after | 2 | `toDurableObject` | 20 steps of 100 KB | 36.29 | 28.00 | 31.00 | 401 | 9.22 | 9.22 |
| after | 3 | `toDurableObject` | 20 steps of 100 KB | 38.82 | 28.00 | 31.00 | 1922 | 8.31 | 8.31 |
| before | 1 | `toDurableObject` | 20 concurrent steps that wait 100 ms | 36.91 | 29.00 | 32.00 | 214 | 0.00 | 0.00 |
| before | 2 | `toDurableObject` | 20 concurrent steps that wait 100 ms | 37.02 | 29.00 | 32.00 | 244 | 0.00 | 0.00 |
| before | 3 | `toDurableObject` | 20 concurrent steps that wait 100 ms | 36.96 | 29.00 | 32.00 | 207 | 0.00 | 0.00 |
| after | 1 | `toDurableObject` | 20 concurrent steps that wait 100 ms | 37.09 | 29.00 | 32.00 | 214 | 8.65 | 8.65 |
| after | 2 | `toDurableObject` | 20 concurrent steps that wait 100 ms | 37.12 | 29.00 | 32.00 | 190 | 9.59 | 9.59 |
| after | 3 | `toDurableObject` | 20 concurrent steps that wait 100 ms | 37.30 | 29.00 | 32.00 | 310 | 8.64 | 8.64 |
| before | 1 | `toDurableObject` | A parent with 5 children | 106.50 | 73.60 | 92.60 | 1089 | 0.00 | 0.00 |
| before | 2 | `toDurableObject` | A parent with 5 children | 103.91 | 70.40 | 91.00 | 799 | 0.00 | 0.00 |
| before | 3 | `toDurableObject` | A parent with 5 children | 106.10 | 73.60 | 92.80 | 722 | 0.00 | 0.00 |
| after | 1 | `toDurableObject` | A parent with 5 children | 106.26 | 73.00 | 92.60 | 747 | 20.36 | 20.36 |
| after | 2 | `toDurableObject` | A parent with 5 children | 117.96 | 83.40 | 101.80 | 1121 | 25.46 | 25.46 |
| after | 3 | `toDurableObject` | A parent with 5 children | 106.47 | 73.20 | 92.60 | 842 | 20.28 | 20.28 |
| before | 1 | `toDurableObject` | 100 three-step executions at once | 15.54 | 8.32 | 13.36 | 437 | 0.00 | 0.00 |
| before | 2 | `toDurableObject` | 100 three-step executions at once | 16.10 | 8.29 | 13.31 | 447 | 0.00 | 0.00 |
| before | 3 | `toDurableObject` | 100 three-step executions at once | 16.61 | 8.29 | 13.29 | 222 | 0.00 | 0.00 |
| after | 1 | `toDurableObject` | 100 three-step executions at once | 15.27 | 8.34 | 13.40 | 241 | 2.00 | 2.00 |
| after | 2 | `toDurableObject` | 100 three-step executions at once | 15.74 | 8.36 | 13.47 | 450 | 2.21 | 2.21 |
| after | 3 | `toDurableObject` | 100 three-step executions at once | 15.47 | 8.36 | 13.44 | 324 | 1.99 | 1.99 |
| before | 1 | `toDurableObject` | One step that waits 1 s | 13.01 | 7.00 | 10.00 | 1046 | 0.00 | 0.00 |
| before | 2 | `toDurableObject` | One step that waits 1 s | 13.04 | 7.00 | 10.00 | 1061 | 0.00 | 0.00 |
| before | 3 | `toDurableObject` | One step that waits 1 s | 12.95 | 7.00 | 10.00 | 1046 | 0.00 | 0.00 |
| after | 1 | `toDurableObject` | One step that waits 1 s | 13.05 | 7.00 | 10.00 | 1053 | 1.33 | 1.33 |
| after | 2 | `toDurableObject` | One step that waits 1 s | 13.04 | 7.00 | 10.00 | 1044 | 1.48 | 1.48 |
| after | 3 | `toDurableObject` | One step that waits 1 s | 13.14 | 7.00 | 10.00 | 1109 | 1.33 | 1.33 |
| before | 1 | `toService` | One step | 10.98 | 6.00 | 10.00 | 0 | 1.69 | 0.00 |
| before | 2 | `toService` | One step | 10.98 | 6.00 | 10.00 | 0 | 1.91 | 0.00 |
| before | 3 | `toService` | One step | 10.98 | 6.00 | 10.00 | 0 | 1.99 | 0.00 |
| after | 1 | `toService` | One step | 11.01 | 6.00 | 10.00 | 0 | 3.16 | 1.33 |
| after | 2 | `toService` | One step | 11.02 | 6.00 | 10.00 | 0 | 3.53 | 1.48 |
| after | 3 | `toService` | One step | 11.06 | 6.00 | 10.00 | 0 | 3.19 | 1.33 |
| before | 1 | `toService` | 100 steps in sequence | 128.18 | 107.00 | 111.00 | 0 | 25.32 | 0.00 |
| before | 2 | `toService` | 100 steps in sequence | 128.53 | 107.00 | 111.00 | 0 | 40.39 | 0.00 |
| before | 3 | `toService` | 100 steps in sequence | 128.43 | 107.00 | 111.00 | 0 | 35.82 | 0.00 |
| after | 1 | `toService` | 100 steps in sequence | 129.02 | 107.00 | 111.00 | 0 | 66.16 | 34.93 |
| after | 2 | `toService` | 100 steps in sequence | 129.15 | 107.00 | 111.00 | 0 | 71.07 | 38.74 |
| after | 3 | `toService` | 100 steps in sequence | 129.05 | 107.00 | 111.00 | 0 | 66.95 | 34.91 |
| before | 1 | `toService` | 20 steps of 100 KB | 35.47 | 27.00 | 31.00 | 0 | 10.82 | 0.00 |
| before | 2 | `toService` | 20 steps of 100 KB | 35.57 | 27.00 | 31.00 | 0 | 12.39 | 0.00 |
| before | 3 | `toService` | 20 steps of 100 KB | 35.58 | 27.00 | 31.00 | 0 | 12.69 | 0.00 |
| after | 1 | `toService` | 20 steps of 100 KB | 35.74 | 27.00 | 31.00 | 0 | 20.90 | 8.32 |
| after | 2 | `toService` | 20 steps of 100 KB | 35.76 | 27.00 | 31.00 | 0 | 24.11 | 9.22 |
| after | 3 | `toService` | 20 steps of 100 KB | 35.82 | 27.00 | 31.00 | 0 | 24.98 | 8.31 |
| before | 1 | `toService` | 20 concurrent steps that wait 100 ms | 36.48 | 28.00 | 32.00 | 0 | 3.09 | 0.00 |
| before | 2 | `toService` | 20 concurrent steps that wait 100 ms | 36.48 | 28.00 | 32.00 | 0 | 2.95 | 0.00 |
| before | 3 | `toService` | 20 concurrent steps that wait 100 ms | 36.47 | 28.00 | 32.00 | 0 | 2.44 | 0.00 |
| after | 1 | `toService` | 20 concurrent steps that wait 100 ms | 36.63 | 28.00 | 32.00 | 0 | 10.52 | 8.65 |
| after | 2 | `toService` | 20 concurrent steps that wait 100 ms | 36.70 | 28.00 | 32.00 | 0 | 13.83 | 9.59 |
| after | 3 | `toService` | 20 concurrent steps that wait 100 ms | 36.77 | 28.00 | 32.00 | 0 | 14.91 | 8.64 |
| before | 1 | `toService` | A parent with 5 children | 99.57 | 62.00 | 89.00 | 0 | 11.62 | 0.00 |
| before | 2 | `toService` | A parent with 5 children | 99.64 | 62.00 | 89.00 | 0 | 14.85 | 0.00 |
| before | 3 | `toService` | A parent with 5 children | 99.82 | 62.00 | 89.20 | 0 | 13.76 | 0.00 |
| after | 1 | `toService` | A parent with 5 children | 99.96 | 62.00 | 89.00 | 0 | 30.56 | 19.30 |
| after | 2 | `toService` | A parent with 5 children | 100.37 | 62.00 | 89.20 | 0 | 38.58 | 21.40 |
| after | 3 | `toService` | A parent with 5 children | 100.00 | 62.00 | 89.00 | 0 | 29.64 | 19.28 |
| before | 1 | `toService` | 100 three-step executions at once | 14.41 | 7.21 | 13.13 | 0 | 1.56 | 0.00 |
| before | 2 | `toService` | 100 three-step executions at once | 14.59 | 7.28 | 13.27 | 0 | 2.57 | 0.00 |
| before | 3 | `toService` | 100 three-step executions at once | 15.00 | 7.16 | 13.04 | 0 | 1.61 | 0.00 |
| after | 1 | `toService` | 100 three-step executions at once | 14.44 | 7.20 | 13.12 | 0 | 3.57 | 2.00 |
| after | 2 | `toService` | 100 three-step executions at once | 15.36 | 7.17 | 13.06 | 0 | 4.13 | 2.21 |
| after | 3 | `toService` | 100 three-step executions at once | 14.57 | 7.25 | 13.22 | 0 | 3.61 | 1.99 |
| before | 1 | `toService` | One step that waits 1 s | 11.24 | 6.00 | 10.00 | 0 | 2.67 | 0.00 |
| before | 2 | `toService` | One step that waits 1 s | 11.30 | 6.00 | 10.00 | 0 | 5.51 | 0.00 |
| before | 3 | `toService` | One step that waits 1 s | 11.23 | 6.00 | 10.00 | 0 | 2.06 | 0.00 |
| after | 1 | `toService` | One step that waits 1 s | 11.24 | 6.00 | 10.00 | 0 | 2.61 | 1.33 |
| after | 2 | `toService` | One step that waits 1 s | 11.25 | 6.00 | 10.00 | 0 | 3.09 | 1.48 |
| after | 3 | `toService` | One step that waits 1 s | 11.24 | 6.00 | 10.00 | 0 | 2.68 | 1.33 |
