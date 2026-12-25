# Durable for Blood: parity plan

## Goal

Everything that the TypeScript docs (`/docs`) promise should have an equivalent in Blood, with the same guarantees. A reader should be able to switch a page between TypeScript and Blood and learn the same thing. The programming model is described in [SCOPE.md](SCOPE.md), and it takes priority over copying the shape of the TypeScript API.

The TypeScript source, its docs and its tests define the behaviour. When they disagree with this plan about behaviour, follow them. When they disagree about the shape of the API, follow SCOPE.md.

## Compatibility with TypeScript

The maintainer set this rule on 2026-12-24. It takes priority over everything else in this plan, in SCOPE.md and under Findings:

> Any workflow that was authored in TypeScript can be rewritten in Blood and redeployed without any migration of running workflows.

So a Blood worker opens the SQLite file of the TypeScript runtime, and goes on with the executions in it. The TypeScript source is the specification of what is stored:

- **Steps have the keys that the author writes**, at the call, as in TypeScript. There is no key from a position or from a call site. Replay, divergence, patches and versions follow `docs/core/replay-stability.md`. A deploy that moves a step whose record exists must work wherever it works in TypeScript.
- **The tables, the step records and the encoding of values and errors are the same**, byte for byte where TypeScript compares them, such as the request of an idempotent trigger. This includes dates, maps, sets, errors, stores, effects, children, waiters, the keys and decisions of combinators and graphs, retention and leases.
- **An author can give a workflow any ID**, because the ID is stored.
- **It works in both directions.** An execution that Blood has continued can go on in TypeScript, so that a deploy can be undone. Both can use the file at the same time.
- **The policy of a retry belongs to the failure**, like `RetryableError`, and not to the operation.
- **`run` stores what its block returns or fails with**, as `step.run` stores the result of its function, and not what a service call inside it returned.

The proof is a test with the real TypeScript packages. It stops an execution after each of its steps, goes on in the other language, and compares the end, the records and the calls that were made with those of an execution that stayed in one language. It does this in both directions.

