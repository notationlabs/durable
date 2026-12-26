# Release findings

A TypeScript worker and a Blood worker can take turns on a running execution. Keep the SQLite file or runtime object and the execution ID. The workflow ID and version, explicit step keys, value shapes, failure names, store identities, effect IDs and child requests must agree.

**Check the keys before a cutover.** A step with a new key cannot reuse the old result. Let executions that depend on generated TypeScript keys finish on their original code. See [Moving from TypeScript](docs/core/moving-from-typescript.md) and the [API comparison](PARITY.md).

The [release order](#release-order) matters. The docs need the framework update before this branch can merge. Live Cloudflare deployment remains untested.

## Verification

We ran the [Blood release checks](README.md#check-a-release-locally) in a temporary Cloudflare container on x86-64 Linux with Blood 0.0.23, Node 24.22.1 and Bun 1.3.14. The order example installs the published TypeScript runtime `0.12.0`. Other comparisons use the runtime built from the same checkout as Blood. We ran the Workers in local `workerd` inside the container.

| Check | Result |
|---|---|
| Compiler, lint and Blood tests | All 469 tests passed, with no skips or refusals. The compiler check passed. Lint returned 98 suggestions and no warnings or errors. |
| Documentation | 60 pages and 200 code blocks passed, including compiler errors and quickstart output. |
| Git consumer | All eight Blood packages resolved outside the workspace. The quickstart ran and the native worker with remote storage built without the SQLite adapter. |
| Cutover from v0.12.0 and back | Each direction completed two orders with the original reservations intact. |
| Native workflows, retries, branches, upgrades, cancellation | 1,981 runs compared, no differences. |
| Native stores, effects, children and retention | 1,885 runs compared, no differences. A separate pair of workers ran 100 parents and 100 children, leaving no waiters. |
| HTTP | 17 checks with the TypeScript client and 22 with the Blood client passed, including 100 simultaneous waits. Both servers agreed on 139 request cases and a cancellation during an open `/events` request. |
| WebAssembly workflows on Durable Objects | 3,863 delivery combinations in 285 scenarios, no differences. Seven checks passed for each of the four dispatch destinations. |
| Native worker and runtime object | Blood completed a TypeScript execution and TypeScript completed a Blood execution on the same object. Each kept the original step result. A connection dropped after the object committed admission and before it replied. The retry returned the original admission. |
| Signup Worker | Type check, Wasm build, admission, wait, repeated admission and poll passed. Wrangler’s dry run built a bundle of 867.62 KiB (280.44 KiB compressed), including 618 KiB of WebAssembly. |
| SQLite process deaths | Across 11 rounds, 23 writers were killed. All 34,892 acknowledged writes survived, with no gaps in the surviving writers’ sequences. Every integrity check passed. |
| Worker shutdown and process isolation | After six worker deaths all four orders completed. The test recorded 20 correct packing labels from 22 calls. Graceful shutdown, replay after a child crash, timeouts, large messages, parent disconnect and force cancellation passed. |
| Docs framework | 324 tests and the production build passed. A separate site installed the framework from Git and type checked Durable. Chromium, Firefox and WebKit passed with a fixed header and with the dock. All 1,147 public links and 1,284 links with internals enabled resolved. |

We checked all 58 pairs of pages, including 13 internal pages in each language. The [browser tests](README.md#check-the-language-switch) covered switching after a scroll, keyboard navigation, reloading, going back, remembering a choice and following guides with different filenames. We tested each layout at 320, 390, 800 and 1,280 pixels.

### TypeScript checks

The Linux runs used Node 26.15.1 and Bun 1.3.14. The project and test types checked. All 65 test files passed on Node and in both Bun modes.

| Suite | Passed | Skipped |
|---|---:|---:|
| Node | 3,295 | 38 |
| Bun, direct | 3,295 | 38 |
| Bun, isolated | 3,292 | 41 |
| Installed conformance package | 277 | 6 |
| Cloudflare, five suites on Linux | 823 | 14 |

The conformance suites skip cases that need restart or fault injection when the runtime under test lacks those hooks. The isolated Bun run also skips three tests that intercept calls inside the delivery process. In `workerd`, we ran the store update race inside the object to keep both promises in the same I/O context. The dispatcher does not need the separate service alarm test when it runs its own deliveries.

We ran [the HTTP scenarios](../test/cloudflare-e2e/run.ts) with inline and isolated deliveries. The eight quick scenarios and `force-cancel` passed in both modes. In each mode the caller saw cancellation while a step already in progress still finished.

We applied the pending changeset to the runtime and conformance package in a disposable checkout. Both local tarballs reported `0.12.1`. Their types checked together, the browser client bundled without Node imports and the same 277 checks passed with six skips. The signup example installed and type checked against that runtime. This was a rehearsal. The repository versions are unchanged.

### What the comparisons check

The workflow probes compare all-TypeScript runs with all-Blood runs and with changes of language between deliveries. They check activity calls, outcomes and saved records. They include interrupted races, a deadline on every delivery, cancellation, interrupted store updates, effects, child workflows and pruning. The [race cases](docs/core/concurrent-steps.md#delay-and-wait-race-priority) distinguish a wait recorded before a crash from a call that starts while the worker records that a delay elapsed. The native checks also run SQLite’s integrity check.

The native workflow comparison allows different error stacks and diagnostic text following `is not a durable value`. It rounds fractional times up to whole milliseconds. The state probe renames generated IDs by order of appearance, allows parallel calls to arrive in either order and omits `read_paths`. Blood subscribes to the whole store. A separate handoff test checks that a Blood update wakes a TypeScript waiter only when its selected paths change.

## SQLite and group commit

The [SQLite adapter](docs/internals/sqlite-storage.md) groups immediate transactions waiting on the same connection. A writer can pass its open transaction to the next writer. Each later writer uses a savepoint. All successful writers wait for the outer `COMMIT` before reporting success. The group ends at 64 writers, when there are no queued writers to join it, or when a writer rolls back. Readers can wait for that connection, including while SQLite waits for a write lock in another process.

Review of the speed changes exposed several failure cases.

- A failed savepoint release could persist a rejected write. The adapter now fails the group and rolls back. Failure to roll back a savepoint also fails the group.
- A constraint can make SQLite roll back a whole transaction. The adapter retires the transaction ID immediately, so a caller cannot accidentally continue in autocommit mode. A delayed rollback cannot take another writer’s transaction.
- SQLite triggers can ignore a change without reporting an error. Required writes check the affected row count. An insert that can legitimately conflict must find the stored row before treating it as a repeat. This protects claims, acknowledgements, step records, store receipts, child starts and effect outcomes.
- Opening an older file checks column names and repairs missing indexes. A cached statement reads column metadata after SQLite can recompile it. A native claim replaces the previous dispatch slot and stores its duration within the integer range TypeScript can read exactly.

**The recovery tests simulate process death.** With `GROUP_THREADS=4`, four processes share a database. Each starts four writers for the first eight rounds and one for the last three. The crash probes check acknowledged values, writer identities and sequence numbers after abrupt process exits. They do not simulate a power cut or a failed drive. The file uses WAL and `synchronous = FULL`. Open it only from trusted processes. Blood checks the file on open. Repeating a full check after every peer commit would make write costs grow with the database.

## Speed

The largest gains came from sharing a commit across writers, running dependency graphs and replaying a history. A step that writes alone still pays for a disk flush.

These are medians of five paired runs on a four-CPU x86-64 Linux container with a Btrfs volume. The [benchmark](docs/internals/benchmarks.md) alternated Blood 0.0.23 in release mode with Bun 1.3.14 and SQLite 3.53.0. Both adapters requested `synchronous = FULL`. The activities do almost no work. A ratio above 1 means Blood ran faster.

### Throughput with 5,000 earlier executions

| Workload | Unit | Blood | TypeScript | Relative speed |
|---|---|---:|---:|---:|
| One row per commit | µs | 430.0 | 351.4 | 0.82× |
| 100 steps in sequence | steps/s | 2,031.1 | 1,980.6 | 1.03× |
| One trigger at a time | triggers/s | 1,772.1 | 1,984.5 | 0.89× |
| One step, 10 executions at a time | executions/s | 1,463.3 | 581.1 | 2.52× |
| One step, 4 executions at a time | executions/s | 841.9 | 484.4 | 1.74× |
| 10 triggers at a time | triggers/s | 8,988.5 | 1,963.8 | 4.58× |
| Three steps, 10 executions at a time | executions/s | 1,144.0 | 390.8 | 2.93× |
| One store update at a time | updates/s | 1,585.7 | 910.7 | 1.74× |
| Store updates, 10 executions at a time | updates/s | 4,429.8 | 817.2 | 5.42× |
| One effect at a time | effects/s | 904.7 | 652.1 | 1.39× |
| Effects, 10 executions at a time | effects/s | 3,374.9 | 680.0 | 4.96× |

Starting with a new file, the relative rates at 10 executions at a time were 2.64× for one step, 3.03× for three steps, 5.19× for store updates and 5.32× for effects.

### Long histories and graphs

| Workload | Unit | Blood | TypeScript | Relative speed |
|---|---|---:|---:|---:|
| Write 2,000 steps | steps/s | 1,942.6 | 2,043.1 | 0.95× |
| Replay 2,000 steps | ms | 6.1 | 30.9 | 5.07× |
| Write 10,000 steps | steps/s | 1,951.7 | 1,890.7 | 1.03× |
| Replay 10,000 steps | ms | 29.0 | 126.0 | 4.34× |
| 800 nodes in 40 chains | nodes/s | 18,634.4 | 2,198.8 | 8.47× |
| 800 nodes in chains of five | nodes/s | 16,848.3 | 2,019.1 | 8.34× |
| 3,200 nodes in 40 chains | nodes/s | 21,984.1 | 2,171.1 | 10.13× |
| 3,200 nodes in chains of five | nodes/s | 15,583.1 | 2,168.8 | 7.19× |
| 8,000 nodes in 40 chains | nodes/s | 20,463.3 | 1,955.2 | 10.47× |
| 8,000 nodes in chains of five | nodes/s | 10,404.4 | 2,067.7 | 5.03× |

Use the default sizes for the first run. For the second, append `--long=10000 --nodes=2000 long graph` to the command in the benchmark guide.

### Filesystem limits

The Mac gave a different result. In a single run under load with 5,000 prior executions, a one-row transaction took 601.4 µs in Blood and 59.1 µs in TypeScript. The SQLite implementations use different flush calls on macOS. In that run Blood reached 25% of TypeScript throughput for sequential steps, 42% for sequential store updates and 15% for sequential effects. At ten concurrent executions, the three-step workload reached 80%. Measure on the target disk before sizing a worker pool.

## Workflow and delivery constraints

- Every Blood step takes a key from the author. The [checker](docs/core/testing.md) can run a workflow against sample activity results, cancellations, crashes and changes of code. Its coverage depends on the supplied examples and exploration limits.
- `try_run` takes the failure’s `raise` function so Blood can infer the type. A workflow lists `WorkflowCancelled` in `fails` and can catch it for cleanup. Propagate `Stopped` to the runner.
- A provider can complete an operation just before a worker dies without saving its result. Use the same idempotency key on retry. An effect can keep the provider’s answer after its delivery loses the right to save a step.
- Isolate workflows prone to traps in a separate process with `durable_host.Processes`. A native trap or endless loop can otherwise take down or block the host. Set the expired delivery limit for repeated crashes. Process isolation provides no security sandbox.
- `Option<T>` maps `.None` to null. Use `durable.Optional<T>` to preserve omission, undefined and null separately. Use `durable.Optional<f64>` or `durable.Optional<f32>` for nullable numbers. A non-finite number in Blood’s built-in `Option` becomes null. Use `durable.BigInt` for a JavaScript bigint. Blood strings require valid Unicode. The encoder accepts up to 120 levels of nested lists and objects. The reader accepts up to 128. For arbitrary JSON with application-defined keys, use [the plain JSON codec](docs/reference/durable.md#values).

## TypeScript changes

The two runtimes check the delivery lease before replay, child creation and workflow store writes. These checks prevent a late delivery from treating a pruned history as new, creating a detached child after force cancellation or updating a store from a revoked claim. Custom runtime authors should apply the same checks inside their transactions. The [changeset](../.changeset/guard-active-deliveries.md) describes the public changes.

An elapsed handover deadline no longer prevents a sibling branch from registering its wait. The HTTP client exports `ExecutionPrunedError` and the legacy events route omits the server’s cancellation stack. The TypeScript docs cover the last unread message, cancellation cleanup, waking store waiters and authorization for clearing divergence.

## Release order

1. Release `language-switch` in the docs framework. The `@notation/docs` entry in `pnpm-lock.yaml` still resolves to `be4c0f2`. Update it with `pnpm --filter @notation/durable-docs update @notation/docs` and rebuild the site before merging `blood`. Run `pnpm --filter @notation/durable-docs exec tsc --noEmit` and commit the lockfile. A rehearsal with a local mirror of `f856677` changed only the framework revision. The frozen install passed. The esbuild and Vitest peer warnings were identical with either revision.
2. Release the matching TypeScript runtime and conformance package together. Build the WebAssembly bridge against that runtime. The published v0.12.0 runtime predates the lease checks. For remote storage, update the state Worker in place before connecting Blood. Preserve its Durable Object binding, deployment ID and credentials. The native client requires the `delivery-leases` capability. The v0.12.0 greeting lacks it.
3. Give Blood consumers a published Git revision containing the workspace and all its packages. Use the same revision for every Durable dependency. Commit each application’s generated `package.lock`.
4. Run a staging deployment before claiming production Cloudflare support. Deployed resource limits, JSPI and network behavior remain unverified. Blood is pre-alpha. Its TLS implementation has not been audited as part of this work.

Keep a backup and rehearse the cutover on a copy. Stop the original dispatcher or give the workers disjoint workflow filters while only some workflows have moved. To go back, run the matching TypeScript code against the same state. The TypeScript code must understand any new records written after the cutover.
