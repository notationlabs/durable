---
samepage:
  page: A3
  format: pageless
---
# Design: deliveries on Cloudflare that the dispatcher does not wait for

Today a Durable Object waits while workflow code runs, and Cloudflare bills it for the wait. This design changes where workflow code runs and who waits for it. It is built on the branch `cloudflare-durable-object` (PR 64). Section 7 lists the branches.

## Terms

- **Dispatcher** – The Durable Object that holds the execution records and the alarm, claims the executions that are due and starts their deliveries. Today's docs call it the object.
- **Delivery** – One run of a workflow's code, from where the execution resumes until it finishes or reaches a `step.delay` or a wait.
- **Destination** – Where a delivery runs. There are four.
- **Lease** – The dispatcher's record that one delivery of an execution is running. When a lease expires without an outcome, the dispatcher starts another delivery of that execution.

## The design in four rules

1. **The dispatcher never waits for workflow code that runs elsewhere.** It claims, starts the delivery and returns. The delivery reports back.
2. **Workflow code is bundled where it runs.** Each workflow can have its own Worker. The dispatcher's script holds workflow code only for workflows that run in the dispatcher.
3. **Each workflow names its destination.** There is no default.
4. **One protocol.** Every destination outside the dispatcher starts, writes and reports with the same calls.

## 1. Public API

A workflow runs in one of four places. The `workflows` option of `DispatcherObject` chooses the place. It is required.

| `workflows` | Workflow code runs in | Starts | Longest delivery | Billed while a step waits |
| :--- | :--- | :--- | :--- | :--- |
| `inDispatcher(router)` | The dispatcher's own isolate | On time | No limit found | The dispatcher, once for all its deliveries |
| `toDurableObject(binding)` | A Durable Object for each delivery in flight | On time | No limit found | One object |
| `toService(binding)` | A stateless Worker, called through a service binding | On time | 30 s | Nothing |
| `toQueue(binding)` | A stateless Worker that consumes a Queue | About 0.6 s late, up to 7 s | 15 minutes | Nothing |

Every example below uses the same workflow files. They do not change between destinations.

```ts [src/workflows/onboarding.ts]
import { workflow } from "@notation/durable";
import { sendEmail } from "../email";

export const onboarding = workflow<{ email: string }, void>(async function* (step, event) {
  yield* step.run("send-welcome", () => sendEmail(event.params.email, "Welcome"));
  yield* step.delay("wait", 3_000);
  yield* step.run("send-tips", () => sendEmail(event.params.email, "Three tips"));
});
```

```ts [src/workflows/router.ts]
import { createWorkflowRouter } from "@notation/durable";
import { onboarding } from "./onboarding";

export const router = createWorkflowRouter({ onboarding });
export type Router = typeof router;
```

### 1.1 In the dispatcher

One Worker and one Durable Object class. The dispatcher runs the workflow code itself.

```ts [src/worker.ts]
import { DispatcherObject, inDispatcher } from "@notation/durable/cloudflare";
import { router, type Router } from "./workflows/router";

export class Dispatcher extends DispatcherObject<Router>({
  workflows: inDispatcher(router),
}) {}

export default {
  fetch: (request, env) => env.DISPATCHER_DO.getByName("default").fetch(request),
} satisfies ExportedHandler<Env>;
```

```jsonc [wrangler.jsonc]
{
  "name": "my-app",
  "main": "src/worker.ts",
  "compatibility_date": "2026-10-15",
  "compatibility_flags": ["nodejs_compat"],
  "durable_objects": {
    "bindings": [{ "name": "DISPATCHER_DO", "class_name": "Dispatcher" }]
  },
  "migrations": [{ "tag": "v1", "new_sqlite_classes": ["Dispatcher"] }]
}
```

### 1.2 In a pool of Durable Objects

One Worker and two Durable Object classes. The dispatcher sends each delivery to an object of the `Workflows` class, from a pool that it reuses. Durable creates those objects. They store nothing: every step result goes to the dispatcher.

```ts [src/worker.ts]
import { WorkflowObject, DispatcherObject, toDurableObject } from "@notation/durable/cloudflare";
import { router, type Router } from "./workflows/router";

export class Dispatcher extends DispatcherObject<Router>({
  workflows: toDurableObject((env) => env.WORKFLOW_DO),
}) {}

export class Workflows extends WorkflowObject({
  router,
  dispatcher: (env) => env.DISPATCHER_DO,
}) {}

export default {
  fetch: (request, env) => env.DISPATCHER_DO.getByName("default").fetch(request),
} satisfies ExportedHandler<Env>;
```

