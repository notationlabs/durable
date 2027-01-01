# Benchmarks & Load

Notation Durable includes two measurement tools: the Cloudflare benchmark in `bench/cloudflare` and the load suite in `packages/load-test`. Neither asserts timing thresholds or runs in `pok test` or CI.

`probes/cloudflare` holds separate measurements of Cloudflare platform behavior (such as subrequest depth limits and Durable Object start latency); see `probes/cloudflare/README.md` for details.

## Benchmark on Cloudflare

`bench/cloudflare` compares Durable's four Cloudflare destinations against Cloudflare Workflows on deployed Workers. Historical run outputs live under `bench/cloudflare/results/` (with `-raw` files storing raw script output).

| File | Role |
| :--- | :--- |
| `durable.ts` | Benchmark workflows written for Durable |
| `native.ts` | Equivalent workflows written for Cloudflare Workflows |
| `worker.ts` | Main Worker hosting dispatchers for each destination, `WorkflowObject`, and Cloudflare Workflows |
| `service.ts` | Separate `WorkflowService` Worker script |
| `queue.ts` | Separate Queue consumer Worker script |
| `run.ts` | Runs scenarios and prints median and p90 Markdown tables |
| `cost.ts` | Estimates Cloudflare billing per million executions |
| `compare.ts` | Compares the times of two deployed versions of the library |
| `load.ts` | Sends an execution burst through the `Bench` Durable Object |

Build the workspace first with `pok build`. Because the main and service Workers bind each other, deploy a placeholder for `durable-bench-service` and create the delivery queue in the dispatcher's jurisdiction first, then tear down all deployed resources afterward:

```sh [Terminal]
pnpm exec pok build
cd bench/cloudflare
pnpm exec wrangler queues create durable-bench-deliveries --jurisdiction eu
echo 'export default { fetch: () => new Response(null, { status: 404 }) };' > /tmp/placeholder.ts
pnpm exec wrangler deploy /tmp/placeholder.ts --name durable-bench-service --compatibility-date 2026-10-15
export BENCH_SECRET="your-bench-secret"
pnpm exec wrangler deploy -c wrangler.jsonc --var BENCH_SECRET:$BENCH_SECRET
pnpm exec wrangler deploy -c wrangler.service.jsonc
pnpm exec wrangler deploy -c wrangler.queue.jsonc
export BENCH_URL="https://durable-bench.<subdomain>.workers.dev"

node --import tsx run.ts > results/2026-12-04-raw.md
node --import tsx run.ts chain burst
node --import tsx cost.ts >> results/2026-12-04-raw.md
node --import tsx load.ts object 1000

pnpm exec wrangler queues consumer remove durable-bench-deliveries durable-bench-queue
pnpm exec wrangler delete -c wrangler.queue.jsonc
pnpm exec wrangler delete -c wrangler.service.jsonc
pnpm exec wrangler delete -c wrangler.jsonc
pnpm exec wrangler queues delete durable-bench-deliveries
pnpm exec wrangler workflows delete durable-bench-native
```

To compare two versions of the library, deploy each one under its own Worker names, and set `BEFORE_URL` and `AFTER_URL` for `compare.ts`. It takes turns between the versions, and prints the change with a 95% interval.

Set `BENCH_REPEAT` to multiply measurements per scenario, `BENCH_OBJECTS` to shard across multiple object sets, or `COST_SYSTEMS` (such as `inline,queue`) to restrict `cost.ts` to specific destinations.

### Scenarios and measurement

| Scenario | Workflow and measurement |
| :--- | :--- |
| `start` | One step; measures trigger latency, time to step start, and time to caller result |
| `chain` | 100 sequential steps; measures time per step |
| `payload` | 20 steps returning 100 KB each; measures time per step |
| `sleep` | 5 one-second delays; measures wake overshoot beyond 1 s |
| `fanout` | 20 concurrent 100 ms steps; measures completion overshoot beyond 100 ms |
| `signal` | Wait for an external signal; measures signal-to-step latency |
| `children` | Parent spawning and joining 5 children; measures start-to-join time |
| `burst` | 100 three-step executions triggered together; measures trigger time, median, and tail completion |

A single `Bench` Durable Object drives every measurement and acts as the sole clock so figures never compare clocks across machines or stall during Worker CPU work. Each step calls `mark` twice in succession to estimate round-trip time and subtracts half that round trip from step boundaries. Systems alternate within each scenario, and the first warmup execution is discarded.

### Cost accounting

`cost.ts` runs no-op workflows plus timed-wait workflows (`WAITS` in `shared.ts`, where Durable Objects bill wall time and Cloudflare Workflows does not) using pricing constants at the top of `cost.ts`:

