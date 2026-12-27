<!-- code: ../packages/durable -->

# Runtime services

The runtime is the set of services a client, dispatcher and workflow share. Provide the services around the calls that need them. The types on this page are in `durable`.

## Local bundles

| Bundle or layer | Provides |
| --- | --- |
| `Client` | `Clock.System`, `Stored`, `Stores.Stored` and `Effects.Stored` |
| `Worker` | Clock and storage, step execution, handover, logging and an empty router |
| `TestWorker` | In-memory test services with a manual clock, deterministic random source and local storage layers |
| `Stored` | `Executions`, `Leases`, `Heap` and `Pruning` over a `durable_db.Connection` |

Provide [a SQLite connection](./sqlite.md) outside these bundles. Add the activity layers and routes used by the workflow. Provide `Branches.Live` or `Branches.Limited` for parallel branches. For a [remote runtime](./remote.md), use `durable_remote.Client` and `durable_remote.Steps`.

## Deliveries

A `Delivery` contains `workflow_id`, `lease`, encoded `params`, encoded `context` and an optional `cancellation`. The lease carries the execution ID, token and expiry in milliseconds. Only a matching token on a held lease permits a worker to save progress.

```blood [contract.blood]
pub service Router {
    fn deliver(delivery: Delivery) -> RunOutcome fails { LeaseLost, Infrastructure }
    fn workflow_ids() -> Vec<str> { [] }
}
```

Each generated `Route` handles a workflow ID and forwards other IDs to the layer below. `Router.Empty` fails unknown workflows. `Router.Renamed(old, new)` routes an older ID to a new one at delivery time. It leaves stored IDs unchanged, including for filters and repeated triggers.

| `RunOutcome` | Meaning |
| --- | --- |
| `Completed` | Encoded result |
| `Failed` | Unhandled `Thrown` |
| `Cancelled` | Optional reason and source execution |
| `Suspended` | Optional next wake time. A wake from another operation can arrive sooner |
| `Diverged` | Recorded history did not fit the code. The execution stays parked until cleared |

`LeaseLost` and `Infrastructure` end a delivery without a workflow outcome. See [Errors](./errors.md) and [Worker](./worker.md).

## Storage contracts

| Service | Contract |
| --- | --- |
| `Executions`, `Leases` | [Admission, reads, claims and acknowledgements](../authoring/execution-client.md) |
| `Heap` | [Read latest attempts and write records under a lease](../authoring/heap-client.md) |
| `Stores`, `StoreSteps` | [Snapshot comparisons, receipts and waits](../authoring/store-client.md) |
| `Effects`, `EffectSteps` | [Request identity, settlement and watches](../authoring/effect-client.md) |
| `Children` | [Start requests, joins and wakes](../authoring/join-client.md) |
| `Clock` | `now()` returns milliseconds since the epoch |
| `Pruning` | `prune(retain, limit)` returns a `PruneResult` |

## Retention

`Retention.default` is the policy for workflows without an override. In `Retention.workflows` the first matching `WorkflowRetention` replaces the entire default policy. `RetentionPolicy.completed`, `failed` and `cancelled` are optional durations in milliseconds from the terminal write. Omitting a duration keeps the corresponding outcomes.

`prune_own_stores` defaults to `false`. It applies to stores whose ID matches the execution ID, including stores other code might still use. `PruneResult` reports `pruned`, `cleaned` and individual `failed` items. A call can clean tombstones left by TypeScript even if no new executions qualify. See [Execution Retention](../core/retention.md).
