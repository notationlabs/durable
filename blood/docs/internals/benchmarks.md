# Benchmarks and load

The pair in `probes/speed` isolates the runtime by using activities with almost no work of their own. It runs both implementations on local SQLite files. Build the Blood binary before timing it.

```sh
export BLOOD_JOBS=1
nice -n 19 blood build speed.main --release -o /tmp/durable-speed
nice -n 19 node probes/speed/measure.mjs /tmp/durable-speed --rounds=5
```

The script alternates the order of the two programs. It writes each sample to standard error and a table of medians to standard output. A ratio above 1 means Blood ran faster. Append scenario names to run a subset. Use `--old=N` for the number of prior executions, `--long=N` for the replay length and `--nodes=N` for the smaller graph. Choose a multiple of five with at least 40 nodes.

| Scenario | Measurement |
| --- | --- |
| `commit` | Time to save a row in its own transaction |
| `chain` | Throughput of steps that run one after another |
| `burst` | Admission and processing of independent executions at bounded concurrency |
| `stores`, `effects` | Sequential updates or effects, then ten executions at a time with independent stores and effect IDs |
| `long` | First pass through a long history and the time to replay it in a second delivery |
| `graph` | Nodes per second with a fixed number of chains or fixed chain length |

## Timing boundaries

Admission timing starts after the database opens. The probe submits 200 requests one at a time and another 200 from ten clients sharing the connection. Each client waits for a trigger acknowledgement before making its next request. Processing throughput runs from the first workflow entry through the final committed acknowledgement. A failed execution or an unexpected delivery count fails the benchmark. Each store execution updates its own counter. Each effect uses the execution ID to distinguish independent payments.

For `long`, the probe records the time inside each of two deliveries separately. The first delivery writes the steps and suspends on a delay. The second replays the history. The two measurements exclude time spent asleep, dispatcher polling and the final acknowledgement.

## Interpreting a comparison

Alternate implementations and report the median of several runs. Keep the old execution count and file system the same. Both programs request `synchronous = FULL` by default. On macOS their SQLite libraries use different flush calls, so include the single-commit timings. The TypeScript option `--own-sync` changes the comparison.

A shared native connection can [group commits](./sqlite-storage.md) when several writers are ready. Sequential steps in a single execution do not have this opportunity. Separate connections compete for the file's write lock. Measure all three before choosing the shape of the worker pool.

A graph measures scheduling, recording and replay of intermediate results. For an application benchmark, substitute its activity latencies, payloads, graph widths and database size. Check the [recovery probes](./testing.md) as well as throughput after changing how writes commit.
