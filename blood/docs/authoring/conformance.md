# Conformance

The package `durable_conformance` has test suites that verify a [runtime]{term} written in Blood. Use them if you write [layers of your own](./runtimes.md) for the services of Durable.

Durable runs the suites on its own runtime, on a SQLite file and in memory. The examples on this page do the same, so replace `durable.sqlite.File` and the `Stored` layers with yours.

To verify a runtime written in TypeScript, use the [TypeScript suites](../../../docs/authoring/conformance.md). Both packages test the same guarantees.

## Suites

Each function returns a suite with the cases of an area. You run the cases with the function in the second column:

| Suite | Runs with | Verifies |
| :--- | :--- | :--- |
| `executions` | `run_executions` | Triggers, lists, wakes, claims, [leases]{term}, [fencing]{term="fencing token"} and outcomes |
| `replay` | `run_replay` | Step records, the recorded workflow version, and divergence |
| `stores` | `run_stores` | Creation, updates, receipts, [waiters]{term} and deadlines |
| `effects` | `run_effects` | The first outcome of an effect, conflicts, and watches |
| `children` | `run_children` | Starts of children, joins, and their waiters |
| `cancellation` | `run_cancellation` | Requests, forced cancellations, descendants, and the delivery to steps |
| `retention` | `run_retention` | Pruning, tombstones, and what pruning has to keep |

## Dependencies

The suites are test dependencies of your package:

```blood [package.blood]
test_caps: [.Clock, .Env, .Fs, .Random, .Scheduler]
test_deps: [
    Dep { name: "durable", caps: [.Clock, .Env, .Fs, .Net, .Process, .Random, .Scheduler, .Stdio] }
    Dep { name: "durable_conformance", caps: [.Clock, .Env, .Fs, .Net, .Process, .Random, .Scheduler, .Stdio] }
```

## Running a suite

A layer in Blood exists only inside its `provide` block. A suite therefore can't open a storage itself, and your test has the loop over the cases:

```blood [conformance_tests.blood]
test "my runtime keeps the guarantees for stores" {
    provide { std.sys.Host } {
        let dir = std.r#test.TempDir.with_prefix("conformance")?
        defer std.r#test.TempDir.close_quiet(move dir)

        let suite = durable_conformance.stores(.{})
        while suite.next() is .Some(n) {
            let file = std.path.join(dir.path(), "$n.db")
            provide { durable.sqlite.File(file, .{}), durable.Clock.Manual, std.Log.Null, MyRuntime, durable_conformance.Peer.Outer } {
                provide { durable.sqlite.File(file, .{}), MyRuntime } { suite.run_stores() }
            }
        }
        suite.check()
    }
}
```

1. `suite.next()` returns the number of the storage to open. A new number needs an empty storage.
2. If a case tests a restart, `next` returns the same number again. The first `provide` has closed the storage by then, and the test opens the same file a second time.
3. The outer `provide` opens the first connection. `Peer.Outer` makes it the peer, which stands for another process.
4. The inner `provide` opens the second connection to the same file. The cases use both.
5. `suite.check()` fails the test if the runtime broke a guarantee, and prints each of them with the reason.

`durable.Clock.Manual` is the clock of both connections, and the cases move it. Lease expiry and retry delays are therefore tested without waiting.

`MyRuntime` lists the layers under test:

```blood [conformance_tests.blood]
bundle MyRuntime = {
    durable.Stored,
    durable.Stores.Stored,
    durable.StoreSteps.Stored,
    durable.Effects.Stored,
    durable.EffectSteps.Stored,
    durable.Children.Stored,
    MyWakes,
    MyFaults,
}
```

### A storage with a single connection

A storage in memory has only one connection, and loses its data when it is closed. Provide `Peer.Outer` inside the storage, so that the peer uses the same connection, and set `restarts` to `false`:

```blood [conformance_tests.blood]
let suite = durable_conformance.effects(.{ restarts: false })
while suite.next() is .Some(_) {
    provide { durable.sqlite.Memory, durable.Clock.Manual, std.Log.Null, MyRuntime } {
        provide { durable_conformance.Peer.Outer } { suite.run_effects() }
    }
}
suite.check()
```