```jsonc [wrangler.jsonc]
{
  "name": "my-app",
  "main": "src/worker.ts",
  "compatibility_date": "2026-10-15",
  "compatibility_flags": ["nodejs_compat"],
  "durable_objects": {
    "bindings": [
      { "name": "DISPATCHER_DO", "class_name": "Dispatcher" },
      { "name": "WORKFLOW_DO", "class_name": "Workflows" }
    ]
  },
  "migrations": [{ "tag": "v1", "new_sqlite_classes": ["Dispatcher", "Workflows"] }]
}
```

### 1.3 In a stateless Worker, through a service binding

Two Workers. The dispatcher's Worker has no workflow code. It imports only the router's type.

```ts [dispatcher/src/worker.ts]
import { DispatcherObject, toService } from "@notation/durable/cloudflare";
import type { Router } from "@my-app/workflows/router";

export class Dispatcher extends DispatcherObject<Router>({
  workflows: toService((env) => env.WORKFLOW_SERVICE),
}) {}

export default {
  fetch: (request, env) => env.DISPATCHER_DO.getByName("default").fetch(request),
} satisfies ExportedHandler<Env>;
```

```jsonc [dispatcher/wrangler.jsonc]
{
  "name": "my-app",
  "main": "src/worker.ts",
  "compatibility_date": "2026-10-15",
  "compatibility_flags": ["nodejs_compat"],
  "durable_objects": {
    "bindings": [{ "name": "DISPATCHER_DO", "class_name": "Dispatcher" }]
  },
  "services": [
    { "binding": "WORKFLOW_SERVICE", "service": "my-app-deliveries", "entrypoint": "Workflows" }
  ],
  "migrations": [{ "tag": "v1", "new_sqlite_classes": ["Dispatcher"] }]
}
```

```ts [deliveries/src/worker.ts]
import { WorkflowService } from "@notation/durable/cloudflare";
import { router } from "@my-app/workflows/router";

export class Workflows extends WorkflowService({
  router,
  dispatcher: (env) => env.DISPATCHER_DO,
}) {}

export default { fetch: () => new Response(null, { status: 404 }) };
```

```jsonc [deliveries/wrangler.jsonc]
{
  "name": "my-app-deliveries",
  "main": "src/worker.ts",
  "compatibility_date": "2026-10-15",
  "compatibility_flags": ["nodejs_compat"],
  "durable_objects": {
    "bindings": [{ "name": "DISPATCHER_DO", "class_name": "Dispatcher", "script_name": "my-app" }]
  }
}
```

### 1.4 In a stateless Worker, through a Queue

Two Workers and one Queue.

```ts [dispatcher/src/worker.ts]
import { DispatcherObject, toQueue } from "@notation/durable/cloudflare";
import type { Router } from "@my-app/workflows/router";

export class Dispatcher extends DispatcherObject<Router>({
  workflows: toQueue((env) => env.WORKFLOW_QUEUE),
}) {}

export default {
  fetch: (request, env) => env.DISPATCHER_DO.getByName("default").fetch(request),
} satisfies ExportedHandler<Env>;
```

```jsonc [dispatcher/wrangler.jsonc]
{
  "name": "my-app",
  "main": "src/worker.ts",
  "compatibility_date": "2026-10-15",
  "compatibility_flags": ["nodejs_compat"],
  "durable_objects": {
    "bindings": [{ "name": "DISPATCHER_DO", "class_name": "Dispatcher" }]
  },
  "queues": {
    "producers": [{ "binding": "WORKFLOW_QUEUE", "queue": "my-app-deliveries" }]
  },
  "migrations": [{ "tag": "v1", "new_sqlite_classes": ["Dispatcher"] }]
}
```

```ts [deliveries/src/worker.ts]
import { workflowQueueConsumer } from "@notation/durable/cloudflare";
import { router } from "@my-app/workflows/router";

export default {
  queue: workflowQueueConsumer({
    router,
    dispatcher: (env) => env.DISPATCHER_DO,
  }),
};
```

```jsonc [deliveries/wrangler.jsonc]
{
  "name": "my-app-deliveries",
  "main": "src/worker.ts",
  "compatibility_date": "2026-10-15",
  "compatibility_flags": ["nodejs_compat"],
  "durable_objects": {
    "bindings": [{ "name": "DISPATCHER_DO", "class_name": "Dispatcher", "script_name": "my-app" }]
  },
  "queues": {
    "consumers": [{ "queue": "my-app-deliveries", "max_batch_size": 10, "max_batch_timeout": 0 }]
  }
}
```

### 1.5 A different place for each workflow

`workflows` also takes a map with one entry for each workflow in the router. Any of the four can be an entry. TypeScript checks that every workflow in `Router` has an entry.

This example has four workflows. `ping` runs in the dispatcher. `settleInvoice` runs in Durable Objects in the dispatcher's Worker. `sendEmail` and `renderVideo` each run in their own Worker, set up as in 1.3 and 1.4.

