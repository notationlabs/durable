# Durable for Blood: scope

## Summary

We should not translate the TypeScript API. In Durable for Blood, a workflow is an ordinary function. Durable records the service calls that it makes, and a checker can try every path through it, including worker crashes.

We should build this form first. A second form, where the author writes a transition function, is possible but should wait until someone needs it.

The probes in this folder test the main ideas on Blood 0.0.19. [What the probes show](#what-the-probes-show) separates what we tested from what we only expect.

## Direct workflows

In TypeScript, a workflow is a generator, and the author wraps each action in a step with a key:

```ts
const charge = yield* step.run("charge", () => payments.charge(orderId, 1200));
const parcel = yield* step.run("courier", () => courier.book(orderId));
```

In Blood, a function already declares the outside services that it uses, in `needs`. Durable can record calls at that boundary, so the workflow has no steps, no keys and no generator:

```blood
@derive(direct.Workflow)
pub fn place_order(
    order: str,
) -> str needs { Payments, Courier } fails { Declined, direct.Stopped } {
    let charge = Payments.charge(order, 1200)?
    let parcel = Courier.book(order)?
    "$charge/$parcel"
}
```

A layer in front of each service does the recording:

```text
place_order ──▶ Payments.Recorded ──▶ Payments (the real one)
                       │
                       ▼
                    Journal
```

1. The workflow calls `Payments.charge`.
2. `Payments.Recorded` asks the journal for the next recorded call.
3. If there is a record, the layer returns the recorded result or raises the recorded failure.
4. If there is no record, the layer calls the real service, records the outcome and returns it.

### What this gives us

| Problem in TypeScript | In Blood |
|---|---|
| A workflow can call `Date.now()` or `fetch`, and replay then gets a different answer | The code does not compile |
| The author forgets `yield*`, or forgets to wrap an action in a step | There is no step to forget |
| Custom error classes must be registered, or replay revives them as plain errors | Failures are typed, and are in the function's signature |
| Some values that cannot be saved, such as class instances, are found only at runtime | The derive can require `std.Json` on each argument and result |
| Tests need a test runtime | A test provides fake layers |

The compiler rejects a host service in two places. A function that reads the clock must say so in `needs`, and every caller must then say so too. The `Workflow` derive reads the list and refuses host services:

```text
a workflow can't use `std.sys.Clock`, because a replay would get a different answer
```

### What this does not solve

- **At-least-once calls.** If the worker dies after a charge and before its record, the next delivery charges again. The probe has a test that shows this. A charge still needs the `lookup` and `perform` design of `step.effect`, which would be a different derive on the service.
- **Changed code.** Without keys, a call is identified by its position and its operation. A new call in the middle of a workflow makes an execution in flight diverge, as it does in TypeScript today. We still need versions or patches.
- **Stopping a delivery.** Blood has no generators, so a wait has to unwind the function. The probe uses a typed failure, `Stopped`. An author can catch it by mistake with `catch { _ => .. }`. The journal then refuses all further calls in that delivery, and the checker reports the mistake.

## Checking a direct workflow

A direct workflow is already a state machine. It is deterministic, so the calls in its journal decide what it does next. The checker uses the journal as the state:

1. Run the workflow until it makes a call that has no record.
2. Try each outcome that the call can have. Also try a worker that dies after the call took effect and before it was recorded.
3. Run the workflow again from each of those journals.
4. Check the author's rules after every choice.

The author writes the workflow and the rules. For an order that forgets the refund, the checker prints the shortest path that breaks a rule:

```text
kept the money
  Payments.charge: charged
  Courier.book: lost
```

The workflow and its recording layers are the same code that a real run uses. Only the service behind the recording layer is replaced.

The checker also reports a workflow that catches `Stopped`, and a workflow that diverges from its own journal.

**Limits:**

- Someone has to list the outcomes of each call. A derive could list the failures from `fails`, but successful results need example values.
- A loop with no end has no full proof. The checker stops at a limit, and says that it found no mistake up to that number of calls.
- Two different journals are two states, even if the workflow behaves the same after both. A long workflow with many outcomes will be slow to check. We have not measured this.
- The rules are only checked against what the author listed. The checker does not test the code that calls the real service.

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
| Checked by | Visiting every journal | Visiting every state |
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
| `step.all`, `step.race` | A Durable combinator. Position is not a stable identity when calls run in parallel, so each branch needs its own part of the journal |
| Child workflows | A service. A `linear` handle could make the compiler reject a parent that neither joins nor detaches a child |
| Conformance suite | A `pkg/verify` model that each runtime is tested against |

The lease protocol is the best first use of the model checker. It is small, it has real races, and the result also helps the TypeScript version. If the model finds a bad interleaving, we can add it to `packages/runtime-conformance`.

## What the probes show

Run them with `blood test` in this folder. All of the tests pass on Blood 0.0.19.

**Tested in `probes/direct`:**

- A workflow with no steps or keys replays its recorded calls after the worker dies.
- A typed failure, `Declined`, is recorded and raised again on replay.
- A worker that dies between a charge and its record charges twice.
- The compiler refuses a function that reads the clock without declaring it, and the derive refuses a workflow that declares it. We ran these cases by hand, because code that does not compile cannot be a test here.

- The checker proves the rules of an order with a refund, with up to two crashes. It visited 26 states and 34 transitions.
- The checker finds a missing refund, a charge that is not idempotent, and a workflow that catches `Stopped`.
- A workflow that books couriers forever is reported as checked up to a limit, and not as proved.

**Tested in `probes/machine`:**

- The order workflow keeps its rules in every reachable state, with up to two worker crashes. The checker visited 138 states and 144 transitions.
- If the order forgets the refund when the courier loses the parcel, the checker reports "kept the money".
- If the charge is not idempotent, the checker reports "charged twice".
- A small in-memory runner uses the same `on` function as the checker.

**Not tested:**

- Generating the recording layers. The probe's layers are written by hand. The Blood port of Notation generates layers with a derive, so we expect this to work.
- Calls in parallel, waits, stores, SQLite, leases, and more than one worker.
- Checking a workflow that has timers, signals or cancellation.

**A limit that we found:** Blood 0.0.19 treats a clone of a generic value as a borrow, so the generic checker cannot copy the state itself. Each machine workflow has to supply a `snapshot` method that returns `s.clone()`. A derive could write it.

## Plan

1. **Generate the layers.** Replace the recording and checking layers written by hand in the probe with a derive on the service. Decide how a record identifies its call, including its arguments.
2. **Model the lease protocol** with claims, renewals, expiry, late writes and cancellation. Check that a worker with an old token cannot change an execution, and that an execution that is due is eventually claimed.
3. **Build the in-memory runtime** with delays, retries and stores. Move the checker from the probe into the library.
4. **Build the SQLite runtime** on `sql.sqlite`. First test whether its transactions and file locks are safe with several worker processes.
5. **Add effects, branches and child workflows.**
6. **Build the machine form**, if someone needs it, on the same leases and stores.

Step 1 is the point where we learn whether the direct form works in practice, so we should decide there whether to continue with it.

## Open questions

- Can a derive on a workflow check that each service in `needs` has a recording layer? The probe only refuses names that start with `std.`, so a service of the author's own that hides the clock is accepted.
- Can we find changed workflows from Blood's store? The compiler caches tests by a digest of the code that they reach. If a program can read that digest for a workflow, Durable could warn before a deploy that executions in flight run different code.
- Should a Blood worker and a TypeScript worker share a SQLite file? That would need the same tables and the same value codec. I suggest that they do not share one at first.
- Blood is at 0.0.19 and makes no compatibility promise before 1.0. We should pin a version, and expect to rewrite the derives, which use `std.meta`.