`suite.skipped()` returns the titles of the cases that needed a restart.

### Options

| Option | Default | Purpose |
| :--- | :--- | :--- |
| `restarts` | `true` | Whether the storage can be opened again with its data |
| `part`, `parts` | `0`, `1` | Splits a long suite into tests that run at the same time. `part` is the number of the part, counted from 0 |

## Layers for the suites

The suites need two things that Durable has no public call for. You write a layer for each of them.

### Wakes

`Wakes` makes an execution due, as your storage does when a store changes or a child ends:

```blood [conformance_tests.blood]
layer MyWakes: durable_conformance.Wakes needs { durable.db.Connection, durable.Clock } {
    fn request_wake(execution_id: str, at: u64) -> bool fails { durable.Infrastructure } {
        let now = durable.Clock.now()
        provide { durable.db.Over } {
            try { sql.tx_write { tx => durable.wake_execution(tx, execution_id, at, now)? }? } catch { e => fail durable.storage_failed(e) }
        }
    }
}
```

### Faults

Some operations have to change several records together or not at all. `Faults` makes a write fail in the middle, so that a case can check that the rest is undone. For SQLite, this is a trigger in the database:

```blood [conformance_tests.blood]
layer MyFaults: durable_conformance.Faults needs { durable.db.Connection } {
    fn inject(fault: durable_conformance.Fault) fails { durable.Infrastructure } {
        let places: Vec<str> = match fault {
            .Execution(id) => ["UPDATE ON executions WHEN NEW.execution_id = '$id'"],
            .NewExecution => ["INSERT ON executions"],
            .Wait => ["INSERT ON store_waiters", "INSERT ON effect_waiters", "INSERT ON join_waiters"],
        }
        for i in 0..places.len() {
            run_script("CREATE TRIGGER fault_$i AFTER ${places[i]} BEGIN SELECT RAISE(ABORT, 'fault'); END;")?
        }
    }
    fn repair() fails { durable.Infrastructure } {
        for i in 0..3 { run_script("DROP TRIGGER IF EXISTS fault_$i;")? }
    }
}
```

| Fault | Writes that fail until `repair` is called |
| :--- | :--- |
| `Execution(id)` | Each change to the record of this execution |
| `NewExecution` | Each record of a new execution |
| `Wait` | Each registration of a step that waits for a store, an effect or a child |

`executions` and `replay` don't need this layer. The other suites do, except `retention`.

## Connections that work at the same moment

The cases of a suite make their calls one after another, also when they use two connections. `Contest` tests what happens when several tasks use the storage at the same moment. All of the tasks trigger the same executions, share the deliveries, and prune the executions at the end:

```blood [conformance_tests.blood]
fn enter(file: str, contest: durable_conformance.Contest) needs { std.sys.Fs, std.sys.Clock, std.sys.Random } fails { durable.Infrastructure } {
    provide { durable.sqlite.File(file, .{}), durable.Clock.System, durable.Stored, durable.Children.Stored } { contest.enter() }
}

test "my runtime shares out the work between connections" {
    provide { std.sys.Host, std.tasks.PoolTasks } {
        let dir = std.r#test.TempDir.with_prefix("conformance")?
        defer std.r#test.TempDir.close_quiet(move dir)
        let file = std.path.join(dir.path(), "contest.db")

        let contest = durable_conformance.Contest.new(4)
        let _ = std.tasks.all_n(4, 4) { _ => try enter(file, contest) }
        durable_conformance.Contest.check(move contest)
    }
}
```

`StateContest` does the same for stores, effects and children. If tasks can share a connection of your storage, run both contests that way too.

## What the suites don't cover

- **The dispatcher and the steps** – They work with any runtime, and Durable tests them separately.
- **Clocks that differ** – All connections in a suite use the same clock.
- **Killed processes** – A restart closes the storage in the normal way. `blood/probes/sqlite` in the repository kills processes while they write to the same file.
- **Files of the TypeScript runtime** – `blood/probes/interop` moves executions between both languages, and compares their rows.
- **Upgrades** – Each case starts with an empty storage.
