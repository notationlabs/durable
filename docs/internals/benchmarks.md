# Benchmarks & Load

The repository has two tools that measure Notation Durable: the benchmark on Cloudflare in `bench/cloudflare`, and the load suite in `packages/load-test`. Both print figures. Neither passes or fails on a timing, and neither is part of `pok test` or CI.

`probes/cloudflare` is a third folder of measurements. It holds probes of Cloudflare's own behaviour, such as the subrequest depth limit and the start latency of Durable Objects. Their results are dated observations of Cloudflare, not of this repository. `probes/cloudflare/README.md` says what each probe observes and which probes can be run again.

## Benchmark on Cloudflare

`bench/cloudflare` measures Notation Durable on deployed Workers. You run it by hand against a Cloudflare account. The results of each run are in `bench/cloudflare/results/`, one file for each date. The file with `-raw` in its name holds the output of the scripts.

The benchmark compares the four destinations of Notation Durable with Cloudflare Workflows:

| File | Role |
| :--- | :--- |
| `durable.ts`, `native.ts` | The same workflows, written for Notation Durable and for Cloudflare Workflows |
| `worker.ts` | The main Worker. It holds a dispatcher for each destination, the `WorkflowObject` class and Cloudflare Workflows |
| `service.ts` | The `WorkflowService` Worker, in its own script |
| `queue.ts` | The Queue's consumer, in its own script |
| `run.ts` | Runs the scenarios and prints the medians and 90th percentiles as Markdown tables |
| `cost.ts` | Prints what Cloudflare bills for one execution of each workflow |
| `load.ts` | Sends a burst of executions through the `Bench` object |

The Workers import the built package, so run `pok build` first.

The main Worker and the service Worker bind each other. So the first deploy needs a placeholder with the service Worker's name. It also needs the Queue first, in the dispatcher's jurisdiction. Delete every script and the Queue afterwards:

```sh
pnpm exec pok build
cd bench/cloudflare
pnpm exec wrangler queues create durable-bench-deliveries --jurisdiction eu
echo 'export default { fetch: () => new Response(null, { status: 404 }) };' > /tmp/placeholder.ts
pnpm exec wrangler deploy /tmp/placeholder.ts --name durable-bench-service --compatibility-date 2026-10-15
export BENCH_SECRET=$(openssl rand -hex 16)
pnpm exec wrangler deploy -c wrangler.jsonc --var BENCH_SECRET:$BENCH_SECRET
pnpm exec wrangler deploy -c wrangler.service.jsonc
pnpm exec wrangler deploy -c wrangler.queue.jsonc
export BENCH_URL=https://durable-bench.<subdomain>.workers.dev

node --import tsx run.ts > results/$(date +%F)-raw.md   # the times of every scenario
node --import tsx run.ts chain burst    # some scenarios; BENCH_REPEAT=2 doubles the measurements, BENCH_OBJECTS sets how many sets of objects share them
node --import tsx cost.ts >> results/$(date +%F)-raw.md # what Cloudflare bills for one execution of each; COST_SYSTEMS=inline,queue runs some systems only
node --import tsx load.ts object 1000   # a burst of 1,000 executions through the Bench object; prints the time to finish and the expired leases

pnpm exec wrangler queues consumer remove durable-bench-deliveries durable-bench-queue
pnpm exec wrangler delete -c wrangler.queue.jsonc
pnpm exec wrangler delete -c wrangler.service.jsonc
pnpm exec wrangler delete -c wrangler.jsonc
pnpm exec wrangler queues delete durable-bench-deliveries
pnpm exec wrangler workflows delete durable-bench-native
```

### Scenarios

| Scenario | Workflow | Measured |
| :--- | :--- | :--- |
| `start` | One step | The trigger call, the time until the step function starts, and the time until a caller in a Worker holds the result |
| `chain` | 100 steps in sequence | The time per step |
| `payload` | 20 steps that each return 100 KB | The time per step |
| `sleep` | 5 sleeps of 1 s | The time beyond 1 s until the next step starts |
| `fanout` | 20 concurrent steps that each wait 100 ms | The time beyond 100 ms until the next step starts |
| `signal` | A wait for a signal from outside | The time from the signal to the next step starting |
| `children` | A parent that runs 5 children | The time from starting the children to joining their results |
| `burst` | 100 three-step executions triggered at once | The trigger calls, and the time until the median and the last execution finish |

### The clock of a measurement

The `Bench` Durable Object drives each measurement and is its clock. A step function reports that it started by calling `mark` on that object, and the object records its own `Date.now()`. The driver then reads the times in the same object. So no figure compares the clocks of two machines, and no figure depends on the Worker's clock advancing during CPU work.

