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

### Cloudflare: what is known so far

Workflows don't compile to WebAssembly yet, so Cloudflare support is blocked.

- `sync_contact` was built for `wasm32-unknown-unknown`, with the CRM call as a JavaScript import. The build was refused because `pthread_self` can be reached and doesn't exist on that target.
- The likely source is `std.sync.Mutex`, which stores the ID of the thread that locks it. `Step.Live` keeps the state of a delivery in a mutex. The next thing to try is to keep that state without a mutex, or to ask for the mutex to support WebAssembly.
- If that is solved, there is a second problem. A call from WebAssembly to JavaScript is synchronous, and `fetch` is not. The delivery could end at each call, let JavaScript make it, record the result and deliver again. This is untested.
- The storage and the dispatcher would also need layers over the Durable Object's API. This is untested too.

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
3. If the result has to be stored together with a change of your own tables, call `Step.attempt(..)?`, store its lease and record in your transaction with `write_step`, and then call `Step.stored(..)?`. `store_steps.blood` does this. Otherwise call `Step.settle(step, result)?` to record the result. To wait, call `Step.hold(step, state, wake)?`, which records an attempt and ends the delivery. If a recorded wait isn't over, call `Step.suspend(step.wake_at)?`, which records nothing.
4. If the runtime fails, call `Step.abort(message)?`. The delivery then has no outcome.

Put what the step needs from outside in a service. The runtime has a layer for it, and the checker has another one:

- The checker's layer calls `durable.ask(Question { .. })?` with every way in which the service can answer. The checker continues once for each of them.
- `takes_effect: true` also makes the checker try a worker that dies after the call and before the record.
- `Checker.Trial` has a clock. When a delivery waits, the checker moves the clock to the end of the wait.
- A layer that has a state of its own keeps it as text in the service `World`. The checker goes back to the right state on each path, and gives it to the rules in `path.world`.
- Add the layer to the bundle `durable.Checker` if every test needs it.

A branch uses `Step.enter(step, branch)` and `Step.leave()`. Its steps have positions below the step of the combinator, such as `3.0.1`. A branch that waits raises `Stopped`, and the combinator catches it, calls `leave` and continues with the next branch. This works for branches that run one after another in a delivery. Branches in parallel threads need another way to say which branch a step is in.

## Findings

- A clone of a generic value counts as a borrow of it, so generic code that returns owned values has to move them.
- Blood cannot pass the same closure to a call twice, or keep a closure in a field or a local.
- A `catch` arm cannot bind a whole failure and also check its type. `failure_patterns` in `build.blood` works around this in generated code.
- An attribute can't be written on a function, or twice on the same operation, and its numbers can't contain `_`. This is why the version of a workflow is a call, and why an operation has only one retry policy.
- A derive on a workflow only sees the name of a service in `needs`. It can't tell whether the service is an activity, so a service of the app that reads the clock is still accepted.
- A closure type can only forward `fails E`, so a function can't catch a particular failure of a closure. The runtime calls workflows through the service `Router` for this reason.
- A generated function infers its `fails` from its body, but only if the value after `fail` is written there as a struct or a variant.
- Services that several threads use have to be `shareable`, and so does their state. `Step`, `Heap` and `Clock` aren't yet.

These differences from TypeScript come from positions and typed calls:

- A changed argument of a finished call diverges. In TypeScript only the key counts.
- Finished steps that change places diverge. In TypeScript each step finds its record by its key.
- A new duration for a delay doesn't affect a wait that has begun. This is the same as in TypeScript.
- A retry that isn't due waits, even if the execution is delivered early after a crash. TypeScript makes the call at once outside a combinator.
- The runtime doesn't get a step record for the result of a workflow. TypeScript has one, so that a crash before the acknowledgement can't change the result. The runtime should store the outcome in one write.

### Runtime

