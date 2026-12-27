<!-- code: ../packages/durable -->

# Leases & Delivery

A [worker](../environments/running-a-program.md) delivers due [executions]{term} under time-bounded leases, and the storage rejects stale writes using monotonic fencing tokens. Together, leases and fencing tokens let another process take over after a crash while preventing a paused process from corrupting step history.

The rules are the same as in TypeScript, and both languages use the same columns for them. A Blood worker and a TypeScript worker on the same database therefore respect each other's leases.

## Leases and clock expiry

When an execution is due, the dispatcher of the worker claims it through the service `durable.Leases`:

```blood [executions.blood]
pub shareable service Leases {
    /// A change asks an idle dispatcher to check for work before its next poll.
    /// Polling still finds due timers and work whose notification was missed.
    fn wake_count() -> Option<u64> { .None }

    /// Leases executions that are due. An execution never has two live leases, however
    /// many processes share the storage.
    fn claim_due(request: ClaimRequest) -> Claimed fails { Infrastructure }
    /// Extends a lease to `lease_ms` from now. A lease that has expired can still
    /// be renewed, unless the execution was claimed again.
    fn renew(lease: Lease, lease_ms: u64) -> Lease fails { LeaseLost, Infrastructure }
    /// Ends a delivery that has no outcome. The execution is delivered again after
    /// the redelivery delay.
    fn release(lease: Lease) fails { LeaseLost, Infrastructure }
    /// Stores the outcome of a delivery and ends its lease.
    fn acknowledge(lease: Lease, outcome: RunOutcome) fails { LeaseLost, Infrastructure }
}
```

A `durable.Lease` has the `execution_id`, the fencing `token` and the time `expires_at`.

An execution has at most one live lease at a time across every process sharing the database. While a [delivery]{term} runs, a thread of the worker renews the lease. The worker ends the lease with `acknowledge` on completion or `release` on failure.

| Option | Default | Description |
| :--- | :--- | :--- |
| `lease_ms` | 30,000 | How long a lease lasts without a renewal |
| `renew_ms` | A third of `lease_ms` | The time between renewals |
| `poll_ms` | 10 | How long the worker waits before it looks for due executions again |

An expired lease remains current until another claim replaces it. If a process pauses past lease expiration without being superseded, renewals, acknowledgements, and step writes still succeed. The clock decides when an execution can be claimed again, never whether a token is valid.

```mermaid [Fencing a paused delivery]
sequenceDiagram
  participant A as Process A
  participant DB as SQLite
  participant B as Process B

  A->>DB: claim_due()
  DB-->>A: lease (token: 1, expires_at: 30s)
  Note over A: Pauses before writing step
  Note over DB: Clock passes 30s + 1s delay
  B->>DB: claim_due()
  DB-->>B: lease (token: 2, expires_at: 61s)
  B->>DB: write step (token: 2)
  DB-->>B: ok
  A->>DB: write step (token: 1)
  DB-->>A: LeaseLost
```

## Fencing tokens and `LeaseLost`

Each claim issues a fencing token strictly greater than every previous token for that execution. Forced cancellation also raises the token, immediately fencing active workers.

These operations check the token inside the same transaction as their write. If the lease is not current, they change nothing and raise `durable.LeaseLost`:

- Renew or release a lease
- Record a delivery’s outcome, a step or a cancellation
- Create, change or delete a store during a delivery, or register a store waiter
- Start a child

When a delivery loses its lease, it ends at its next step record. A block that is already running is not interrupted.

## Calls that run twice

Fencing tokens guarantee that only one delivery's step records and outcome are committed. They do not stop a block that already began executing before losing its lease from calling an external system twice. Notation Durable provides at-least-once step execution and relies on [External Effects](../core/external-effects.md) for idempotent side effects.

## Unacknowledged deliveries and backoff

A delivery can end without an outcome in these ways:

- The database failed while the process still runs. The worker releases the lease.
- The process has ended. The lease expires.

In both cases, the execution waits before it can be claimed again. The delay starts at 1,000 ms, and doubles per consecutive failure up to 300,000 ms. An outcome resets the count to zero, and so does a new finished step.

Redelivery has no limit by default. Set `max_expired_deliveries` in the options of `durable.work` to fail an execution with a `DeliveryLimitError` after that many consecutive deliveries end with an expired lease. Released leases do not count.