A call to the clock takes 10 to 20 ms, which is as long as some of the measured times. So `mark` calls the object twice in a row. The time between the two arrivals gives the round trip, and the driver takes half of the round trip off each figure that starts or ends at a step.

The systems take turns within each scenario, and the driver does not measure the first execution of each workflow.

### Cost

`cost.ts` runs each workflow with step functions that do nothing, and prints the cost of a million executions and the billed units behind it. It also runs four workflows whose steps wait on a timer (`WAITS` in `shared.ts`). These workflows matter because Durable Objects bill the time that a step takes and Cloudflare Workflows does not.

The units come from these sources:

- **Each dispatcher** counts its own units: requests, the calls from deliveries outside it, rows read and written, alarm writes, and the time with a request, an alarm, a call or a `waitUntil` promise in progress.
- **The deliveries outside the dispatcher** report their own units to a `Ledger` object: a `WorkflowObject` instance reports its wall time, and the Queue consumer reports its messages and invocations.
- **Cloudflare's analytics** give the CPU time of the service and Queue Workers.
- **Cloudflare Workflows**: `cost.ts` reads each instance's step count from Cloudflare's API and the CPU time from Cloudflare's analytics, both with the `cf` CLI. So `cf auth login` must be signed in to the account of the Worker. The analytics sample their events, so they do not give an exact step count.

The prices are constants at the top of `cost.ts`.

## Load suite

The load suite measures how long executions take to end as the trigger rate rises. `packages/load-test` holds the workflows (`loadRouter`) and the driver (`runLoad`). Each runtime has a caller:

```sh
pok load memory   # the in-memory runtime, in one process
pok load bun      # SQLite on Bun: an HTTP server with worker processes
pok load node     # SQLite on Node: the same server
```

The SQLite callers start the server in a child process, with a new database in a temporary directory, and stop it at the end. The dispatcher uses its default concurrency of 10, and each delivery runs in a forked worker process. `LOAD_CONCURRENCY` changes the concurrency. The caller first bundles the server and the worker with `Bun.build`, for Bun or for Node. So every process starts from JavaScript, and its start-up time does not include loading TypeScript source.

### The Cloudflare caller

