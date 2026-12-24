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

## Findings

- A clone of a generic value counts as a borrow of it, so generic code that returns owned values has to move them.
- Blood cannot pass the same closure to a call twice, or keep a closure in a field or a local.
- A `catch` arm cannot bind a whole failure and also check its type. `failure_patterns` in `build.blood` works around this in generated code.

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
- Policies and storage calls run on the server's only thread, so a slow call delays all requests.
- The server closes the connection after each wait that it held open. It refuses a body larger than 1 MiB with `413`, unless `ServerConfig` says otherwise.
- The client takes a workflow ID as text, and params as JSON. A typed client can be built on the workflow router.
