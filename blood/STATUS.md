# Status

Work paused on 2026-12-24, after the fixes for the second review were merged into the local branch `blood`. Nothing has been pushed. Delete this file when the port is finished.

## Next

1. Measure the speed of Blood and TypeScript again, in turns, on a quiet computer. `probes/speed/main.blood` and `probes/speed/compare.ts` do this. The table in `PLAN.md` was measured under a high load, before the threads shared a connection.
2. Do a third review with a new agent, and fix what matters.
3. Have an agent check the comments with the `code-comments` skill, and run `blood lint`.
4. Remove the worktrees `worktrees/durable-blood-*` and their branches. All of their work is merged. `durable-blood-http` has the `node_modules` for `probes/http/interop.ts`, so remove it last.
5. Write the final report, with the decisions below.

## Known and not fixed

- `DispatcherOptions` multiplies some times without a check, such as `stop_ms`. From reading, a very large value ends the process.
- A program that provides `durable_host.Serving` and never serves ignores SIGTERM. Only the docs warn about it.
- A step that is saved while another process writes blocks the program's reads, because there is one connection.
- Cloudflare doesn't work yet. The probe is in `worktrees/durable-wasm-probe`.
- The commits limit the speed. Saving several steps in one commit would help most.

`PARITY.md` lists what TypeScript has and Blood doesn't.

## For the maintainer to decide

- Steps have positions and not keys, so reordering finished steps parks running executions.
- An operation has one retry policy. In TypeScript each failure can choose its own.
- A workflow sees a cancellation as the failure `durable.Stopped.Cancelled`.
- `durable_sqlite` checks a file once, when it opens it. Damage while a program runs may be noticed late or not at all.
- Every activity needs the line `fn is_recorded() -> bool { false }`, and a missing `Recorded` layer is found at the start of the worker and not by the compiler.
- A renamed workflow has no stable ID.

## Running the tests

`BLOOD_JOBS=4 nice -n 10 blood test` limits the test processes. Without `BLOOD_JOBS`, Blood starts one for each core. Run one full test at a time, and at most two agents.
