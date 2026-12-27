<!-- code: ../packages/conformance -->

# durable_conformance

Add `durable_conformance` to the test dependencies of a storage adapter. Its suites exercise the storage contracts through the same services that a dispatcher and workflow use. The [authoring guide](../authoring/conformance.md) shows how to supply two connections, inject faults and reopen the same database.

## Suites

Each constructor takes `Options` and returns a `Suite`.

| Constructor | Call for each case | Covers |
| --- | --- | --- |
| `executions` | `run_executions()` | Admission, reads, due work, claims, renewals and acknowledgements |
| `replay` | `run_replay()` | Attempts, versions and decisions |
| `stores` | `run_stores()` | Snapshots, receipts, waits and conflicting writes |
| `effects` | `run_effects()` | Pending requests, outcomes, conflicts and wakes |
| `children` | `run_children()` | Child starts, joins and completion |
| `cancellation` | `run_cancellation()` | Propagation, delivery and forced cancellation |
| `retention` | `run_retention()` | Tombstones, cleanup and protection of joined results |

```blood [suite.blood]
pub struct Options {
    // ...
    pub restarts: bool = true
    // ...
    pub part: u64 = 0
    pub parts: u64 = 1
}
```

`suite.next()` returns the storage number to open or `.None` at the end. A new number means empty storage. Reuse the data when it returns the same number. Run the matching method inside the layers for that case, then close them before calling `next` again.

`suite.broken()` and `suite.skipped()` return lists of diagnostics and skipped cases respectively. `suite.check()` fails the test for broken guarantees. Set `restarts: false` for ephemeral storage. To split a suite, run all `part` numbers from zero up to `parts - 1`.

## Test services

- `Peer.Outer` retains the view of the outer connection while the inner connection runs the case.
- `Wakes.request_wake(execution_id, at)` schedules the earlier of the proposed wake and any pending wake. Return `false` for an absent or terminal execution.
- `Faults.inject(fault)` causes a failure partway through a write. `Fault.Execution` targets an execution, `.NewExecution` an admission and `.Wait` a waiter registration. Keep the fault active until `Faults.repair()`.
- `durable.Clock.Manual` supplies `durable.Clock` and `durable.Clock.Control` to all connections.

## Concurrent access

`Contest.new(tasks)` tests concurrent admission, delivery and pruning. `StateContest.new(tasks)` covers stores, effects and children. Start exactly `tasks` participants over the same data and call `enter()` in each. After they finish, pass the contest by move to `check` or collect its diagnostics with `broken`.

The suites simulate restarts by closing storage cleanly. Test abrupt process death separately on the file system or service that will store production data.