- **Several processes can use the same SQLite file safely.** We killed workers at random moments while others wrote to the same file. Every write that a worker saw commit was in the file afterwards. `probes/sqlite/stress.sh` repeats this.
- **`sql.sqlite` fails when processes open a file at the same moment.** Its busy timeout starts only after the file is open. It also sets `synchronous` to `NORMAL`, so a power failure can undo the last commits. `packages/sqlite` replaces it with a layer that retries the opening and uses `FULL`.
- **The lease protocol keeps its rules in the model**, and so in TypeScript too, as far as `execution.blood` makes the same transitions. The model has two workers, and up to two crashes or releases and two takeovers of an expired lease. The tests allow only one crash or release, to stay fast. Larger models didn't finish in five minutes.
- A service that isn't `shareable` can't be used in a task that didn't provide it, and `sql.Db` isn't. So each task of the dispatcher provides its own layers and has its own connection. The app starts the tasks itself, because a function can't pass a closure on to other threads inside a closure of its own.
- `sql.Db` is the interface to the storage. The runtime in memory is the same code on a SQLite database in memory, and not a separate runtime.

How another area changes an execution together with its own tables:

- Functions in `schema.blood` that take a `sql.Tx` run in the caller's transaction. Open it with `sql.tx_write`, and call them next to your own statements. Call `write_step` or `load_held` first, because they check the lease.
- `add_waiter(tx, topic, execution_id, position)` registers a wait, and `wake_waiters(tx, topic, now)` wakes everything that waits for the topic. Choose a topic such as `store:<id>`. The topic `ended_topic(id)` is woken when an execution ends. TypeScript has a table for each kind of waiter instead.
- Register the wait in the same transaction that looks at what it waits for. The lease model shows that a wake is lost otherwise.
- `create_tables_from` creates the tables of an area.

These differences from TypeScript come from the runtime:

- The dispatcher can't abandon a delivery that doesn't stop, because Blood always waits for the tasks of a scope. An activity that never returns keeps its slot. After its lease is lost its writes are refused.
- A delivery that lost its lease stops at its next step record, and not at once. The call that it is making isn't interrupted.
- There are no worker processes. A trap in a workflow ends the whole process, and the executions are delivered again when their leases expire.
- The dispatcher always polls every 10 ms, and has no wakes within a process.
- The cursor of a list stays valid after `VACUUM`, because the order of admission has a column of its own.
- Pages of a list have no filter for a parent, and an execution has no cancellation request. Areas F and H add these.

### Stores

The files are `store.blood` (the type), `store_steps.blood` (in a workflow), `stores.blood` (outside one), `stored_stores.blood` (SQLite) and `checked_stores.blood` (the checker).

- **An operation reads, runs the closure, and writes if nothing has changed.** The write changes the store, wakes the waiters and stores the step record in one transaction. So a claim, a wait or a timeout is never recorded for a state that has changed. `store_model_tests.blood` shows that each of these checks is needed, including the one for the instance.
- **A timeout is checked in the same way.** An item that is in the store when the timeout is recorded is seen. TypeScript doesn't check this, so there an update between the selector and the timeout record isn't seen.
- **The checker needs to know what can change a store.** An app says so with a layer for `durable.Outside`, which calls the functions that it has outside the workflow. The checker tries each event before each operation on a store, during a wait, with its deadline and never. It runs an event as a whole, so it doesn't find a mistake in an event that reads and then writes.
- **The checker finds the mistake in the last example of `waiting-on-state.md`.** A message that arrives between the timeout and the update that closes the conversation stays unread. `examples/conversation` has this mistake as a test, and a version without it. We should correct the TypeScript page.

These differences from TypeScript come from the language:

