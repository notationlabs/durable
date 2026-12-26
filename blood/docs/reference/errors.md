<!-- code: ../packages/durable -->

# Errors

A step can raise a workflow failure, receive a cancellation or stop a delivery. Keep these cases separate when writing a `catch`. In particular, swallowing `durable.Stopped` can let a workflow run past an unfinished step.

## Failures of a workflow

Derive `durable.Failure` for a failure that must survive replay. The generated `F.raise` names the type to raise from a `try_run` block. Use `@durable.Failure(name: "...")` to retain an existing name in a TypeScript record. The same attribute on fields preserves their encoded names.

```blood [failure.blood]
pub struct Retry {
    // ...
    pub max_attempts: u64
    pub interval_ms: u64
}
```

A `retry` field of type `durable.Retry` requests retries. `max_attempts` includes the first attempt. An exhausted retry raises the failure to the workflow. A poll that keeps returning `false` raises `RetryableError`. See [Errors & Retries](../core/errors-and-retries.md).

`durable.Thrown` is the encoded failure exposed by `RunOutcome.Failed`. Inspect `name`, `message`, `code`, `field<T>(name)` and `cause()`. `Thrown.new(name, message)` constructs an untyped failure. Use the workflow's `result` to recover the declared type.

## Steps

| Type | Meaning |
| --- | --- |
| `Stopped` | Propagate it. The runner decides whether to suspend, retry delivery or report divergence |
| `WorkflowCancelled` | Cooperative cancellation. `reason` and `source` are optional. Clean up and propagate the cancellation |
| `InvalidValue` | A step or workflow produced a value the runtime could not store |
| `AllBranchesFailed` | No branch won a race. Inspect `errors` |
| `ChildError` | A child request or a join failed. Inspect `code` and the failure of the target |
| `EffectError` | The request was invalid, an ID was reused for different input, or the outcome is unknown |

`ChildErrorCode` has `StartMismatch`, `InvalidStart`, `JoinedItself`, `Failed`, `Cancelled`, `NotFound` and `Pruned`. `EffectErrorCode` has `InvalidRequest`, `RequestMismatch` and `OutcomeUnknown`. An unknown charge outcome can still mean the provider charged the customer. Reconcile it with the same effect ID.

## Execution clients

| Type | When to handle it |
| --- | --- |
| `TriggerError` | Admission refused the request. Inspect `code` before repeating a trigger |
| `ExecutionPruned` | Only a tombstone remains. Inspect `tombstone.terminal_status` and `tombstone.pruned_at` |
| `ListRequestError` | The list options or cursor are invalid |
| `NoResult` | A typed result is unavailable. Variants are `Failed(Thrown)`, `Cancelled` and `Unfinished` |
| `durable_http.RequestError` | A direct HTTP request failed. Inspect `status`, `code` and `message` |

`TriggerErrorCode` has `ExecutionIdConflict`, `ExecutionPruned`, `ExecutionRequestMismatch`, `IdempotentTriggerRequiresId` and `InvalidExecutionEvent`. `as_str()` gives the code used on the wire.

## Workers and storage

`LeaseLost` ends the current delivery. The worker can no longer write a result under that lease. `Infrastructure` reports a failure of the runtime. A lost reply can leave the outcome of a write unknown. Reuse the same idempotency key on a repeat.

A `RunOutcome.Diverged` parks an execution with a diagnostic. Inspect the key and the recorded response, deploy compatible code and [clear the divergence](./client.md). A worker can then claim the execution again.