```ts [dispatcher/src/worker.ts]
import {
  WorkflowObject,
  DispatcherObject,
  inDispatcher,
  toDurableObject,
  toQueue,
  toService,
} from "@notation/durable/cloudflare";
import type { Router } from "@my-app/workflows/router";
import { ping } from "@my-app/workflows/ping";
import { settleInvoice } from "@my-app/workflows/settle-invoice";

export class Dispatcher extends DispatcherObject<Router>({
  workflows: {
    ping: inDispatcher({ ping }),
    settleInvoice: toDurableObject((env) => env.WORKFLOW_DO),
    sendEmail: toService((env) => env.SEND_EMAIL_SERVICE),
    renderVideo: toQueue((env) => env.RENDER_VIDEO_QUEUE),
  },
}) {}

export class Workflows extends WorkflowObject({
  router: { settleInvoice },
  dispatcher: (env) => env.DISPATCHER_DO,
}) {}

export default {
  fetch: (request, env) => env.DISPATCHER_DO.getByName("default").fetch(request),
} satisfies ExportedHandler<Env>;
```

```jsonc [dispatcher/wrangler.jsonc]
{
  "name": "my-app",
  "main": "src/worker.ts",
  "compatibility_date": "2026-10-15",
  "compatibility_flags": ["nodejs_compat"],
  "durable_objects": {
    "bindings": [
      { "name": "DISPATCHER_DO", "class_name": "Dispatcher" },
      { "name": "WORKFLOW_DO", "class_name": "Workflows" }
    ]
  },
  "services": [
    { "binding": "SEND_EMAIL_SERVICE", "service": "my-app-send-email", "entrypoint": "Workflows" }
  ],
  "queues": {
    "producers": [{ "binding": "RENDER_VIDEO_QUEUE", "queue": "my-app-render-video" }]
  },
  "migrations": [{ "tag": "v1", "new_sqlite_classes": ["Dispatcher", "Workflows"] }]
}
```

```ts [send-email/src/worker.ts]
import { WorkflowService } from "@notation/durable/cloudflare";
import { sendEmail } from "@my-app/workflows/send-email";

export class Workflows extends WorkflowService({
  router: { sendEmail },
  dispatcher: (env) => env.DISPATCHER_DO,
}) {}

export default { fetch: () => new Response(null, { status: 404 }) };
```

```ts [render-video/src/worker.ts]
import { workflowQueueConsumer } from "@notation/durable/cloudflare";
import { renderVideo } from "@my-app/workflows/render-video";

export default {
  queue: workflowQueueConsumer({
    router: { renderVideo },
    dispatcher: (env) => env.DISPATCHER_DO,
  }),
};
```

The `wrangler.jsonc` of `send-email` is the one in 1.3, and the `wrangler.jsonc` of `render-video` is the one in 1.4, with their own names.

### 1.6 Triggering a workflow

Triggering does not change, and it is the same for all four places:

```ts
import { createHttpSdkFactory } from "@notation/durable/client";
import type { Router } from "@my-app/workflows/router";

const sdk = createHttpSdkFactory<Router>()({ url: "https://my-app.example.com/durable" });
await sdk.trigger({ workflowId: "onboarding", params: { email: "ada@example.com" } });
```

### Options

Each destination takes its own limits as a second argument, because a map can hold deliveries of 30 s next to deliveries of 15 minutes.

```ts
toService((env) => env.SEND_EMAIL_SERVICE, { concurrency: 50 })
```

| Option | On | Meaning | Default |
| :--- | :--- | :--- | :--- |
| `concurrency` | Every destination | The most deliveries of this destination that hold a lease at once | 10 |
| `maxExpiredDeliveries` | Every destination | The deliveries of one execution in a row that may end with an expired lease before the execution fails | `toService`: 3. Others: no limit |
| `leaseDuration` | `toQueue`, `toDurableObject`, `inDispatcher` | How long a lease lasts unless renewed. A service delivery's lease is 35 s and is not renewed | 60 s |
| `handOverAfter` | `WorkflowService`, `workflowQueueConsumer` | After this long, the delivery ends at the next step boundary and the dispatcher starts another | Service: 15 s. Queue: 10 minutes |

What a step can rely on as a service delivery:

- **Under 15 s** – Always finishes. A delivery that has run for 15 s hands over before it starts another step, so a step always has at least 15 s.
- **15 to 29 s** – Finishes, and may run twice. If Cloudflare stops the delivery during the step, the next delivery starts with that step and has the full 30 s.
- **Over 30 s** – Never finishes. After three deliveries the execution fails with a `DeliveryLimitError` that says to give the workflow another destination.

### Changes to the code in PR 64

The Cloudflare package is not on `main` yet. It is in PR 64, so this design changes names and options before their first release, and no published API breaks.