- A workflow has no clock, so a deadline is `.After(ms)`, counted from the first delivery that waits. `.At(time)` is for a time in the arguments.
- `when` has two forms, because a condition and a value have different types. `take` has one closure, because it can change the state and return the item.
- A workflow's `update` returns nothing, and `update_returning` returns what the closure does. `()` has no `std.Json`, and a package can't add it, so one function can't do both.
- The type is the schema, so `StoreValidationError` has no equivalent. An updater that finds a problem leaves the state alone and returns a value that says so. Outside a workflow it can also raise a failure. In a workflow it can't, because the failure of a closure can't be recorded.
- A state that no longer fits its type parks the workflow with the code `STORE_SCHEMA_CHANGED`. Outside a workflow it is an `Infrastructure` failure.
- A struct field that is new needs a default, and the states that are stored already then get it.
- The derive uses the path of the type as the name of the store. Renaming the type starts new stores, unless the attribute gives a name.
- A workflow lists `durable.StoreSteps` in `needs`, and other code lists `durable.Stores`. The derive for workflows refuses `durable.Stores`, because its calls aren't recorded.
- An operation on a missing store makes it in a write of its own. If the operation then fails, the store stays, in its first state.
- A change that leaves the state equal doesn't wake anything, but counts as a version.

### HTTP

The package is `packages/http`. [`probes/http/interop.ts`](probes/http/interop.ts) runs the real TypeScript SDK against a Blood server, and the Blood client against the real TypeScript routes.

The routes, status codes, error codes and privacy rules are the same in both languages. The languages differ in the values that they can represent:

- Blood JSON has no undefined value, bigint, date, map, set or error. Blood reads a tagged bigint as a number, a date as ISO text, a set as a list, and a map as a list of pairs. It leaves out undefined members. A value that goes from TypeScript to Blood and back returns in that simpler form.
- A Blood integer beyond ±(2^53 − 1) is sent as a tagged bigint, because JavaScript would round it. A `u64` field can therefore arrive in TypeScript as a `number` or a `bigint`, depending on its value.
- A Blood `None` is sent as `null`. A completed workflow without a result is sent as undefined, as in TypeScript.
- A Blood failure is sent as a tagged error, so `registerErrorClass` works in the TypeScript client. The failure's name is also the message when it has no `message` field. A failure field called `name` replaces the error's name in TypeScript. Blood has no stack to send, and a TypeScript stack only reaches a Blood failure that has a `stack` field.
- Blood refuses JSON that is nested deeper than 128 levels, and replaces a lone surrogate in text with U+FFFD.

The server differs from `createRoutes` in these ways:

- `/events` answers `503` with the code `EXECUTION_ACTIVE` while the execution is active. TypeScript keeps the request open. The status of `/events` depends on the outcome, but Blood's HTTP server sends the status before it waits. The route is deprecated, and `/wait` doesn't have this problem.
- If storage fails while a `/wait` is open, the response is `timed-out` with the last known view, and the error is logged. The status `200` was sent before the wait. The client repeats the request, and gets the `500` if storage still fails.
- An open wait only sees an outcome when it next reads the execution, after `poll_interval` at most. The equivalent of passing `invoker` needs a signal from the runtime.
- Middleware is a layer that wraps `Trigger` or `Observation`. A program that doesn't choose an `Observation` layer doesn't compile, so the startup warning isn't needed. A policy calls `Executions.get` instead of `load()`.
- `packages/server` connects the routes to the runtime. `durable_sqlite.Connection` is a shareable service with one connection, and the layer `Over` makes a `sql.Db` of it wherever one is needed. Each operation of `durable_server.Runtime` provides `Over` and `durable.OpenStored`, which do nothing when they are provided. It is a package of its own, so that a program with only the HTTP client doesn't depend on SQLite.
- `/cancel` answers `500` for an active execution of the runtime. `cancel_in_runtime` in `packages/server` is the place for area F.
- The params of an execution have to be an object in the runtime. A trigger without params gets `{}`, and one with a list or a number gets `400`.
- Policies and storage calls run on the server's only thread, so a slow call delays all requests.
- The server closes the connection after each wait that it held open. It refuses a body larger than 1 MiB with `413`, unless `ServerConfig` says otherwise.
- The client takes a workflow ID as text, and params as JSON. A typed client can be built on the workflow router.
