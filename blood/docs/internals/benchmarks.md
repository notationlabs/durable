# Benchmarks and load

The pair in `probes/speed` isolates the runtime by using activities with almost no work of their own. It runs both implementations on local SQLite files. Build the Blood binary before timing it.

```sh
export BLOOD_JOBS=4
nice -n 10 blood build speed.main -o /tmp/durable-speed
nice -n 10 /tmp/durable-speed
nice -n 10 bun probes/speed/compare.ts
```

Pass the same scenario names to both programs to run a subset. Use `--old=N` for the number of prior executions, `--long=N` for the replay length and `--nodes=N` for the smaller graph.

| Scenario | Measurement |
| --- | --- |
| `commit` | Time to save a row in its own transaction |
| `chain` | Throughput of steps that run one after another |
| `burst` | Admission and processing of independent executions at bounded concurrency |
| `stores`, `effects` | Sequential updates or effects |
| `long` | First pass through a long history and the time to replay it in a second delivery |
| `graph` | Nodes per second with a fixed number of chains or fixed chain length |

## Interpreting a comparison

Alternate implementations and report the median of several runs. Keep the old execution count and file system the same. Both programs request `synchronous = FULL` by default. On macOS their SQLite libraries use different flush calls, so include the single-commit timings. The TypeScript option `--own-sync` changes the comparison.

A shared native connection can [group commits](./sqlite-storage.md) when several writers are ready. Sequential steps in a single execution do not have this opportunity. Separate connections compete for the file's write lock. Measure all three before choosing the shape of the worker pool.

A graph measures scheduling, recording and replay of intermediate results. For an application benchmark, substitute its activity latencies, payloads, graph widths and database size. Check the [recovery probes](./testing.md) as well as throughput after changing how writes commit.
