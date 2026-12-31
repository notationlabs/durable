# Cloudflare Execution

Notation Durable runs on Cloudflare Workers by storing [execution]{term} records in a SQLite-backed Durable Object (the **dispatcher**) and running workflow code in one of four **destinations**: inside the dispatcher, in a pool of Durable Objects, in a stateless Worker over a service binding, or in a stateless Worker consuming a Queue. Workflow and router files stay identical to Bun/Node across every destination.

To execute workflow code on [Bun/Node](./bun-and-node.md) while coordinating state on Cloudflare, see [Cloudflare Coordination](./cloudflare-coordination.md).

## Quick setup

Install `@notation/durable`:

```sh [Terminal]
@pm.add("@notation/durable")
```

Start with `inDispatcher`, which runs both the dispatcher and workflow code inside one Durable Object. Every Worker using `@notation/durable/cloudflare` requires the `nodejs_compat` compatibility flag, and the dispatcher class requires a `new_sqlite_classes` migration:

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

```ts [src/workflows/router.ts]
import { createWorkflowRouter } from "@notation/durable";
import { onboarding } from "./onboarding";

export const router = createWorkflowRouter({ onboarding });
export type Router = typeof router;
```

```ts [src/workflows/onboarding.ts]
import { workflow } from "@notation/durable";
import { sendEmail } from "../email";

export const onboarding = workflow<{ email: string }, void>(async function* (step, event) {
  yield* step.run("send-welcome", () => sendEmail(event.params.email, "Welcome"));
  yield* step.delay("wait", 3_000);
  yield* step.run("send-tips", () => sendEmail(event.params.email, "Three tips"));
});
```

```ts [src/email.ts]
export async function sendEmail(to: string, subject: string) {
  console.log(`Sending "${subject}" to ${to}`);
}
```

::

Start the Worker on your computer:

```sh [Terminal]
@pm.dlx("wrangler dev")
```

In another terminal, start the workflow:

```sh [Terminal]
curl http://localhost:8787/trigger \
  -H "content-type: application/json" \
  -d '{"workflowId":"onboarding","params":{"email":"ada@example.com"}}'
```

```json output
{"executionId":"cb73563c-7040-442d-a68b-17bf11ca4d47","status":"accepted"}
```

The first terminal shows the welcome email at once, and the tips email three seconds later.

