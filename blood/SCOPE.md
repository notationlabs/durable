# Durable for Blood: scope

## Summary

We should not translate the TypeScript API. In Durable for Blood, a workflow is an ordinary function. Durable records the service calls that it makes, and a checker can try every path through it, including worker crashes.

We should build this form first. A second form, where the author writes a transition function, is possible but should wait until someone needs it.

The code in this folder is a prototype on Blood 0.0.19. [What we tested](#what-we-tested) separates what works from what we only expect.

| Folder | Contents |
|---|---|
| `packages/durable` | The derives, the journal and the checker |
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
| `examples/seats` | The Blood version of `holdSeats`, with its cleanup after a cancellation |
| `examples/shipping` | Orders that start a shipment as a child, and wait for it |
| `examples/stability` | The versions and patches of `placeOrder` from the TypeScript docs |
| `probes/machine` | The second form, with a transition function |

## The programming model

The author writes services, workflows and rules.

### Services

A service lists the calls that Durable records:

```blood
@derive(durable.Activity)
pub service Payments {
    @durable.Activity(idempotent)
    fn charge(order: str, pence: u64) -> str fails { Declined, durable.Stopped }

    @durable.Activity(idempotent)
    fn refund(charge: str) fails { durable.Stopped }
}
```

A call can be repeated after a failure. The workflow doesn't change:

```blood
@durable.Activity(idempotent, retry: "Unavailable", attempts: 5, interval: 60000)
fn upsert_contact(customer: str) fails { InvalidContact, Unavailable, durable.Stopped }
```

`idempotent` says that the payment provider recognises a repeated call, and answers it as it did the first time.

The derive writes two layers. `Payments.Recorded` goes in front of the real service and records each call. `Payments.Checked` replaces the real service in a test.

A payment that must not happen twice is an effect. The service says so, and names the operation that looks it up:

```blood
@durable.Activity(idempotent, effect: "acme:charge:order-{order}", lookup: "find_charge", fails_on: "Declined", interval: 60000, attempts: 5)
fn charge(order: str, pence: u64) -> str fails { Declined, durable.OutcomeUnknown, durable.RequestMismatch, durable.Stopped }

@durable.Activity(strict)
fn find_charge(effect_id: str) -> str fails { Declined, durable.NotMade, durable.OutcomeUnknown, durable.Stopped }
```

After a crash, Durable calls `find_charge`. It makes the payment again only if `find_charge` raises `NotMade`. The workflow still only calls `Payments.charge`.

### Workflows

A workflow is a function. It has no keys and no generator:

```blood
@derive(durable.Workflow)
pub fn place_order(
    order: str,
) -> str needs { Payments, Courier } fails { Declined, Cancelled, durable.Stopped } {
    let charge = Payments.charge(order, 1200)?
    Courier.book(order) catch {
        Lost {} => {
            Payments.refund(charge)?
            fail Cancelled {}
        },
        _ => ?,
    }
}
```

When the workflow calls `Payments.charge`:

1. `Payments.Recorded` asks `durable.Step` for the record of the next step.
2. If there is a record, the layer returns the recorded result or raises the recorded failure.
3. If there is no record, the layer calls the real service, records the outcome and returns it.

Waits, versions and patches are calls to `durable.Step`, such as `durable.Step.delay(60_000)?`.

Branches run together, and return typed results:

```blood
let (in_stock, fraud, shipping) = durable.Step.all3(
    { => Warehouse.check_stock(order)? },
    { => Fraud.score(order)? },
    { => Courier.quote("dhl", order)? },
)?
```

`durable.Step.race2` returns the branch that finishes first, and `durable.Step.graph` runs nodes that depend on each other. The calls are made at the same time, on threads. A workflow with branches lists `durable.Branches` in `needs`, and its services are declared with `pub shareable service`.

The derive writes `place_order.deliver`, which makes a delivery for a worker, and `place_order.run`, which does so for the checker. It refuses a workflow that needs a host service:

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

A workflow is deterministic, so the calls in its journal decide what it does next. The checker runs the workflow until it makes a new call. It then continues once for each result that the call can have, and once for a worker that dies before the result is recorded.

The results come from the types. A failure in `fails` is a result, and an enum has a result for each variant. Text and numbers have an example value. `@derive(durable.Sample)` writes this for the author's own types.

If a rule is broken, the test prints the shortest path that breaks it:

```text
kept the money
  Payments.charge "42" 1200 -> "example"
  Courier.book "42" -> Lost:{}
```

### Stores

A store is a type whose state outlives a workflow. Workflows and other code share it by its ID:

```blood
@derive(durable.Store, std.Json)
pub struct Approval {
    pub approved: bool = false
}

let approval = durable.Step.store<Approval>(id)
let approved = approval.when_by(.After(2 * DAY)) { a => a.approved }?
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

It reports new code that doesn't fit an old journal. It also finds mistakes that neither version has on its own. Here the new version tries the courier again before it refunds:

```text
sent a refunded order
  Payments.charge "42" 1200 -> "example"
  Courier.book "42" -> Lost:{}
  Payments.refund "example" -> ok, then the worker dies
  the new code is deployed
  Courier.book "42" -> "example"
```

The old code has to be available to the test, so a team has to keep each version that still has executions. This check says that a change is unsafe. The author can make it safe with `durable.Step.version` or `durable.Step.patched`, as in [`examples/stability`](examples/stability/stability.blood).

### Compared with TypeScript

| Problem in TypeScript | In Blood |
|---|---|
| A workflow can call `Date.now()` or `fetch`, and replay then gets a different answer | The code does not compile |
| The author forgets `yield*`, or forgets to wrap an action in a step | There is no step to forget |
| Custom error classes must be registered, or replay revives them as plain errors | Failures are typed, and are in the function's signature |
| Some values that cannot be saved, such as class instances, are found only at runtime | The code does not compile without `std.Json` |
| A deploy that breaks executions in progress is found after the deploy | A test can find it before the deploy |

### Limits

- **At-least-once calls.** If the worker dies after a call and before its record, the next delivery makes the call again. The checker finds a workflow where that breaks a rule. An operation that must not happen twice has to be an effect.
- **`idempotent` is a claim.** Durable trusts the author. The real service must send an idempotency key. Durable supplies one for effects, such as `Payments.charge_id(order, pence)`, and not yet for other calls.
- **`durable.Stopped` is visible.** Blood has no generators, so a wait has to unwind the function with a failure. Each operation and workflow must list it. If a workflow catches `Stopped.Waiting`, the journal refuses all further calls and the checker reports the mistake. A workflow may catch `Stopped.Cancelled`, to clean up after a cancellation.
- **Hidden host services.** The derive refuses names that start with `std.`. It accepts a service of the author's own that reads the clock and is not an activity.
- **Example values.** If a workflow branches on a number or on text, the author has to implement `durable.Sample` to supply values for each branch.
- **Endless loops.** A loop with no end has no full proof. The checker says that it found no broken rule within its limits.
- **Speed.** Each different history is a separate path. We have not measured a long workflow.

## Machine workflows

Here the author writes the states, the events and the commands. `on` says where each event leads:

```blood
fn on(w: Self, s: State, e: Event) -> Option<Next<State, Command>> {
    match (s, e) {
        (.Reserving, .Reserved) => .Some(Next { state: .Charging, run: [.Charge] }),
        (.Shipping, .CourierLost) => .Some(Next { state: .Refunding, run: [.Refund] }),
        ...
    }
}
```

The runtime saves the new state and its commands in the same transaction, and then runs the commands. There is no replay, so the length of the history does not affect the cost of a delivery.

(The enum names are shortened here. The full version is in [`order.blood`](probes/machine/order.blood).)

The author also writes the rules, such as "a cancelled order has no unrefunded charge". Durable supplies the rest of the model, which is the part that is easy to get wrong:

- each result that a command can have;
- a worker that dies after a command took effect and before the result was recorded;
- the repeated command after the crash, which has the same result only if the command is idempotent.

`pkg/verify` then visits every state that can be reached. The same `on` function runs in production, so there is no separate specification to keep up to date.

### What this does not solve

- **The proof is about the model.** It covers the transitions, the declared outcomes and a limited number of crashes. It does not cover the code that performs a command, or an outcome that the author left out.
- **Large state.** A state with a counter or a string has too many values to visit. Authors have to keep the data out of the checked state.
- **Changed code.** Saved states must still decode after a deploy, so replay stability becomes a state migration problem.

## Which form to recommend

| | Direct | Machine |
|---|---|---|
| Good for | Sequences of calls, loops, agents | Payments, orders, approvals, very long lives |
| Resumes by | Replaying the journal | Loading the state |
| A deploy can break | The order of calls | The shape of the state |
| Checked by | Trying every journal | Visiting every state |
| A loop with no end | Checked up to a limit | Can be proved, if the states repeat |

The machine form is not a replacement for the direct form. Most workflows read better as a function, and a transition function for a simple sequence is longer and harder to follow.

## The runtime

These parts of Durable carry over as designs. The code is new.

| Part | Plan in Blood |
|---|---|
| Heap | `Journal`, a service with SQLite and in-memory layers |
| Leases and fencing tokens | The same protocol |
| Dispatcher | `std.tasks`, with `Tasks.Deterministic` in tests |
| `step.delay`, `when`, `take` | Operations on a `Time` service and on store services |
| `step.effect` | A derive for services that can look up an earlier call |
| `step.all`, `step.race`, `step.dag` | Done, in `branches.blood`. Each branch has its own positions, below that of the combinator |
| `step.effect` | Done. `effect:` and `lookup:` on an operation of a service |
| `step.all`, `step.race` | A Durable combinator. Position is not a stable identity when calls run in parallel, so each branch needs its own part of the journal |
| Child workflows | A service. A `linear` handle could make the compiler reject a parent that neither joins nor detaches a child |
| Conformance suite | A `pkg/verify` model that each runtime is tested against |

The lease protocol is a good use of the model checker in Durable itself. It is small, it has real races, and the result also helps the TypeScript version. If the model finds a bad interleaving, we can add it to `packages/runtime-conformance`.

## What we tested

Run `blood test` in this folder. All of the tests pass.

- An order with a refund keeps its rules on every path, with up to two crashes.
- The checker finds a missing refund, and a payment that is not idempotent and is made twice.
- The checker tries each variant of a decision, and each value of a field in it.
- With the generated `Recorded` layers and fake services, a run that dies continues without repeating a recorded call. It repeats a call that was not recorded.
- `durable.upgrade` finds calls in another order, a changed argument, and a retry that sends a refunded order. It accepts a new call at the end.
- The transition function form finds the same kinds of mistake.

We checked the messages of the derives by hand, because code that does not compile cannot be a test here.

- Delays, retries, versions and patches work in deliveries on an in-memory heap, and in the checker.

- Calls in branches overlap in real time, and a delivery after a crash repeats only the calls without a record.

**Not tested:** stores, child workflows, SQLite, leases, and more than one worker.
**Not tested:** calls in parallel and stores.
**Not tested:** calls in parallel, child workflows, SQLite, leases, and more than one worker.

**A limit of Blood that we found:** a clone of a generic value counts as a borrow of it. The transition function form needs a `snapshot` method in each workflow because of this. The main form does not, because its journal is not generic.

## Plan

First we finish the programming model:

1. **Waits.** Delays, deadlines, and messages from outside, with the checker trying each order in which they can arrive.
2. **Safe changes.** A way to keep old behaviour for executions in progress, checked by `durable.upgrade`.
3. **Exactly-once calls.** Durable supplies the idempotency key, and a service can look up an earlier call.
4. **Branches and child workflows.** Each branch needs its own part of the journal.

Then we build the runtime:

5. **Model the lease protocol**, and check that a worker with an old token cannot change an execution.
6. **Build the in-memory and SQLite runtimes.** First test whether `sql.sqlite` is safe with several worker processes.

## Open questions

- How can a derive on a workflow check that each service in `needs` is an activity? It only sees their names today.
- Can we find changed workflows from Blood's store? The compiler caches tests by a digest of the code that they reach. If a program can read that digest for a workflow, Durable could warn before a deploy that executions in flight run different code.
- Should a Blood worker and a TypeScript worker share a SQLite file? That would need the same tables and the same value codec. I suggest that they do not share one at first.
- Blood is at 0.0.19 and makes no compatibility promise before 1.0. We should pin a version, and expect to rewrite the derives, which use `std.meta`.
