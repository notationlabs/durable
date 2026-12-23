# Test Suites

The repository has suites that `pok test` runs, suites that run inside workerd, and scenarios that run against a Worker on local workerd or on Cloudflare. [CONTRIBUTING.md](https://github.com/notationlabs/durable/blob/main/CONTRIBUTING.md) lists the commands that build the packages and run the main suites. This page says what each suite covers and how to run the suites that `pok test` does not run.

## Suites that `pok test` runs

| Command | What runs |
| :--- | :--- |
| `pok test bun` | The Vitest suite in `test/`, on Bun |
| `pok test conformance` | The conformance suites against the published packages, under Node |
| `pok test isolated` | The `test/` suite again, with each delivery run as a delivery outside the Cloudflare dispatcher |
| `pok test all` | Every suite in sequence |

Local development runs on Bun. Some tests start child processes that import the private packages, and Node cannot resolve the extensionless imports in their source. CI also runs the suite under Node, with `NODE_OPTIONS=--import tsx`, so that the suite and its child processes load the source through tsx.

### Conformance against the published packages

`pok test conformance` builds nothing itself, so run `pok build` first. The command packs both published packages, installs them in an empty project, and runs every conformance suite under Node against the published SQLite runtime. It covers `@notation/durable/runtime`, `@notation/durable/sqlite/node` and `@notation/durable-conformance` as they are installed from the tarballs.

### Isolated deliveries

`pok test isolated` sets `DURABLE_TEST_DELIVERIES=isolated`. `vitest.config.ts` then replaces `@durable/test-invoker` with `test/isolated-test-invoker.ts`. This invoker runs each delivery as a delivery outside the Cloudflare dispatcher runs: it encodes the request, each call and the report, and the workflow reaches the runtime through the remote runtime of the delivery protocol.

A test that depends on a delivery running in the dispatcher's process is skipped in this mode with `test.skipIf(ISOLATED_DELIVERIES)`, and a comment next to it says why.

### The alarm invariant of the workflow object

`test/cloudflare-arm-invariant.test.ts` runs random sequences of triggers, cancellations, alarms and evictions against the workflow object over fake storage. After each step it checks that the alarm covers the earliest claim time.

- A failure prints its seed.
- `ARM_SEED=<seed>` runs that sequence again.
- `ARM_RUNS` sets how many sequences run from that seed.

### The client of a remote store

`test/remote-store.test.ts` and `test/remote-store-conformance.test.ts` run `connectRemoteRuntime` against the host of the runtime object (`RuntimeHost`) over a fake socket. They cover reconnects, calls that the client sends again, confirmations and wakes. The same client runs over real WebSockets in the `remote` suite in workerd, below.

## Suites that run inside workerd

These suites run with `@cloudflare/vitest-plugin`, on real Durable Object storage and alarms. They need no Cloudflare account and no build. CI runs them in the `workerd` job.

```sh [Terminal]
node ./node_modules/vitest/vitest.mjs run --root test/cloudflare-e2e/conformance
node ./node_modules/vitest/vitest.mjs run --root test/cloudflare-e2e/host
node ./node_modules/vitest/vitest.mjs run --root test/cloudflare-e2e/service
node ./node_modules/vitest/vitest.mjs run --root test/cloudflare-e2e/destinations
node ./node_modules/vitest/vitest.mjs run --root test/cloudflare-e2e/remote
```

| Suite | What it covers |
| :--- | :--- |
| `conformance` | The runtime conformance suites, on Durable Object storage |
| `host` | The scenarios of the workflow object. The alarms are the alarms that workerd fires |
| `service` | A dispatcher with `toService`, and a second Worker script with a `WorkflowService` entrypoint |
| `destinations` | One set of workflow tests against a dispatcher of each destination |
| `remote` | `RuntimeObject`, `runtimeFetch` and `connectRemoteRuntime`, over real WebSockets through the Worker |

Local workerd puts every instance of a class in one isolate and has no CPU limit. So the `host` suite covers the calls between an object and the instances that run its deliveries, and the deployed scenarios below cover the isolation.

The plugin runs a second script only as JavaScript. So `service/vitest.config.mts` bundles `deliveries.ts` with esbuild before the suite starts.

The `destinations` suite exercises all four Cloudflare destinations across steps, retries, delays, child workflows, joins, stores, effects, concurrent steps, and cancellation. For external destinations, every call crosses workerd's RPC boundary, with a second script for `WorkflowService` and an in-script Queue consumer. **Any change to the delivery protocol or a destination must pass this suite for all four destinations.**

The `remote` suite runs the runtime conformance suites through a runtime object. `rollback.workerd.mts` makes each runtime method that writes fail after its writes, once by making the write of its reply row throw and once by making the commit fail. Each time, it checks that the method's writes are gone. [Remote Runtime](./remote-runtime.md#stored-replies-a-call-and-its-reply-commit-together) says why this matters.

## Scenarios on a Worker

The scenarios in `test/cloudflare-e2e/run.ts` run a test Worker against the built package. They are not part of `pok test` or CI. On local workerd:

```sh [Terminal]
pok build
cd test/cloudflare-e2e
pnpm exec wrangler dev --port 8799 --var E2E_SECRET:local
E2E_URL=http://localhost:8799 E2E_SECRET=local node --import tsx run.ts
```

The same scenarios run against a deployed Worker. Deploy the test Worker with a secret, pass its URL and the secret to `run.ts`, and delete the Worker afterwards. Every route refuses a request without the secret:

```sh [Terminal]
export CLOUDFLARE_ACCOUNT_ID="your-account-id"
export CLOUDFLARE_API_TOKEN="your-api-token"
export E2E_SECRET="your-e2e-secret"
pnpm exec wrangler deploy --var E2E_SECRET:$E2E_SECRET
export E2E_URL="https://durable-e2e-test.<subdomain>.workers.dev"

node --import tsx run.ts                      # the quick set, about 1 minute
node --import tsx run.ts evict-many           # ten idle evictions in parallel, about 62 minutes
node --import tsx run.ts soak                 # one hour; E2E_SOAK_MS=86400000 E2E_SOAK_RATE=0.1 for 24 hours
node --import tsx run.ts spin                 # a CPU-bound step
node --import tsx run.ts spin-neighbours      # a CPU-bound step next to steps that wait, about 4 minutes
node --import tsx run.ts spin-steps           # steps that together pass the CPU limit
node --import tsx run.ts force-cancel         # a forced cancellation while a step waits
node --import tsx run.ts step-cost where      # the time between two steps, and where a step runs
node --import tsx run.ts alarm-set alarm-fail # how Cloudflare fires and retries alarms, about 12 minutes

pnpm exec wrangler delete
```

`E2E_MODE` picks the dispatcher class that a run uses, so one deployment can compare execution modes:

| Mode | Configuration |
| :--- | :--- |
| `isolated` | Runs deliveries in `WorkflowObject` instances with no delivery limit |
| `inline` | Runs deliveries in the claiming dispatcher with no delivery limit |
| `isolated-limit` | Runs deliveries in `WorkflowObject` instances with a delivery limit of 3 |
| `inline-limit` | Runs deliveries in the claiming dispatcher with a delivery limit of 3 |

`isolated` is the default (`toDurableObject`), while `inline` uses `inDispatcher`. The `-limit` modes configure `maxExpiredDeliveries: 3`.

A step function may run in another instance than the object that admitted its execution. So the test workflows send their counters and log rows to the object that admitted the execution. The trigger middleware records that object in the execution's context, and the debug routes read the counters there.

Notes on single scenarios:

- **`spin-neighbours`** – Compares the two ways to run deliveries. Run it with `E2E_MODE=isolated-limit` and with `E2E_MODE=inline-limit`.
- **`spin`** – `wrangler.jsonc` sets no CPU limit, so Cloudflare resets a delivery after the default 30 seconds. To let a longer `spin` finish, add `"limits": { "cpu_ms": 300000 }` before you deploy.
- **`where`** – `E2E_JURISDICTION=eu` creates the object in that jurisdiction, and `where` then checks that its step ran in the same jurisdiction.
- **`evict-many`** – Runs `evict` on ten objects with delays from 5 to 60 minutes (`E2E_EVICT_DELAYS_MS`). A run fails unless a different instance ran the step after the delay, so it does not pass on local workerd.
- **`deploy`** – Needs a `wrangler deploy` with a changed `padding.ts` about 20 seconds after the scenario starts.

Each `run.ts` process uses a new object unless `E2E_OBJECT` names one. So scenarios can run at the same time in separate processes.

The `load` scenario of `run.ts` is the Cloudflare caller of the load suite. See [Benchmarks & Load](./benchmarks.md#load-suite).