| In PR 64 now | Becomes |
| :--- | :--- |
| `WorkflowObject`, the class of the dispatcher | `DispatcherObject` |
| `WorkflowObject({ router })` | `DispatcherObject({ workflows: toDurableObject(binding) })` and a `WorkflowObject` class |
| `isolateDeliveries: false` | `workflows: inDispatcher(router)` |
| `router` on the dispatcher's class | `router` on the class that runs the workflow, or the argument of `inDispatcher` |
| `concurrency`, `leaseDuration`, `maxExpiredDeliveries` on the dispatcher's class | The same options on each destination |
| The objects that run deliveries are instances of the dispatcher's class | They are instances of a `WorkflowObject` class, with its own binding and migration |
| `createWorkflowObject`, for a dispatcher class written by hand | `createDispatcherObject`. It runs every delivery in the dispatcher and keeps its options |

## 2. Cost

US dollars for one million executions, beyond the monthly allowances of the Workers Paid plan, without storage.

| Workflow | `inDispatcher` | `toDurableObject` in PR 67 | `toDurableObject` in this design | `toService` | `toQueue` | Cloudflare Workflows |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: |
| One step, no wait | $11.2 | $11.4 | $14.0 | $13.8 | $18.5 | $8.30 |
| 10 steps that each wait 1 s | $37.0 | $56 | $41.5 | $24.7 | $29.5 | $80.4 |
| One step that waits 30 s | $63.2 | $116 | $65.4 | not possible | $21.8 | $8.30 |
| 5 sleeps of 1 s | $59.5 | $61 | $65.7 | $64.1 | $92.2 | $88.3 |

- **Measured on 2026-12-03** on deployed Workers, at commit f32efa1: every column except `toDurableObject` in PR 67. The method is the one of PR 67 and of the run on 2026-12-01. Each dispatcher counts its own requests, rows, alarm writes and active time. Each call from a delivery to the dispatcher is one request. A `WorkflowObject` instance is billed for the wall time of its delivery. `toService` pays no request charge for a call through a service binding. `toQueue` pays $1.20 for each message and $0.30 for each consumer invocation. The CPU time of the service Worker and the Queue consumer comes from Cloudflare's analytics. The raw output is `bench/cloudflare/results/2026-12-03-raw.md`, and the summary is `bench/cloudflare/results/2026-12-03.md`.
- **`toDurableObject` in PR 67** is the figure from that PR. The code that it measured, a dispatcher that waits for each delivery, is gone, so it was not run again.
- **An execution alone costs about $2 more than on 2026-12-01** with `toDurableObject`, `toService` and `toQueue`. The dispatcher now starts these deliveries only from its alarm. For one execution alone, this writes the alarm 2 more times and adds one alarm request. With `toDurableObject` and `toService`, one step wrote 13 rows, against 11 on 2026-12-01. In a burst, many deliveries share one alarm, and the difference is smaller.
- **The dispatcher's duration is close to 0 ms** with these three destinations. It does not wait for a start call any more, and its handlers do only SQLite work, which does not advance the clock of a Worker. Cloudflare bills the wall time of a request, which also holds the wait for storage to confirm a write. Workers Observability gave a mean wall time of 34 to 52 ms for each RPC call to these dispatchers, most of which are calls from deliveries, in a period that also held bursts. If each call were billed for that whole time, the figures would rise by about $0.06 for each call: $0.30 for one step, and $6 for 100 steps.
- **`toService` costs the least where steps wait**, because nothing is billed while a step waits and a call through a service binding has no request charge. If Cloudflare did bill a request for each delivery, each `toService` figure would be $0.30 higher.
- **`toQueue` is the dearest for sleeps** ($92.2). Each of the 6 deliveries costs a message ($1.20) and an invocation ($0.30), and each delivery writes 3 more rows than with `toService`.
- **Sleeps** cost about the same with `inDispatcher`, `toDurableObject` and `toService`, because their cost is rows written (about 7 for each sleep) and not waiting.

The prices behind the figures:

| Unit | Price per million |
| :--- | ---: |
| Durable Object request | $0.15 |
| Durable Object row written (an alarm write counts as one) | $1.00 |
| Durable Object second of duration, for each active object | $1.60 |
| Stateless Worker request | $0.30 |
| Stateless Worker CPU millisecond | $0.02 |
| Queue message (write, read and delete) | $1.20 |
| Cloudflare Workflows step | $8.00 |

## 3. Speed

Medians in milliseconds, with the 90th percentile in brackets, on deployed Workers with the dispatcher in London. The Queue was created with `--jurisdiction eu`.

| Measure | `inDispatcher` | `toDurableObject` | `toService` | `toQueue` | Cloudflare Workflows |
| :--- | ---: | ---: | ---: | ---: | ---: |
| Trigger to the first step starting | 21 (30) | 48 (60) | 54 (71) | 454 (688) | 634 (790) |
| Sleep ends to the next step starting | 9.0 (14) | 52 (99) | 53 (66) | 495 (582) | 37 (60) |
| One step to the next step | 0.31 (0.55) | 19 (33) | 18 (25) | 38 (44) | 27 (31) |
| Longest delivery | no limit found (17 minutes run) | no limit found (30 minutes run) | 30 s | 15 minutes | — |

