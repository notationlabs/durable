# Concurrent Combinators

`step.all`, `step.race` and `step.dag` drive multiple branch generators concurrently inside a single delivery without duplicating branch payloads in the combinator's step record.

## Spawning branches and concurrency limits

`step.all`, `step.race` and `step.dag` yield their key and cache check, then pass their branch generators and options into the combinator runner:

1. `BranchesStepKey` – Identifies the combinator step without acting as a cancellation point.
2. `StepCacheCheck` – Checks the heap for an already settled `StepBranchesDecision`.
3. `StepBranches` – Hands the branches, mode, and concurrency cap to the combinator driver.

Every combinator defaults to unbounded concurrency unless `step.all` or `step.dag` sets a positive `concurrency` option. Each combinator initializes a `Limiter` and drives every child branch concurrently.

Before executing an uncached non-combinator step, a branch acquires a concurrency slot from every enclosing combinator's `Limiter` and releases it when the step settles. Cached steps and nested combinators skip slot acquisition.

## `DecisionLock` and waiter isolation

Every `Combinator` guards decision settlement with a reader-writer `DecisionLock` (`packages/sdk/src/internal/branches.ts`) so losing branches cannot register trailing waiters after the decision write deletes them:

```mermaid [DecisionLock coordination across branch calls and decision writes]
sequenceDiagram
  participant B as Branch Driver
  participant L as DecisionLock
  participant H as HeapClient / Stores
  B->>L: shared across ancestor combinators
  alt branch.stopped is true
    B-->>L: returns STOPPED without client call
  else branch still active
    B->>H: registerWaiter / effectCall / runtimeCall
  end
  Note over L,H: Winning or failing branch settles combinator
  B->>L: set combinator.decision synchronously
  B->>L: exclusive writeStep drains active shared calls
  L->>H: writeStep(StepBranchesDecision, deleteWaitersOf: held)
```

Store waits, external effects, and runtime calls inside a branch acquire `DecisionLock` in shared mode across all enclosing combinators from outermost to innermost, checking whether the branch has stopped before calling any client.

When a combinator decides, settlement sets the decision synchronously first so losing branches stop immediately, then takes the lock exclusively to drain active shared calls before writing `StepBranchesDecision` and removing held waiters.

## Replay bounding with `StepBranchesDecision`

`StepBranchesDecision` records only the `BranchesDecision` outcome rather than duplicating child payloads; replay re-drives each branch through its own heap records to reconstruct the result tuple or error:

| Decision | Condition |
| :--- | :--- |
| `"fulfilled"` | Every branch in fail-fast `step.all` or every node in `step.dag` returned |
| `"rejected"` | First branch at `index` in fail-fast `step.all`, or node at `index` in `step.dag`, threw |
| `"settled"` | Every branch in settle-mode `step.all` returned or threw |
| `"won"` | First branch at `index` in `step.race` returned |
| `"failed"` | Every branch in `step.race` threw `WorkflowRaceError` |
| `"cancelled"` | Cancellation landed across branches inside the combinator |

Under `"rejected"` and `"won"`, `recordDecision` captures two lists from non-deciding branches:

- **`keys`** – Every step key reached by non-deciding branches and their nested branches before the decision.
- **`held`** – The subset of `keys` where a branch or nested combinator was actively waiting (`branch.at`) when the decision landed.

On replay, a limited branch stops if it enters a step key outside the recorded boundary or reaches a non-combinator step in `held`. Combinator keys bypass the hold check so nested combinators still replay down to their own held leaves.

Any non-combinator step a limited branch already passed must hold a completed record rather than an active delay, or replay throws a divergence error.

## Branch abandonment and wake propagation

JavaScript promises cannot cancel mid-callback when a combinator settles. Once a decision marks losing branches stopped, an in-flight `step.run` callback finishes and saves its record before the branch exits without advancing further; the combinator resolves only after every branch leaves active execution.

### Failure before the decision

Combinators wait to decide until all branches finish replaying and no cancellation barrier wait is pending. In a fail-fast `step.all` or `step.dag`, a branch can therefore throw some time before the combinator records `"rejected"`. Other branches must not start new work in that time, but they must still replay their recorded steps, because the decision needs their `keys` and `held`.

When a branch throws, `finish` sets `Combinator.failing`. The other branches are then `halted`:

| Branch state | Recorded steps | New work |
| :--- | :--- | :--- |
| `halted`, not `stopped` | Replayed | Not started. The branch stops at the first unfinished step it reaches, or when it gets the slot it was queued for |
| `stopped` | Not reached | Not started |

A halted branch stays at the step it stopped at, so the decision lists that key in `keys` and `held`, and replay stops the branch at the same key. A combinator nested in a halted branch records no decision, and settles as stopped.

`finish` does not set `failing` while a cancellation is pending. The other branches continue until they park at the cancellation barrier, the combinator decides `"cancelled"`, and their cleanup runs new steps.

### Race winners and suspension

In `step.race`, a branch that completes without first waiting out an elapsed delay beats a branch whose delay elapsed during the same delivery.