> [!CAUTION]
> **Add authentication before you deploy**
>
> This Worker has no middleware. After you deploy it, anyone who can reach its URL can start, read and cancel executions. See [Triggering executions](#triggering-executions).

If a Worker is missing a binding that Durable reads from `env`, Durable throws a `TypeError` naming the missing binding on the first request or delivery.

### How a delivery runs

When an execution becomes due, the dispatcher claims a [lease]{term}, hands the [delivery]{term} to its destination, and returns without waiting for remote workflow code to finish:

```mermaid [Cloudflare delivery flow]
sequenceDiagram
  participant D as Dispatcher (DO)
  participant W as Destination
  D->>D: Claim due execution & write lease
  D->>W: Start delivery with event and step records
  W->>D: Write each step result
  W->>D: Report outcome (completed, failed, cancelled, suspended)
  D->>D: Set alarm for next due time or lease expiry
```

Each delivery receives the execution's recorded step results at startup, so finished steps replay locally without extra calls to the dispatcher. While a remote delivery runs, the dispatcher stays active only while handling step writes and the final outcome report.

## Choosing a destination

Every destination uses the same workflow code. Start with `inDispatcher`, then move individual workflows to another destination when their workload requires isolation, wall-time savings, or forced abort behavior:

| Destination | Best suited for |
| :--- | :--- |
| `inDispatcher` | Fast, low-latency workflows whose steps do not wait long or risk hitting the CPU limit |
| `toDurableObject` | Long-running steps, isolated CPU limits per delivery, or forced cancellation that aborts awaiting steps |
| `toService` | Workflows with many short I/O steps under 15 s where avoiding Durable Object wall-time billing lowers cost |
| `toQueue` | Steps that wait longer than 15 s up to 15 minutes without paying Durable Object wall-time billing |

The destinations differ in these ways:

::table{open stack}

| | `inDispatcher` | `toDurableObject` | `toService` | `toQueue` |
| :--- | :--- | :--- | :--- | :--- |
| Longest step | No fixed limit | No fixed limit, or about 16 min on the [Free plan](#the-connection-to-the-dispatcher) | 30 s | 15 min |
| Billed while a step waits | :yes[Yes]{red} | :yes[Yes]{red} | :no[No]{green} | :no[No]{green} |
| CPU limit stops | Dispatcher and all its deliveries | One delivery | One delivery | One batch |
| Extra setup | None | 1 Durable Object class | 1 Worker | 1 Worker, 1 Queue |

::

Durable Objects are billed for the time they are active, and stateless Workers only for the CPU time they use.

`inDispatcher` starts steps immediately. `toDurableObject` and `toService` start from the dispatcher's alarm. `toQueue` starts more slowly, because the message goes through a Queue first.

A workflow can run for longer than the time limit of `toService` or `toQueue`. Both hand over to a new delivery between steps before the limit, so only a single step has to fit within it.

## Destinations

### Durable Object pool

`toDurableObject` runs each delivery in an instance of a `WorkflowObject` class inside the same Worker. Both classes require `new_sqlite_classes` in `wrangler.jsonc`:

::code-group

```ts [src/worker.ts]
import { DispatcherObject, WorkflowObject, toDurableObject } from "@notation/durable/cloudflare";
import { router, type Router } from "./workflows/router";

export class Dispatcher extends DispatcherObject<Router>({
  workflows: toDurableObject((env) => env.WORKFLOW_DO),
}) {}

export class Workflows extends WorkflowObject({ router }) {}

// Each delivery calls the dispatcher through this class.
export { DispatcherConnection } from "@notation/durable/cloudflare";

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

Each `Workflows` instance runs in its own isolate and writes no local storage; all step results go to the dispatcher. The dispatcher reuses instances from a slot-numbered pool in the same jurisdiction as the dispatcher, and idle instances incur no duration charges.

Deliveries renew their leases every third of `leaseDuration`, which also keeps long-waiting steps alive past Cloudflare's 15-minute inactivity timeout. Keep `leaseDuration` at 180 s or less so renewals fire regularly.

### Service binding

`toService` splits the deployment into two Workers: a dispatcher Worker that imports only the router type, and a stateless delivery Worker exporting a `WorkflowService` entrypoint:

::code-group

```ts [dispatcher/src/worker.ts]
import { DispatcherObject, toService } from "@notation/durable/cloudflare";
import type { Router } from "@my-app/workflows/router";

export class Dispatcher extends DispatcherObject<Router>({
  workflows: toService((env) => env.WORKFLOW_SERVICE),
}) {}

// Each delivery calls the dispatcher through this class.
export { DispatcherConnection } from "@notation/durable/cloudflare";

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

export class Workflows extends WorkflowService({ router }) {}

export default { fetch: () => new Response(null, { status: 404 }) };
```

```jsonc [deliveries/wrangler.jsonc]
{
  "name": "my-app-deliveries",
  "main": "src/worker.ts",
  "compatibility_date": "2026-10-15",
  "compatibility_flags": ["nodejs_compat"]
}
```

::

#### First deploy

The dispatcher's service binding names the delivery Worker, so deploy the delivery Worker first:

```sh [Terminal]
(cd deliveries && npx wrangler deploy)
(cd dispatcher && npx wrangler deploy)
```

Subsequent deploys work in any order. After a deploy, new service entrypoint methods can take up to a minute to propagate; any delivery that fails to start during propagation is retried automatically.

#### A Worker for each delivery

`toService` calls its function for every delivery. The second argument has the dispatcher's `ctx`, the `workflowId` and the `executionId`, so the function can choose where the delivery runs. For example, a [Worker Loader](https://developers.cloudflare.com/dynamic-workers/) can run each delivery in a new isolate, with code that the dispatcher has stored:

```ts [dispatcher/src/worker.ts]
export class Dispatcher extends DispatcherObject<Router>({
  workflows: toService((env, { ctx }) => {
    const worker = env.LOADER.get(crypto.randomUUID(), () => ({
      compatibilityDate: "2026-10-15",
      compatibilityFlags: ["nodejs_compat"],
      mainModule: "worker.js",
      modules: ctx.storage.kv.get("modules"),
      globalOutbound: null,
    }));
    return worker.getEntrypoint("Workflows");
  }),
}) {}
```

`worker.js` exports a `WorkflowService` class called `Workflows`. The isolate has no bindings and no network access, apart from the connection to its dispatcher.

- **Use `LOADER.get` with a new ID.** The new ID gives each delivery a new isolate, which takes time to start. In local development, a Worker from `LOADER.load` stops when the dispatcher is reset, so its delivery is lost and runs again after the lease expires.
- **Return the Worker synchronously.** The dispatcher must start every delivery before it waits for any I/O.

#### Service limits and hand-over

Cloudflare stops a service delivery 30 s after startup. By default, `WorkflowService` hands over at the next step boundary after `handOverAfter` (15 s), suspending the execution so a fresh delivery replays finished steps and continues:

- **Steps under 15 s** – Complete within a single delivery.
- **Steps between 15 s and 30 s** – Can complete, or be stopped by Cloudflare and re-run on the next delivery with a full 30 s window.
- **Steps over 30 s** – Never finish on `toService`. After 3 expired deliveries by default, the execution fails with `DeliveryLimitError`.

Deliveries from one dispatcher to one service Worker share an isolate thread and a pool of 8 concurrent outbound requests. Move workflows that make many concurrent slow requests to another Worker, another destination, or multiple dispatchers.

### The connection to the dispatcher

A delivery of `toDurableObject` or `toService` runs outside the dispatcher, and calls it to save steps and to report the outcome. The dispatcher sends a new `DispatcherConnection` with each delivery for these calls, so the class or Worker that runs the delivery needs no binding to the dispatcher.

The connection reaches only the dispatcher that sent it. It has only the methods that a delivery needs, so workflow code cannot call the dispatcher's `fetch`, `alarm` or your own RPC methods through it. It always uses the lease of the delivery that it came with, whichever lease the caller sends. So the code cannot report an outcome for another delivery, or renew its lease.

Workflow code that you do not trust can still use everything that a workflow can use in that dispatcher. It can read and write every store, start any workflow and join any execution. Except for step calls, the dispatcher does not check which execution such a call names, so the code can also save a store update as a step of another execution. To run such code:

- **Give it a dispatcher of its own**, for example one for each customer.
- **Run it in an isolate of its own**, such as [a new isolate for each delivery](#a-worker-for-each-delivery). A `WorkflowService` Worker and a `WorkflowObject` instance run many deliveries one after another. Code that runs there can change globals or classes, and so take the connection of a later delivery.

Each call through the connection counts as a subrequest of the delivery. On the Workers Paid plan, a delivery can make 10,000 subrequests by default. On the Workers Free plan, a delivery can make 50 subrequests, and the `fetch` calls of its steps count towards the same limit. A delivery that needs more stops without a report. After its lease expires, a new delivery continues from the last finished step, so a single step that needs more than 50 subrequests never finishes. Lease renewals count too, so with the default `leaseDuration`, a step of `toDurableObject` that runs for longer than about 16 minutes never finishes on the Free plan.

### Queue consumer

`toQueue` sends one Queue message per delivery, and a stateless consumer Worker runs it with `workflowQueueConsumer`:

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

Configure the Queue consumer carefully:

- **`max_batch_timeout: 0`** – Starts deliveries immediately instead of waiting for a batch to fill.
- **`max_batch_size` above 1** – Prevents a single waiting step from blocking subsequent deliveries, because Cloudflare scales consumers only when batches complete.
- **Shared batch CPU** – All messages in one batch execute in the same invocation and share one CPU limit.
- **Duplicate messages** – Queues deliver at least once, and the dispatcher starts each lease at most once so duplicate messages become no-ops.

Cloudflare stops a Queue consumer invocation after 15 minutes. By default, `workflowQueueConsumer` hands over at the next step boundary after `handOverAfter` (10 minutes) so longer workflows continue in a new delivery.

#### Queue jurisdiction

Queue consumers run in the Queue's jurisdiction, and Worker placement settings do not move them. Because every step writes back to the dispatcher, create the Queue explicitly in the dispatcher's jurisdiction before the first deploy rather than letting Wrangler auto-create a default Queue:

```sh [Terminal]
npx wrangler queues create my-app-deliveries --jurisdiction eu
(cd dispatcher && npx wrangler deploy)
(cd deliveries && npx wrangler deploy)
```

`wrangler queues create` supports `eu`, `us`, and `fedramp` jurisdictions.

### Routing per workflow

Pass a map to `workflows` to assign each workflow to a different destination. TypeScript verifies that every workflow in `Router` has an entry:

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

export class Workflows extends WorkflowObject({ router: { settleInvoice } }) {}

export { DispatcherConnection } from "@notation/durable/cloudflare";
```

Each delivery Worker bundles only the workflows it runs. Triggering a workflow omitted from the map fails with `INVALID_EXECUTION_EVENT` on HTTP and local SDK calls, or `WorkflowStartError` with code `INVALID_START_PARAMETERS` from `step.start`. Separate map entries enforce independent limits, while entries sharing the same destination object share its limits.

## Triggering executions

The dispatcher serves the standard HTTP routes from [`createRoutes`](../core/http-server.md) under `basePath`. Protect public Worker endpoints with `middleware` and `observationMiddleware` as described in [HTTP Server](../core/http-server.md#auth-and-execution-privacy):

```ts [src/worker.ts]
export class Dispatcher extends DispatcherObject<Router>({
  workflows: toDurableObject((env) => env.WORKFLOW_DO),
  basePath: "/durable",
  middleware: [requireUser],
  observationMiddleware: [ownExecutionsOnly],
}) {}
```

Call the dispatcher from another Worker through the [HTTP SDK](../core/http-sdk.md) by forwarding `fetch` to the Durable Object stub:

```ts [src/signup.ts]
import { createHttpSdkFactory } from "@notation/durable/client";
import type { Router } from "./workflows/router";

const createSdk = createHttpSdkFactory<Router>();

export async function signup(env: Env, email: string, sessionToken: string) {
  const dispatcher = env.DISPATCHER_DO.getByName("default");
  const sdk = createSdk({
    url: "http://workflows/durable",
    fetch: (input, init) => dispatcher.fetch(input, init),
    fetchOptions: { headers: { Authorization: `Bearer ${sessionToken}` } },
  });

  return sdk.trigger({ workflowId: "onboarding", params: { email } });
}
```

Requests forwarded to `dispatcher.fetch` still run `middleware` and `observationMiddleware`. To bypass HTTP middleware for trusted internal callers, add RPC methods to your `Dispatcher` subclass using the [local SDK](../core/local-sdk.md) on `this.durable.runtime`:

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

Any write through an HTTP route or the local SDK schedules the dispatcher's alarm automatically.

## Limits and reliability

Pass destination limits as the final argument to any destination helper, such as `toService(binding, { concurrency: 50 })`:

| Option | Description |
| :--- | :--- |
| `concurrency` | Maximum deliveries for this destination holding a lease simultaneously |
| `leaseDuration` | Lease lifetime in milliseconds unless renewed |
| `maxExpiredDeliveries` | Consecutive expired deliveries allowed before failing the execution with `DeliveryLimitError` |

`concurrency` defaults to 10. `leaseDuration` defaults to 60 seconds (renewed every third of the lease) and is fixed at 35 seconds without renewal on `toService`. `maxExpiredDeliveries` defaults to 3 on `toService` and unlimited on the other destinations.

### Step retries and idempotency

`step.run` executes at least once on every host. When a delivery stops mid-step, its lease expires and the next delivery replays finished steps before running the interrupted step from the start:

| Interruption | Effect on running steps |
| :--- | :--- |
| Worker deploy | Steps still running when the old isolate stops re-run on the new code |
| Isolate reset | Interrupted steps re-run; a dispatcher reset does not interrupt remote deliveries |
| CPU limit exceeded | The delivery stops and its running step re-runs after lease expiry |
| Delivery time limit | `toService` stops at 30 s and `toQueue` at 15 minutes; the running step re-runs |

Write every `step.run` body to be safe when executed more than once, and use [`step.effect`](../core/external-effects.md) for side effects that must happen once.

### Cancellation

Forced cancellation (`sdk.cancel(id, { force: true })`) marks the execution `cancelled` immediately across all destinations, while in-flight step behavior depends on the destination:

| Destination | Behavior of an awaiting step |
| :--- | :--- |
| `inDispatcher` | Delivery signal aborts at the next lease renewal; the running step finishes without writing |
| `toDurableObject` | Instance aborts on stop notification or next renewal, stopping the step at its current `await` |
| `toService` | Delivery stops at its next step call; the running step finishes without writing |
| `toQueue` | Delivery stops at its next step call or lease renewal; the running step finishes without writing |

With `toDurableObject`, an abort arrives at the latest on the next lease renewal (every 20 s by default), and synchronous loops without `await` cannot be interrupted until they yield or hit the CPU limit.

### CPU-bound steps

Cloudflare grants each Worker invocation 30 s of CPU time by default (time spent awaiting `fetch` or timers does not count as CPU time). With `inDispatcher`, all concurrent deliveries share the dispatcher's CPU limit, so one CPU-bound step resets the dispatcher and every active delivery. With `toDurableObject`, `toService`, and `toQueue`, a CPU-limit reset stops only the offending delivery (or Queue batch).

Raise the limit up to 5 minutes in `wrangler.jsonc` for Workers running CPU-heavy steps:

```jsonc [wrangler.jsonc]
{
  "limits": { "cpu_ms": 300000 }
}
```

Multiple shorter steps that together exceed the CPU limit require no special handling because finished steps are not re-run after a reset. Steps needing more than 5 minutes of continuous CPU time must call an external compute service.

### Limiting redelivery

By default, expired leases redeliver with exponential backoff from 1 s up to 5 minutes. Set `maxExpiredDeliveries` to fail executions that repeatedly exceed CPU or duration limits instead of retrying indefinitely:

```ts [src/worker.ts]
export class Dispatcher extends DispatcherObject<Router>({
  workflows: toDurableObject((env) => env.WORKFLOW_DO, { maxExpiredDeliveries: 10 }),
}) {}
```

Completing a step, suspending, or handing over resets the consecutive expired-delivery counter. Because deploys can interrupt long-running steps and count as expired deliveries, set `maxExpiredDeliveries` above the number of deploys a single long step might span.

## Deploying changes

### Package upgrades across Workers

Every call between the dispatcher and a remote delivery carries [`DELIVERY_PROTOCOL`](../reference/cloudflare.md#delivery_protocol). Most package releases keep the same protocol version, so you can deploy dispatcher and delivery Workers in any order with zero interruption.

When a release increments `DELIVERY_PROTOCOL` (noted in the changelog), mismatched Workers refuse each other's calls, log [`DeliveryProtocolError`](../reference/cloudflare.md#deliveryprotocolerror), and release the lease without incrementing `maxExpiredDeliveries`. Executions pause between the two deploys and resume once both Workers run the same release, so deploy both Workers back to back at 100% rather than using gradual deployments.

### Changing a workflow's destination

Moving a workflow to a different destination in a deploy does not interrupt remote deliveries already in flight. Those deliveries continue writing results and renewing leases against the dispatcher until they finish or expire, while new claims route to the new destination.

### Changing workflow code

New deliveries replay recorded steps by step key against the deployed code in the workflow's destination Worker. See [Changing workflows across deploys](../core/steps.md#changing-workflows-across-deploys) for step-evolution rules.

## Scaling and capacity

One dispatcher stores all of its executions in a single SQLite Durable Object:

| Dimension | Limit |
| :--- | :--- |
| Concurrent deliveries | Configured `concurrency` per destination, defaulting to 10 |
| Durable Object storage | 10 GB per SQLite-backed Durable Object |

To scale throughput or storage beyond one dispatcher, shard across multiple named dispatchers, such as one per tenant, using `env.DISPATCHER_DO.getByName(tenantId)`. Every remote delivery carries its dispatcher's ID or a connection to it, so a single `WorkflowService` Worker or Queue consumer serves any number of dispatchers. Child workflows, joins, stores, and `/list` operate within a single dispatcher and do not cross dispatcher boundaries.
