<!-- code: ../packages/durable -->

# Leases & Delivery

A [worker](../environments/running-a-program.md) runs an [execution]{term} under a lease, which expires if it isn't renewed. Every lease has a number, called a fencing token. The storage refuses writes with an old token. Together, these rules let another process take over after a crash, and stop a process that was only slow from changing the history.

The rules are the same as in TypeScript.

## Leases

When an execution is ready to run, the dispatcher claims it through `durable.Leases`:

```blood [executions.blood]
pub shareable service Leases {
    /// Leases executions that are due. An execution has one live lease at a time,
    /// however many processes share the storage.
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

At any time, an execution has at most one current lease, however many processes share the storage. While a [delivery]{term} runs, a task of the dispatcher renews its lease.

| Option | Default | Description |
| :--- | :--- | :--- |
| `lease_ms` | `30_000` | How long a lease lasts without a renewal |
| `renew_ms` | A third of `lease_ms` | The time between renewals |
| `poll_ms` | `10` | How long to wait before looking for work again |

A lease that has expired is still current until somebody claims the execution again. A process that was slow, but wasn't replaced, can continue.

```mermaid [Fencing a paused delivery]
sequenceDiagram
  participant A as Process A
  participant DB as SQLite
  participant B as Process B

  A->>DB: claim_due()
  DB-->>A: lease (token 1)
  Note over A: Pauses before it records a step
  Note over DB: The lease expires, and 1 s passes
  B->>DB: claim_due()
  DB-->>B: lease (token 2)
  B->>DB: record a step (token 2)
  A->>DB: record a step (token 1)
  DB-->>A: LeaseLost
```

## Writes that need the lease

These operations check the token in the same transaction as the write. If the lease isn't current, they change nothing and raise `durable.LeaseLost`:

- renewing and releasing a lease;
- saving the outcome of a delivery;
- recording a step, a change of a store or a cancellation;
- starting a child.

TypeScript doesn't check the lease when it starts a child or changes a store. It is safe there too, because a repeated request is recognised by its step.

A forced cancellation also takes the lease away, so a running delivery can't record anything else.

## When a delivery loses its lease

A Blood delivery notices this at its next step record, and then ends. A call that is already running isn't interrupted. TypeScript stops a delivery as soon as a renewal fails, and gives it a second to end.

The fencing token protects the records, and not the external systems. An operation that has begun can run twice, once in each process. Use an [external effect](../core/external-effects.md) if that must not happen.

## Deliveries without an outcome

A delivery can end without an outcome, because the storage failed or because its process ended:

- If the process still runs, it releases the lease.
- If the process has ended, the lease expires.

In both cases, Durable waits before it delivers the execution again. The delay is one second after the first time, and doubles each time, up to five minutes. A delivery with an outcome sets it back to zero, and so does a new finished step.

Durable tries again without a limit. `max_expired_deliveries` in `DispatcherOptions` sets one. After that many deliveries in a row have ended with an expired lease, the execution fails with `DeliveryLimitError`. Released leases don't count.

## How the rules are checked

`packages/durable` has a model of the lease protocol. The tests go through every order of the steps of two workers, with crashes and cancellations up to a limit. Another script kills workers that share a SQLite file at random moments. TypeScript has no equivalent of the model.
