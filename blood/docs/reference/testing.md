<!-- code: code/testing -->

# Testing workflows

Use `durable.TestWorker` to exercise the real runtime with test data. Use `durable.Checker` to explore different returns, crashes and schedules. Both are in `durable`. For tests of a storage adapter, see [durable_conformance](./conformance.md).

## TestWorker

```blood [runtime_tests.blood]
provide { durable_sqlite.Memory, durable.TestWorker, Email.Outbox(sent.share()), trial_ending.Route } {
    let ack = durable.Executions.trigger(trial_ending.trigger("acct-1", "ada@example.com"))?
    let _ = durable.dispatch_due(.{})?
    assert durable.Executions.poll(ack.execution_id)? is .Some(e) && e.status == .Suspended
    durable.Clock.Control.advance(11 * DAY)
    let _ = durable.dispatch_due(.{})?
    // ...
}
```

| Layer or function | Purpose |
| --- | --- |
| `durable_sqlite.Memory` | A fresh database for the lifetime of the layer |
| `durable.TestWorker` | Execution, step and store layers with a manual clock and repeatable random sequence |
| `durable.Clock.Control.set(ms)` | Set the clock, which starts at zero |
| `durable.Clock.Control.advance(ms)` | Move the clock forward |
| `durable.dispatch_due(options)` | Run due deliveries. Advance the clock and call again to test timers |
| `durable.Log.Silent` | Provide this for workflows that use `durable.Log` |

Supply each workflow's `Route` and layers for its services. Use `Executions.poll` and `Stores.store` to inspect the result. The [testing guide](../core/testing.md) shows the whole test.

## Checker

Derive `durable.Activity` on the services you call and `durable.Sample` on their result and failure types. Provide the generated `Checked` layers and any models for stores, children and effects that the workflow uses.

```blood [trial_ending_tests.blood]
let report = provide { durable.Checker, durable.CheckedStores, Customer, Email.Checked } {
    durable.explore(.{}, { => trial_ending.run("acct-1", "ada@example.com") }, { path, _end =>
        if Email.send_count(path) > 1 { .Some("sent the reminder twice") } else { .None }
    })
}
```

A rule takes a `Path` and an `End<R>`. Return `.Some(message)` to report a violation and `.None` to continue. `Path` exposes `records`, `effects`, `story`, `now` and `world`. `End` can be `.Done(value)`, `.Failed(error)`, `.Cancelled` or `.Stopped`. The last describes a delivery that ended while the execution is still active.

| Function | Behaviour |
| --- | --- |
| `explore(options, run, rule)` | Return a `Report` for the supplied model |
| `check(options, run, rule)` | Fail the test on a broken rule or incomplete exploration |
| `upgrade(options, old, new, rule)` | Try switching versions during execution. The new code receives the old trigger's parameters |

### CheckOptions

| Field | Default | Meaning |
| --- | --- | --- |
| `crashes` | `1` | Number of worker deaths to explore per path |
| `cancels` | `true` | Include cancellation |
| `overtakes` | `true` | Explore alternative completion orders |
| `max_calls` | `100` | Bound the calls on a path |
| `max_points` | `100_000` | Bound the search |
| `merge_orders` | `true` | Merge equivalent orders |
| `context` | `"[]"` | Encoded trigger context |

`Report.Proved` means the rule held for the explored model. `.Bounded` means a limit prevented a conclusion. `.Broken` gives a rule and a story. `report.text()` renders the result. A checker can only try values supplied by the samples and the model. Use real storage and integration tests for effects outside that model.
