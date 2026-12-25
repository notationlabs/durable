# Status

The port has every area of [PLAN.md](PLAN.md#work). It's on the local branch `blood`, and nothing has been pushed. [PARITY.md](PARITY.md) lists each difference from the TypeScript docs. Delete this file when the port is finished.

## Before `blood` is merged into `main`

`docs/site.ts` uses `languages`, an option that the published docs framework doesn't have. Release the branch `language-switch` of the docs framework first, and update `@notation/docs` in the site.

## Known and not fixed

- A program that provides `durable_host.Serving` and never serves ignores SIGTERM. Only the docs warn about it.
- A step that is saved while another process writes blocks the program's reads, because there is one connection.
- `packages/cloudflare` is only tested in `workerd` on a local computer. Nobody has deployed it.
- The commits limit the speed. Saving several steps in one commit would help most.
- An execution that can't be read stays due, so each claim reads it again.

## For the maintainer to decide

- `durable_sqlite` checks a file once, when it opens it. Damage while a program runs may be noticed late or not at all.
- A step that can fail needs the type of its failure as an argument, as in `durable.Step.try_run("key", CrmFailure.raise) { .. }`.
- `Option.None` is recorded as `null`. TypeScript records a missing value as `undefined`.
- A race's delay can be over before another branch begins its next step, for example after a worker died. TypeScript still runs that step, and Blood doesn't.

## Running the tests

- `BLOOD_JOBS=4 nice -n 10 blood test` limits the test processes. Without `BLOOD_JOBS`, Blood starts one for each core.
- `probes/interop/interop.ts` and `state.ts` compare both languages on the same database file, and `probes/http/interop.ts` does it over HTTP. Each file says how to run it.
