<!-- code: ../packages/conformance -->

# Conformance

`packages/conformance` contains test cases that every storage for Durable has to pass. They are the cases of `@notation/durable-conformance`, rewritten in Blood.

## Suites

| Suite | TypeScript | What it tests |
| :--- | :--- | :--- |
| `durable_conformance.executions(.{})` | `registerExecutionClientConformance` | Triggers, lists, wakes, claims, leases and outcomes |
| `durable_conformance.replay(.{})` | `registerReplayStabilityClientConformance` | Step records, versions and divergences |
| `durable_conformance.Contest` | None | Several connections that claim work at the same moment |

> [!WARNING]
> The suites for stores, effects, joins, cancellation and retention don't exist in Blood yet. A storage that passes the two suites above isn't fully tested.

## Running a suite

A Blood layer lives as long as its `provide`, so a suite can't open a storage itself. The test has a loop instead. `suite.next()` returns the number of the storage to open, and the test opens it and runs the case:

```blood [conformance_tests.blood]
test "the runtime on a file keeps the guarantees for executions" {
    provide { std.sys.Host } {
        let dir = std.r#test.TempDir.with_prefix("durable-conformance")?
        defer std.r#test.TempDir.close_quiet(move dir)
        let suite = executions(.{})
        while suite.next() is .Some(n) {
            let file = std.path.join(dir.path(), "$n.db")
            provide { durable_sqlite.File(file, .{}), durable.Clock.Manual, durable.Stored, Peer.Outer } {
                provide { durable_sqlite.File(file, .{}), durable.Stored, SqlWakes } { suite.run_executions() }
            }
        }
        suite.check()
    }
}
```

- The same number as in the last round means that the case tests a restart. The test then opens the same file again.
- `suite.check()` fails the test if the storage broke a guarantee, and prints each of them.
- `durable.Clock.Manual` is the clock of the storage. The cases move it.

## What a storage provides

| Layer | TypeScript | Purpose |
| :--- | :--- | :--- |
| The inner storage | `runtime` | The storage that is tested |
| The outer storage, with `Peer.Outer` | `createPeer` | A second connection to the same data |
| A layer for `Wakes` | None | Makes an execution ready to run. The runtime has no public operation for this |

For a storage that can't be opened twice, provide `Peer.Outer` inside the storage itself, and pass `.{ restarts: false }`. The suite then leaves out the cases that need a restart, and `suite.skipped()` lists them. This is how the storage in memory is tested:

```blood [conformance_tests.blood]
let first = executions(.{ restarts: false })
while first.next() is .Some(_) {
    provide { durable_sqlite.Memory, durable.Clock.Manual, durable.Stored, SqlWakes } {
        provide { Peer.Outer } { first.run_executions() }
    }
}
first.check()
assert first.skipped().len() == 4
```

## Connections that work at the same moment

The TypeScript cases call two connections in turn. `Contest` lets several threads claim executions from the same file, and then checks that no execution was given to two of them:

```blood [conformance_tests.blood]
test "several connections to a file share out the work" {
    provide { std.sys.Host, std.tasks.PoolTasks } {
        let dir = std.r#test.TempDir.with_prefix("durable-conformance")?
        defer std.r#test.TempDir.close_quiet(move dir)
        let path = std.path.join(dir.path(), "contest.db")
        let contest = Contest.new(TASKS)
        let _ = std.tasks.all_n(TASKS, TASKS) { _ => try enter_on_file(path, contest) }
        Contest.check(move contest)
    }
}
```

## What the suites don't test

- The dispatcher and the steps, which have tests of their own.
- Processes that end in the middle of a write. [`probes/sqlite/stress.sh`](../../probes/sqlite/stress.sh) does this for SQLite.
- Computers with different clocks.
- A database that an earlier version of Durable created.

The TypeScript suites have hooks that make a write fail in the middle of a transaction, such as `failStartCommits`. Blood has no equivalent yet.