The author writes a step like this. A block that can fail needs `try_run`, for the reason in [The steps](#the-steps):

```blood
let price = durable.Step.run("load-price") { Prices.current(item) }?
let id = durable.Step.try_run("create-contact", CrmFailure.raise) { try Crm.create(email) }?
```

A cancellation is a failure with a type of its own, `durable.WorkflowCancelled`, which a workflow can catch and fail with again. It isn't a variant of `durable.Stopped`, which is the signal that a workflow waits and must never be caught.

What the port did well stays: outside work only through services in `needs`, `durable.check` that tries every way in which a step can end, typed failures, and the worker in a few lines.

## Decisions

Decisions 3, 4 and 6 were overruled by the rule above, and were removed. Their numbers are kept.

1. **Outside work goes through a service in `needs`**, and is called in the block of a step. A workflow can't use the clock or the network of the host.
2. **Everything else that TypeScript has on `step` is on a service called `durable.Step`** or is a free function in `durable`, such as `durable.Step.delay(ms)`. A workflow that uses it lists it in `needs`.
3. Overruled.
4. Overruled.
5. **A store is a type** with a derive. Selectors and updaters are closures that are passed to a call. Blood has no proxies, so a commit wakes every waiter of the store, and the waiter's selector runs again.
6. Overruled.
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
| **K. Cloudflare.** Run workflows in Workers, and keep the state of a native program in a Durable Object | `docs/environments/cloudflare-*.md` | B |

### Cloudflare: what works, and what is left

Workflows in Blood run in Cloudflare Workers, as a WebAssembly module that is called by the unchanged TypeScript package. The package is `packages/cloudflare`, the example is `examples/signup`, and [the page](docs/environments/cloudflare-execution.md) explains how to use them.

The first idea was that a Blood module answers the protocol in `packages/cloudflare/src/remote-delivery.ts`. It would have needed a second implementation of the lease renewal, the hand-over, the abort and the reports. So the package does something smaller. `bloodWorkflows(module)` returns a TypeScript router, in which each workflow is a generator that passes the delivery to Blood. `DispatcherObject`, `WorkflowObject`, `WorkflowService` and `workflowQueueConsumer` can't tell the difference, and the two languages can share a router.

- **Records.** Each layer of `durable_cloudflare.Worker` sends its request to `worker/runtime.ts`, which calls the client of the TypeScript runtime. Blood writes nothing to a database there.
- **Calls to JavaScript** wait for a promise with `WebAssembly.Suspending` and `WebAssembly.promising` (JSPI). `workerd` has it without a flag. Node 24.19 doesn't.
- **Branches** need no threads. `durable.Branches` has operations that send a call to another worker, and the Worker makes each call in an instance of its own. That instance has no state, so it replays the workflow up to the call. If a combinator before the call raised a failure or a cancellation, one replay isn't enough, because what the branches raised isn't recorded. `Replay.rehearse` then runs the workflow without making anything until it finds nothing new.
- **A trap** ends the delivery with an `InfrastructureError`. The lease is released, and the execution is delivered again with a growing delay. A native program ends instead, and its leases expire.
- **Cost.** A new instance takes about 0.08 ms in Node on the development computer, and has 1,088 KiB of memory.

What is tested, with `npm ci && npm test` in `probes/cloudflare`. Everything runs in `workerd` 1.20261217.1, on the SQLite of a Durable Object:

- The comparisons of `probes/interop` with Blood as WebAssembly. They change the language after each delivery, in both directions, and compare the records. 3,810 runs have no differences.
- The real `DispatcherObject` with each of its four destinations and the real clock: steps, delays, branches, children, stores, cancellations, and a change of the language in the middle of an execution. Also a forced cancellation, a step that is longer than its lease, a trap, errors from JavaScript, `fetch`, and 100 executions at once.

What is left:

- Nobody has deployed it to Cloudflare yet. The memory limit of 128 MB and the CPU limits aren't tested.
- `@notation/durable-blood-cloudflare` isn't published. The example installs it from its folder.
- `fetch` reads whole bodies as text. Bytes and streams need a function of the author.
- The router has no types for the workflows, so a TypeScript SDK doesn't check their IDs and params.
- A native program can't keep its state in a Durable Object yet, as the next section explains.

### Cloudflare: a native program with a `RuntimeObject`

`connectRemoteRuntime` lets a TypeScript process keep its state in a Durable Object, through a WebSocket. The same is practical for a native Blood program, but it isn't built. `npm test remote` in `probes/cloudflare` starts a real `RuntimeObject`. The program in `probes/remote` connects with a token, gets the `hello` message, and then creates a store, reads it, and claims executions. A read took 122 µs on the same computer.

- **The transport exists.** `http.WsConn` can send the `Authorization` header, and does `wss://`. Blood's TLS isn't audited.
- **The messages are simple.** A call has a client, a method, and its arguments in the encoding of durable values, which `packages/durable` can write and read.
- **The layers have the right size.** The remote runtime takes the place of `Heap`, `Executions`, `Leases`, `Stores`, `Effects`, `Children` and `Pruning`. `packages/cloudflare/runtime.blood` already has the calls that a delivery makes, and `worker/runtime.ts` shows which method belongs to each of them.
- **Most of the work is the connection.** A task has to own the socket and pass replies to the threads that wait for them. After a disconnect, it has to send unanswered calls again with the same ID, and confirm the replies that it got. It also has to take the time from the object, react to a `wake`, and send a `ping`.
- **`packages/conformance` can test it**, with one connection for each suite.

### Docs: how the pages are checked

The pages are in `docs`, with the same names as in `/docs`.

- Each page's examples are in `docs/code/<page>` or `examples`, and `blood test` runs them.
- `bun docs/check.ts` checks that every code block on a page is still in the file that its title names. Run it after each change of an example.
- `bun docs/check.ts refused quickstart` also checks that the wrong examples in `docs/refused` are refused with the message on the page, and that the quickstart prints what its page says.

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

`Step.delay` in `packages/durable/steps.blood` is the shortest example. A kind of step is a function with `needs { Step } fails { WorkflowCancelled, Stopped }`. Name it `Step.<name>` and put it in a file of its own. It needs no change to the engine in `step.blood`.

1. Call `Step.begin(kind, key)?`. `kind` is the text that TypeScript stores in `step_kind`. If it returns `.Recorded(response)`, return the result in it.
2. For `.Open(step)`, do the work. `step.attempt` is the number of the next attempt, and `step.unfinished` is the latest record, which has the deadline of a wait.
3. Call `Step.settle(step, response)?` to record the result. To wait, call `Step.hold(step, response, wake_at)?`, which records an attempt and ends the delivery. If a recorded wait isn't over, call `Step.suspend(wake_at)?`, which records nothing.
4. The responses are in `response.blood`. A new one needs a variant in `Response` and a function that writes its text exactly as TypeScript does.

- `Step.begin` raises the cancellation, checks the key and compares the kind, so a kind of step needs no code for them.
- If a record doesn't fit the code, call `Step.diverge(code, key, message)?`, which parks the execution. `unfit` in `steps.blood` does this for a value.
- A step that writes to tables of its own needs a service of its own, such as `StoreSteps`, with one layer for SQLite and another for the checker. Add the SQLite layer to `durable.Worker` and `durable.TestWorker`.
- To write to those tables in the same transaction as the record, call `Step.prepare(step, done, response)?`, which returns a `StepWrite` with the lease and the record. The service calls `write_step(tx, ..)` with it in its own transaction. Then call `Step.wrote(problem)?`, where `problem` is `.None` if the record is stored. `write_with_step` in `store_steps.blood` is an example.
- A step that needs only the lease, because it writes before its record as in TypeScript, uses `Step.prepare(..)?.lease`. `start_target` in `children.blood` is an example.
- `write_step` removes the waiters of the step when it is done. TypeScript has a table for each kind of wait, and `schema.blood` creates all of them.

The checker needs nothing for a step that depends only on its own record. A step that looks at something outside needs a layer for the checker. The layer asks `ask_call(call, idempotent, outcomes)`, which returns the number of the outcome. The state of such a layer goes into `World` in `world.blood`, so that the checker can go back to it. The layer reads it with `Worlds.world()` and changes it with `Worlds.set_world(..)`. When a step begins to wait, its layer calls `World.wait(key, waits_for)`, so that the checker knows when another branch ends the wait. If the state depends on the answer, `Question.leaves` has the state after each outcome. `checked_children.blood` is an example.

### Steps in branches

`branch.blood` explains how a delivery with branches works. The main run replays the workflow and makes every decision. It makes no calls in branches. Each step that a branch wants to run gets a run of its own on a thread, which replays the workflow up to that step, runs it, records it and stops. A kind of step therefore needs no code for branches if it follows these rules:

- It uses only `Step.begin`, then `settle`, `hold`, `suspend`, or `prepare` with `wrote`. In a call's run, a record of a finished step, `hold` and `suspend` raise `Stopped`. No code of the step runs after them, so the value has to be in the record.
- Everything that it does after `.Open` can run at the same time as another branch. Its services, and those of the workflow, have to be `shareable`.
- It doesn't keep state between two runs of a delivery, except in services. A delivery runs the workflow many times. `Step.begin` returns `.Open` only in the run that makes the call, or outside branches.
- A step that has waited in this delivery isn't opened again until the next one.
- **A step that waits for something outside holds a record of the type `store-wait`, `join-wait` or `effect-wait`**, which `response.blood` reads as `Response.Wait`. It is opened again in each delivery, and a combinator makes no decision before a store or a join has looked again. So a payment that is there wins against a delay that is over. An effect doesn't, as in TypeScript. See `Replay.want`.
- **A decision waits for calls that could add a waiter.** These are all calls whose kind isn't `run`, `poll` or `delay`. See `Call.is_local`. The winner is chosen before that, so what such a call returns comes too late. TypeScript records the decision at once, and removes the waiter later.
- `Heap.write_decision(lease, record, version, held)` records a decision and removes the waiters of the steps in `held` in one transaction. `write_decision` in `schema.blood` does it for the tables of TypeScript.
- If a step finds that its record doesn't fit, `Step.diverge` ends the whole delivery, and the calls that are running are still recorded.
- `Step.now()` can differ between two branches of one delivery.

Add a workflow with the new kind of step in an `all`, a losing branch of a `race` and a cancelled branch to `probes/interop`.

### How branches affect the checker

The checker uses no threads. A point can be in the middle of a delivery. It has the records, the calls that are being made and the order of records that can still decide something, which are in `Progress`. From there the checker takes each call as the next one to return, and then has the main run go on.

- After a decision, a call of a losing branch can have been made or not, and the checker tries both. This is how it finds a race that pays twice.
- After each record in a branch, it also lets the worker stop there. A worker that stops or dies can be gone until a delay in another branch is over, and the checker tries that too.
- A step in one branch can end a wait in another one, for example with an update of the store or when it settles the same effect. The checker then makes the next delivery at once.
- A look that finds a child still running is in the story of a path, but isn't one of `path.effects`.
- The attempts of a wait aren't part of a point. A worker could otherwise stop after each of them forever.
- A layer of the checker needs no code for branches. `ask_call` works in them. State outside the steps belongs to the point, as for other steps, and changes when a call returns.

These are the points for `all_of` with one call in each branch. The times are from a release build on a busy computer:

| Branches | One result, no crash | One result, one crash | Two results, no crash | Two results, one crash | Two results, one crash, cancellations |
|---|---|---|---|---|---|
| 1 | 5 | 10 | 8 | 18 | 29 |
| 2 | 16 | 48 | 44 | 133 | 182 |
| 3 | 44 | 176 | 218 | 780 | 1,013 |
| 4 | 112 | 560 | 1,048 | 4,251 | 5,404 (0.1 s) |
| 5 | 272 | 1,632 | 4,962 | 22,418 | 28,243 (0.5 s) |

A test of a workflow with a list should use two or three items.

Stores, effects and children in branches need more points, because each of them has more outcomes than a call. `fulfil` in `examples/fulfilment` has a race between a store and a delay, and then an `all` of a child and an effect with three attempts. It has 10,130 points without crashes and cancellations, 16,226 with cancellations, 65,626 with one crash, and 113,822 with both, which take about 10 seconds. The last number is above the default of `max_points`, so the test sets a higher limit.

These defaults of `CheckOptions` limit the proof:

- `merge_orders: true` treats two points as the same if they differ only in the order of earlier calls. The rule still sees each point once, but not each path that continues from it. Set it to `false` for a rule about the order of calls in different branches.
- A crash loses the record of at most one call. With `crashes: 2`, two calls can lose theirs.

## Findings

### What is rebuilt

The port was rebuilt on 2026-12-24 and 2026-12-25, because its first design had no keys that the author writes. All areas in the table under [Work](#work) are on the new core now. [PARITY.md](PARITY.md) lists the differences that are left.

These parts are on the keys, tables and records of the TypeScript runtime:

- `run`, `poll`, `delay`, retries, versions, patches and divergence
- the dispatcher, triggers, leases, outcomes, listing, and the hand-over after `SIGTERM`
- the checker for these steps
- the delivery of a cancellation, also in branches, and `Executions.cancel` with its effect on children
- stores, external effects and child workflows, with their layers for the checker, and the access to stores and effects from outside a workflow
- `step.all`, `step.race` and `step.dag`, with their decisions, limits, nesting and cancellation, and the checker for them
- stores, effects and children in branches
- retention, also for a file that both runtimes prune
- the HTTP routes and the client, also between the languages
- the conformance suites, which run on a file and in memory

The pages in `docs` describe the current API. `docs/check.ts` compares their code with `docs/code` and `examples`. `docs/code/moving_from_typescript/move.ts` moves executions between a TypeScript worker and a Blood worker while they wait.

### The steps

```blood
@derive(durable.Workflow)
pub fn onboarding(
    @durable.Workflow(id: "onboardCustomer", version: 2, name: "customerEmail") email: str,
) -> str needs { durable.Step, Crm } fails { CrmFailure, durable.WorkflowCancelled, durable.Stopped } {
    let id = durable.Step.try_run("create-contact", CrmFailure.raise) { try Crm.create(email) }?
    durable.Step.delay("settle-in", 86_400_000)?
    durable.Step.run_unit("log") { Crm.log(id) }?
    id
}
```

- **The block returns its failure as a `Result`, and the type of the failure encodes it.** `try` makes the `Result`. `@derive(durable.Failure)` writes the encoding, and `CrmFailure.raise`, which turns the value back into a failure. So `try_run` can record exactly what the block returned or failed with, also if the block changed the result or handled a failure.
- A generic function in Blood 0.0.22 can pass on the failures of a closure, but can't see their type. This is why the block can't simply use `?`, and why `try_run` needs the argument `raise`.
- We didn't choose a `try_run` that returns the `Result` to the workflow. The compiler accepts a `Result<(), F>` that nobody looks at, so a forgotten `?` would lose a failure.
- A block has one type of failure. Use an enum for several. A variant with only a `durable.Thrown` stands for all other errors, such as those that TypeScript recorded.
- `run_unit` and `try_run_unit` are for a block that returns nothing. A package can't implement `std.Json` for `()`, so the generic functions don't accept it.
- **Services are plain services.** The `Recorded` layer and `is_recorded` are gone. `@derive(durable.Activity)` now only writes what the checker needs.
- **The policy of a retry is a field of the failure**, of the type `durable.Retry`. Each `fail` can have its own policy, as with `RetryableError`.
- **The ID and the version are attributes of the first parameter**, because Blood refuses an attribute on a function. A workflow without params has the parameter `_p: ()`, which isn't stored. `name` sets the name of a stored param.
- **`Stopped` and `WorkflowCancelled` are separate failures.** Each step lists both. A workflow may catch only `WorkflowCancelled`.

### Steps with branches

```blood
let (in_stock, score) = durable.Step.all2(
    "checks",
    { => durable.Step.run("stock") { Warehouse.has(item) }? },
    { => durable.Step.run("fraud") { Fraud.score(card) }? },
)?

let sent = durable.Step.all_of("notify", suppliers, .{ at_once: 5 }) { supplier =>
    durable.Step.run("notify-$supplier") { Email.send(supplier) }?
}?

let first = durable.Step.race2("answer", { => ask(question)? }, { => durable.Step.delay("too-late", 60_000)? })?

let url = durable.Step.graph("deploy") { g =>
    let queue = g.node("queue") { => create_queue(app)? }?
    let api = g.after("api", queue) { queue => create_api(queue)? }?
    g.get(api)?
}?
```

- `all2` to `all4`, `race2` and `race3` take closures, and `all_of` and `race_of` take a list. A closure can't be stored in Blood, so there is no list of closures.
- With `settles: true`, every branch runs to its end. A branch then returns its failure as a value, with `try`.
- `graph_of` runs a graph whose nodes are data. It enters only the nodes that have news. `graph` runs the function that declares the nodes again for each node that begins to wait, because a closure can't be kept. Use `graph_of` for hundreds of nodes.
- The compiler refuses `g.get` in a node. In TypeScript, a node can read another one early by mistake.
- `AllBranchesFailed.errors` has what each branch raised, if a step recorded it. A failure that only the code of the workflow raised appears as a plain error, because a generic function can't see the failure of a closure.

These rules differ from TypeScript. An execution can still change language at each step, unless the last column says something else:

| | TypeScript | Blood | Effect on an execution that changes language |
|---|---|---|---|
| Losing branches of a race on replay | Run again up to where they stopped | Aren't entered | A variable that a losing branch set is lost |
| Nodes declared after the one that failed | Run again on replay | Aren't entered in `graph`. `graph_of` enters them | The same |
| A variable that two branches share without an edge | One value in memory for the delivery | Other branches can see an old value, and the execution then diverges | The docs of both languages forbid it |
| Failure in the function that declares a graph | Fails the step | Fails the execution with a plain error | None in the records |
| `patched` in a branch | An error that the workflow can catch | Fails the branch, and nothing but a race or `settles` around it hides that | None if nobody catches it |
| Calls at the same time in a delivery | No limit without `concurrency` | At most 64, see `Branches.Limited` | None |
| A race in which a delay is over before another branch has begun its next step, for example after a worker died | That step still runs, and then the delay wins | The delay wins, and the step doesn't run | The result is the same, but the call and its record are missing. `probes/interop` found this, and leaves the case out |
| Which of several ready calls is made first | The order of promises | Fewer finished steps first, then less nesting, then the order of the branches | Only visible when a worker stops after one step |

- **The keys of a decision are listed by depth.** TypeScript lists the keys of nested branches in the order of time. The lists can differ in order for steps that really overlap. Both languages read them as sets.
- Which branch wins, when several return at nearly the same time, isn't determined in either language. Once recorded, the decision is the same for both.
- A replay checks the recorded outcome. If the branch that won or failed no longer gets there, the execution diverges with `Step "…" no longer reaches its recorded outcome on replay`.
- Two mistakes in the new engine only appeared in the checker. A cancelled graph whose nodes all returned failed with a wrong message. And a graph that went on in the middle of a delivery could run the workflow forever, which production doesn't do.

### Differences from TypeScript in the steps

- `Option.None` is recorded as `null`. TypeScript code that compares with `undefined` sees the difference. Blood reads both as `.None`.
- Text with half of a surrogate pair can't be read, because a `str` in Blood is valid Unicode.
- Times and intervals are whole milliseconds. TypeScript can store a fraction, and Blood rounds it up, so something can be due up to a millisecond later.
- An error that Blood recorded has no `stack`. One from TypeScript keeps its text, with the stack, when Blood writes it again.
- `PARAMS_SCHEMA_CHANGED` is a divergence code that only Blood has. TypeScript doesn't check the stored params.
- A value that the `schema` of a TypeScript step rejected is recorded as a result. Blood reads it as the failure `WorkflowValueError`, so a workflow can catch it with a failure of that name. Otherwise the execution is parked.
- `durable.Entries` and `durable.Values` write a repeated key or value once, because TypeScript can't read a record with duplicates.
- A result that a record can't have, such as `NaN`, is recorded as `INVALID_STEP_VALUE`, and the workflow can catch it as `durable.InvalidValue`. The message says "is not a finite number" where TypeScript names the number. A `NaN` in an `Option` is recorded as `null`, and is read as `.None`.
- A recorded value that doesn't fit its type parks the execution with `STEP_SCHEMA_CHANGED`. TypeScript does this only for a step with a `schema`.
- Two failures of a workflow with the same recorded name can't be told apart by `<fn>.result`. It raises the first one that fits, in the order of their paths.
- The compiler doesn't see a service call outside a block, which each replay would repeat. `durable.check` reports it. In production nothing does.
- Blood doesn't write `lease_duration`, which TypeScript uses only when its own dispatcher restarts.
- `Executions.cancel` with children scans the table, because `bsqlite` doesn't use an index that has a `WHERE`.

### The test across languages

`probes/interop` has the same workflows in both languages and works with the real packages of the TypeScript runtime. Each delivery runs one step and hands the execution over. The test compares TypeScript alone with Blood alone, with both in turns, and with a switch after each delivery, in both directions. It compares the row of the execution, the step records byte for byte, and the calls that were made. The only differences that it ignores are `lease_duration` and the `stack` of an error.

- The workflows cover values of each kind, retries, polls, delays, a handled error, a patch, a cancellation at each point, a worker that dies with its lease, and eight ways in which new code doesn't fit.
- `state.ts` and `state.blood` do the same for stores, effects and children. They also compare the rows of `stores`, `store_applied_steps`, `store_waiters`, `effects`, `effect_conflicts`, `effect_waiters`, `start_requests` and `join_waiters`. New IDs of executions and stores are random, so the test replaces them by their order.
- A scene of `state.ts` says what happens before each delivery. A store can change from outside, an effect can be settled, an execution can be cancelled before or during a delivery, a target can be pruned, and a worker can die before or after its write.
- `prunes` in a scene runs a real pruning pass of the language whose turn it is. `prunesHalf` is a TypeScript pass that stops between the tombstones and the cleanup. `looksAt` compares what the clients of both languages answer about a pruned execution. `lastly` has what happens when no execution is due any more.
- A child in `state.ts` has an ID and a param that aren't those of its function in Blood. Give the workflows of new kinds of steps such names too.
- `branches.blood` there has the workflows with branches. They cover `all`, `race` and `dag`, limits, retries and polls in branches, failures, `settle`, nesting, losing branches, repeated keys, a patch in a branch, dead workers, a cancellation at each point with cleanup over several deliveries, and ten changes of the code at four points each.
- `state_branches.ts` and `state_branches.blood` have stores, effects and children in `all`, `race` and `dag`. The scenes cover waits that win, lose and are over together with a delay, a branch that wakes another one, a failure next to waits, two branches that wait for the same child or the same payment, waits in nested branches with cleanup in each of them, a cancellation before each delivery, and dead workers.
- **Most of these scenes run whole deliveries, and change the language between them.** With one step in each delivery, an execution with several waits in branches never ends. See [Where the areas meet](#where-the-areas-meet).
- Blood makes one call at a time in these scenes, because the order of calls that overlap decides how often a wait looks again.
- Then a worker of each language runs on the same file at the same time, with a chain, with branches, and with a store, a child and a race in branches. In these runs, calls overlap.
- Each delivery stops after one step, so two languages have to choose the same step first. In TypeScript, that depends on the number of promises around a step. A branch in a test workflow is therefore always a generator.
- It found that `WorkflowCancelledError` stores `reason` and `source` also when they are `undefined`.
- Add a workflow there for each kind of step that you port. The file `interop.ts` says how to run it.
- Not tested across languages: a TypeScript step with a `schema`, and a file that an old release of the TypeScript runtime made. `stored_tests.blood` opens a table without the later columns.

### The checker on keys

- The checker runs the workflow until a call in a block has no answer. The call then returns its first sample, and the storage of the checker refuses the next record. So the engine has no code for the checker. Blood runs the rest of that block, so a loop in a block that waits for another answer can run forever.
- The answers for a block are kept until its step is recorded. A step with several calls is therefore checked for each combination of their outcomes, and for a worker that dies between them.
- A failure with a `durable.Retry` isn't final, so an idempotent call can turn out differently when it is repeated.
- The sample of a failure keeps the default of a field with the type `durable.Retry`, so the checker follows the policy of the author. Other fields get an example value.
- The derives can't check a call outside a block, so `Step.open_key()` tells the checker layer whether a block is running.

### Blood

- A clone of a generic value counts as a borrow of it, so generic code that returns owned values has to move them.
- Blood cannot pass the same closure to a call twice, or keep a closure in a field or a local.
- A `catch` arm cannot bind a whole failure and also check its type. `failure_patterns` in `build.blood` works around this in generated code.
- A derive on a workflow only sees the name of a service in `needs`. It can't tell whether the service is an activity, so a service of the app that reads the clock is still accepted.
- A closure that is passed on by a recursive function gets slower with each level, because the compiler wraps it again each time. `run_range` in `branches.blood` keeps the recursion shallow for this reason.
- A closure type can only forward `fails E`, so a function can't catch a particular failure of a closure. The runtime calls workflows through the service `Router` for this reason.
- `durable.Sample` for a `Vec` tries an empty list, each sample alone, and all samples together. A loop is therefore only tested with several items if the type of the item has several samples.
- A generated function infers its `fails` from its body, but only if the value after `fail` is written there as a struct or a variant.
- Services that several threads use have to be `shareable`, and so does their state. All of the services in `durable` that a workflow can reach are, and so are the services of a workflow with branches.
- A closure that can fail can't run on another thread, and generic code can't catch its failure. So the closures of branches run one after another. Each thread that makes a call runs the whole workflow up to that call, and a failure is raised only in the main run.
- A derive can't write a closure in 0.0.19 (`not yet: plan expression Closure`). `durable.Workflow` writes a layer for the service `durable.Turns` instead. A derive also has to write each output that it declares, so a workflow without branches gets a `Turns` layer that isn't used.
- The `fails` row that a derive reads isn't in source order. `durable.Activity` sorts it by name, so that the checker reports the same path in each build.
- A generic helper that calls a closure inside the closure of `with_mutex` can make the check take many minutes or be refused. The layer `Step.Live` repeats `r.focus()` for this reason.
- Blood has no functions with any number of type arguments, so there are `all2`, `all3` and `all4`, and `all_of` for a list.

- A `type` alias without a rule, and a function that takes two `mut` borrows of the same builder in nested calls, are refused. Bind the inner call with `let`.
- `$name` in a text is replaced by the value, and `$$` is a dollar sign. A key such as the one of the result has to be written with four.
- A `Result` with a unit value that nobody uses compiles without a warning.
- Blood 0.0.22 refuses to build an `all2` in the `catch` of a function whose `try` has nested branches (`UseUninit`), although `blood check` accepts it. A function of its own for the cleanup works. See `undo_nested` in `probes/interop/state_branches.blood`.
- `bsqlite` reads the whole table for an `UPDATE` or `DELETE`, unless its condition is the rowid or the primary key of a `WITHOUT ROWID` table.

Other differences from TypeScript:

- A deploy can add a param of the type `Option`, which is then `.None` in the executions that are in progress. If the stored params don't fit in another way, an execution that has begun is parked with the code `PARAMS_SCHEMA_CHANGED`. One without steps fails with `InvalidParams`, because it was triggered with the wrong params. `durable.upgrade` reports both. It gives the params of the old workflow to the new one, and not the arguments in the closure.
- A new duration for a delay doesn't affect a wait that has begun. This is the same as in TypeScript.
- Durable runs a workflow with branches again after each result, and not only once per delivery. Code outside steps, such as a log line, runs more often than in TypeScript.

### Effects

```blood
let request = durable.EffectRequest {
    effect_id: "acme:charge:order-$order",
    operation: "charge-v1",
    input: Charge { amount: pence },
    retry_in_ms: 60_000,
    max_attempts: .Some(5),
}
let charge = durable.Step.try_effect("charge", request, Declined.raise,
    { id => Payments.find_charge(id) },
    { id => Payments.charge(id, order, pence) },
)?
```

- **The two calls answer with an enum.** The lookup returns `durable.Found`, and the operation returns `durable.Performed`. A closure can't say which failures it has, so a `Result` couldn't tell a refused payment from an unknown outcome.
- `Performed.Failed` is what `failsOn` decides in TypeScript. `Unknown` is any other error there, and the runtime tries again after `retry_in_ms`.
- `effect` is for an operation that has no permanent failure. `effect_unit` and `try_effect_unit` are for an operation without a result.
- `durable.EffectError` is the `WorkflowEffectError` of TypeScript, with the same codes.
- The effect is stored in transactions of its own, before and after the record of the step, as in TypeScript.
- A worker checks its lease before each of the two calls. This makes a late payment less likely, and doesn't rule it out. The idempotency key prevents the second payment.
- `durable.Effects.read(id)` is for operators, and returns the request, the outcome and the conflicts.

What the checker does with effects:

- It keeps what happened in the other system apart from what Durable knows. A payment whose answer was lost still counts in `Payments.charge_count(path)`.
- It believes two claims of the author. `idempotent` on the operation says that the provider recognises the effect ID. `strict` on the lookup says that it sees each accepted payment at once. Without `strict`, the lookup can answer `NotFound` after a payment was made.
- `idempotent` is needed even with a `strict` lookup. A worker can lose its lease between the lookup and the payment, and pay after another worker has paid. `CheckOptions.overtakes: false` leaves this out.
- It takes the other guarantees in the docs as given, which are that a result never changes and that a `Failed` is permanent.
- It has one execution, and doesn't try another one that uses the same effect ID.
- Without `max_attempts` it tries at most two unknown outcomes for an effect, because more of them lead to the same state.

### Runtime

- **Several processes can use the same SQLite file safely.** We killed workers at random moments while others wrote to the same file. Every write that a worker saw commit was in the file afterwards. `probes/sqlite/stress.sh` repeats this.
- **`sql.sqlite` fails when processes open a file at the same moment.** Its busy timeout starts only after the file is open. It also sets `synchronous` to `NORMAL`, so a power failure can undo the last commits. `packages/sqlite` replaces it with a layer that retries the opening and uses `FULL`.
- **The lease protocol keeps its rules in the model**, and so in TypeScript too, as far as `execution.blood` makes the same transitions. The model has two workers, and up to two crashes or releases and two takeovers of an expired lease. The tests allow only one crash or release, to stay fast. Larger models didn't finish in five minutes.
- **The storage is shared through `durable_db.Connection`.** `sql.Db` isn't `shareable`, so a layer that needs it can't be used by a workflow with branches. The layers of `durable` need a `Connection`, and each operation provides `durable_db.Over`, which makes a `sql.Db` of it. A transaction has the connection to itself.
- `durable_db` is a package of its own, because `durable` needs the service and `durable_sqlite` is one way to implement it.
- `Connection` is the interface to the storage. The runtime in memory is the same code on a SQLite database in memory, and not a separate runtime.

How another area changes an execution together with its own tables:

- Functions in `schema.blood` that take a `sql.Tx` run in the caller's transaction. Open it with `sql.tx_write`, and call them next to your own statements. Call `write_step` or `load_held` first, because they check the lease.
- Register the wait in the same transaction that looks at what it waits for. The lease model shows that a wake is lost otherwise.
- `prepare_tables_from` creates the tables of an area.

These differences from TypeScript come from the runtime:

- The dispatcher can't abandon a delivery that doesn't stop, because Blood always waits for the tasks of a scope. An activity that never returns keeps its slot. After its lease is lost its writes are refused.
- A delivery that lost its lease stops at its next step record, and not at once. The call that it is making isn't interrupted.
- There are no worker processes. A trap in a workflow ends the whole process, and the executions are delivered again when their leases expire.
- The dispatcher always polls every 10 ms, and has no wakes within a process.
- Pages of a list have no filter for a parent.

### The worker and its API

A program with a worker looks like this. `docs/core/quickstart.md` has the whole program:

```blood
fn serve(worker: durable.Dispatcher) needs { durable_db.Connection, durable_host.Serving } fails { durable.Infrastructure } {
    provide { durable.Worker, Email.Printed, onboarding.Route } {
        worker.run()?
    }
}

provide { durable_host.Serving, durable_sqlite.File(FILE, .{}) } {
    durable.work(.{ concurrency: 2 }) { worker => try serve(worker) }?
}
```

**The layers of a thread have to be in a named function.** Blood refuses to provide `durable_sqlite.File` in the closure that runs on another thread (`cannot provide layer inside a parallel task closure`). A bundle can stand in `needs`, which keeps this function short. `durable_host.Live` is such a bundle.

- `durable_host` is a package of its own, so that packages with only workflows don't have to grant `durable` access to processes, files and threads.
- `durable_sqlite` depends on `durable`, so that opening a file fails with `durable.Infrastructure`. An app needs no `catch` for `sql.Error`.
- `durable.work` returns the error of the thread that failed first in the order of the threads, and stops the others.

**A worker that has to stop hands its executions over.** `durable.Shutdown` says when.

- `Step.HandsOver` suspends the execution before its next step without a record, after the delivery has run at least one, and makes it due at once. The step in progress is recorded first. An execution that is handed over doesn't wait for a lease or for the delay of a released delivery.
- A workflow with a long part without calls, such as many updates of a store, isn't interrupted. It ends its delivery, or `stop_ms` passes.
- A thread can't be stopped from outside. After `stop_ms` the worker therefore releases the leases that are left and calls `exit(1)`. The call in progress may be made twice, as after a crash.
- On Linux the signals have to be watched before other threads start. A program therefore provides `durable_host.Signals` in `main`, outside `durable.work`.
- The layer `Signals` keeps the signals from ending the program, and only `durable.work` and `durable_http.serve` react to them. So it isn't in `durable_host.Live`, but in the bundle `durable_host.Serving`. A worker with only `Live` doesn't compile, because nothing provides `durable.Shutdown`. The opposite mistake, a tool that provides `Serving` and never serves, isn't found.
- The signals were tested on macOS only, with `examples/worker/stop.sh` and `examples/server/check.sh`.

**The router is a chain of layers for the same service.** Each `<fn>.Route` answers for its own workflow and calls the `Router` below it. A duplicate ID is found through the same chain. A router that the app writes with a `match` still works.

- The ID is the name of the function with hyphens, or the attribute `id`. `Router.Renamed(old, new)` delivers executions with another ID too. It doesn't help parents, joins, idempotent triggers and filters, which compare the stored ID.
- `trigger_and_wait` of a workflow has no failure for each reason, only `durable.NotCompleted` with a message. Otherwise each caller would list five failures. `durable.trigger_and_wait` still has them.

### Retention

The files are `retention.blood` (the policy and the services) and `pruned.blood` (SQLite). The cases of the conformance suite are in `retention_cases.blood`.

```blood
let dispatcher = durable.Dispatcher.new(.{
    retain: .Some(.{
        default: .{ completed: .Some(7 * DAY), failed: .Some(30 * DAY), cancelled: .Some(7 * DAY) },
        workflows: [.{ workflow_id: "charge-order", policy: .{ completed: .Some(365 * DAY) } }],
    }),
})
```

- **The policy is an option of the dispatcher**, because the storage is a layer and has no constructor. `durable.Pruning.prune(retain, limit)` takes it too, for a job that prunes at a time of its own.
- **A pruned execution is a typed failure.** `poll`, `cancel`, `wait` and `trigger_and_wait` raise `durable.ExecutionPruned`, which has the tombstone. TypeScript returns the tombstone from the first three. In Blood the compiler asks each caller to handle it, and an `Execution` always has params. The HTTP routes answer as in TypeScript.
- **`Executions.list_pruned` lists the tombstones.** `list` never returns them, so its pages have only one type.
- **An execution is pruned in one write**, with its steps, waits, start requests and receipts of store updates. TypeScript writes the tombstone first and deletes the rest later. The rows are the same after both. An execution that can't be pruned is in `failed`, doesn't change, and is tried again.
- **Blood finishes the tombstones that TypeScript left.** `prune_cleanup_pending` marks them, and `prune_execution_stores` has the policy of the process that made the tombstone. `PruneResult.cleaned` counts them. An empty `Retention {}` only cleans, like a TypeScript runtime without `retain`.
- **An execution is needed while another one that hasn't ended waits for its outcome** in `join_waiters`. The rule is the same as in TypeScript, because either language can prune the target.
- **A child can be pruned before its parent has recorded the start.** `start_requests` keeps the request of the parent, so a repeated start finds the same child. The requests go when the parent is pruned.
- **`Heap.read_steps` fails for a pruned execution.** With an empty answer, a worker that was away for a long time would take the execution for a new one, and repeat its calls. TypeScript answers with an empty history.
- Deleting a store with `prune_own_stores` removes its waiters and wakes their executions, which then find a new store.
- **A pass reads all ended executions and all tombstones.** The indexes of TypeScript for them have a `WHERE`, and `bsqlite` doesn't use such an index. The pass can therefore get slow in a large file, and this hasn't been measured. A new index would change the tables that both runtimes share.
- `bsqlite` refuses a correlated subquery that is nested, is part of an `OR`, or has a `||`, with `Error.Usage` or `Error.NotFound`. `sql` refuses `PRAGMA` and `EXPLAIN` in a query. An `UPDATE` or `DELETE` scans the whole table unless its condition is a rowid or the full key of a table `WITHOUT ROWID`, so pruning reads the keys first.
- A tombstone has the same row as its execution. SQLite uses the freed pages again, but the file doesn't get smaller without `VACUUM`.
- The dispatcher prunes in a task of its own, every `prune_ms`. `Dispatcher.dispatch_due` doesn't prune, so a program without a running dispatcher calls `durable.Pruning.prune`.
- `dispatch_due` renews the leases of its deliveries, so it needs `std.tasks.Tasks`. It can't renew them with fewer than two threads, or in WebAssembly.
- **A row that can't be read doesn't stop the others.** Claims, lists and pruning leave it out and answer with its ID in `unreadable`, and a dispatcher logs it once. A `due_at` with a fraction from TypeScript used to stop every claim of a worker.

### Speed

`probes/speed` measures the runtime on a file, with calls that do nothing. `probes/speed/compare.ts` measures the TypeScript version in the same way, in one Bun process. The table has medians from 2026-12-25 on a shared Mac, with the two versions in turns. There were three rounds on the disk, and three on a RAM disk, where a flush costs almost nothing. The file already had 5,000 finished executions, except for the workflow of 2,000 steps and the graphs.

| Scenario | Blood | TypeScript | Blood, RAM disk | TypeScript, RAM disk |
| :--- | :--- | :--- | :--- | :--- |
| Steps per second, one after another | 3,949 | 10,977 | 15,574 | 15,308 |
| Steps per second in a workflow of 2,000 | 3,595 | 11,890 | 15,093 | 18,618 |
| Replay of 2,000 steps | 3 ms | 18 ms | 3 ms | 19 ms |
| Executions of one step per second, 10 at a time | 807 | 2,153 | 2,696 | 2,906 |
| The same with 4 connections | 376 | | 1,350 | |
| Store updates per second | 3,000 | 4,008 | 8,512 | 5,032 |
| Effects per second | 1,268 | 3,941 | 4,762 | 5,388 |
| Nodes per second in a graph of 800 | 1,295 | 11,461 | 1,251 | 17,241 |
| Nodes per second in a graph of 3,200 | 306 | 11,649 | 307 | 19,074 |

- **The two versions don't flush a commit in the same way on macOS, and this is most of the difference on the disk.** Both have `synchronous = FULL`. SQLite calls `fsync`, which took 0.05 ms. `bsqlite` uses `F_BARRIERFSYNC`, which took 0.21 ms and protects better against a power failure. About half of the working time in a sample of steps on a RAM disk was still in this flush. We haven't measured on Linux.
- **The connection has to stay on the heap.** `durable_sqlite` passes it between tasks at each statement. A `bsqlite.Database` is a large value, and copying it took about 40% of the working time for steps on a RAM disk. `Conn` now keeps it in a list, which made most scenarios there 1.3 to 2 times faster.
- **`Step.graph` slows down with the number of nodes, and TypeScript doesn't.** It runs the function that declares the nodes again for each node that begins to wait. Use `graph_of` for hundreds of nodes.
- **The commits limit the speed of steps.** An execution with one step has a commit for its claim, one for the step and one for its end, and a file has one writer at a time. Several steps or claims in one commit would help most.
- **Tasks of one process should share one `durable_sqlite.File`.** They get its connection in the order in which they ask for it. Provide it once, outside `durable.work`. In ten comparisons with 4 workers, a shared connection ran about 970 executions per second and separate ones about 590. With a connection each, they wait for each other in `bsqlite`, which sleeps between 0.5 and 10 ms before it tries again.
- **`bsqlite` checked the whole file after each commit of another connection.** With several connections, each write therefore took longer as the file grew. `durable_sqlite` now lets `open_rw` check the file once, and then uses `open_rw_trusted`, which doesn't check it again. Damage that happens to the file while a program runs is found later than before, or not at all. `synchronous` and the journal are the same. `probes/sqlite/stress.sh` and `examples/worker/kill.sh` found no lost write. `stress.sh` ran again after the merge, with 8 rounds and 12 killed workers.
- **An `UPDATE` or `DELETE` finds its rows with a `SELECT` first**, because `bsqlite` uses an index only for a `SELECT`. In a table of 20,000 rows, deleting by an indexed column took 53 ms, and by rowid less than 0.1 ms.
- `bsqlite` doesn't use an index that has a `WHERE`. It also sorts every match for `ORDER BY a, b LIMIT n`, even if an index on `a` gives the same order.
- **A write that waits for another process blocks the reads of its program too**, because it keeps the shared connection for up to `busy_ms`. In a test, a read waited 1.3 s behind it. We keep the shared connection, because it is faster, and the transactions of Durable are short.
- `durable_sqlite` keeps 64 prepared statements for a connection. `bsqlite` prepares them again when the tables change.
- **A call in a graph replays only the nodes that it depends on**, and the main run enters only the branches with news. `probes/branches` measures this on steps in memory with calls that do nothing, in a release build. For 3,200 branches, `all_of` takes 0.2 s and `graph_of` 1.0 s. `graph` takes 0.7 s for 800 nodes, and four times as long for twice as many.

### Cancellation

A workflow sees a cancellation as the failure `durable.WorkflowCancelled`, which has the reason and the source. It can catch it, clean up, and raise it again:

```blood
hold_until_paid(booking) catch {
    durable.WorkflowCancelled { reason, source } => {
        durable.Step.run_unit("release") { Venue.release(booking) }?
        fail durable.WorkflowCancelled { reason, source }
    },
    _ => ?,
}
```

- We also considered a function that takes the work and the cleanup as closures. A closure can't be kept, and a workflow couldn't use the same cleanup for a business failure.
- **A cancellation goes past the handlers of other failures.** `_ => ?` passes it on without a word, and the compiler can't help. The checker cancels at every point by default, so a rule finds this if it also looks at `End.Cancelled`. `end.is_over()` is true for every way to end.
- **It can also arrive in the cleanup after another failure.** If the release after a payment that failed is the next step, that step is cancelled and the seats are kept. The same is true in TypeScript. The cancellation has to be caught around everything, as in `examples/seats`.
- **The cancelled step may have made its call.** If the worker died before the record, the workflow gets `WorkflowCancelled` and no result. The cleanup then has to work without the result. The checker tries this too.
- The step that receives the cancellation gets a record of the type `step-cancelled`, in the same transaction that sets `delivered_at`. Replay raises it there again, so the cleanup steps are ordinary steps.
- `Step.cancellation()` returns the reason and the source, and is `.None` until the workflow has received the cancellation.
- A patch isn't cancelled, and neither is a delay whose time has passed. The cancellation goes to the next step.
- The checker doesn't try a forced cancellation, because no workflow code runs after it.
- `cancel` answers with the execution, or `.None` if there is no such execution. TypeScript also says `requested`, which is the same as a status that isn't terminal.
- A diverged execution keeps the request, and receives it after the divergence is cleared. A forced cancellation ends it at once. This is the same as in TypeScript.

How a cancellation reaches children:

- `Executions.cancel` cancels all children that aren't detached, and their children, in the same transaction. Their `source` is the execution where it began.
- A child that is started while its parent has a cancellation that the parent hasn't received is cancelled at once. This happens if the request arrives between the claim and the start.
- A child that the cleanup starts, after the parent received the cancellation, runs as usual.
- **A worker whose execution was cancelled by force starts no child.** A start checks the lease. TypeScript doesn't, so there a delivery in progress can still start a child after the end of its parent, and a detached one then runs. We keep the check. The result is the same as if the worker had died before the start, so TypeScript can go on from it. `state.ts` doesn't compare this case, and `stored_children_tests.blood` tests it.

A cancellation in branches follows the TypeScript docs:

- Each branch that isn't finished receives the cancellation at its own next step. When all of them have ended, the combinator raises `WorkflowCancelled`, whatever the branches returned or raised. A combinator that was decided before replays as usual, and the step after it receives the cancellation.
- **All branches receive the cancellation in one transaction.** The delivery runs each branch until it is at a step without a result, and then records the cancellation at all of these steps, with the decision `cancelled` for each undecided combinator around them.
- A replay runs the branches of a cancelled combinator again and then raises the cancellation, so that the code after it can use the variables that they set.
- A graph starts no node after a dependency that received the cancellation, also if the dependency caught it and returned.
- `Step.cancellation()` is about the branch that asks. It is `.None` in a branch that hasn't received the cancellation yet.
- A cancellation ends the wait for the outcome of an effect, and not the operation. The cleanup has to work without knowing the outcome, as `Insurer.revoke` does in `examples/fulfilment`.

### Where the areas meet

- An effect isn't a wait that wins against an elapsed delay. A race between an effect and a delay ends when the delay does, and the operation can still happen.
- **An attempt of an effect isn't made early in a branch.** Another branch can make the execution due before `retry_in_ms` is over. The effect then keeps its time and records nothing. Outside branches, an execution that is due early lost its worker, and the effect tries again at once. TypeScript does both.
- **An update of a store can wake a wait in a sibling branch.** The execution is then due again at once. In the same delivery, the sibling can also look at the store after the update, and then it needs no other delivery. Both orders are right, so the number of `store-wait` records differs between runs, in both languages.
- **A decision removes the waiters of the branches that lost.** A payment, a message or a child that ends later doesn't wake the execution. A child that a losing branch started goes on, and a message that a losing `take` has taken is gone.
- A deadline and a wait in two branches look at the store one after the other. Something that happens between the two looks is missed, as in TypeScript. A wait that is over when the delivery starts wins.
- **Calls can return at any moment while the workflow is replayed.** Three mistakes in the first version came from this. In stress runs, healthy executions were parked in up to 23% of the runs of a graph. The checker can't find such mistakes, because it makes one run at a time. Now only the main run decides, and it looks at a call only between two of its runs. `branches_tests.blood`, `examples/cloud` and `examples/checkout` have stress tests with calls of random length, failed writes, limits and shutdowns. `probes/branches` runs thousands of executions like that with `stress`.
- **A run for one call can stop early for a good reason.** Another branch lost the lease or couldn't write, or a decision came first. It counts as a divergence only if the delivery goes on and the run didn't find its call.
- A wait that ends after the year 292 million is stored with the last time that fits into a signed integer. An overflow would otherwise end the worker, or fail every write of the wait.
- **An execution with two waits in branches can be handed over forever.** This happens if the time to hand over has passed whenever a delivery begins, for example with a deadline that is too short. A delivery runs at least one step before it stops, and a look at a store or a child counts as that step. The first wait looks again in each delivery, and the second one is never reached. TypeScript does the same with `deadline`, and we keep it. A worker that stops once isn't affected.
- `path.records` has the records from before the last delivery, and `path.world` has the state after it.
- A cancellation counts as one more way to go on, so the checker visits more points than before. `examples/expense` has 6 points without cancellations. With them it has 12, because the execution can be cancelled at the start and after each of the 5 records.

### Children

```blood
@derive(durable.Workflow, durable.Child)
pub fn ship_order(@durable.Workflow(id: "shipOrder", name: "orderId") order: str) -> str needs { .. } fails { Lost, .. } { .. }

let tracking = ship_order.call("ship", ship_order.child(order))?
let id = audit.start("audit", audit.child(order).as_detached())?
let late = ship_order.join_by("shipped", .After(DAY), shipment)?   // .None after a day
```

- **A child has typed functions.** The parent gets the result and the failures of the child with their own types. Every other problem is a `durable.ChildError`, which is the `WorkflowStartError` and the `WorkflowJoinError` of TypeScript with the same codes.
- **`<fn>.child(..)` comes from `durable.Workflow`, and the others from `durable.Child`.** An attribute such as `id` or `name` can only be read by the derive that it belongs to. `durable.Child` once made the request itself, and started a child with the wrong ID and the wrong names of params if the workflow had these attributes.
- The compiler accepts the request of another workflow in `ship_order.call(..)`. The result then parks the parent if it doesn't fit the type.
- `durable.Child` is separate from `durable.Workflow`, because the results and failures of a child need `durable.Sample` for the checker of its parent.
- `Step.start_child`, `Step.call_child<T>` and `Step.join<T>` are for a workflow that isn't written in Blood. They take a `ChildRequest` with the ID and the params, and raise each failure of the child as a `ChildError` with a `cause`.
- The compiler doesn't check that the worker has `ship_order.Route`. The child fails if it doesn't, as in TypeScript.
- A `call` has one step record, as in TypeScript. If the worker dies after the start, the next delivery finds the child in `start_requests`.
- A join doesn't check the workflow of its target. TypeScript doesn't either. A result that doesn't fit parks the execution with `STEP_SCHEMA_CHANGED`.
- A child that declares `durable.ChildError` itself isn't typed in this part. Its parent gets a `ChildError` with the code `Failed`, and the error of the child as the `cause`.
- The checker prunes a target only before the step has stored its wait, because a wait keeps the target.
- `<fn>.completed_count(path)` counts the results of children that the same path started. A join of an ID from elsewhere isn't counted, because the checker doesn't know its workflow.
- `std.sys.Random.Fixed` gives the same bytes to each call, so two executions without an ID get the same one. A test that starts children needs `durable.Random.Sequence`.
- New IDs of executions and stores are UUIDs of version 4. TypeScript makes version 7. Neither of them reads an ID.

### Stores

```blood
let conversation = durable.Step.store<Conversation>(id)
conversation.update("append") { mut c => c.inbox.push(message.clone()) }?
let has_message = conversation.when_by("wait", .After(30 * MINUTE)) { c => !c.inbox.is_empty() }?
let message = conversation.take("take") { mut c => c.next_message() }?
```

The files are `store.blood` (the type), `store_steps.blood` (in a workflow), `stores.blood` (outside one), `stored_stores.blood` (SQLite) and `checked_stores.blood` (the checker).

To share a store with TypeScript, the name in `@durable.Store(name: "..")` has to be the one in `defineStore`, and the fields need the same names, for example with `@std.Json(rename: "paidAt")`.

- **An operation reads, runs the closure, and writes if the store hasn't changed.** The write changes the store, wakes the waiters, and stores the receipt and the step record in one transaction. TypeScript stores the record in a transaction of its own. If a TypeScript worker died between the two, Blood finds the receipt and doesn't repeat the change.
- `store_model_tests.blood` shows that each of the checks in a write is needed, including the one for the instance.
- **A timeout is recorded only if the store hasn't changed since the look.** TypeScript doesn't check this, so there an update between the selector and the record of the timeout isn't seen.
- **A waiter waits for each change of its store.** Blood has no proxies that see which fields a selector reads. So it writes the path of the whole state as its read path. An unrelated change can wake a workflow that TypeScript wouldn't wake, and it then records one more attempt that isn't done.
- When Blood changes a store, it compares the values at the read paths of each waiter from TypeScript, and wakes only those that TypeScript would wake.
- **The checker needs to know what can change a store.** An app says so with a layer for `durable.Outside`, which calls the functions that it has outside the workflow. The checker tries each event before each operation on a store, during a wait, with its deadline and never. It runs an event as a whole, so it doesn't find a mistake in an event that reads and then writes. `durable.Outside.Quiet` is for a workflow whose stores nobody else changes.
- **The checker finds a mistake in the last example of `docs/core/waiting-on-state.md`.** A message that arrives between the timeout and the update that closes the conversation stays unread. `examples/conversation` has this mistake as a test, and a version without it. We should correct the TypeScript page.

These differences from TypeScript come from the language:

- A deadline is `.After(ms)`, counted from the first delivery that waits, or `.At(time)`. The record has the time, as in TypeScript.
- `when` has two forms, because a condition and a value have different types. `take` has one closure, because it can change the state and return the item.
- `update` returns nothing, and `update_and_get` returns the state and the versions, as `update` does in TypeScript.
- An operation whose closure can fail has a form with `try_`, for the same reason as `try_run`. The failure is recorded and isn't retried, as in TypeScript.
- A conflict in `update_from` or `delete_from` is the failure `durable.StoreChanged`. TypeScript returns it. The record is the same.
- The type is the schema, so `StoreValidationError` has no equivalent. A state that doesn't fit its type parks the workflow with the code `STORE_SCHEMA_CHANGED`, which only Blood has. Outside a workflow it is an `Infrastructure` failure.
- A struct field that is new needs a default, and the states that are stored already then get it.
- Without a name, the derive uses the path of the type. Renaming the type then starts new stores.
- A workflow lists `durable.StoreSteps` in `needs`, and other code lists `durable.Stores`. The derive for workflows refuses `durable.Stores`, because its calls aren't recorded.
- A change that leaves the state equal doesn't wake a waiter, but counts as a version.
- A deadline later than the largest safe integer of JavaScript is stored as that integer.

### HTTP

The package is `packages/http`. [`probes/http/interop.ts`](probes/http/interop.ts) runs the real TypeScript SDK against a Blood server, and the Blood client against the real TypeScript routes. It also sends about 140 raw requests to both servers, valid and invalid ones, and compares the status, the content type and the body.

**Params, results and errors are sent as they are stored.** The records of the runtime already have the encoding of the TypeScript routes. The server checks a value from a request as TypeScript does, and stores its record. So a date, a map, a set, a bigint, an `undefined` or an error stays what it is when it goes from TypeScript to Blood and back. The typed values of `values.blood` read them in a workflow.

- The probe found that an integer beyond 2^53 − 1 without a tag was stored as a bigint. It is now a JavaScript number of any size, which loses digits as in TypeScript.
- It also found that Blood stored a thrown value that isn't an error in a way that TypeScript can't read. The outcome is now an `Error` with the value as its message, as in TypeScript.
- Blood records at most 120 levels of nested JSON and reads at most 128, so it can't read a deeper value from TypeScript. It replaces a lone surrogate in text with U+FFFD.
- The context is sent as an object and stored as pairs. The Blood server sorts the pairs by name. TypeScript keeps the order of the request, and its own client sends them sorted.
- The code of a malformed `/trigger` is the same in both languages, but the message can differ.

The server differs from `createRoutes` in these ways:

- `/events` answers `503` with the code `EXECUTION_ACTIVE` while the execution is active. TypeScript keeps the request open. The status of `/events` depends on the outcome, but Blood's HTTP server sends the status before it waits. The route is deprecated, and `/wait` doesn't have this problem.
- If storage fails while a `/wait` is open, the response is `timed-out` with the last known view, and the error is logged. The status `200` was sent before the wait. The client repeats the request, and gets the `500` if storage still fails.
- An open wait only sees an outcome when it next reads the execution, after `poll_interval` at most. The equivalent of passing `invoker` needs a signal from the runtime.
- Middleware is a layer that wraps `Trigger` or `Observation`. A program that doesn't choose an `Observation` layer doesn't compile, so the startup warning isn't needed. A policy calls `durable.Executions.poll` instead of `load()`.
- **The routes and the client use the types of `durable`.** `Execution.details` has the params, the context and the delivery counts. It is an `Option`, because the routes don't send them. An execution from the client would otherwise have invented values there.
- The layer `durable_http.Remote` implements `durable.Executions` over the client. `Executions.poll_ended` exists for it, so that `durable.wait` sends one long request and not one every 10 ms.
- `durable_http.serve` answers the open waits with `timed-out` before it stops. After a `TickAction.Stop` or `ServerHandle.shutdown`, Blood's server doesn't ask for more of an open response, and cuts it after `drain_ms`. So `serve` doesn't give the handle to the program, and stops through `durable.Shutdown` or the cancellation of its task.
- Blood's server closes the connection if it gets more than 256 KiB for an open response that the caller isn't ready to read. The routes therefore send the answer of a wait in parts of 64 KiB.
- A failed request is a `RequestError`, with a `status` if the server answered with an error. It is a struct and not an enum, because a `catch` arm can't take all variants of an enum at once.
- `Client` keeps functions of its own next to that layer, because `durable.Executions` has no failures for a denial or a lost connection. In the layer they are `Infrastructure`.
- `/list` with the status `pruned` has a request of its own for policies, `ListPruned`, because the runtime lists tombstones with another operation.
- A trigger without params stores `undefined`, and any other value is accepted, as in TypeScript.
- Policies and storage calls run on the server's only thread, so a slow call delays all requests.
- The server closes the connection after each wait that it held open. It refuses a body larger than 1 MiB with `413`, unless `ServerConfig` says otherwise.
- The client takes a workflow ID as text, and params as JSON. A typed client can be built on the workflow router.

### Conformance

The package is `packages/conformance`. `conformance_tests.blood` runs it on the runtime, on a file with two connections and in memory. The page `docs/authoring/conformance.md` shows how to run it on another storage.

- **The test has the loop over the cases.** A layer lives as long as its `provide`, and a closure can't be passed on twice, so the suite can't create a storage itself. `Suite.next` asks for a storage, and the test opens it. To test a restart, `next` asks for the same storage again.
- **`Contest` and `StateContest` test connections that work at the same moment.** TypeScript only interleaves calls in one thread. The cases of a `Suite` try both orders of the two calls. The contests run with tasks that share a connection, and with a connection for each task.
- `Wakes` is a service of the suite, because the runtime has no public call that wakes an execution. The cases for stores, effects and children use the real calls.
- `Faults` makes a part of a write fail, so that a case can check that the rest is undone. For SQLite it is a trigger in the database. It replaces `failStartCommits`, `failEffectWatches` and `failExecutionWrites`.
- `broken_tests.blood` runs the suites on storages with planted mistakes, and checks which cases find them.

To add the cases of another area:

1. Write `<area>_cases.blood`, like `replay_cases.blood`. It has an enum with the titles, a function that makes the suite, and `Suite.run_<area>`, which lists the services that only this area needs.
2. Add the area to `Area`, and the calls that several cases use to `calls.blood`.
3. Add the calls that a second connection makes to `Peer`.

The suites found these mistakes in the runtime, which are fixed:

- **A task could wait for a shared connection until it failed.** The connection was in a channel, which doesn't serve its receivers in order. Tasks that used the connection again and again took it before a task that was waiting, and after `busy_ms` its write failed with `Busy`. `durable_sqlite` now has a line, and passes the connection to the task that has waited longest.
- **A value that JSON can't store was recorded as `null`.** A step that returned `NaN` parked its execution with `STEP_SCHEMA_CHANGED`, a store with such a state couldn't be read any more, and the result of an effect was lost. Steps now record `INVALID_STEP_VALUE`, an effect stays pending, and a store doesn't change.
- **An effect with such a result was settled as `null` for ever.** The effect now stays pending, as in TypeScript. The delivery ends without an outcome, and the next one looks the operation up. An input that can't be stored is refused.
- A claim with an empty list of IDs or workflows claimed every execution. It now claims none, as in TypeScript. `ClaimFilter` has `Option` fields for this, and a dispatcher refuses an empty list.
- An `update` outside a workflow left a store behind if its closure failed and there was no store before.

These cases of TypeScript don't apply:

- Requests with a value of the wrong type, such as a limit that is text, and values that are class instances or have cycles. They don't compile.
- Registered error classes. The type of a failure takes their place.
- `onDeliveryLimit`. A claim returns the executions that reached the limit in `Claimed.exhausted`.
- A lease that doesn't have the event. In Blood a delivery has the params and the context, so the worker doesn't read them again.
- The read paths of a waiter. A step in Blood waits for each change of the state. `stored_stores_tests.blood` tests the paths of waiters that TypeScript left.
- A store receipt without a step record. Blood writes both in one transaction. The cases check that a receipt from an earlier write is still used.
- A store update or a start by a worker that lost its lease. TypeScript lets them through, and Blood refuses them. The cases check that.
- A retention pass that stops between a tombstone and its cleanup. Both are one write in Blood. `probes/interop/state.ts` tests a tombstone that TypeScript left.
- Asynchronous updaters, tracking proxies, copies of a state or a record that a caller changes, and how often `initial` runs. Blood has values and synchronous closures.
- `getEffect` and `settle` with invalid text. `Step.effect` checks a request before it calls the storage.