- **Measured on 2026-12-03** at commit f32efa1, for the first three rows: the `start`, `sleep` and `chain` scenarios of the benchmark in `bench/cloudflare`, with the method of PR 67, over 3 dispatchers for each column. 21 measurements for the first row, 30 for the second and 12 for the third, in each column.
- **The fourth row** was not part of the benchmark. Its figures come from the probes. The Queue's 15 minutes is Cloudflare's documented limit for one consumer invocation, and is not measured.
- **`toDurableObject` starts a delivery in a reused object.** The dispatcher's call that starts a delivery took 15 ms (90th percentile 28 ms) for an object of the pool that had run a delivery before. A new object of the pool took 206 to 270 ms (the medians of 5 bursts). On 2026-12-01, with a new object for each delivery, the first step started after 231 ms and the step after a sleep after 217 ms.
- **`toService` and `toDurableObject` wait for the alarm.** Each trigger and each wake goes through the dispatcher's alarm before the delivery starts. The alarm probe measured 19 to 45 ms for this. It is most of the difference to `inDispatcher`: 48 and 54 ms to the first step, against 21 ms.
- **The Queue is late and uneven.** A step after a sleep started 495 ms late at the median and 582 ms at the 90th percentile. A second run of the `start` scenario gave 724 ms to the first step.
- **Many at once:** with one more Durable Object in front of the dispatcher, at concurrency 10, every destination ran bursts of 300 and 1,000 three-step executions with no expired lease and no depth error. 1,000 executions finished in 10 s with `inDispatcher`, 30 s with `toDurableObject`, 25 to 30 s with `toService`, and 56 to 66 s with `toQueue`. On 2026-12-01, before the alarm start and the pool, a burst of 100 with `toDurableObject` stalled for 60 s.

## 4. Architecture

```text
┌──────────────────┐   2. start the delivery    ┌──────────────────────┐
│    Dispatcher    │ ─────────────────────────▶ │       Delivery       │
│ (Durable Object) │    and do not wait         │ (stateless Worker or │
│                  │                            │   Durable Object)    │
│ 1. claim         │ ◀───────────────────────── │                      │
│ 5. alarm         │   4. write step results,   │ 3. run workflow code │
│                  │      report the outcome    │                      │
└──────────────────┘                            └──────────────────────┘
```

1. **Claim.** The dispatcher's alarm fires. For each destination with a free slot, the dispatcher finds the executions that are due and writes a lease on each. For `inDispatcher`, a trigger or another write also claims.
2. **Start the delivery.** The dispatcher hands each lease to its destination and returns. Nothing in the dispatcher waits.
3. **Run.** The delivery runs the workflow's code from where the execution resumes.
4. **Write and report.** Each step result is one call to the dispatcher. At the end the delivery reports its outcome in one call: completed, failed, cancelled, or suspended until a time. The dispatcher is active only during these calls.
5. **Alarm.** The dispatcher sets its alarm to the earliest of the next due time and the end of the earliest lease. If a delivery never reports, the alarm fires at the end of its lease and the dispatcher starts another delivery.

A workflow that runs `inDispatcher` goes through the same five steps. Steps 2 and 4 are function calls in the dispatcher's isolate instead of calls across a binding.

### Deliveries start only from the alarm

Cloudflare fails a call when its chain of calls is about 15 calls deep (`Subrequest depth limit exceeded`). A call that the dispatcher makes while it handles a call from a delivery is part of that delivery's chain. When the dispatcher started the next delivery inside a report, each delivery in a row made the chain two calls deeper, and after about 7 deliveries a call failed. A failed report left its slot busy until the lease expired. `toDurableObject` and `toService` reached the limit in tests on deployed Workers. `toQueue` did not, because a Queue consumer starts a new chain, but it follows the same rule.

Cloudflare also counts a call as part of the newest request that is still open in the object, not as part of the code that made it. An alarm handler that claimed again after it had waited for start calls still failed now and then.

So, for the destinations outside the dispatcher:

- The alarm handler claims and calls `start` in its first turn, before it waits for any I/O. It does not claim again in the same run, and it does not wait for the start calls to return. A failed start settles the lease, and the settle only sets the alarm.
- Every other path only sets the alarm, to now + 1 ms when an execution is due and its destination has a free slot: the trigger's `fetch`, a step write, a renewal, `durableBeginDelivery`, a report and a freed slot.
- The claim's commit inside the handler does not write the alarm. The handler writes it once after the claim.

