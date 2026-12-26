# Test suites

Run commands from `blood/`. Use Blood 0.0.23 with the repository’s `package.lock` and install the TypeScript workspace dependencies at the repository root. Limit parallel jobs on a shared machine.

```sh
export BLOOD_JOBS=4
nice -n 10 blood check
nice -n 10 blood lint
nice -n 10 blood test
nice -n 10 bun docs/check.ts refused quickstart
nice -n 10 bash verify.sh package
```

The docs checker matches code excerpts to real files. The last two arguments also check compiler refusals and run the quickstart. The [conformance suites](../authoring/conformance.md) test storage with two connections, reopenings, time changes and injected failures.

The package check builds a separate project from the current Git commit. It replaces the repository URL with a local file URL and sets `BLOOD_PKG_ALLOW_LOCAL=1` for the test compiler only. It checks the resulting dependency revisions, quickstart output and access to every Durable package. Commit the files you want to exercise first.

## Switch languages during an execution

```sh
(cd docs/code/moving_from_typescript && npm ci --ignore-scripts)
nice -n 10 blood build moving_from_typescript.main -o /tmp/moving
nice -n 10 bun docs/code/moving_from_typescript/move.ts /tmp/moving
nice -n 10 blood build interop.main -o /tmp/interop
nice -n 10 bun probes/interop/interop.ts /tmp/interop
nice -n 10 blood build interop.state.main -o /tmp/interop-state
nice -n 10 bun probes/interop/state.ts /tmp/interop-state
```

The cutover example pins the TypeScript package to v0.12.0. It hands two orders over during a two-day wait in each direction and checks the original reservation rows, provider calls and final outcomes.

The probes run both implementations and vary the language between deliveries. They compare calls, outcomes and database rows. A workflow can finish with the right result and still have a broken receipt or a leaked waiter. The mixed-worker cases also check the file with SQLite.

```sh
nice -n 10 blood build http_probe.server.main -o /tmp/http-server
nice -n 10 blood build http_probe.client.main -o /tmp/http-client
nice -n 10 node ../node_modules/tsx/dist/cli.mjs probes/http/interop.ts /tmp/http-server /tmp/http-client
(cd probes/cloudflare && npm ci && nice -n 10 npm test)
```

The Cloudflare tests use local `workerd`. They cover WebAssembly workflows, dispatch destinations and a native worker connected to a Durable Object. They cannot establish production resource limits.

## Stop and kill workers

```sh
nice -n 10 blood build sqlite_probe.main -o /tmp/sqlite-probe
nice -n 10 bash probes/sqlite/stress.sh /tmp/sqlite-probe
THREADS=4 FRESH=1 nice -n 10 bash probes/sqlite/stress.sh /tmp/sqlite-probe
nice -n 10 blood build worker.main -o /tmp/ship
nice -n 10 bash examples/worker/stop.sh /tmp/ship
nice -n 10 bash examples/worker/kill.sh /tmp/ship
nice -n 10 blood build isolated.main -o /tmp/isolated
nice -n 10 node examples/isolated/check.mjs /tmp/isolated
```

The SQLite probe compares every acknowledged counter value, worker ID and sequence number with the saved rows after abrupt process exits. With `THREADS=4`, four tasks per process contend for one connection and can share a commit. `FRESH=1` also races creation of the file. The shipping example checks recorded steps and calls separately. A worker can be killed between a successful call and recording its result. That call can run again. The isolation test checks what happens to the parent and child when one exits early.
