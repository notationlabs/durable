<!-- code: ../examples/signup -->

# Cloudflare Execution

Workflows in Blood run on Cloudflare Workers as a WebAssembly module. The Worker itself is a small TypeScript file. It uses the same `DispatcherObject` as a Worker whose workflows are in TypeScript, and that Durable Object keeps the [execution]{term} records.

This page explains what is different for Blood. The [TypeScript page](../../../docs/environments/cloudflare-execution.md) describes the dispatcher, its destinations and its limits, and everything there applies here too.

> [!NOTE]
> We benchmarked Blood workflows with `inDispatcher` on a deployed Cloudflare Worker. We tested the other destinations in local `workerd`.

## Quick setup

The example sends an email, waits three seconds, and sends another email. Its files are in the folder `blood/examples/signup` of the Durable repository. It has two packages in Blood, and a Worker:

| Path | Contents |
| :--- | :--- |
| `workflows/` | The workflow, the services that it uses, and their tests |
| `worker/` | The function that the Worker calls for each [delivery]{term} |
| `src/worker.ts` | The Worker |
| `src/email.ts` | The function that sends an email |

### The workflow

The workflow looks the same as in a [native program](./running-a-program.md):

```blood [workflows/onboarding.blood]
@derive(durable.Activity)
pub service Email {
    fn send(to: str, subject: str) fails { EmailFailed }
}

@derive(durable.Workflow)
pub fn onboarding(email: str) needs { Email, durable.Step } fails { EmailFailed, durable.WorkflowCancelled, durable.Stopped } {
    durable.Step.try_run_unit("send-welcome", EmailFailed.raise) { try Email.send(email, "Welcome") }?
    durable.Step.delay("wait", 3_000)?
    durable.Step.try_run_unit("send-tips", EmailFailed.raise) { try Email.send(email, "Three tips") }?
}
```

WebAssembly code cannot open a network connection by itself, so this layer of `Email` calls a JavaScript function named `sendEmail`:

```blood [workflows/email.blood]
/// Sends with the function `sendEmail` of the Worker.
pub layer Email.Js: Email needs { durable_cloudflare.Js } {
    fn send(to: str, subject: str) fails { EmailFailed } {
        let message = Message { to: to.clone(), subject: subject.clone() }
        durable_cloudflare.Js.run("sendEmail", message) catch {
            durable.Thrown { message, .. } => fail EmailFailed { message },
        }
    }
}
```

### The module

The module exports a function with the name `durable_deliver`. It provides the layers of the app and a `Route` for each workflow, and calls `serve`:

```blood [worker/worker.blood]
/// The Worker calls it for each delivery.
@export("durable_deliver")
pub fn deliver() {
    provide { durable_cloudflare.Worker, signup.Email.Js, signup.onboarding.Route } {
        durable_cloudflare.serve()
    }
}
```

This function needs a package of its own. The linker option `--allow-undefined` in its manifest only works for WebAssembly, and the tests of your workflows are native programs:

```blood [worker/package.blood]
Package {
    name: "signup_worker"
    version: "0.1.0"
    deps: [
        Dep { name: "durable", caps: [.Clock, .Env, .Fs, .Net, .Process, .Random, .Scheduler, .Stdio] }
        Dep { name: "durable_cloudflare", caps: [.Clock, .Env, .Fs, .Net, .Process, .Random, .Scheduler, .Stdio], allow_ffi: true }
        Dep { name: "signup", caps: [.Clock, .Env, .Fs, .Net, .Process, .Random, .Scheduler, .Stdio], allow_ffi: true }
    ]
    // The Worker calls this exported function to run a delivery.
    ffi: Ffi {
        symbols: ["durable_deliver"]
        common: Link { ld_flags: ["--allow-undefined"] }
    }
}
```

### The Worker

`bloodWorkflows` turns the module into a router. The rest of the Worker is what you would write for TypeScript workflows:

::code-group

```ts [src/worker.ts]
import { DispatcherObject, inDispatcher } from "@notation/durable/cloudflare";
import { bloodWorkflows } from "@notation/durable-blood-cloudflare";
import module from "../build/signup.wasm";
import { sendEmail } from "./email";

const router = bloodWorkflows(module, { functions: { sendEmail } });

export class Dispatcher extends DispatcherObject({
  workflows: inDispatcher(router),
}) {}

export default {
  fetch: (request, env) => env.DISPATCHER_DO.getByName("default").fetch(request),
} satisfies ExportedHandler<Env>;
```

