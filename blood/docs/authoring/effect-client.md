<!-- code: ../packages/durable -->

# Effect Client

A payment provider can accept a charge just before the worker dies. `durable.EffectSteps` records the request before the call and keeps the first known outcome. `durable.Effects.read` lets a caller inspect the record, including conflicting reports. SQLite provides `durable.EffectSteps.Stored` and `durable.Effects.Stored`.

## Beginning a request

```blood [effect.blood]
pub struct StoredRequest {
    pub effect_id: str
    pub operation: str
    pub input: str
}
```

Use the effect ID as the unique key across executions. Compare the operation and encoded input when `begin` finds an existing request.

| What the transaction finds | Answer |
| --- | --- |
| No row | Insert a pending request and return `.New` |
| Same request, no outcome | `.Pending` |
| Same request, outcome recorded | `.Ended(outcome)` |
| Different operation or input | `.Mismatch` |

For a pending request, the worker can ask the other system what happened. The provider must support [idempotency and lookup](../core/external-effects.md). Local storage alone cannot resolve a lost reply from another system.

## Before the call

Check the lease in `before_call`. Refuse a superseded worker with `LeaseLost`. Use the effect ID for the provider's idempotency key. Another worker could still take over while the call is in flight.

## Settling an effect

Record a success or failure against the pending effect and wake every watcher in the same transaction. Return the first outcome on every later report. Keep a conflict if two successes disagree or a success and a failure disagree. Two failures agree even if their messages differ.

The record belongs to the effect across deliveries. A provider's reply can arrive after a worker loses its lease. Keep the settlement, and refuse that worker's [step write](./heap-client.md). Its replacement can then read the outcome without calling the provider.

`settle_with_step` lets a layer do both writes in one transaction. If another outcome already stands, the step must use that outcome. A layer that implements the two operations separately must make a retry safe between commits.

## Watching for settlement

A watcher can arrive **after** settlement. In `watch`, read the effect and register the execution and step together. Request an immediate wake if the effect already ended. Otherwise, settlement will wake the execution. A completed step or an abandoned branch removes the wait.

Use the `effects` [suite](./conformance.md) to exercise conflicting reports, restarts, watches and write failures.