`inDispatcher` deliveries make no calls back, so their pump still claims in the same turn as a write. Starting them from the alarm too would add an alarm, about 20 to 45 ms, before each trigger and each next delivery. In a dispatcher with both kinds of route, an alarm handler that waits for `inDispatcher` deliveries returns when a destination outside the dispatcher can claim, because the next alarm runs only after the handler returns. A write can make that destination able to claim, and so can the clock, such as when a retry delay or a lease ends. So while the handler waits, the pump's timer fires at the earlier of the claim times of the two kinds of route.

The cost, from the alarm probe: about 20 ms from a report to the next start, and 20 to 45 ms from a trigger to its start. In a burst, many reports share one alarm write.

### One claim loop

The dispatcher has one loop that claims and routes. It replaces the two that exist today: core's `ExecutionDispatcher`, which waits for each delivery, and the Queue prototype's claimer, which hands off. A destination is an object with one method that starts a delivery, and every destination reports through the same `settle` function.

### How each destination starts and ends a delivery

|  | `toService` | `toQueue` | `toDurableObject` |
| :--- | :--- | :--- | :--- |
| Start | One call to the `WorkflowService` method, carrying the event and the step records. The method passes the work to `ctx.waitUntil` and returns | One message, carrying the lease. The consumer calls the dispatcher to begin and fetch the event and step records | One call to a `WorkflowObject` instance, carrying the event and the step records. The method returns and the object carries on |
| Lease | 35 s, not renewed | 60 s, renewed every 30 s by the delivery, one row each | Same as the Queue |
| The same delivery started twice | Cannot happen: the dispatcher makes one call | Can happen: a Queue delivers at least once. The dispatcher refuses to begin a lease twice, with a token kept on the execution's row | Cannot happen |
| Hand-over | After 15 s | After 10 minutes | None |
| Cloudflare stops the delivery | At 30 s | At 15 minutes | When the object is evicted or exceeds its CPU limit |
| Isolate | Shared by the deliveries from one dispatcher | Shared by a batch | One for each delivery in flight |

**Hand-over.** A delivery that has run for `handOverAfter` ends at the next step boundary with the outcome "suspended until now". The dispatcher sets its alarm, claims the execution again when the alarm fires, and starts a new delivery, which replays the recorded steps and carries on. This is how a workflow with many short steps runs past 30 s as service deliveries.

**Stopping a delivery.** The dispatcher's reply to each call says whether the lease is still current and whether the execution was cancelled. The delivery aborts its signal when it is not, and runs no more workflow code. The dispatcher also stops the delivery in its `WorkflowObject` instance directly, with the delivery's lease.

**Delivery objects.** A dispatcher runs its deliveries in a pool of `WorkflowObject` instances, named after the dispatcher's ID and a slot number. The class is separate from the dispatcher's class, so the dispatcher's class no longer plays both parts.

- **Why a pool.** In the pool probe, the first call to a new object took about 250 ms, and a call to a reused object about 22 ms, also after it had hibernated. An idle object had no invocations and no wall time between deliveries.
- **Slots.** Each delivery gets the lowest slot that no other lease holds. All `toDurableObject` routes of a dispatcher share one set of slot numbers, so the pool of one namespace can grow to the sum of their `concurrency`. For a while it can grow beyond that: the claim loop can hold one lease more than `concurrency` (see `renewOn`), and a claim does not take a slot that `sweep` freed in the same tick. A slot is free as soon as its lease ends, except for that claim. The stop call to the slot's object is sent without waiting for it.
- **The slot on the row.** The claim writes each lease's slot to the `lease_slot` column of the execution's row, in the same statement as the lease. A new instance of the dispatcher reads the slots of the leases that have not expired, so it knows which slots are busy and can stop the object of any lease.
- **One delivery in one object.** An object keeps only its current delivery. Because the dispatcher knows the slots of all live leases, a new start in a slot means that the earlier delivery there has reported, or that its lease has expired or been lost. The start aborts the earlier delivery's signal, so its workflow code stops at its next step. A delivery that has reported and waits only for the reply is not affected. `durableStopDelivery(lease)` aborts the object only when `lease` is the current delivery's lease, and otherwise does nothing.

### Protocol version

Every call between the dispatcher and a delivery outside it carries `DELIVERY_PROTOCOL`, a number that changes by hand only when the shape or the meaning of the calls changes. The package version is not used, because it changes on every release, and every deploy would then refuse the deliveries in flight.

