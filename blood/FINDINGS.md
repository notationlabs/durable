# Findings

Durable for Blood covers every area of the documented TypeScript API, with the gaps in [PARITY.md](PARITY.md). A workflow can be rewritten from TypeScript to Blood, and deployed while its executions run. [PLAN.md](PLAN.md) has the design and the details. This page has the results, and what needs a decision.

## A workflow can change its language while it runs

Both languages use the same tables, step keys, records and errors. The tests run the same workflow in TypeScript, in Blood, and in both with a switch at each delivery. Then they compare the rows, the results and the calls.

| Test | Runs compared | Different |
| :--- | :--- | :--- |
| Steps, retries, branches, deploys, cancellation | 1,964 | 0 |
| Stores, effects, children, retention | 1,905 | 0 |
| The same two tests with Blood in the runtime of Cloudflare Workers | 3,866 | 0 |

The tests ignore `lease_duration`, the `stack` of an error, and the wording after "is not a durable value:". They round up fractions of a millisecond from TypeScript. `blood test` has 429 tests, and all of them pass.

These cases are different, or can't move:

- **A race after a dead worker.** The delay of a race can be over before another branch begins its next step. TypeScript still runs that step, and Blood doesn't.
- **A forced cancellation during a delivery.** TypeScript can still start a child for the parent that has ended. Blood refuses.
- **Values.** A `BigInt` has 64 bits. Text with half of a surrogate pair, and JSON with more than 128 levels, can't be read.
- **A union of objects**, such as `{ type: "paid", chargeId }`, needs a struct with optional fields in Blood.
- **`None` is stored as `null`**, and TypeScript stores a missing value as `undefined`.

## What Blood adds

- `durable.check` runs a workflow through each result that its calls can have, with a worker that dies, a cancellation and a deploy in between. It found a message that gets lost in an example of the TypeScript docs.
- The compiler lists what a workflow needs and how it can fail. A workflow can't use the clock or the network directly.

## Cloudflare

Blood workflows run in a Worker as WebAssembly, and the `DispatcherObject` of TypeScript stays as it is. This is only tested on a local computer, in `workerd`. Memory, CPU limits and JSPI in a deployed Worker are untested. A native Blood program can't keep its state on Cloudflare yet. A probe shows that it's practical.

## Speed

On a RAM disk, Blood runs about as fast as TypeScript, except for `Step.graph` and for starting executions. On a real disk it ran 807 executions of one step per second, and TypeScript 2,153. Most of that difference is the flush of a commit on macOS, where the SQLite of Blood uses a safer and slower call. Fewer commits would help most. Replay is about six times faster than in TypeScript. See [Speed](PLAN.md#speed).

## Risks

- Blood is pre-alpha, and its TLS and cryptography are unaudited.
- A trap or an endless loop in a workflow affects the whole native program, because there are no worker processes.
- While another process writes, a step that waits to be saved blocks the reads of its program.
- A program that provides `durable_host.Serving` and never serves ignores SIGTERM.

## Decisions for the maintainer

1. **Steps that can fail.** `durable.Step.try_run("key", CrmFailure.raise) { .. }` names the type of the failure, because a generic function can't find it out.
2. **Cancellation.** A workflow lists `durable.WorkflowCancelled` in `fails`, and can catch it to clean up.
3. **Checking the SQLite file.** It is checked once, when it opens. A check after each commit of another connection is safer, and slower as the file grows.
4. **Hashed step keys.** `main` at v0.12.0 still makes a key for a step without one. Blood always needs a key, so a TypeScript workflow without keys can't move.

## Before `blood` is merged into `main`

`docs/site.ts` uses `languages`, an option that the published docs framework doesn't have. Release the branch `language-switch` of the docs framework first.

## Seen in TypeScript, and not changed

In the code:

- `SqliteExecution.start` doesn't check the lease of the parent, so a parent that was cancelled by force can still start a detached child, which runs. Seen in a test.
- `packages/sdk/src/client.ts` doesn't export `ExecutionPrunedError`, which the HTTP SDK throws.
- If a deadline has already passed whenever a delivery begins, an execution with two waits in branches never ends. This needs a worker that hands over after each step. Blood does the same.
- `/events` sends a `WorkflowCancelledError` with the stack of the server. From reading.
- `Runtime.heap` returns an empty history for a pruned execution, so a very late delivery could repeat calls. From reading.

In the docs:

- The last example of `core/waiting-on-state.md` can close a conversation with an unread message. The checker found this in the Blood version.
- The example in `core/cancellation.md` only catches a cancellation around the wait, so seats can stay reserved. From reading.
- The sample in `authoring/store-client.md` removes waiters without waking them.
- `reference/http.md` and `internals/http-wire.md` leave out `clear-divergence`, which is a write.
- The build of the site warns about 13 wrong heading anchors.

## Running the tests

- `BLOOD_JOBS=4 nice -n 10 blood test` limits the test processes. Without `BLOOD_JOBS`, Blood starts one for each core.
- `probes/interop/interop.ts` and `state.ts` compare the languages on the same file, `probes/http/interop.ts` over HTTP, and `npm test` in `probes/cloudflare` in `workerd`. Each file says how to run it.
