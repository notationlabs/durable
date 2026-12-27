# Test suites

Run commands from `blood/`. Use Blood 0.0.23 with the repository’s `package.lock` and install the TypeScript workspace dependencies at the repository root. Limit parallel jobs on a shared machine.

```sh
export BLOOD_JOBS=1
nice -n 19 blood check
nice -n 19 blood lint
nice -n 19 blood test
nice -n 19 bun docs/check.ts refused quickstart
nice -n 19 bash verify.sh package
```

The docs checker matches code excerpts to real files. The last two arguments also check compiler refusals and run the quickstart. The [conformance suites](../authoring/conformance.md) test storage with two connections, reopenings, time changes and injected failures.

The package check builds a separate project from the current Git commit. It replaces the repository URL with a local file URL and sets `BLOOD_PKG_ALLOW_LOCAL=1` for the test compiler only. It checks the resulting dependency revisions, quickstart output and access to every Durable package. Commit the files you want to exercise first.

## Switch languages during an execution

```sh
(cd docs/code/moving_from_typescript && npm ci --ignore-scripts)
nice -n 19 blood build moving_from_typescript.main -o /tmp/moving
nice -n 19 bun docs/code/moving_from_typescript/move.ts /tmp/moving
nice -n 19 blood build interop.main -o /tmp/interop
nice -n 19 bun probes/interop/interop.ts /tmp/interop
nice -n 19 blood build interop.state.main -o /tmp/interop-state
nice -n 19 bun probes/interop/state.ts /tmp/interop-state
```

The cutover example pins the TypeScript package to v0.12.0. It hands two orders over during a two-day wait in each direction and checks the original reservation rows, provider calls and final outcomes.

The probes run both implementations and vary the language between deliveries. They compare calls, outcomes and database rows. A workflow can finish with the right result and still have a broken receipt or a leaked waiter. The mixed-worker cases also check the file with SQLite.

When an execution changes languages during a race, distinguish the order in which calls start from the decision saved by the winner. In the `news` graph a child join and a timer can start in either order. With a handoff after each step, the worker can die after recording just the join or just the timer. The next delivery can then have a different winner.

The graph tests check each new delivery against the steps already saved in that execution. They check the winner against the waits recorded at the time of the crash and check for stale waiters at the end. After a decision, switching languages must leave the same records and activity calls as continuing in the original language.

```sh
nice -n 19 blood build http_probe.server.main -o /tmp/http-server
nice -n 19 blood build http_probe.client.main -o /tmp/http-client
nice -n 19 node ../node_modules/tsx/dist/cli.mjs probes/http/interop.ts /tmp/http-server /tmp/http-client
(cd probes/cloudflare && npm ci && nice -n 19 npm test)
```

For the complete Cloudflare check, install the dependencies in `examples/signup` with `npm ci` too. Run `nice -n 19 bash verify.sh cloudflare` from `blood/`. Wrangler generates the Worker types before TypeScript checks the probes. The bundler and compiler resolve the same package sources through `probes/tsconfig.json`.

The Cloudflare tests use local `workerd`. They cover WebAssembly workflows, dispatch destinations and a native worker connected to a Durable Object. They cannot establish production resource limits.

## Stop and kill workers

```sh
nice -n 19 blood build sqlite_probe.main -o /tmp/sqlite-probe
nice -n 19 bash probes/sqlite/stress.sh /tmp/sqlite-probe
THREADS=2 FRESH=1 nice -n 19 bash probes/sqlite/stress.sh /tmp/sqlite-probe
nice -n 19 blood build worker.main -o /tmp/ship
nice -n 19 bash examples/worker/stop.sh /tmp/ship
nice -n 19 bash examples/worker/kill.sh /tmp/ship
nice -n 19 blood build isolated.main -o /tmp/isolated
nice -n 19 node examples/isolated/check.mjs /tmp/isolated
```

The SQLite probe compares every acknowledged counter value, worker ID and sequence number with the saved rows after abrupt process exits. With `THREADS=2`, two tasks per process contend for one connection and can share a commit. `FRESH=1` also races creation of the file. The crash tests require at least one confirmed process death per run. If every SQLite writer finishes too soon, increase `WRITES`. The shipping example checks each box label against its order and step key. The graceful shutdown test also checks that the worker gave up its lease. A worker can be killed between a successful call and recording its result. That call can run again. The isolation test checks what happens to the parent and child when one exits early.