- **Dispatcher to delivery.** The start request of `toDurableObject` and `toService` and the Queue message carry the dispatcher's version. `WorkflowObject` and `WorkflowService` check it before they start anything, and reject the start. The dispatcher then settles the lease with an error, which releases it, as for any failed start. The Queue consumer checks the message, reports an error to the dispatcher, which releases the lease, and acknowledges the message.
- **Delivery to dispatcher.** Each call carries the delivery's version on the lease: `durableBeginDelivery`, `durableDeliveryCall`, `durableRenewDelivery` and `durableReportDelivery`. On a mismatch the dispatcher runs nothing for the call, stops counting the lease, sends a stop to a `WorkflowObject` instance, releases the lease and rejects the call with a `DeliveryProtocolError`. The delivery stops without a report.
- **Counting.** A released lease adds to the redelivery delay, not to `maxExpiredDeliveries`, so a slow rollout pauses executions and does not fail them.
- **What every version keeps.** So that two versions can still release a lease, the first argument of each call from a delivery stays the lease with `protocol` on it, a Queue message keeps `dispatcherId` and `lease`, and an error report releases the lease. `durableStopDelivery` carries no version: it takes only a lease, and a stop is safe whatever the version.

### More than one dispatcher

Each instance name of the dispatcher's class is an independent dispatcher with its own records, alarm and limits. This needs nothing new:

- The Worker's `fetch` handler chooses the instance, for example by tenant: `env.DISPATCHER_DO.getByName(tenantId)`.
- Every delivery carries the ID of the dispatcher that claimed it, so one delivery Worker serves any number of dispatchers.
- In the first probe each dispatcher had its own 8 outbound requests in a delivery Worker. Step 1 of the build measures this again for a dispatcher that does not wait.

What it does not give: a child workflow runs in its parent's dispatcher, and `/list` reads one dispatcher.

### What stays the same

The HTTP routes, the SDKs, the records, the alarm rules and workflow code do not change.

## 5. What is not certain

|  | Risk | Settled by |
| :--- | :--- | :--- |
| A | A `WorkflowObject` may not keep running once its method has returned and the dispatcher has gone idle. If so, the object runs the delivery from its own alarm, which costs one more row for each delivery | Step 1 |
| B | The first deploy has a cycle: the dispatcher binds the delivery Worker, and the delivery Worker binds the dispatcher's class. The probes deployed one script without its binding first | Step 1 |
| C | The Queue's consumers ran far from the dispatcher | Step 1 |
| D | The cost and speed figures for the three new columns are estimates | Step 8. Measured on 2026-12-03 |

## 6. What the probes found

All on deployed Workers in November 2026. The result files of these probes are lost: `dispatch-probe`, `nowait-probe`, `queue-probe`, `workflow-probe` and `stateless-probe`. Their findings survive only as this section summarises them.

### About the design

- **The dispatcher's cost falls as predicted.** 40 deliveries of 25 s each: the dispatcher was active 1003 s when it waited, 1.7 s with a service delivery that it did not wait for.
- **A service delivery starts on time.** 9 to 10 ms after the alarm's scheduled time.
- **A service delivery that nobody waits for lives 30 s.** The cut came at 29 to 30 s in 25 of 25 runs. Requests to the dispatcher, a longer alarm handler and open outbound requests did not change it. Neither side sees an error.
- **The dispatcher is never held up by a delivery.** A delivery that used CPU for seconds, or exceeded the CPU limit, did not delay the dispatcher's timer.

### Limits of service deliveries

- **Shared isolate.** All deliveries that one dispatcher sends to one Worker script ran in 1 or 2 isolates, at 10, 100 and 1,000 at once. A delivery that used CPU for 1.5 s without awaiting delayed the others in its isolate by 1.5 s.
- **Own CPU limit.** A delivery that exceeded the CPU limit was stopped, and the others finished.
- **Shared outbound requests.** All deliveries from one dispatcher to one Worker script can have 6 to 8 outbound requests waiting for response headers at once. The rest queue. With 10 deliveries that each made 10 requests to an endpoint that answered after 10 s, none finished within 30 s.
- **What raised that limit** in the first probe, with a dispatcher that waited: a second dispatcher (each had its own 8) and a second Worker script (each had its own 6 to 8). Not yet re-measured with a dispatcher that does not wait.

### Limits of the Queue

- **Late and uneven start.** Median 0.3 s from the send to the delivery beginning, 2.5 s at the 90th percentile, 6.8 s at worst.
- **Location.** The consumers ran in Los Angeles and San Jose while the dispatcher was in London.
- **Batch size.** With a batch size of 1, a step that waited 30 s held back the deliveries sent after it. Cloudflare adds consumers only when a batch finishes.

### Ruled out

- **A dispatcher that waits for a stateless Worker.** It works, and the wait is billed on the dispatcher. An idle dispatcher's open call was cut at 15 minutes.
- **Starting the delivery with a public `fetch`.** Same isolates and same outbound limit, and the dispatcher could run only 8 at a time: 1,000 took 128 s to start.
- **A Cloudflare Workflows instance, code outside a step.** Restarted from the top every 300 s, and ended as an error at 30 minutes.
- **A Cloudflare Workflows instance, code inside one step.** Works for 20 minutes, starts about 0.9 s late, and costs $8.30 per million deliveries. A Queue does the same job for $1.20.
- **Stopping a call from outside.** Disposing the call did not stop the Worker, and an `AbortSignal` cannot be sent over a service binding without an experimental flag. The delivery has to stop itself.

