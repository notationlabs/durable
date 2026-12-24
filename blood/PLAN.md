# Durable for Blood: parity plan

## Goal

Everything that the TypeScript docs (`/docs`) promise should have an equivalent in Blood, with the same guarantees. A reader should be able to switch a page between TypeScript and Blood and learn the same thing. The programming model is described in [SCOPE.md](SCOPE.md), and it takes priority over copying the shape of the TypeScript API.

The TypeScript source, its docs and its tests define the behaviour. When they disagree with this plan about behaviour, follow them. When they disagree about the shape of the API, follow SCOPE.md.

## Decisions

These are settled. If one turns out not to work in Blood, record why under [Findings](#findings) and choose the nearest thing that does.

1. **Activities are services.** `@derive(durable.Activity)` is the equivalent of `step.run`. There is no inline step that takes a closure, because its body could use the clock or the network without the workflow's `needs` showing it as an activity.
2. **Everything else that TypeScript has on `step` is on a service called `durable.Step`** or is a free function in `durable`, such as `durable.Step.delay(ms)`. A workflow that uses it lists it in `needs`.
3. **Steps have positions and not keys.** A record stores the position, the kind and the request with its arguments. A request that doesn't match its record is a divergence, and parks the execution as in TypeScript.
4. **Retries are declared on the operation**, with the failure that can be retried, the number of attempts and the interval. The workflow does not change.
5. **A store is a type** with a derive. Selectors and updaters are closures that are passed to a call. Blood has no proxies, so a commit wakes every waiter of the store, and the waiter's selector runs again.
6. **A branch has its own positions** below the position of its combinator, so branches can run in any order.
7. **The checker is part of the product.** A new kind of step is finished only when `durable.check` tries each way in which it can turn out, for example a message that arrives before a deadline, after it, and never.
8. **Times are milliseconds since the epoch** in `u64`, and the runtime's clock is a service, so tests can control it.

[`contract.blood`](packages/durable/contract.blood) is what the workflow side and the runtime side share. It can change, but both sides have to agree.

## Work

| Area | TypeScript source of truth | Depends on |
|---|---|---|
| **A. Steps.** Journal on step records, `delay`, polling, retries, typed failures, workflow versions, patches, divergence, the workflow router, and the checker for all of these | `docs/core/{workflows,steps,step-values,errors-and-retries,replay-stability}.md` | The contract |
| **B. Runtime.** Executions, admission, idempotent triggers, leases, fencing, the dispatcher, delivery limits, listing, and the in-memory and SQLite storage. A `verify` model of the lease protocol | `docs/authoring`, `docs/internals/{leases-and-dispatcher,sqlite-storage}.md`, `docs/core/executions.md` | The contract |
| **C. HTTP.** The routes, the wire format, both middlewares, and a client | `docs/core/http-*.md`, `docs/reference/{http,client}.md`, `docs/internals/http-wire.md` | The contract |
| **D. Stores.** `get`, `select`, `update`, `update_from`, `delete_from`, `when`, deadlines, `take`, and access from outside a workflow | `docs/core/{stores,waiting-on-state,external-store-access}.md` | A, B |
| **E. Effects.** The equivalent of `step.effect`, with lookup, uncertain results and conflicts | `docs/core/external-effects.md` | A, B |
| **F. Children and cancellation.** `start`, `join`, `call`, deadlines, detached children, graceful and forced cancellation | `docs/core/{child-workflows,cancellation}.md` | A, B |
| **G. Concurrency.** `all`, `race` and step graphs | `docs/core/{concurrent-steps,step-graphs}.md` | A, then D and F for waits in branches |
| **H. Retention** | `docs/core/retention.md` | B, D, E, F |
| **I. Conformance.** A suite that every runtime passes, from `packages/runtime-conformance` | `docs/authoring/conformance.md` | B, D, E, F, H |
| **J. Docs.** A Blood version of each page's examples, each one compiled and tested, and a parity table | `/docs` | All |
| **K. Cloudflare.** Find out what is possible with WebAssembly before building anything | `docs/environments/cloudflare-*.md` | B |

## Done

An area is done when:

- each behaviour that its docs promise has a test, or is listed under Findings with the reason that it is missing or different;
- `blood check` passes, and `blood lint` has no warnings in our own code;
- the parity table in [PARITY.md](PARITY.md) is up to date for the area.

## Working in parallel

- Each area has its own worktree and branch, `blood-<area>`, made from `blood`. It is merged back when it is done.
- Put an area's code in its own files, so that merges stay simple. Say so in the hand-over if you had to change a shared file, such as `contract.blood` or `check.blood`.
- The computer is shared with other work, and is busy. Test the package or file that you changed, and run the whole suite once at the end. Do not run several `blood` commands at once.
- Commit as you go. Do not push.

## Adding a kind of step

`packages/durable/delay.blood` is the shortest example, and `check_tests.blood` has a step that waits for a message until a deadline. A kind of step is a function with `needs { Step }`. Name it `Step.<name>` and put it in a file of its own. Blood allows this for functions in any file of the package, and they can be generic.

1. Call `Step.begin(kind, request)?`. If it returns `.Settled(result)`, return that result.
2. For `.Open(step)`, do the work. `step.position` identifies the step in the execution. `step.state` and `step.wake_at` are what the last attempt recorded.
3. Call `Step.settle(step, result)?` to record the result. To wait, call `Step.hold(step, state, wake)?`, which records an attempt and ends the delivery. If a recorded wait isn't over, call `Step.suspend(step.wake_at)?`, which records nothing.
4. If the runtime fails, call `Step.abort(message)?`. The delivery then has no outcome.

Put what the step needs from outside in a service. The runtime has a layer for it, and the checker has another one:

- The checker's layer calls `durable.ask(Question { .. })?` with every way in which the service can answer. The checker continues once for each of them.
- `takes_effect: true` also makes the checker try a worker that dies after the call and before the record.
- `Checker.Trial` has a clock. When a delivery waits, the checker moves the clock to the end of the wait.
- Add the layer to the bundle `durable.Checker` if every test needs it.

### Steps in branches

`branches.blood` has the combinators. A new kind of step works in a branch without changes to them, because `Stopped` ends only the branch there. Its steps have positions below the step of the combinator, such as `3.0.1`. These rules apply:

- Services that a workflow with branches uses have to be `shareable`, and so do their layers. A layer can't keep a `view` of its state. It takes a `move` parameter, and the caller passes `store.share()`.
- Call `Step.before_call(step)?` before you make a call that can be slow. In a branch it raises `Stopped`, and the call is then made on a thread of its own. Without it, the step works, but the other branches wait for it.
- Call `Step.give_way(step)?` if the step would only win a race because time has passed, as `delay.blood` does.
- `durable.ask` works in a branch. The checker then has open questions from several branches, and tries each order in which they can be answered.
- A delivery can run the workflow several times. A step that has waited isn't asked again until the next delivery.

`drive.blood` explains how a delivery uses threads.

### How branches affect the checker

The checker tries each order in which the calls of branches can return. These are the points for `all_of` with one call in each branch, in a release build on a busy computer:

| Branches | One result, no crash | One result, one crash | Two results, no crash | Two results, one crash | Two results, one crash, `merge_orders: false` |
|---|---|---|---|---|---|
| 1 | 2 | 4 | 3 | 7 | 7 |
| 2 | 5 | 17 | 13 | 51 | 55 |
| 3 | 13 | 58 | 61 | 277 | 401 |
| 4 | 33 | 173 | 269 | 1,299 (0.3 s) | 2,935 (0.9 s) |
| 5 | 81 | 476 | 1,101 | 5,553 (2 s) | 22,437 (6 s) |
| 6 | 193 | 1,243 | 4,245 | 22,207 (5 s) | Over the limit of 100,000 |

A branch multiplies the points by about 2.5 if its call has one result, and by about 4 if it has two. A test of a workflow with a list should use two or three items. These defaults of `CheckOptions` limit the proof:

- `merge_orders: true` treats two points as the same if they differ only in the order of earlier calls. The rule still sees each point once, but not each path that continues from it. Set it to `false` for a rule about the order of calls in different branches.
- `lost_calls: 1` lets a crash lose the record of one call that took effect. With `2`, six branches take 39,575 points and 32 s.

## Findings

- A clone of a generic value counts as a borrow of it, so generic code that returns owned values has to move them.
- Blood cannot pass the same closure to a call twice, or keep a closure in a field or a local.
- A `catch` arm cannot bind a whole failure and also check its type. `failure_patterns` in `build.blood` works around this in generated code.
- An attribute can't be written on a function, or twice on the same operation, and its numbers can't contain `_`. This is why the version of a workflow is a call, and why an operation has only one retry policy.
- A derive on a workflow only sees the name of a service in `needs`. It can't tell whether the service is an activity, so a service of the app that reads the clock is still accepted.
- A closure type can only forward `fails E`, so a function can't catch a particular failure of a closure. The runtime calls workflows through the service `Router` for this reason.
- A generated function infers its `fails` from its body, but only if the value after `fail` is written there as a struct or a variant.
- Services that several threads use have to be `shareable`, and so does their state. `Step`, `Heap`, `Clock` and `Log` are, and so are the services of a workflow with branches.
- A closure that can fail can't run on another thread, and generic code can't catch its failure. So the closures of branches run one after another. Each thread that makes a call runs the whole workflow up to that call, and a failure is raised only in the main run.
- A derive can't write a closure in 0.0.19 (`not yet: plan expression Closure`). `durable.Workflow` writes a layer for the service `durable.Turns` instead. A derive also has to write each output that it declares, so a workflow without branches gets a `Turns` layer that isn't used.
- The `fails` row that a derive reads isn't in source order. `durable.Activity` sorts it by name, so that the checker reports the same path in each build.
- A generic helper that calls a closure inside the closure of `with_mutex` can make the check take many minutes or be refused. The layer `Step.Live` repeats `r.focus()` for this reason.
- Blood has no functions with any number of type arguments, so there are `all2`, `all3` and `all4`, and `all_of` for a list.

These differences from TypeScript come from positions and typed calls:

- A changed argument of a finished call diverges. In TypeScript only the key counts.
- Finished steps that change places diverge. In TypeScript each step finds its record by its key.
- A new duration for a delay doesn't affect a wait that has begun. This is the same as in TypeScript.
- A retry that isn't due waits, even if the execution is delivered early after a crash. TypeScript makes the call at once outside a combinator.
- A race raises `AllBranchesFailed` without the failures of the branches, because generic code can't read them. A branch can catch its own failure and return it. The compiler also asks the workflow to handle the failures of the branches, although a race never ends with one.
- `all` has no `settle` mode. A branch that catches its failure and returns an `Option` or an enum does the same, with types.
- Durable runs a workflow with branches again after each result, and not only once per delivery. Code outside steps, such as a log line, runs more often than in TypeScript.
- A variable that is set in a branch of a race, or in a node of a graph that didn't return, isn't set after the step. In `all` it is, up to the step where the branch stopped, as in TypeScript.
- When calls wait for a place under `at_once`, earlier branches go first. In TypeScript the call that has waited longest goes first.
- The runtime doesn't get a step record for the result of a workflow. TypeScript has one, so that a crash before the acknowledgement can't change the result. The runtime should store the outcome in one write.
