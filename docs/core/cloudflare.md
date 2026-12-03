# Cloudflare Workers

On Cloudflare, Notation Durable keeps every execution record in one Durable Object, the **dispatcher**. The workflow code can run in four places, called **destinations**: in the dispatcher itself, in a pool of Durable Objects with one delivery in each, in a stateless Worker that the dispatcher calls through a service binding, or in a stateless Worker that consumes a Queue. Workflow and router files are the same as on Bun and Node, and they are the same for every destination.

## Terms

The rest of this page uses these words:

- **Dispatcher** – The Durable Object that holds the SQLite database, serves the HTTP routes and owns the alarm. It finds the executions that are due and starts their deliveries. `DispatcherObject` returns its class.
- **Delivery** – One run of a workflow's code, from where the execution resumes until it finishes or reaches a `step.delay` or a wait.
- **Lease** – The dispatcher's record that one delivery of an execution is running. When a lease ends without an outcome, the dispatcher starts another delivery of that execution.
- **Destination** – Where a delivery runs. The `workflows` option of `DispatcherObject` chooses it, and it is required.

## How the pieces map

A Bun or Node deployment has a server process, worker processes and a SQLite file. On Cloudflare, the dispatcher does the work of the server and the SQLite file, and the destination does the work of the worker processes:

| Bun or Node | Cloudflare |
| :--- | :--- |
| SQLite file opened with `createSqliteDb` | The dispatcher's SQLite storage (`ctx.storage.sql`) |
| `ExecutionDispatcher` polling every 10 ms | The dispatcher's alarm, set to the next time an execution is due |
| Worker processes forked by `createWorkflowInvoker` | The destination: the dispatcher's own isolate, Durable Objects, or stateless Workers |
| `createRoutes` mounted in `Bun.serve` or `node:http` | The dispatcher's `fetch` handler |

## How a delivery runs

The dispatcher does not wait for workflow code that runs outside it. It claims an execution, starts the delivery and returns. The delivery writes each step result to the dispatcher and reports how it ended:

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

1. **Claim.** The alarm fires. For each destination with a free slot, the dispatcher finds the executions that are due and writes a lease on each one. With `inDispatcher`, a trigger or another write also claims.
2. **Start.** The dispatcher hands each lease to its destination and returns. It does not wait for the start calls to return.
3. **Run.** The delivery runs the workflow code from where the execution resumes. The dispatcher sends the execution's step records with the delivery, so the delivery replays finished steps without a call.
4. **Write and report.** Each step result is one call to the dispatcher. At the end, the delivery reports its outcome in one call: completed, failed, cancelled, or suspended until a time. The dispatcher is active only while it answers these calls.
5. **Alarm.** The dispatcher sets its alarm to the earliest of the next due time and the end of the earliest lease. If a delivery never reports, the alarm fires when its lease ends, and the dispatcher starts another delivery.

**This matters for the bill.** Cloudflare bills a Durable Object for each second that it is active. A dispatcher that waited for a step of 25 s would be billed for those 25 s. In tests on deployed Workers, 40 deliveries of 25 s each kept the dispatcher active for 1003 s when it waited for them, and for 1.7 s when it did not.

A delivery in the dispatcher's own isolate (`inDispatcher`) goes through the same five steps. Steps 2 and 4 are then function calls instead of calls across a binding.

**Why deliveries outside the dispatcher start only from the alarm.** Cloudflare limits how deep a chain of calls between Workers and Durable Objects can go. In tests on deployed Workers, the 15th call in a chain failed with `Subrequest depth limit exceeded`. A call that the dispatcher makes while it handles a call from a delivery, such as a report, is part of that delivery's chain. If the dispatcher started the next delivery inside the report, each delivery in a row would make the chain two calls deeper, and after about 7 deliveries a call would fail. When the failed call is a report, the slot stays busy until the lease expires. So a report, a step result, a renewal or a trigger only sets the alarm, one millisecond ahead. The alarm handler claims and calls `start` before it waits for anything, and does not claim again in the same run. This costs about 20 ms from a report to the next start, and 20 to 45 ms from a trigger to its first start. In a burst, many reports share one alarm.

In a test on deployed Workers in December 2026, each destination ran bursts of 300 and 1,000 three-step executions at the default `concurrency` of 10. Each trigger came through one more Durable Object in front of the dispatcher, which makes every chain of calls one call deeper. No lease expired, no execution was delivered twice, and Workers Observability logged no depth error and no failed delivery:

| `workflows` | 300 executions, last one done after | 1,000 executions, last one done after |
| :--- | ---: | ---: |
| `inDispatcher` | 2.5 to 3.8 s | 10 s |
| `toDurableObject` | 8.4 to 9.9 s | 30 s |
| `toService` | 5.8 to 9.2 s | 25 to 30 s |
| `toQueue` | 26 s | 56 to 66 s |

Each row is 3 runs of 300 and 2 runs of 1,000, each with a new dispatcher.

## Choosing a destination

Start with `inDispatcher`. It needs only the dispatcher class, it starts steps the fastest, and it costs the least when steps do not wait for long. Give a workflow another destination when one of these conditions applies to it:

