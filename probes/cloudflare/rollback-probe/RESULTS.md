# Rollback probe results, 2026-12-04

This probe runs the remote runtime tests of `test/cloudflare-e2e/remote` against a runtime object deployed on Cloudflare, not in local workerd. It checks that `storage.transaction` around a call and its reply row undoes the call's writes on Cloudflare.

The Worker bundled `packages/cloudflare/src` at commit `99f2190`. The packages that the Worker uses did not change up to commit `1a915bb`. The Worker ran with `compatibility_date` 2026-10-15 and Wrangler 4.165.0. The process side ran in Node 24.19 on a Mac in London.

## Summary

Every test passed on Cloudflare. The conformance suites skipped 6 tests, which workerd skips too:

| File | Tests | Passed |
| :--- | ---: | ---: |
| `rollback.probe.mts` | 39 | 39 |
| `remote.probe.mts` | 10 | 10 |
| `suites.probe.mts` | 278 | 272, and 6 skipped |

## How the probe reaches into the object

The workerd tests enter the object with `runInDurableObject`. A deployed object cannot be entered like that, so `worker.ts` adds a control endpoint, `POST /__probe/<deployment ID>`, with the same token as the runtime. The endpoint does these things inside the object:

- `receive` passes one call message to `RuntimeHost.receive`. It sets the hook of a fault for that one call, and clears the hook before it answers. So the hook does not depend on the object staying in memory between requests.
- `snapshot` reads every row of every table of the runtime, without the reply rows and the tables of the commit fault.
- `breaker` creates the tables of the commit fault.
- `sql` runs one SQL statement.

The conformance suites set the object's clock to the suite's clock. In workerd the test and the object share an isolate, so the test replaces `host.clock`. Here the process adds `probeNow` to each call message and to the URL of each socket, and the probe's object uses that value as its clock. The object handles one message at a time, so a call runs with the clock of its own message.

## Rollback

The cases are copied from `rollback.workerd.mts`. There is one case for each runtime method that writes, 19 methods in all. The first test checks that the cases cover every served method that writes.

### When the reply row write throws

All 19 cases passed. The hook inserts a reply row with the call's ID before the host inserts its own, so the host's insert fails on the primary key. The call rejects with an `InfrastructureError`. After the failure, every table of the runtime is equal to the snapshot from before the call, and no reply row has the call's ID. The same call without the fault then changes the tables, so the check is not empty.

### When the commit fails

All 19 cases passed. The hook inserts a row that breaks a deferred foreign key, after the reply row. After the failure, every table of the runtime is equal to the snapshot from before the call. The same call without the fault then changes the tables.

On Cloudflare, as in workerd, the failed commit resets the object. The call into the object rejects, and the host never sends a reply. So the hook cannot report its call ID back, and the test does not check the reply row of the failed call. Instead, the worker logs a line in the hook before it breaks the commit. `wrangler tail` sampled 7 of the 19 failed calls. Each of them had the line `probe fault commitFails on <method>` and then the exception, in the same invocation of the object.

## Remote

The tests are copied from `remote.workerd.mts`, with one more test of a wake after hibernation. The process side opens real WebSockets to the Worker with the global `WebSocket` of Node. The tests of large replies send each call twice with the same ID through the control endpoint, as `remote.workerd.mts` does.

| Test | Result |
| :--- | :--- |
| The Worker refuses a request without the token (401), a request without an upgrade (426) and an empty path (404). The same request with the token upgrades (101) | Passed |
| The Worker refuses a path with a `/` after the leading one (400) | Passed |
| The object refuses another protocol version with `refused`, and closes with code 4000 | Passed |
| Each deployment ID has its own object | Passed |
| A process hears a wake when another process admits an execution | Passed |
| A process hears a wake after the object was idle for 20 seconds | Passed |
| A reply row stays until the process confirms it | Passed |
| The clock of the process follows the object's clock | Passed |
| A `writeStep` with a 1.5 MB result, sent again with the same call ID, gets the full record. The longest stored reply value is under 1,000 characters | Passed |
| A conflicting `commitStoreMutation` whose reply is too large fails with an ordinary error, and its writes are undone | Passed |

The error of the conflict was:

```
The reply of stores.commitStoreMutation is too large to store in the runtime object: it needs 2100125 bytes, and a reply can have at most 2000000 bytes. The call was undone.
```

## Conformance suites

`suites.probe.mts` registers the execution, store, effect, join and cancellation conformance suites, as `suites.workerd.mts` does. Each runtime is a `connectRemoteRuntime` client over a WebSocket to its own object. 272 tests passed in 335 seconds, about 1.2 seconds for each test.

6 tests were skipped. Each of them checks that a write commits together with another write, and needs a harness function that makes a commit fail, such as `failStartCommits`. Neither this harness nor the harness of `suites.workerd.mts` has these functions, so the tests skip in workerd too. The rollback tests above cover the same property for the remote runtime.

## Differences from local workerd

- **The error of a failed commit.** On Cloudflare, the caller of the object sees only `Error: internal error; reference = <id>`, and `wrangler tail` shows the same text, without the SQLite error. `rollback.workerd.mts` only checks that the call rejects, so the probe does not compare the text with workerd. The rollback is the same.
- **The close of a refused socket.** The `refused` message arrived 2 ms after the socket opened. The close event with code 4000 arrived about 10 seconds later, in Node. In workerd the close is immediate. The client stops when it receives `refused`, not when the socket closes, so the delay does not slow the client.
- **Large calls are slow through the control endpoint.** The `writeStep` test took 16 seconds and the conflict test took 33 seconds. Each sends calls of 1.5 MB twice over HTTPS from London. This is the probe's path, not the WebSocket path of a process.

## How to run it

1. Deploy under a new name, and set the token as a secret. Send the token without a newline, because `wrangler secret put` keeps a trailing newline from standard input:

   ```sh
   wrangler deploy --name durable-rollback-probe-<suffix>
   printf %s "$TOKEN" | wrangler secret put RUNTIME_TOKEN --name durable-rollback-probe-<suffix>
   ```

2. Run the tests from this folder with the root `vitest`. The files end in `.probe.mts`, so the root test run does not pick them up:

   ```sh
   PROBE_URL=https://durable-rollback-probe-<suffix>.<subdomain>.workers.dev PROBE_TOKEN=$TOKEN \
     ../../../node_modules/.bin/vitest run --reporter verbose
   ```

3. Delete the Worker. This also deletes its Durable Object namespace:

   ```sh
   wrangler delete --name durable-rollback-probe-<suffix>
   ```

The run was repeated on 2026-12-04 at commit 378d49e, and its raw output is in `output-2026-12-04.txt`: 321 tests passed and 6 were skipped. The rollback tests passed 39 of 39, the remote tests 10 of 10, and the conformance suites 272, with the same 6 tests skipped.
