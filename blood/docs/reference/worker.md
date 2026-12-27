<!-- code: ../examples/isolated -->

# Workers and dispatchers

Use `durable.work` to run workflows until the program stops. Use `durable.dispatch_due` to run the work that is ready now. Both claim executions, run the router and acknowledge outcomes.

## Starting a worker

| Call | Behavior |
| :--- | :--- |
| `durable.work(options) { worker => try serve(worker) }?` | Runs the dispatcher and waits for its tasks. The callback supplies a router and storage for each task, then calls `worker.run()?`. |
| `durable.dispatch_due(options)?` | Delivers due work serially until a claim finds nothing. Returns the number of deliveries. Future timers remain in storage. It does no pruning. |
| `durable.Dispatcher.new(options)` | Creates a polling dispatcher whose lifetime you control. |
| `durable.Dispatcher.manual(options)` | Creates a dispatcher that claims work only when you call `tick`. |
| `dispatcher.serve { worker => try serve(worker) }?` | Starts the tasks of a dispatcher you created. Call once. Run it in a sibling task if you also call `tick` or `stop`. |
| `durable.Dispatcher.close(move dispatcher)` | Consumes the dispatcher after its tasks have finished. |

A running worker renews [leases](../authoring/delivery-guarantees.md) during each delivery. `dispatch_due` can do this when the task pool has at least two carriers. On a single carrier, choose a `lease_ms` longer than the longest delivery or a second worker can take over before the first finishes.

For a native SQLite worker, provide `durable.host.Serving` and `durable.sqlite.File` in `main`. Run `work` inside `durable.host.with_signals` with `durable.host.Signals(move stop)`. Inside the callback provide `durable.Worker`, your activity layers and each workflow's `.Route`. See [Running a Program](../environments/running-a-program.md).

## DispatcherOptions

Durations are in milliseconds. Validate settings from a file or a user with `options.is_valid()`. Constructing a dispatcher with invalid options traps.

| Field | Default | Meaning |
| :--- | :--- | :--- |
| `concurrency` | `10` | Maximum concurrent deliveries. Must be positive. |
| `poll_ms` | `10` | Time between idle claims. Must be positive. A storage wake can end this wait early. |
| `lease_ms` | `30_000` | Time before another worker can recover a delivery after renewals stop. |
| `renew_ms` | `.None` | Defaults to a third of the lease, at least 1 ms. Must be positive and less than `lease_ms`. |
| `filter` | `.{}` | Optional `workflow_ids` and `execution_ids` lists. Each supplied list must have entries. Both conditions must match. |
| `max_expired_deliveries` | `.None` | Optional positive limit on consecutive expiries without progress. A crash can use an attempt. |
| `stop_ms` | `20_000` | Grace period for a system shutdown. After it, the worker tries to release remaining leases and exits. |
| `retain` | `.None` | Optional [retention policy](../core/retention.md). Pruning also covers workflows outside the filter. |
| `prune_ms` | `60_000` | Time between pruning passes. Must be positive. |

## Manual dispatch and completion

`tick()?` claims at most the number of free slots and returns the number of queued deliveries. It can return zero while other deliveries run. It raises `durable.Infrastructure` on a polling dispatcher. To process timers, call `tick` again when they are due.

| Method | When it returns |
| :--- | :--- |
| `active_deliveries()` | Immediately, with the count of queued and running deliveries through the attempt to acknowledge them |
| `settled()?` | When a delivery finishes, or immediately if the dispatcher is idle |
| `drain()?` | When no queued or running delivery remains |
| `stop()` | As soon as it requests a stop. It interrupts an idle poll. Already claimed work can still run. |
| `notifications()` | Immediately, with a shared handle for `durable.Executions.Notified` |

To stop claiming and then wait for outstanding work, call `stop` followed by `drain` and join the task running `serve`. The task scope controls how long the process stays alive. To wake a [local wait](../core/local-sdk.md#waiting) or an [HTTP wait](../core/http-server.md) after a delivery, provide `durable.Executions.Notified(dispatcher.notifications())` after the execution client.

## Separate worker processes

`durable.host.Processes(dispatcher, options)` implements `durable.Router`. The parent claims, renews and acknowledges. The child runs the workflow with its own connection to the same storage. Each delivery starts a fresh child.

```blood [main.blood]
priv fn serve(worker: durable.Dispatcher, options: durable.host.ProcessOptions) needs { durable.db.Connection, durable.host.Live, durable.Shutdown } fails { durable.Infrastructure } {
    provide { durable.Client, durable.host.Processes(worker, options) } {
        worker.run()?
    }
}
```

In the child, provide the workflow layers, call `durable.host.listen()?` once, and let the program exit. Reserve stdin and stdout for the protocol. Use stderr for logs.

| `durable.host.ProcessOptions` | Default | Meaning |
| :--- | :--- | :--- |
| `program` | Required | Path to the worker executable |
| `args` | `[]` | Arguments passed directly to the child |
| `handshake_ms` | `5_000` | Limit for receiving the greeting and sending the delivery |
| `abort_grace_ms` | `0` | After lease loss, allow this long for the child to exit on SIGTERM. Zero ends the child immediately. |
| `timeout_ms` | `.None` | Optional time limit after the child receives the delivery |

If a child exits without replying, the parent leaves the lease to expire. Set `max_expired_deliveries` to bound repeated crashes. An external operation may already have happened even if its step has no record. Use [external effects](../core/external-effects.md) for operations that must survive that gap.