The Cloudflare caller is the `load` scenario of the e2e runner in `test/cloudflare-e2e`. It uses its own Durable Object, named by `E2E_LOAD_OBJECT` or `load-<time>`. The scenario uses `inline` mode by default, so each delivery runs in the dispatcher (`inDispatcher`). `E2E_MODE` picks another class from the table in [Test Suites](./testing.md#scenarios-on-a-worker). Against local workerd:

```sh
pok build
cd test/cloudflare-e2e
pnpm exec wrangler dev --port 8799 --var E2E_SECRET:local
E2E_URL=http://localhost:8799 E2E_SECRET=local node --import tsx run.ts load
```

Against a deployed Worker, deploy the test Worker with a secret, as for the other deployed scenarios. Then run the ramp, and in a second run the ramp against an object that already holds 100,000 finished executions:

```sh
cd test/cloudflare-e2e
E2E_URL=https://<worker host> E2E_SECRET=<secret> \
  E2E_LOAD_STAGES=5,20,50,100,200,400 E2E_LOAD_STAGE_MS=60000 E2E_LOAD_MAX_LAG_MS=30000 \
  node --import tsx run.ts load
E2E_URL=https://<worker host> E2E_SECRET=<secret> \
  E2E_LOAD_PREFILL=100000 E2E_LOAD_STAGES=20,100 E2E_LOAD_STAGE_MS=60000 E2E_LOAD_MAX_LAG_MS=30000 \
  node --import tsx run.ts load
```

Each run uses a new object unless `E2E_LOAD_OBJECT` names one. On local workerd, a pre-fill of 100,000 took about six minutes at 50 triggers in flight, and wrote about 1.8 million rows. The object, not the client, limited the rate: 100 triggers in flight were about 15% faster. The stages of the first run trigger about 46,000 executions at the planned rates.

### How a run proceeds

The driver runs one stage per rate. In each stage, it triggers executions for `stageMs`, with exponential gaps between triggers. So the triggers arrive unevenly, at the stage's mean rate. Each trigger picks one of these kinds:

- one step,
- ten steps,
- a delay of one second between two steps,
- a parent that starts two children and joins them,
- a step that throws.

After the last trigger of a stage, the driver lists executions until every execution of the stage has ended, or until the settle timeout passes. Between listings, it waits on the newest open execution. The listing goes newest first and stops at the stage's oldest execution, so it does not read pre-filled executions. The next stage starts after that.

The driver stops the ramp early, and gives the reason in the report, after a stage in which:

- more than a tenth of triggers rejected,
- executions were still open at the settle timeout, or could not be listed until then, or
- lag p50 was above `maxLagMs`, when that option is set. With `waitEvery`, the rule uses waited lag instead.

A trigger that rejects, such as a `503` from the routing Worker, is counted and sampled in the stage's report, and the driver does not try it again. A failed `list`, `wait` or probe call is counted, and the driver tries it again until the settle timeout.

### Options

The local callers read these environment variables:

| Variable | Default | Meaning |
| --- | --- | --- |
| `LOAD_STAGES` | `1,5,20,50` | Trigger rates per second, one stage each |
| `LOAD_STAGE_MS` | `10000` | How long each stage sends triggers |
| `LOAD_SETTLE_MS` | `60000` | How long a stage waits for its executions to end |
| `LOAD_MAX_LAG_MS` | none | Stop after a stage whose lag p50 is above this |
| `LOAD_WAIT_EVERY` | none | Time every nth execution from the client with `wait` |
| `LOAD_PREFILL` | `0` | Single-step executions to run before the first stage |
| `LOAD_PREFILL_CONCURRENCY` | `20` | Pre-fill triggers in flight at once |
| `LOAD_SEED` | the clock | Seeds the gaps and the choice of kind |
| `LOAD_OUT` | `test/load/reports/<runtime>-<run ID>.json` | Where the JSON report goes |

The Cloudflare scenario reads the same options with an `E2E_` prefix: `E2E_LOAD_STAGES`, `E2E_LOAD_STAGE_MS`, `E2E_LOAD_SETTLE_MS`, `E2E_LOAD_MAX_LAG_MS`, `E2E_LOAD_WAIT_EVERY` (default `20`), `E2E_LOAD_PREFILL`, `E2E_LOAD_PREFILL_CONCURRENCY` (default `50`) and `E2E_LOAD_OUT`. `E2E_LOAD_LIST_LIMIT` sets the page size of `list` (default `1000`). Each request sends the `x-e2e-secret` header and has a time limit of 30 seconds.

### Reading the report

The callers print three tables and write the full report as JSON.

The first table has one row per stage:

| Column | Meaning |
| :--- | :--- |
| `sent/s` | The rate that the driver reached |
| `trigger p50 / p99` | How long `trigger` took to resolve, measured by the driver |
| `ended` | The stage's executions by status, children included |
| `lag` | `updatedAt - admittedAt` of each execution, less the time that its delays take by design, read from the views that `list` returns |
| `settle ms` | The time from the stage's last trigger until every execution ended |
| `waited lag` | Only with `waitEvery`. The driver times every nth execution from when it sends the trigger until `wait` returns the execution terminal, less the time that its delays take by design. It includes the network time of the trigger request and of the last `wait` response. `(n)` is the number of executions timed |

The second table splits lag by kind. `child` is the children that `parent` starts. Their lag counts from their own admission.

The third table shows the caller's probe values before and after each stage:

- **In-memory** reports the heap and RSS of the process.
- **SQLite** reports the row count of `executions`, the database size and the WAL size.
- **Cloudflare** reports the object's database size and the `rowsWritten` of the runtime's SQL cursors, counted by the test Worker. The Worker holds that counter in memory, so it starts again from zero when the object restarts. The probe also returns `constructedAt`, the time when the object instance was constructed. When `constructedAt` changes during a stage, the report marks the stage `(restarted)`, and the `rowsWritten` figures of that stage do not give the rows that the stage wrote.

**Lag on Cloudflare does not include the time spent running an execution.** On Cloudflare, `Date.now()` advances only after I/O, and Durable Object SQL is not I/O. An execution that runs to the end within one request or one alarm therefore has the same `admittedAt` and `updatedAt`, and its lag reads 0. Lag there shows the time an execution waited across requests and alarms, such as the alarm after a delay. For this reason, the Cloudflare scenario times every 20th execution from the client, and its `maxLagMs` rule uses that waited lag. The timed executions add `wait` requests to the object's load.

The number to watch is the rate at which lag starts to climb from one stage to the next. With `LOAD_PREFILL`, compare lag against a run without pre-fill to see whether claims and lists slow down as the table grows. Finished executions are never deleted, so the table only grows.

The only check is that every execution ended in the status that its kind should end in: `failed` for the throwing kind, and `completed` for the others. An execution that is still open after the settle timeout fails the check, and the caller then exits with code 1. There are no timing thresholds.

Compare numbers only between runs on the same runtime and machine. The runtimes differ in hardware, worker processes, concurrency and network, so numbers from two runtimes do not rank them. CPU time per execution on Cloudflare cannot be measured inside a Worker. Read it from Cloudflare's analytics for the Worker.