When all branches suspend or stop without a decision, the combinator collects suspended wake times and yields a `StepDelay` for the earliest wake, or forwards the first suspension if no wake time is set.

## Late start in `step.dag`

`step.dag` adds no decision and no record type. It builds a fail-fast `step.all` request (`StepBranches` in `packages/sdk/src/internal/branches.ts`) that differs in these fields:

- **`branches`** – Each entry is a function `(values) => Branch` that creates the node's generator from its dependencies' values. `step.all` and `step.race` pass functions too, `() => branch`, so the driver always calls the function when a branch starts.
- **`after`** – For each branch, the indexes of the branches it depends on. A branch index is the node's position in `build`. A `"rejected"` decision stores that index, which is why `build` must declare the same nodes in the same order on every delivery.

`runBranches` in `packages/sdk/src/exports/workflow.ts` marks every branch with a non-empty `after` entry as `pending` and starts the others. A pending branch keeps the state `running`, so the combinator cannot settle while it waits. When a branch finishes, `finish` walks the branches that depend on it:

| Dependency outcome | Dependent |
| :--- | :--- |
| Returned, and every other dependency has returned | Started with the dependencies' values in `after` order |
| Returned, but another dependency has not | Stays pending |
| Threw, suspended or stopped | Set to `blocked`, as are its own pending dependents. It stays pending and is never marked done |
| Returned, but received the cancellation | Set to `blocked`, as above |

`unreturned` counts the distinct dependencies of each branch that have not returned. `finish` decrements it for each dependent, so a branch with many dependencies does not check all of them each time one returns. The `Tally` in `runBranches` and `Combinator.replayingCount` are also counts that change when a branch changes state, so `evaluate` does not scan the branches. The scheduling work for a graph grows with its nodes plus its edges.

A blocked branch is not marked done because `markDone` calls `evaluate`. When a node threw on the first run but its decision was never recorded, the node replays to the same throw, and `finish` blocks its dependents before it marks the node done. If `finish` marked a dependent done at that point, `evaluate` would run while the node still counts as replaying. The combinator would then skip the decision and settle as suspended without a suspended branch. A blocked branch that stays pending never counts as replaying, so the first `evaluate` comes from the node's own `markDone`, and it records the decision.

The same code runs on replay. A dependent starts again in the delivery where its last dependency's recorded steps replay to a return, so the driver stores no schedule. A node's value is rebuilt by that replay and is not recorded, which is why a node's value must come from its steps.

A decision does not block a dependent whose dependencies returned. The dependent starts, so its `run` is called, and `drive` stops it at its first step key. Replay of a recorded `rejected` decision starts it in the same way, and the recorded `keys` stop it at the same point, so the first run and replay run the same code.

### The decision window

The combinator decides only once no branch is `replaying` (see "Branch abandonment and wake propagation" above), so that the decision's `keys` and `held` cover every step a branch will reach. Late start creates a window in which this check can pass too early: a dependency has finished, but its dependent has not yet started and still has recorded steps to replay. The driver closes the window with these rules:

1. **Pending branches never count as replaying.** `DrivenBranch.replaying` returns `false` for a pending branch. A pending branch has no recorded step it can reach until it starts. Counting it would hold every decision until its dependencies finish, including a dependency that is running a live step, so a failure elsewhere would not stop the graph promptly.
2. **Dependents start before the dependency is marked done.** `finish` starts each dependent, which makes it `replaying`, before it calls `markDone` on the finished branch. Each `markDone` triggers `evaluate`, so no evaluation sees the finished branch done while its dependent is still pending.

If `finish` marked the dependency done before it started the dependent, a failure in another branch could be decided in the gap between the two calls. The dependent's waiters would then be missing from `held`, and the decision write would not delete them. The test "does not decide between a node returning and its dependents replaying" in `test/concurrent-steps.test.ts` pauses a dependency's replay until another node has failed, and checks that the dependent's store waiter is in `held` and deleted.

### Cancellation and late start

A dependency that catches `WorkflowCancelledError` and returns would otherwise start its dependents, and their first steps would run live in a cancelled execution. `finish` blocks them instead. It does not check for a `"cancelled"` decision, because replay sets a recorded decision before any branch replays. Suppose a dependency returned before the cancellation was delivered, and its dependent started on the first run. A check of the decision would block that dependent on replay, so the dependent's recorded cancellation and cleanup would not replay.

`finish` checks whether the dependency received the cancellation instead. `drive` calls `DrivenBranch.markCancelled` when it throws a cancellation into a branch, whether `deliverCancellation` delivered it or replay read a `StepCancelled` record. `markCancelled` marks the branch and every branch it is nested in. On the first run, the barrier delivers the cancellation only once every running branch has parked, so a dependency returns after the cancellation exactly when the cancellation was thrown into it. Replay reads the same records, so it blocks the same dependents.

The combinator settles a `"cancelled"` decision once every branch is `returned`, `threw` or `blocked`, so a node that cannot start does not keep the combinator waiting after a cancellation.