- **Dispatchers** – Count requests, remote delivery calls, SQLite rows read and written, alarm writes, and active wall duration.
- **External deliveries** – Report `WorkflowObject` wall time and Queue invocations/messages to a `Ledger` Durable Object.
- **Cloudflare analytics** – Supplies the mean CPU time of a call to the service and Queue Workers and to `DispatcherConnection` in the dispatchers' Worker, which `cost.ts` multiplies by the number of calls, and sampled step/CPU counts for Cloudflare Workflows via the signed-in `cf` CLI.

## Load suite

`packages/load-test` ramps trigger rates across stages to measure lag growth. It exports `loadRouter` and `runLoad` with local runners for in-memory and SQLite runtimes:

```sh [Terminal]
pok load memory   # in-memory runtime in one process
pok load bun      # SQLite on Bun with HTTP server and forked workers
pok load node     # SQLite on Node with HTTP server and forked workers
```

The SQLite callers pre-bundle server and worker scripts with `Bun.build`, spawn a temporary database per run, and use default dispatcher concurrency of 10 (override via `LOAD_CONCURRENCY`).

### Cloudflare caller

The `load` scenario in `test/cloudflare-e2e` drives the same suite against a fresh Durable Object (named by `E2E_LOAD_OBJECT` or `load-<time>`) using `inline` mode by default or `E2E_MODE` from [Test Suites](./testing.md#scenarios-on-a-worker):

::code-group

```sh [Local workerd]
pok build
cd test/cloudflare-e2e
pnpm exec wrangler dev --port 8799 --var E2E_SECRET:local
E2E_URL=http://localhost:8799 E2E_SECRET=local node --import tsx run.ts load
```

```sh [Deployed Worker]
cd test/cloudflare-e2e
E2E_URL=https://<worker-host> E2E_SECRET="your-e2e-secret" \
  E2E_LOAD_STAGES=5,20,50,100,200,400 E2E_LOAD_STAGE_MS=60000 E2E_LOAD_MAX_LAG_MS=30000 \
  node --import tsx run.ts load
E2E_URL=https://<worker-host> E2E_SECRET="your-e2e-secret" \
  E2E_LOAD_PREFILL=100000 E2E_LOAD_STAGES=20,100 E2E_LOAD_STAGE_MS=60000 E2E_LOAD_MAX_LAG_MS=30000 \
  node --import tsx run.ts load
```

::

### Stage flow and options

Each stage sends Poisson-spaced triggers across five workflow mixes (1-step, 10-step, 1 s delay, parent with two children, and failing step), then lists newest-first until all stage executions reach terminal status or the settle timeout expires. The ramp aborts early if over 10% of triggers reject, executions remain open at settle timeout, or median lag exceeds `maxLagMs`.

| Variable | Description |
| :--- | :--- |
| `LOAD_STAGES` | Comma-separated trigger rates per second, one stage each |
| `LOAD_STAGE_MS` | Duration each stage sends triggers in milliseconds |
| `LOAD_SETTLE_MS` | Timeout waiting for stage executions to settle in milliseconds |
| `LOAD_MAX_LAG_MS` | Early-stop threshold on median lag in milliseconds |
| `LOAD_WAIT_EVERY` | Samples end-to-end client `wait` lag on every nth execution |
| `LOAD_PREFILL` | Single-step executions inserted before stage one |
| `LOAD_PREFILL_CONCURRENCY` | Concurrent triggers used during pre-fill |
| `LOAD_SEED` | Random seed for trigger gaps and workflow selection |
| `LOAD_OUT` | Output path for the JSON report |

Local defaults are `1,5,20,50` for stages, 10,000 ms stage duration, 60,000 ms settle timeout, 0 pre-fill at concurrency 20, current timestamp seed, and `test/load/reports/<runtime>-<run-id>.json`. The Cloudflare scenario reads the same variables with an `E2E_` prefix (defaulting wait sampling to 20 and pre-fill concurrency to 50), plus `E2E_LOAD_LIST_LIMIT` (default 1,000) with a 30-second per-request timeout.

### Report columns

Callers print stage metrics, per-kind lag, and before/after runtime probes (process memory for in-memory, SQLite row/DB/WAL sizes for SQLite, and database size, SQL `rowsWritten`, and `constructedAt` restart markers on Cloudflare):

| Column | Meaning |
| :--- | :--- |
| `sent/s` | Achieved trigger rate |
| `trigger p50 / p99` | Client-side trigger resolution latency |
| `ended` | Terminal execution counts by status including children |
| `lag` | `updatedAt - admittedAt` minus scheduled delay durations |
| `settle ms` | Elapsed time from last trigger until all executions end |
| `waited lag` | End-to-end trigger-to-`wait` latency minus scheduled delays when sampling is active |

On Cloudflare, `Date.now()` advances only across I/O (not Durable Object SQLite calls), so executions finishing in one request report zero server-side `lag`. Watch client `waited lag` on Cloudflare and compare numbers only across runs on the same runtime and hardware. The runner exits with code 1 only when an execution fails to finish in its expected terminal status before settle timeout.