### Not measured

- The bill itself. The dispatcher's active time comes from the wall time of its invocations, not from Cloudflare's billing data.
- The engine with service deliveries. Step 8 of the build measures it.
- A delivery in a Durable Object that the dispatcher does not wait for. One run in the first probe points to it working: a Durable Object ran its call to the end, 1020 s, after its caller's side was cut at 900 s. Step 1 of the build measures it properly.

## 7. Build

Sizes: S is under a day, M is one to two days, L is three to four.

| Step | What | Size |
| ---: | :--- | :--- |
| 1 | **Probes for A, B and C in section 5.** A delivery in a Durable Object that nobody waits for: how long it runs, which way keeps it running, and that one object is billed. The first-deploy order. Where a Queue's consumers run and whether a setting moves them. Whether a second dispatcher and a second Worker script still raise the shared limits | S |
| 2 | **One claim loop and the `workflows` option.** The loop, the destination interface, `inDispatcher(router)` on it. `workflows` required, and `isolateDeliveries` and `router` removed from `DispatcherObject`. The existing tests pass on `inDispatcher` | L |
| 3 | **`toDurableObject` and `WorkflowObject`.** The protocol that starts, writes and reports. The dispatcher does not wait. The isolated-delivery tests pass on it | M |
| 4 | **`toService` and `WorkflowService`.** A 35 s lease with no renewals. A second Worker script in the workerd test setup | M |
| 5 | **`toQueue`.** The Queue prototype, taken from the branch `cloudflare-queue-deliveries` and moved onto the destination interface. The guard against a second start kept on the execution's row. The consumer's `namespace` becomes `dispatcher` | S |
| 6 | **The map and the limits of each destination.** Keys typed from the router, `concurrency`, `leaseDuration` and `maxExpiredDeliveries` on each destination, a trigger without a destination rejected | M |
| 7 | **Hand-over, limits and stopping.** In core, the runner takes a deadline and, at the first step boundary after it, ends the delivery as suspended until now. `handOverAfter`. The `DeliveryLimitError` for a service delivery names the 30 s limit. The dispatcher's replies carry "lease lost" and "cancelled" | M |
| 8 | **Benchmark.** Rebase PR 67 onto this branch, add the destinations to its benchmark, run it deployed, and replace the estimates in sections 2 and 3 | M |
| 9 | **Conformance, docs and changelog.** The conformance suite against all four destinations. `docs/core/cloudflare.md` rewritten around the destinations, with the setup, the limits and the tables. Reference entries. A changelog entry for the Cloudflare package | M |

Each step from 2 on leaves the tests passing. Steps 3, 4 and 5 are independent of each other.

After step 9, two probes on deployed Workers (`probes/cloudflare/pool-probe/RESULTS.md` and `probes/cloudflare/alarm-probe/RESULTS.md`) found the subrequest depth limit behind a 60 s stall in the benchmark, and measured a pool of objects against an object for each lease. The dispatcher now starts deliveries outside it only from its alarm, and `toDurableObject` uses a pool. See [Deliveries start only from the alarm](#deliveries-start-only-from-the-alarm) and **Delivery objects** in section 4.

### Branches and pull requests

| Branch | Pull request | What it holds | What happens to it |
| :--- | :--- | :--- | :--- |
| `cloudflare-durable-object` | 64, into `main` | The Cloudflare package as it is today, and this plan | The design is built here |
| `cloudflare-queue-deliveries` | None | The Queue prototype: commit 8d8118f adds the option that sends each delivery to a Queue, the consumer and their workerd tests. Commit fb16781 adds the advice on batch size | Step 5 takes its code. The branch is not merged |
| `cloudflare-bench` | 67, into `cloudflare-durable-object` | The benchmark against Cloudflare Workflows | Needs a rebase after step 2, and the new names in its Worker. Step 8 does this |
| `load-suite` | 66, into `cloudflare-durable-object` | The load suite for every runtime | Needs a rebase after step 2, and the new names where it sets up the Cloudflare object |

The code and the result files of the probes in section 6 are lost. Section 6 is the only record of their findings. The pool probe and the alarm probe ran after step 9. Their code and results are in `probes/cloudflare`.

## 8. Not in this design

- **Fewer rows per execution.** From 11 to about 5. It lowers every Durable column by about $6 an execution and is independent of this work.
- **Splitting executions across dispatchers automatically.** The developer chooses the dispatcher by name.
- **A Cloudflare Workflows destination.** It costs $8.30 for each million deliveries where a Queue costs $1.20.