```ts [src/email.ts]
export async function sendEmail({ to, subject }: { to: string; subject: string }) {
  console.log(`Sending "${subject}" to ${to}`);
}
```

```jsonc [wrangler.jsonc]
{
  "name": "signup",
  "main": "src/worker.ts",
  "compatibility_date": "2026-10-15",
  "compatibility_flags": ["nodejs_compat"],
  "build": {
    "command": "npm run build"
  },
  "durable_objects": {
    "bindings": [{ "name": "DISPATCHER_DO", "class_name": "Dispatcher" }]
  },
  "migrations": [{ "tag": "v1", "new_sqlite_classes": ["Dispatcher"] }],
  "observability": { "enabled": true, "traces": { "enabled": true } }
}
```

::

Wrangler runs `npm run build` before it starts or deploys the Worker, which runs this command:

```sh [Terminal]
blood build signup_worker --target wasm32-unknown-unknown --emit cdylib -o build/signup.wasm
```

The example installs the bridge from `blood/packages/cloudflare/worker` and the TypeScript runtime from `packages/durable`. Use the same checkout for both. The bridge passes the delivery lease when it reads history, changes a store, registers a store waiter or starts a child.

### Run it

From the root of the Durable repository, build the TypeScript package first. The example needs Node.js, pnpm and Blood on your path.

```sh [Terminal]
pnpm install --frozen-lockfile --filter '!@notation/durable-docs'
pnpm --filter @notation/durable build
cd blood/examples/signup
npm ci
npm run typecheck
npm run dev
```

After changing the runtime or bridge, rebuild the runtime and run `npm ci` again to refresh the local copies.

In another terminal, start the workflow:

```sh [Terminal]
curl http://localhost:8787/trigger \
  -H "content-type: application/json" \
  -d '{"workflowId":"onboarding","params":{"email":"ada@example.com"}}'
```

The first terminal shows the welcome email at once, and the tips email three seconds later:

```text [output]
Sending "Welcome" to ada@example.com
Sending "Three tips" to ada@example.com
```

Wrangler does not watch the files in Blood. Start `npm run dev` again after you change one.

