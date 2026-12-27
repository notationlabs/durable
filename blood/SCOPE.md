# The Blood programming model

## Summary

Durable for Blood runs the same executions as the TypeScript version, on the same SQLite file. The steps have the same keys and the same records. [PLAN.md](PLAN.md#compatibility-with-typescript) has the rule for this.

A workflow is a function whose activities run inside keyed steps. A checker explores the paths that result from different replies, waits and worker crashes. The examples use the Blood 0.0.23 toolchain. See the [release checks](README.md#check-a-release-locally) for setup.

| Folder | Contents |
|---|---|
| `packages/durable` | The derives, the steps, the runtime and the checker |
| `packages/durable/db`, `packages/durable/sqlite` | The connection that threads share, and SQLite behind it |
| `packages/durable/host` | Threads, worker processes, signals and logging to stderr |
| `packages/http` | The HTTP routes and client |
| `packages/remote` | A native client for a Cloudflare runtime object |
| `packages/cloudflare` | The WebAssembly runner and TypeScript bridge |
| `examples/isolated` | A parent dispatcher and a child process for each delivery |
| `examples/coordinated` | Native workflows with remote storage |
| `examples/signup` | Blood workflows inside a Worker |
| `packages/conformance` | The suites that every runtime has to pass |
| `examples/orders` | An order with a refund, planted mistakes, and new versions of the workflow |
| `examples/expense` | A claim with a manager's decision |
| `examples/charge` | The Blood version of `chargeOrder`, which looks up a payment before it makes it again |
| `examples/contact` | The Blood version of `syncContact` from the TypeScript docs, with its retry |
| `examples/approval` | An expense that waits for a manager until a deadline |
| `examples/conversation` | A conversation whose messages are taken from a store |
| `examples/server` | A program with the HTTP routes and the workflows on one file |
| `examples/deploy` | The Blood version of `deploySite`, with a poll and a delay |
| `examples/checkout` | The branches in the TypeScript docs: calls that run together, races and deadlines |
| `examples/cloud` | The step graphs in the TypeScript docs |
| `examples/fulfilment` | An order with a store, a child, an effect and a cancellation in branches |
| `examples/seats` | The Blood version of `holdSeats`, with its cleanup after a cancellation |
| `examples/shipping` | Orders that start a shipment as a child, and wait for it |
| `examples/stability` | The versions and patches of `placeOrder` from the TypeScript docs |

## The programming model

The author writes services, workflows and rules.

### Services

A service lists the calls that a workflow makes to the outside:

```blood
@derive(durable.Activity)
pub service Payments {
    @durable.Activity(idempotent)
    fn charge(order: str, pence: u64) -> str fails { Declined }

    @durable.Activity(idempotent)
    fn refund(charge: str)
}
```

`idempotent` says that the payment provider recognises a repeated call, and answers it as it did the first time.

The derive writes `Payments.Checked`, which replaces the real service in a test.

A failure can say that its step should run again:

```blood
@derive(durable.Failure, durable.Sample)
pub struct Unavailable {
    pub retry: durable.Retry = durable.Retry { max_attempts: 5, interval_ms: 60_000 }
}
```

In [the charge example](examples/charge/charge.blood), the payment provider accepts a unique ID for the payment and can look it up by that ID. Its `Payments` service takes the ID on both calls. The workflow passes the same ID on every attempt.

```blood
let request = durable.EffectRequest {
    effect_id: "acme:charge:order-$order",
    operation: "charge-v1",
    input: Charge { amount: pence },
    retry_in_ms: 60_000,
    max_attempts: .Some(5),
}
let charge = durable.Step.try_effect("charge", request, Declined.raise, { id => Payments.find_charge(id) }, { id => Payments.charge(id, order, pence) })?
```

If the first attempt may have succeeded, Durable calls `find_charge` before trying again. It repeats `charge` only after `durable.Found.NotFound`. The provider must deduplicate calls by ID even if an earlier attempt is still in flight.

### Workflows

A workflow is a function. It isn't a generator, and each step in it has a key and a block:

```blood
@derive(durable.Workflow)
pub fn place_order(
    order: str,
) -> str needs { durable.Step, Payments, Courier } fails { Declined, Refunded, durable.WorkflowCancelled, durable.Stopped } {
    let charge = durable.Step.try_run("charge", Declined.raise) { try Payments.charge(order, 1200) }?
    durable.Step.try_run("book-courier", Lost.raise) { try Courier.book(order) } catch {
        Lost {} => {
            durable.Step.run_unit("refund") { Payments.refund(charge) }?
            fail Refunded {}
        },
        _ => ?,
    }
}
```

When the workflow gets to the step `charge`:

1. Durable looks for a record with this key.
2. If there is a record, the step returns the recorded result or raises the recorded failure.
3. If there is no record, the block runs, and Durable records what it returned or failed with.

Waits and patches are calls to `durable.Step`, such as `durable.Step.delay("wait", 60_000)?`.

Branches run together, and return typed results:

```blood
let (in_stock, fraud, shipping) = durable.Step.all3(
    "checks",
    { => durable.Step.run("check-stock") { Warehouse.check_stock(order) }? },
    { => durable.Step.run("score-fraud") { Fraud.score(order) }? },
    { => durable.Step.try_run("quote-shipping", Refused.raise) { try Courier.quote("dhl", order) }? },
)?
```

`durable.Step.race` returns the branch that finishes first, and `durable.Step.graph` runs nodes that depend on each other. The calls are made at the same time, on threads. A workflow with branches lists `durable.Branches` in `needs`, and its services are declared with `pub shareable service`.

The derive writes `place_order.Route`, a layer that adds the workflow to a worker, `place_order.trigger`, which starts it, and `place_order.run`, which runs it in the checker. It refuses a workflow that needs a host service:

```text
a workflow can't use `std.sys.Clock`, because a replay would get a different answer
```

### Rules

A test tries every path through the workflow:

```blood
test "every order keeps the money rules" {
    provide { durable.Checker, Payments.Checked, Courier.Checked } {
        durable.check(.{ crashes: 2 }, { => place_order.run("42") }, { path, end =>
            if Payments.charge_count(path) > 1 { .Some("charged twice") } else { .None }
        })
    }
}
```

A workflow is deterministic, so the records of its steps decide what it does next. The checker runs the workflow until it makes a new call. It then continues once for each result that the call can have, and once for a worker that dies before the result is recorded.

The results come from the types. A failure in `fails` is a result, and an enum has a result for each variant. Text and numbers have an example value. `@derive(durable.Sample)` writes this for the author's own types.

If a rule is broken, the test prints the shortest path that breaks it:

```text
kept the money
  Payments.charge "42" 1200 -> "example"
  Courier.book "42" -> Lost
```

### Stores

A store is a type whose state outlives a workflow. Workflows and other code share it by its ID:

```blood
@derive(durable.Store, std.Json)
pub struct Approval {
    pub approved: bool = false
}

let approval = durable.Step.store<Approval>(id)
let approved = approval.when_by("approved", .After(2 * DAY)) { a => a.approved }?
```

An HTTP handler changes the same store, and this wakes the workflow:

```blood
durable.Stores.store<Approval>(id).update { mut a => a.approved = true }?
```

In a test, a layer says what can happen outside the workflow. The checker tries it at every point, such as just before the deadline, with it, and never:

```blood
layer Manager: durable.Outside needs { durable.Stores } {
    fn events() -> Vec<str> { ["the manager approves"] }
    fn happen(_event: str) fails { durable.Infrastructure } { approve("7")? }
}
```

### New versions

Executions can be in progress when new code is deployed. `durable.upgrade` tries a deploy at every point of every path through the old code. It then continues on the new code, with the same rules:

```blood
durable.upgrade(.{}, { => place_order.run("42") }, { => tries_again.run("42") }, { path, end => .. })
```

It reports new code that doesn't fit the recorded steps or the stored params. It also finds mistakes that neither version has on its own. Here the new version tries the courier again before it refunds:

```text
sent a refunded order
  Payments.charge "42" 1200 -> "example"
  Courier.book "42" -> Lost
  Payments.refund "example" -> ok, then the worker dies
  the new code is deployed
  Courier.book "42" -> "example"
```

The old code has to be available to the test, so a team has to keep each version that still has executions. This check says that a change is unsafe. The author can make it safe with a version or with `durable.Step.patched`, as in [`examples/stability`](examples/stability/stability.blood).

### Compared with TypeScript

| Problem in TypeScript | In Blood |
|---|---|
| A workflow can call `Date.now()` or `fetch`, and replay then gets a different answer | The code does not compile |
| The author forgets `yield*` | There is no `yield*` |
| The author forgets to wrap an action in a step | `durable.check` reports the call |
| Custom error classes must be registered, or replay revives them as plain errors | Failures are typed, and are in the function's signature |
| Some values that cannot be saved, such as class instances, are found only at runtime | The code does not compile without `std.Json` |
| A deploy that breaks executions in progress is found after the deploy | A test can find it before the deploy |

### Limits

- **At-least-once calls.** If the worker dies after a call and before its record, the next delivery makes the call again. The checker finds a workflow where that breaks a rule. An operation that must not happen twice has to be an effect.
- **`idempotent` is a claim.** Durable trusts the author. The real service must send an idempotency key. An effect gets its `effect_id` for this. For other calls, the workflow makes a key from its params.
- **`durable.Stopped` is visible.** Blood has no generators, so a wait has to unwind the function with a failure. Each workflow must list it. If a workflow catches it, the delivery ends anyway and the checker reports the mistake. A workflow may catch `durable.WorkflowCancelled`, to clean up after a cancellation.
- **A service call outside a block compiles.** Each replay repeats it. The checker reports it.
- **Example values.** If a workflow branches on a number or on text, the author has to implement `durable.Sample` to supply values for each branch.
- **Endless loops.** A loop with no end has no full proof. The checker says that it found no broken rule within its limits.
- **Speed.** Each different history is a separate path for the checker. See [the speed measurements](FINDINGS.md#speed).

## Machine workflows

We also tried a second form, and didn't choose it. The author writes a transition function from a state and an event to the next state and its commands. The runtime saves the state, so there is no replay, and `pkg/verify` can visit every state that can be reached.

It suits payments, orders and approvals that live for a very long time, and a loop with no end can be proved if its states repeat. We left it out for these reasons:

- Most workflows read better as a function. A transition function for a simple sequence is longer and harder to follow.
- A state with a counter or a string has too many values to visit, so authors have to keep the data out of the checked state.
- Saved states must still decode after a deploy, so replay stability becomes a state migration problem.

The prototype was in `probes/machine`, up to commit `0584a41`.

## The runtime

The following components implement that model.

| Part | Implementation |
|---|---|
| Heap | `Heap`, a service over SQLite in a file or in memory, with the tables and records of TypeScript |
| Leases and fencing tokens | with the same protocol |
| Dispatcher | `durable.work` runs it on several threads. With `durable.host.with_signals`, it hands executions over after `SIGTERM` |
| `step.delay`, `when`, `take` | `Step.delay`, and the operations of a store |
| `step.all`, `step.race`, `step.dag` | in `branches.blood` |
| `step.effect` | `Step.effect`, in `effect.blood` |
| Retention | in `retention.blood`. An option of the dispatcher |
| Child workflows | with typed functions from `durable.Child` |
| Conformance suite | in `packages/conformance`. `lease_model_tests.blood` and `store_model_tests.blood` also check the protocol with `pkg/verify` |

The lease protocol is a good use of the model checker in Durable itself. It is small, it has real races, and the result also helps the TypeScript version. If the model finds a bad interleaving, we can add it to `packages/runtime-conformance`.

## What we tested

Run `BLOOD_JOBS=1 nice -n 19 blood test` in this folder. The [release checks](README.md#check-a-release-locally) also run the cross-language and process tests.

- An order with a refund keeps its rules on every path, with up to two crashes.
- The checker finds a missing refund, and a payment that is not idempotent and is made twice.
- The checker tries each variant of a decision, and each value of a field in it.
- With fake services, a run that dies continues without repeating a recorded call. It repeats a call that was not recorded.
- `durable.upgrade` finds calls in another order, a changed argument, and a retry that sends a refunded order. It accepts a new call at the end.

Code that does not compile cannot be a test in Blood. `bun docs/check.ts refused` compiles the wrong examples of the docs, and compares the messages.

- Delays, retries, versions and patches work in deliveries on an in-memory heap, and in the checker.
- Calls in branches overlap in real time, and a delivery after a crash repeats only the calls without a record.
- Stores, effects, child workflows and cancellations work in branches, in the checker and on SQLite with the calls on threads.
- Workers that are killed at random moments finish their orders, with four processes on one file.
- An execution can be started, observed and cancelled over HTTP while a worker in the same program runs it.
- A worker that gets `SIGTERM` during a call records the call and exits, and another one goes on at once.
- Executions are pruned after their retention period, by several processes at once, and stay as long as another execution needs them.
- The runtime passes the conformance suites on a file and in memory, and the suites find planted mistakes.
- A workflow can change between a TypeScript worker and a Blood worker at each step. `probes/interop` compares the records.
- The same works on Cloudflare in `workerd`, with the TypeScript dispatcher and Blood as WebAssembly. `probes/cloudflare` tests it.
- A native worker can exchange deliveries with a TypeScript worker on the same local `RuntimeObject`.
- An isolated delivery runs in a child process. The parent survives a child crash and can stop a child after lease loss.

See [Findings](FINDINGS.md) for the measured results and [Parity](PARITY.md) for API differences. We ran the Cloudflare verification suites in local `workerd` and benchmarked `inDispatcher` on a deployed Worker. The compatibility requirements are in [the design](PLAN.md#compatibility-with-typescript).