| Condition | Destination | Reason |
| :--- | :--- | :--- |
| A step can compute for a long time without awaiting | `toDurableObject`, `toService` or `toQueue` | With `inDispatcher`, a step that passes the CPU limit resets the dispatcher and every delivery in it. See [CPU-bound steps](#cpu-bound-steps) |
| A forced cancellation must stop a step at the `await` it is waiting on | `toDurableObject` | With the other destinations, the step function runs to its end. See [Stopping a delivery](#stopping-a-delivery) |
| Each step waits a few seconds for another service | `toService` | Nothing is billed while a step waits. 10 steps that each wait 1 s cost $24.7 for a million executions, against $37.0 with `inDispatcher` and $41.5 with `toDurableObject` |
| A step waits for longer than 15 s | `toQueue` | Nothing is billed while a step waits. One step that waits 30 s costs $21.8, against $63.2 with `inDispatcher` and $65.4 with `toDurableObject`. `toService` cannot run a step of over 30 s, and can run a step of 15 to 30 s twice. See [Hand-over](#hand-over) |
| A step runs for longer than 15 minutes | `toDurableObject` or `inDispatcher` | Cloudflare stops a Queue delivery after 15 minutes. No limit was found for `toDurableObject` or `inDispatcher` |

**`toDurableObject` always costs a little more than `inDispatcher`**: $14.0 against $11.2 for one step, and $65.7 against $59.5 for 5 sleeps. It is also slower: 48 ms from the trigger to the first step against 21 ms, and 19 ms from one step to the next against 0.31 ms. In exchange, each delivery gets its own isolate and its own CPU limit, and a forced cancellation stops the step at its `await`.

**`toService` and `toQueue` cost more than `inDispatcher` when steps do not wait**: $13.8 and $18.5 against $11.2 for one step. They are cheaper only when steps wait, because they bill CPU time and not wall time. A service Worker also has limits that its deliveries share. See [Shared limits of a service Worker](#shared-limits-of-a-service-worker).

Each workflow can have its own destination, so a router can keep most workflows in the dispatcher and send a few elsewhere. See [A different destination for each workflow](#a-different-destination-for-each-workflow).

The four destinations side by side:

| `workflows` | Workflow code runs in | First step starts after the trigger | Longest delivery | Billed while a step waits |
| :--- | :--- | :--- | :--- | :--- |
| `inDispatcher(router)` | The dispatcher's own isolate | About 20 ms | No limit found | The dispatcher, once for all its deliveries |
| `toDurableObject(binding)` | A pool of `WorkflowObject` instances, one for each delivery in flight | About 50 ms, from the dispatcher's alarm | No limit found | The delivery's instance |
| `toService(binding)` | A stateless Worker, called through a service binding | About 50 ms, from the dispatcher's alarm | 30 s, then the delivery hands over | Nothing |
| `toQueue(binding)` | A stateless Worker that consumes a Queue | About 0.5 s (medians of 454 and 724 ms in two runs) | 15 minutes, then the delivery hands over | Nothing |

**Cloudflare Workflows** is Cloudflare's own product for durable workflows, and the tables below include it for comparison. Cloudflare bills it for each step and not for time. So Cloudflare Workflows is the cheaper choice for a workflow with one step, or with one step that waits for a long time: $8.30 in both cases, against at least $11.2 for one step and $21.8 for a 30 s wait. It is the dearer choice for many steps or for steps that wait: $80.4 for 10 steps that each wait 1 s, against $24.7 to $41.5, and $88.3 for 5 sleeps, against $59.5 to $65.7 with every destination except `toQueue`. Cloudflare Workflows takes 634 ms from the trigger to the first step, the slowest start in the tests. Between steps it takes 27 ms, and 37 ms from the end of a sleep, which is about as fast as `toDurableObject` and `toService`.

### Cost

US dollars for one million executions, beyond the monthly allowances of the Workers Paid plan, without storage.

| Workflow | `inDispatcher` | `toDurableObject` | `toService` | `toQueue` | Cloudflare Workflows |
| :--- | ---: | ---: | ---: | ---: | ---: |
| One step, no wait | $11.2 | $14.0 | $13.8 | $18.5 | $8.30 |
| 10 steps that each wait 1 s | $37.0 | $41.5 | $24.7 | $29.5 | $80.4 |
| One step that waits 30 s | $63.2 | $65.4 | not possible | $21.8 | $8.30 |
| 5 sleeps of 1 s | $59.5 | $65.7 | $64.1 | $92.2 | $88.3 |

- **Measured** on deployed Workers in December 2026, for every column. Each dispatcher counted its own requests, rows written and active time. Each call from a delivery to the dispatcher counts as one request. A `WorkflowObject` instance is billed for the wall time of its delivery. The CPU time of the service Worker and of the Queue consumer comes from Cloudflare's analytics.
- **A service delivery has no request charge**, because Cloudflare does not bill a call through a service binding as a request. If it did, each `toService` figure would be $0.30 higher.
- **A Queue delivery costs a message and an invocation:** $1.20 for the message, and $0.30 for the consumer's invocation, which is counted as one Worker request.
- **The alarm costs about $2 for one execution alone** with `toDurableObject`, `toService` and `toQueue`. The dispatcher starts these deliveries from its alarm. For one execution alone, that writes the alarm 2 more times and adds one alarm request. In a burst, many deliveries share one alarm, and the cost for each execution is smaller.
- **The dispatcher's duration is counted from its own clock**, which does not move while it does only SQLite work. So the figures leave out the time each call waits for storage to confirm a write. With `toDurableObject`, `toService` and `toQueue`, the dispatcher's counted duration was close to 0 ms. If each call from a delivery were billed for its whole wall time in the tests, 34 to 52 ms, each call would add about $0.06 to a million executions.
- **Sleeps** cost about the same with `inDispatcher`, `toDurableObject` and `toService`, because their cost is rows written (about 7 for each sleep) and not waiting. With `toQueue`, each wake is a new delivery with its own message.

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

### Speed

Medians in milliseconds, with the 90th percentile in brackets, on deployed Workers with the dispatcher in London.

| Measure | `inDispatcher` | `toDurableObject` | `toService` | `toQueue` | Cloudflare Workflows |
| :--- | ---: | ---: | ---: | ---: | ---: |
| Trigger to the first step starting | 21 (30) | 48 (60) | 54 (71) | 454 (688) | 634 (790) |
| Sleep ends to the next step starting | 9.0 (14) | 52 (99) | 53 (66) | 495 (582) | 37 (60) |
| One step to the next step | 0.31 (0.55) | 19 (33) | 18 (25) | 38 (44) | 27 (31) |
| Longest delivery | no limit found (17 minutes run) | no limit found (30 minutes run) | 30 s | 15 minutes | — |

- **Measured** on deployed Workers in December 2026, for the first three rows, with the Queue created in the EU jurisdiction. Each figure comes from 12 to 30 measurements, spread over 3 dispatchers.
- **The last row** comes from separate tests. The Queue's 15 minutes is Cloudflare's documented limit for one consumer invocation. It is not measured.
- **`toDurableObject` and `toService` start from the alarm.** A trigger and the end of a sleep each wait for the dispatcher's alarm before the delivery starts. This adds about 20 to 45 ms, which is most of the difference to `inDispatcher`.
- **A reused instance starts at once.** The dispatcher's call that starts a delivery took 15 ms (90th percentile 28 ms) for an instance of the pool that had run a delivery before, and 206 to 270 ms for a new instance.
- **The Queue's spread is wide.** In another run of the same test, the first step started a median of 724 ms after the trigger. The Queue must be in the dispatcher's jurisdiction, or its consumers can run far from the dispatcher. See [Create the Queue in the dispatcher's jurisdiction](#create-the-queue-in-the-dispatchers-jurisdiction).

## Setup

Every example below uses the same workflow files. They do not change between destinations:

::code-group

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

::

Every Worker needs these settings:

- **`nodejs_compat`** – The package imports `node:events` and `node:crypto`.
- **`new_sqlite_classes`** – The dispatcher's class must be SQLite-backed. A key-value-backed Durable Object has no `ctx.storage.sql`.

A binding that the code reads from `env` and that the Worker does not have throws a `TypeError` that names the binding. In the dispatcher, the first request to the object throws it. In a `WorkflowObject`, `WorkflowService` or queue consumer, each delivery throws it and does not start.

### In the dispatcher

One Worker and one Durable Object class. The dispatcher runs the workflow code itself:

::code-group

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

::

### In a pool of Durable Objects

One Worker and two Durable Object classes. The dispatcher starts each delivery in an instance of the `Workflows` class:

::code-group

```ts [src/worker.ts]
import { DispatcherObject, WorkflowObject, toDurableObject } from "@notation/durable/cloudflare";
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

::

How the `Workflows` instances behave:

- **A pool of instances** – The dispatcher names each instance after its own ID and a slot number, such as `<dispatcher ID>/3`. Each delivery gets the lowest slot that no other delivery holds, so a delivery usually runs in an instance that ran an earlier one. In tests on deployed Workers, the dispatcher's call that starts a delivery took 12 to 20 ms for a reused instance, and 206 to 270 ms for a new one. An idle instance had no invocations and no wall time between deliveries. All the `toDurableObject` destinations of a dispatcher take slot numbers from one shared set, so the pool of one namespace can grow to the sum of their `concurrency`. For a while, the pool can grow beyond that, because the dispatcher can hold one lease more than `concurrency`, and because a claim does not give a delivery the slot of a lease that expired in the same alarm. When a stop aborts an instance, the next delivery in that slot starts in a new instance, which takes about 250 ms. The dispatcher stores each lease's slot on the execution's row, so a new instance of the dispatcher knows which slots are busy. A dispatcher in a jurisdiction creates its instances in the same jurisdiction.
- **Its own isolate** – In a test on a deployed Worker, five steps that waited at the same time ran in five isolates, and none of them ran in the dispatcher's isolate.
- **No storage** – An instance sends each step result, store update and effect to the dispatcher, which writes it to SQLite. The instance writes nothing to its own storage.
- **Kept running by its lease renewals** – The dispatcher's call to start the delivery returns at once, and the instance runs the delivery under `ctx.waitUntil`. The delivery renews its lease every third of `leaseDuration`, which is every 20 s by default. Cloudflare ends a Durable Object call that has had nothing happen in it for 15 minutes, and these renewals are what keep a long step running. In tests on deployed Workers, an instance that ran a timer every 60 s ran a delivery for 30 minutes. Intervals longer than 60 s were not tested, so keep `leaseDuration` of `toDurableObject` at 180 s or less.

### In a stateless Worker, through a service binding

Two Workers. The dispatcher's Worker has no workflow code. It imports only the router's type. The second Worker, `my-app-deliveries`, exports a `WorkflowService` entrypoint and binds the dispatcher's class from the first Worker with `script_name`:

::code-group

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

::

#### The first deploy

On a new account, neither Worker can be deployed first. Cloudflare refuses the dispatcher's Worker because the Worker that its service binding names does not exist (`code: 10143`). Cloudflare refuses the delivery Worker because the script that its Durable Object binding names does not exist (`code: 10061`).

Cloudflare checks only that the Worker named in a service binding exists, and not that it has the entrypoint. So deploy a placeholder under the delivery Worker's name first:

```ts [placeholder.ts]
export default { fetch: () => new Response(null, { status: 404 }) };
```

```sh
npx wrangler deploy placeholder.ts --name my-app-deliveries --compatibility-date 2026-10-15
(cd dispatcher && npx wrangler deploy)
(cd deliveries && npx wrangler deploy)
```

Only the first deploy needs the placeholder. After that, each Worker can be deployed on its own, in any order, and neither config file changes.

**The new delivery code can take about a minute to reach the dispatcher's binding.** In one test, the first call through the binding a few seconds after the last deploy failed with `The RPC receiver does not implement the method`. A minute later it worked. A delivery that fails to start this way is started again after the redelivery delay.

### In a stateless Worker, through a Queue

Two Workers and one Queue. The dispatcher sends one message for each delivery, and the second Worker consumes the Queue with `workflowQueueConsumer`:

::code-group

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

::

The consumer settings matter:

- **`max_batch_timeout: 0`** – A message does not wait for a batch to fill.
- **`max_batch_size` above 1** – Cloudflare adds consumers only when a batch finishes. With a batch size of 1, a step that waits holds back every delivery that the dispatcher sends after it.
- **The messages of one batch run in one invocation**, so they share one CPU limit.

The Queue delivers a message at least once, so a consumer can receive one delivery twice. The dispatcher begins each lease only once, and the second copy runs nothing.

#### Create the Queue in the dispatcher's jurisdiction

**A Queue's consumers run where the Queue is, and only the Queue's jurisdiction moves them.** Each step of a Queue delivery is one call from the consumer to the dispatcher, so the distance between the two is paid on every step.

In tests with a dispatcher in London:

| Queue | Consumers ran in | Time of one call to the dispatcher, median |
| :--- | :--- | ---: |
| Created without a jurisdiction | Los Angeles, Denver, San Jose | 137 ms |
| Created without a jurisdiction, consumer with `placement: { mode: "smart" }` | Los Angeles | 153 ms |
| Created without a jurisdiction, consumer with `placement: { region: "aws:eu-west-2" }` | Dallas, San Jose | 131 ms |
| Created with `--jurisdiction eu` | Vienna, Prague, Milan, Frankfurt, Warsaw | 21 ms |

Placement settings did not move the consumers. Cloudflare's placement docs say that placement only affects `fetch` handlers. So create the Queue yourself, in the jurisdiction of the dispatcher, before the first deploy:

```sh
npx wrangler queues create my-app-deliveries --jurisdiction eu
(cd dispatcher && npx wrangler deploy)
(cd deliveries && npx wrangler deploy)
```

Do not let Wrangler create the Queue. A deploy whose producer binding names a Queue that does not exist creates the Queue without a jurisdiction. `wrangler queues create` offers the jurisdictions `eu`, `us` and `fedramp`.

The Queue setup has no deploy cycle: the dispatcher's Worker needs only the Queue, and the consumer needs the Queue and the dispatcher's Worker.

### A different destination for each workflow

`workflows` also takes a map with one entry for each workflow in the router. Any of the four destinations can be an entry, and TypeScript checks that every workflow in `Router` has an entry.

In this example, `ping` runs in the dispatcher, `settleInvoice` runs in `Workflows` instances, `sendEmail` runs in a service Worker and `renderVideo` runs in a Queue consumer:

```ts [dispatcher/src/worker.ts]
import {
  DispatcherObject,
  WorkflowObject,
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
    sendEmail: toService((env) => env.SEND_EMAIL_SERVICE, { concurrency: 50 }),
    renderVideo: toQueue((env) => env.RENDER_VIDEO_QUEUE),
  },
}) {}

export class Workflows extends WorkflowObject({
  router: { settleInvoice },
  dispatcher: (env) => env.DISPATCHER_DO,
}) {}
```

The `sendEmail` Worker is set up as in [the service setup](#in-a-stateless-worker-through-a-service-binding) with `router: { sendEmail }`, and the `renderVideo` Worker as in [the Queue setup](#in-a-stateless-worker-through-a-queue) with `router: { renderVideo }`. Each Worker bundles only the code of its own workflows.

With a map:

- **A trigger of a workflow without an entry is rejected** with `400 INVALID_EXECUTION_EVENT`, and `step.start` of such a workflow throws a `WorkflowStartError` with code `INVALID_START_PARAMETERS`.
- **Each entry has its own limits**, such as `concurrency: 50` above. Entries that hold the same destination object share its limits.

## Deploying changes

A deploy can stop a running step, which then runs again and counts as one expired delivery. A release of the package that changes `DELIVERY_PROTOCOL` also pauses the executions outside the dispatcher until the dispatcher and the deliveries run the same release. Then they carry on.

### Running steps

A deploy stops the steps that are still running when the old code stops. The old code keeps running for a while first, so short steps finish. A step that is stopped runs again from the start on the new code, after its lease expires. Each of these deliveries counts towards `maxExpiredDeliveries`. See [When a step runs again](#when-a-step-runs-again) and [Limiting redelivery](#limiting-redelivery).

### Upgrading the package across separately deployed Workers

With `toService` and `toQueue`, the dispatcher's Worker and the delivery Worker are deployed separately, so for a while they can run different releases of the package. With `toDurableObject`, both are in one script, but the old `WorkflowObject` instances keep running against the new dispatcher for a while after the deploy.

Every call between the dispatcher and a delivery carries [`DELIVERY_PROTOCOL`](../reference/cloudflare.md#delivery_protocol), a version number in the package. A release changes this number only when it changes these calls, and the changelog says so. When the numbers on the two sides are equal, as they are after most upgrades, the order of the deploys does not matter and no execution pauses.

When the numbers differ, the side that receives a call refuses it:

- **Nothing runs and nothing is written** for the call. A delivery Worker does not start the delivery. The dispatcher does not record a step result or a report from a delivery of the other release, and that delivery stops.
- **The lease is released**, so the execution is delivered again after the redelivery delay. A released lease does not count towards `maxExpiredDeliveries`, so a slow rollout does not fail executions. A Queue consumer acknowledges the message, so the Queue does not retry it.
- **The logs show a [`DeliveryProtocolError`](../reference/cloudflare.md#deliveryprotocolerror)** at error level, with both versions, such as `Delivery protocol mismatch: the dispatcher uses version 2, and the delivery uses version 1`.

So the executions outside the dispatcher pause from the first deploy to the second, and then carry on. The redelivery delay doubles with each refused delivery, up to five minutes, so an execution can wait up to five minutes after the second deploy.

**The order of the two deploys does not matter.** Whichever Worker is deployed first refuses the calls of the other until the other is deployed too. Deploy both one right after the other. With `toDurableObject` there is only one deploy. The deliveries that still run in old instances are refused at their next call, and are delivered again on the new code. A new service binding can take about a minute to reach the new delivery code (see [The first deploy](#the-first-deploy)), and the deliveries that fail to start in that minute are delivered again in the same way.

### Changing a workflow's destination

**Move a workflow to another destination only when none of its deliveries is running.** For example, stop triggering the workflow, wait until its running steps finish, deploy, and then trigger it again. Executions that sleep or wait for a signal hold no lease, so they can stay. A deploy that moves a workflow while its deliveries run can run a step twice, and the second run can overlap the first:

- **From `toDurableObject` to `inDispatcher`**, when another workflow still uses the pool: a new delivery can take the slot of a running delivery and stop it. The step runs again from the start, and the execution's count towards `maxExpiredDeliveries` goes up by one.
- **To a destination with a shorter lease**, such as `toService` after a `leaseDuration` above 105 s: the lease can expire while the old delivery runs. The dispatcher starts a second delivery, and both run the same step at the same time until the old delivery's next call.
- **Any move**: for as long as the old deliveries run, the old destination can run more deliveries than its `concurrency`.

`step.effect` still runs its operation once in all of these cases. A `step.run` body must already be safe to run twice. See [When a step runs again](#when-a-step-runs-again).

The deliveries that run at the time of the deploy behave as follows:

- **A delivery that runs outside the dispatcher keeps running where it started.** Its step results, renewals and report still reach the dispatcher, because the dispatcher checks the lease and not the destination.
- **The new instance of the dispatcher counts these leases against the new destination's `concurrency`** until they end, when the new destination runs outside the dispatcher. The old destination does not count them, so it can hold more deliveries than its `concurrency` for a while.
- **A lease that runs in a `WorkflowObject` instance keeps its slot** until it ends, so no other delivery starts in that instance. This is not so when the workflow moves to `inDispatcher`. Then a workflow that still uses the pool can start a delivery in that instance, which stops the earlier delivery. Its lease expires, and counts towards `maxExpiredDeliveries`.
- **After a move between two `toDurableObject` bindings**, the dispatcher sends the stop for an old lease to the instance in the new namespace. The delivery in the old namespace then stops at the reply to its next call or renewal.
- **A delivery in the dispatcher's isolate stops** when the deploy resets the dispatcher, as in any deploy. When the new destination runs outside the dispatcher, the lease of that delivery counts against the new destination until it expires.
- **A delivery that renews its lease** extends it by the new destination's `leaseDuration`, every third of the old one. If the new lease is shorter than that interval, the lease can expire between renewals, and the execution is delivered again while the old delivery runs.

No execution waits forever: each old lease ends with a report or expires.

### Changing workflow code under running executions

A new delivery replays the finished steps of an execution by their step keys, with the new code. [Changing workflows across deploys](./steps.md#changing-workflows-across-deploys) says what happens when a deploy adds, removes or renames steps. [Child workflows](./child-workflows.md#deploy-changes) and [External effects](./external-effects.md) say what happens when a deploy changes a start request or an effect. On Cloudflare, the code that runs is the code in the Worker of the workflow's destination, so a change to a workflow takes effect when that Worker is deployed.

### Gradual deployments

Gradual deployments of Cloudflare are not tested with this package. During a gradual deployment, two versions of the delivery Worker run at the same time, and Cloudflare chooses the version for each call. If the two versions have the same `DELIVERY_PROTOCOL`, this changes nothing. If they differ, the starts that reach the version that does not match the dispatcher are refused and delivered again, each time after a longer delay. Executions do not fail, but they slow down until the deployment reaches 100%. So deploy a release that changes `DELIVERY_PROTOCOL` to 100% at once.

## Limits of each destination

Each destination takes its limits as its last argument, such as `toService(binding, { concurrency: 50 })`:

| Option | Default | Meaning |
| :--- | :--- | :--- |
| `concurrency` | 10 | The most deliveries of this destination that hold a lease at once |
| `leaseDuration` | 60 s. `toService` does not take this option: its lease is 35 s | How long a lease lasts unless the delivery renews it |
| `maxExpiredDeliveries` | `toService`: 3. Others: no limit | The deliveries of one execution in a row that may end with an expired lease before the execution fails. See [Limiting redelivery](#limiting-redelivery) |

The classes that run deliveries in a stateless Worker take `handOverAfter`:

| Option | On | Default | Must be under |
| :--- | :--- | :--- | :--- |
| `handOverAfter` | `WorkflowService` | 15 s | 30 s |
| `handOverAfter` | `workflowQueueConsumer` | 10 minutes | 15 minutes |

How each destination starts, renews and ends a delivery:

|  | `inDispatcher` | `toDurableObject` | `toService` | `toQueue` |
| :--- | :--- | :--- | :--- | :--- |
| Start | A function call | One call to a `WorkflowObject` instance, carrying the event and the step records | One call to the `WorkflowService` entrypoint, carrying the event and the step records | One message, carrying the lease. The consumer calls the dispatcher to begin the delivery and get the event and the step records |
| Lease | 60 s, renewed every 20 s | 60 s, renewed every 20 s | 35 s, not renewed | 60 s, renewed every 20 s |
| Hand-over | None | None | After 15 s | After 10 minutes |
| Cloudflare stops the delivery | When the dispatcher is reset | When the instance is reset | 30 s after the start | After 15 minutes |
| Isolate | The dispatcher's | One for each delivery in flight | Shared by the deliveries from one dispatcher | Shared by the messages of a batch |

### Hand-over

Cloudflare stops a service delivery 30 s after the call that started it, and a Queue delivery after 15 minutes. So these deliveries end themselves before that, at a step boundary:

1. The delivery has run for `handOverAfter`.
2. Before it starts the next step that has no finished record, it ends with the outcome "suspended until now".
3. The dispatcher sets its alarm, claims the execution again when the alarm fires, and starts a new delivery.
4. The new delivery replays the recorded steps and carries on.

This is how a workflow with many short steps runs for longer than 30 s as service deliveries.

What a step can rely on as a service delivery, with the default `handOverAfter` of 15 s:

- **Under 15 s** – Always finishes. A delivery that has run for 15 s hands over before it starts another step, so every step has at least 15 s.
- **15 to 30 s** – Can finish, and can run twice. If Cloudflare stops the delivery during the step, the next delivery starts with that step and gives it the full 30 s.
- **Over 30 s** – Never finishes. After three deliveries end this way, the execution fails with a `DeliveryLimitError` whose message says to give the workflow another destination, such as `toQueue` or `toDurableObject`.

### Shared limits of a service Worker

All the deliveries that one dispatcher sends to one service Worker run in one or two isolates. They share two things:

- **The isolate's thread** – A delivery that computes for 1.5 s without awaiting delays the other deliveries in its isolate by 1.5 s. Each delivery still has its own CPU limit: a delivery that exceeded it was stopped, and the others finished.
- **Outbound requests** – The deliveries from one dispatcher to one Worker can have 8 requests waiting for a response at once. The other requests wait until one of these ends. A second dispatcher gets its own 8, and so does a second Worker: in tests, two dispatchers had 16 requests open at once in one isolate.

So a workflow whose steps make many slow requests at once belongs in another Worker, in another destination, or under more than one dispatcher.

## Triggering executions

The dispatcher serves the same routes as [`createRoutes`](./http-server.md) under `basePath`: `/trigger`, `/poll`, `/wait`, `/list`, `/events` and `/cancel`. Triggering is the same for every destination.

The Worker forwards every request to the dispatcher, so without middleware anyone who can reach the Worker's URL can start workflows, read every execution's params and results with `/list`, and cancel executions. Add `middleware` and `observationMiddleware`, such as `requireUser` and `ownExecutionsOnly` from [HTTP Server](./http-server.md#auth-and-execution-privacy):

```ts [src/worker.ts]
export class Dispatcher extends DispatcherObject<Router>({
  workflows: toDurableObject((env) => env.WORKFLOW_DO),
  basePath: "/durable",
  middleware: [requireUser], // runs on /trigger
  observationMiddleware: [ownExecutionsOnly], // runs on /poll, /wait, /list, /events and /cancel
}) {}
```

The [HTTP SDK](./http-sdk.md) calls the routes over the public URL, or from another Worker through the dispatcher's stub by passing `fetch`:

```ts [src/signup.ts]
import { createHttpSdkFactory } from "@notation/durable/client";
import type { Router } from "./workflows/router";

const createSdk = createHttpSdkFactory<Router>();

export async function signup(env: Env, email: string, sessionToken: string) {
  const dispatcher = env.DISPATCHER_DO.getByName("default");
  const sdk = createSdk({
    url: "http://workflows/durable", // only the path is used
    fetch: (input, init) => dispatcher.fetch(input, init),
    fetchOptions: { headers: { Authorization: `Bearer ${sessionToken}` } },
  });

  return sdk.trigger({ workflowId: "onboarding", params: { email } });
}
```

A request through the stub still runs the dispatcher's middleware, so it needs the same credentials as a request from outside.

The dispatcher's class extends `DurableObject` from `cloudflare:workers`, so a subclass can add RPC methods. They can call the [local SDK](./local-sdk.md) on `this.durable.runtime`:

```ts [src/worker.ts]
import { createLocalSdk } from "@notation/durable";

export class Dispatcher extends DispatcherObject<Router>({
  workflows: toDurableObject((env) => env.WORKFLOW_DO),
  basePath: "/durable",
}) {
  startOnboarding(email: string) {
    const sdk = createLocalSdk<Router>(this.durable.runtime, { invoker: this.durable.invoker });
    return sdk.trigger({ workflowId: "onboarding", params: { email } });
  }
}
```

Another Worker then calls `env.DISPATCHER_DO.getByName("default").startOnboarding(email)`. The local SDK writes to the runtime directly and runs no middleware. Any write to the runtime, from a route or from the local SDK, sets the alarm, and the deliveries start, so there is nothing else to call.

## When the dispatcher claims

The dispatcher does not poll. After every write, such as a trigger, a cancel, a store commit, an effect settlement or a step result, it makes sure in the same turn that its alarm covers the earliest time any execution is due. It also does this when a delivery settles and frees a slot.

When it claims depends on the destination:

- **Outside the dispatcher** (`toDurableObject`, `toService`, `toQueue`) – Only the alarm handler claims, in its first turn, and it calls `start` for each lease before it waits for anything. It does not claim again in the same run, and it does not wait for the start calls to return. A write or a freed slot only sets the alarm, one millisecond ahead when an execution is due and its destination has a free slot. [How a delivery runs](#how-a-delivery-runs) says why.
- **`inDispatcher`** – The dispatcher claims what is due in the same turn as the write, and claims again when a delivery settles. These deliveries make no calls back to the dispatcher, so they cannot make a chain of calls deeper.

Cloudflare bills each alarm write as a row written, so the dispatcher writes the alarm only when it has to:

- **An execution that is due now, outside the dispatcher** – The dispatcher sets the alarm one millisecond ahead. An alarm that is already due covers it, so many writes in a row share one alarm write. The alarm handler then claims, and writes the alarm once, to the end of the lease. The claim itself does not write the alarm.
- **An execution that is due now, with `inDispatcher`** – The dispatcher claims it at once, and needs the alarm only in case it stops first. It sets the alarm one lease ahead, which is also where the alarm must be while the delivery runs.
- **An execution that is due while every slot is busy** – A destination outside the dispatcher cannot claim before one of its leases ends, so the dispatcher sets the alarm to the end of the earliest lease. A delivery that settles before then frees a slot, and the dispatcher sets the alarm one millisecond ahead. With `inDispatcher`, the dispatcher sets the alarm to the current time, and the alarm handler waits for the deliveries in the dispatcher. If a destination outside the dispatcher can claim while the handler waits, because of a write or because its claim time has come, the handler returns, so that the next alarm can claim for it.
- **An execution that is due later** – The dispatcher sets the alarm to that time.
- **Nothing left to claim** – The dispatcher leaves an alarm that is at most a lease ahead. The alarm fires once, finds nothing, and sets no other alarm. That call to `alarm` costs less than the write that would delete the alarm, and an execution that arrives before it fires needs no alarm write. The dispatcher deletes an alarm that is further ahead.

With `inDispatcher`, a delivery can run for longer than one alarm handler. Cloudflare stops an alarm handler after 15 minutes, so `alarm` returns after five minutes and the delivery carries on. In a test on a deployed Worker, a 17-minute step finished on its first attempt with no requests to the dispatcher.

## When a step runs again

`step.run` runs a step body at least once on every host. If a delivery stops while a step is running, the step does not finish. Its lease expires, and the next delivery replays the steps that finished and **runs the interrupted step from the start**. [Running a Server](./running-a-server.md#graceful-shutdown) describes this for a server crash on Bun and Node.

So the practice is the same on every host: **write every `step.run` body so that running it twice is safe.** Use [`step.effect`](./external-effects.md) for an operation that must not happen twice, such as charging a card.

On Cloudflare, a step is interrupted in these situations:

| Event | Steps that run again |
| :--- | :--- |
| A deploy | The steps that are still running when the old code stops. The old code keeps running for a while first, so short steps finish |
| Cloudflare resets the isolate that runs a delivery | The steps that the delivery was running. When only the dispatcher is reset, a delivery outside it carries on and calls the new instance of the dispatcher |
| A delivery exceeds the CPU limit | The step that was running in that delivery. See [CPU-bound steps](#cpu-bound-steps) |
| A service delivery runs for 30 s, or a Queue delivery for 15 minutes | The step that was running. See [Hand-over](#hand-over) |

An interrupted step starts again after its lease expires and the redelivery delay passes. With the default 60-second lease, the next attempt starts about a minute after the interruption. With `toService`, it starts about 35 s after the interrupted delivery started, plus the redelivery delay.

For example, in a test on a deployed Worker with `toDurableObject`, `wrangler deploy` finished 28 seconds into a step:

- **Steps of 60 and 180 seconds** finished on the old code, on their first attempt.
- **Steps of 600 seconds** stopped about 295 seconds after the deploy. They ran again from the start on the new code. Each of those step functions started twice and finished once.

No request to the dispatcher failed during the deploy. These times come from one test, so do not rely on the old code running for a fixed time after a deploy.

## Stopping a delivery

A delivery must stop when its lease is lost, such as after a forced cancellation with `sdk.cancel(id, { force: true })`. The execution is `cancelled` at once in every destination. What happens to a step function that is still running depends on the destination:

| Destination | What stops the delivery | A step function that is waiting |
| :--- | :--- | :--- |
| `inDispatcher` | The delivery's signal aborts at its next lease renewal | Runs to its end |
| `toDurableObject` | The dispatcher stops the delivery in its instance when it learns that the lease is lost, at the latest at the delivery's next renewal. The instance then aborts. The dispatcher does not wait for the stop. It can give the slot of a lost or cancelled lease to the next delivery at once, and the slot of an expired lease from the next alarm on. That start also aborts the earlier delivery's signal. The instance also stops the delivery itself when a reply from the dispatcher says so | Stops at the `await` it is waiting on |
| `toService` | The dispatcher cannot reach the delivery. The reply to the delivery's next call says that the lease is lost or cancelled, and the delivery stops | Runs to its end, and its result is not written |
| `toQueue` | As `toService`. The delivery also renews its lease every 20 s, and a renewal's reply stops it | Runs to its end, and its result is not written |

For example, `sdk.cancel(id, { force: true })` during a `step.run("charge", …)` that is waiting for a `fetch` ends the execution `cancelled`. With `toDurableObject`, the code after the `await` never runs. The payment service may still process the request that was already sent.

Two limits apply to `toDurableObject`:

- **The instance can be aborted as late as the delivery's next lease renewal.** The step can carry on for up to a third of the lease duration: 20 seconds with the default lease.
- **A step in a synchronous loop is not waiting**, so the abort reaches it only when the loop ends or the delivery exceeds the CPU limit.

## CPU-bound steps

A step is CPU-bound when it computes for a long time without awaiting I/O, for example when it parses a large file in a loop. Time that a step spends waiting for `fetch`, a timer or another service is not CPU time. So a step that waits ten minutes for an API is not CPU-bound.

Cloudflare gives each invocation 30 seconds of CPU time by default. The limit counts every step function that the delivery runs, one after another, until the delivery ends.

**Where the limit applies depends on the destination.** With `inDispatcher`, every delivery shares the dispatcher's limit, so one CPU-bound step resets the dispatcher and every delivery in it. With the other destinations, a delivery that passes the limit stops only itself. A Queue batch is one invocation, so the deliveries in one batch share a limit.

In a test on a deployed Worker, one step spun past the CPU limit next to five steps that waited two minutes, with `maxExpiredDeliveries: 3`:

| | `toDurableObject` | `inDispatcher` |
| :--- | :--- | :--- |
| The five waiting executions | All `completed`, and each step function started once | All `failed` with `DeliveryLimitError`, after three deliveries each |
| The CPU-bound execution | `failed` with `DeliveryLimitError` | `failed` with `DeliveryLimitError` |
| Requests to the dispatcher, sent one after another | 145 sent, and none took over 2 seconds | 26 sent, and two of them took 35 and 37 seconds |
| Instances of the dispatcher that Cloudflare started | 1 | 7 |

What to do depends on the step:

- **Several steps that together pass the limit** need no change. The steps that finished are not run again, so each delivery carries on from the last finished step. In a test on a deployed Worker, six steps of about 10 seconds of CPU time each completed in 89 seconds with one reset, and only the step that the reset interrupted ran twice.
- **One step that needs more than 30 seconds** needs a higher limit, in the Worker that runs the delivery. The maximum is five minutes:

  ```jsonc [wrangler.jsonc]
  {
    "limits": { "cpu_ms": 300000 }
  }
  ```

  With this limit, steps that spun for 53 and 279 seconds finished on their first attempt in tests on a deployed Worker with `toDurableObject`.
- **One step that needs more than five minutes** cannot run in a Worker. Run the computation in another service, and call it from the step.
- **A step that passes the limit on every attempt** is delivered again until `maxExpiredDeliveries` ends its execution. See [Limiting redelivery](#limiting-redelivery).

## Limiting redelivery

By default the dispatcher delivers an execution again every time its lease expires. The delay before each new delivery doubles from one second up to five minutes. After a deploy or a reset this is what recovers the execution, because the next delivery finishes the step.

The default does not help a step that passes the CPU limit on every attempt, or a service step that needs more than 30 s. That step is delivered again about every five minutes for as long as the execution exists. `toService` has a default limit of 3 for this reason.

`maxExpiredDeliveries` sets how many consecutive deliveries of one execution may end with an expired lease. It is an option of the destination:

```ts [src/worker.ts]
export class Dispatcher extends DispatcherObject<Router>({
  workflows: toDurableObject((env) => env.WORKFLOW_DO, { maxExpiredDeliveries: 10 }),
}) {}
```

The claim that would reach the limit records the execution `failed` with a `DeliveryLimitError`, and no workflow code runs. A completed step or a suspension resets the count, so only an execution that makes no progress reaches the limit. A hand-over is a suspension, so it resets the count too.

**Choose a limit with deploys in mind.** A CPU reset adds one to the count of the execution whose delivery was reset, and to no other. A deploy adds one to the count of every execution that has a step running at that moment. An execution with one long step can meet several deploys during that step, so set the limit above the number of deploys that your longest step is likely to meet.

## Capacity

One dispatcher holds every execution in one database, and claims every delivery:

| Limit | Value |
| :--- | :--- |
| Deliveries at once | `concurrency` of each destination, 10 by default |
| Throughput | A three-minute test on a deployed Worker, with deliveries in Durable Objects and a dispatcher that waited for each one, kept up with 50 triggers per second: executions finished a median of 0.4 seconds and at most 4.6 seconds behind schedule. At 100 per second it fell behind, with a median of 13 seconds. With `inDispatcher`, a two-minute test kept up with 100 per second, a median of 25 ms behind. A burst of 1,000 three-step executions at the default `concurrency` finished in 10 s with `inDispatcher`, 30 s with `toDurableObject`, 25 to 30 s with `toService`, and 56 to 66 s with `toQueue`. See [How a delivery runs](#how-a-delivery-runs) |
| Storage | Cloudflare limits a SQLite-backed Durable Object to 10 GB. Finished executions stay in the database. A one-hour test stored about 1.3 KB per execution |

For more throughput or storage, use more than one dispatcher. Each name of the dispatcher's class is an independent dispatcher, with its own records, alarm and limits, so the Worker's `fetch` handler can choose one for each tenant with `env.DISPATCHER_DO.getByName(tenantId)`. Every delivery carries the ID of the dispatcher that claimed it, so one `WorkflowService` Worker or Queue consumer serves any number of dispatchers.

Two things do not cross dispatchers: a child workflow runs in its parent's dispatcher, and `/list` reads one dispatcher. Executions in different dispatchers cannot join each other or share stores.