> [!CAUTION]
> This Worker has no middleware. After you deploy it, anyone who can reach its URL can start, read and cancel executions. [Triggering executions](../../../docs/environments/cloudflare-execution.md#triggering-executions) shows how to add authentication.

## How a delivery runs

The Worker creates a new instance of the module for each delivery, so executions share no memory. The module replays the workflow. When it needs a record or a JavaScript function, it asks the Worker and waits:

```mermaid [A delivery to a workflow in Blood]
sequenceDiagram
  participant D as Dispatcher (DO)
  participant W as Worker (TypeScript)
  participant B as Module (Blood)
  D->>W: Start delivery with event and step records
  W->>B: Call durable_deliver in a new instance
  B->>W: Call sendEmail
  W->>B: Its result, or the error that it threw
  B->>W: Record the step
  W->>D: Write the step result
  B->>W: The workflow waits until 12:00:03
  W->>D: Report outcome (suspended)
```

The instance waits without blocking the Worker, so other deliveries continue in the meantime. This uses [JavaScript Promise Integration](https://github.com/WebAssembly/js-promise-integration), a feature of the JavaScript engine that `workerd` has.

## Calling JavaScript

A layer calls a function of the Worker with one of these:

| Function | What it does |
| :--- | :--- |
| `durable_cloudflare.Js.call<I, O>(name, input)` | Calls the function and returns its result |
| `durable_cloudflare.Js.run(name, input)` | Calls the function and ignores its result |
| `durable_cloudflare.fetch(request)` | Makes an HTTP request, and reads the body as text |

Inputs and results are plain JSON, so their types in Blood need `@derive(std.Json)`. If the function throws, the call raises `durable.Thrown`, which has the name, message, code and fields of the error. A result that does not fit the type also raises `durable.Thrown`.

The JavaScript function gets a second argument with the `workflowId`, the `executionId`, and a `signal`. The signal is aborted when the delivery loses its [lease]{term}, so pass it to `fetch`:

```ts
const functions = {
  sendEmail: (message: Message, { signal }: FunctionCall) =>
    fetch(EMAIL_API, { method: "POST", body: JSON.stringify(message), signal }),
};
```

A function can also use the bindings of the Worker, such as a KV namespace or a Queue, with `import { env } from "cloudflare:workers"`.

Call these functions only from inside a step, as you do with every other service.

## Testing

The tests of the workflow run as a native program, without a Worker. [Testing](../core/testing.md) explains the checker. This test checks that each finished execution has sent both emails:

```blood [workflows/onboarding_tests.blood]
test "nobody gets tips without a welcome" {
    provide { durable.Checker, Email.Checked } {
        durable.check(.{}, { => onboarding.run("ada@example.com") }, { path, end =>
            if end is .Done(_) && Email.send_count(path) < 2 { .Some("an email is missing") } else { .None }
        })
    }
}
```

To test a layer that calls JavaScript, write a layer of `durable_cloudflare.Js` that takes the place of the Worker:

```blood [workflows/onboarding_tests.blood]
/// The function `sendEmail`, which refuses one address.
priv layer SendEmail: durable_cloudflare.Js {
    fn call_text(name: str, input: str) -> str fails { durable.Thrown } {
        assert name == "sendEmail"
        if input.contains("nobody@") {
            fail durable.Thrown.new("Error", "No such mailbox")
        }
        assert input == r#"{"to":"ada@example.com","subject":"Welcome"}"#
        "null"
    }
}
```

## Destinations

The router works in every [destination](../../../docs/environments/cloudflare-execution.md#choosing-a-destination) of the TypeScript package. To run a workflow in another Worker, pass the router to `WorkflowService`:

```ts
export class Workflows extends WorkflowService({
  router: bloodWorkflows(module, { functions: { sendEmail } }),
}) {}
```

`WorkflowObject` and `workflowQueueConsumer` take the router in the same way. The consumer also needs [`dispatcher`](../../../docs/reference/cloudflare.md#workflowqueueconsumer). Hand-over, lease renewal, forced cancellation, `concurrency` and `maxExpiredDeliveries` work as they do for TypeScript workflows.

## Branches

A module has only one thread. So when a workflow has [concurrent steps](../core/concurrent-steps.md), the Worker runs each step of a branch in another instance of the module. That instance first replays the workflow up to the step.

Steps in branches run at the same time while they wait for JavaScript. Calculations in Blood do not, because they all run on the thread of the Worker.

`branchConcurrency` limits how many of these steps one delivery runs at the same time. The default is 6:

```ts
const router = bloodWorkflows(module, { functions: { sendEmail }, branchConcurrency: 3 });
```

The signup module starts with 1,088 KiB of linear memory per instance in Blood 0.0.23. With `inDispatcher`, ten simultaneous deliveries running six branches each can use 70 instances, including the ten main instances. That is about 74 MiB of initial linear memory.

The JavaScript heap, WebAssembly memory and other requests share the [isolate’s 128 MB limit](https://developers.cloudflare.com/workers/platform/limits/#memory). Leave room for step records and activity results. Lower `branchConcurrency` or the dispatcher’s `concurrency` when a delivery uses large values.

## Moving between TypeScript and Blood

The dispatcher does not know which language a workflow is written in, and both languages write the same records. You can therefore rewrite a workflow and deploy it while executions are running. The next delivery continues with the new code, and the steps that are recorded do not run again.

You can also move one workflow at a time, because the router is an ordinary object:

```ts
const router = {
  ...createWorkflowRouter({ settleInvoice }),
  ...bloodWorkflows(module, { functions: { sendEmail } }),
};
```

A workflow in one language can call a child workflow in the other one, and both can use the same [stores]{term}. The rules for rewriting a workflow are in [Moving from TypeScript](../core/moving-from-typescript.md).

## Traps

A [trap](./running-a-program.md#traps), such as an index that is out of range, stops the instance and ends the delivery. Other deliveries are not affected. The Worker logs "The WebAssembly module of the workflow crashed", and the execution is delivered again later, with a longer wait after each trap. This continues until you deploy code that does not trap, or until you cancel the execution.

`maxExpiredDeliveries` does not limit this, because the Worker releases the lease instead of letting it expire.

## Limits

- **Services of the computer** – `std.sys` has no files, network or environment in this target. Use JavaScript functions instead.
- **Types** – `bloodWorkflows` returns a router without the types of your workflows. An SDK in TypeScript accepts any workflow ID and params for them.
- **Size** – The [Worker size limit](https://developers.cloudflare.com/workers/platform/limits/#worker-size) applies to the uncompressed bundle, including the WebAssembly module. Run `npx wrangler deploy --dry-run` in `blood/examples/signup` and read `Total Upload` to check the size without deploying.
- **Native workers** – To keep the state of a native Blood program in a Durable Object, use [Cloudflare Coordination](./cloudflare-coordination.md).
