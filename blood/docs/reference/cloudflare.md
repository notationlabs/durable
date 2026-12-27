<!-- code: ../examples/signup -->

# durable_cloudflare

Use `durable_cloudflare` to run a workflow **inside** a Cloudflare Worker. A TypeScript dispatcher owns the execution data. A WebAssembly module runs the workflow. For a native process with state in a Durable Object, use [durable_remote](./remote.md).

## Blood entry point

Export `durable_deliver`. Provide `durable_cloudflare.Worker`, your activity layers and a `Route` for each workflow. Call `durable_cloudflare.serve()` once.

```blood [worker/worker.blood]
@export("durable_deliver")
pub fn deliver() {
    provide { durable_cloudflare.Worker, signup.Email.Js, signup.onboarding.Route } {
        durable_cloudflare.serve()
    }
}
```

The host also calls this entry point to list the registered workflows. Keep startup free of side effects. `Worker` provides step storage, the clock, logging, branches, cancellation checks and the JavaScript bridge. The module needs no SQLite file.

## TypeScript router

```ts [src/worker.ts]
import { DispatcherObject, inDispatcher } from "@notation/durable/cloudflare";
import { bloodWorkflows } from "@notation/durable-blood-cloudflare";
import module from "../build/signup.wasm";
import { sendEmail } from "./email";

const router = bloodWorkflows(module, { functions: { sendEmail } });

export class Dispatcher extends DispatcherObject({
  workflows: inDispatcher(router),
}) {}
```

`bloodWorkflows(module, options)` takes a compiled `WebAssembly.Module` and returns a `WorkflowRouter`. The bridge source is in `blood/packages/cloudflare/worker`.

| Option | Default | Meaning |
| --- | --- | --- |
| `functions` | No user functions | A map from the names used in Blood to JavaScript functions |
| `branchConcurrency` | `6` | Maximum simultaneous branch calls per delivery. Each uses a separate instance and memory |

A host function takes a JSON input and a `FunctionCall` with `workflowId`, `executionId` and `signal`. Return a JSON value or a promise. Pass the signal to work that should stop when the lease is lost.

## Calling JavaScript

| Blood call | Result |
| --- | --- |
| `Js.call<I, O>(name, input)` | Wait for the host and decode its answer as `O` |
| `Js.run(name, input)` | Wait for the host and discard its answer |
| `fetch(request)` | Use the built-in host function and return `Response` |

These calls need `durable_cloudflare.Js` and can raise `durable.Thrown`. Handle the failure in an activity layer. Call the activity in a step so replay can use its recorded result.

`Request` takes `url`, `method` (default `"GET"`), `headers` (a vector of `Header { name, value }`) and an optional text `body`. `Response` contains `status`, `headers` and a text `body`. `is_ok()` covers status codes 200 through 299.

The [execution guide](../environments/cloudflare-execution.md) covers the build, imports and destinations. The integration tests run in local `workerd`. Production memory and CPU limits and the deployed JavaScript promise integration still need verification on Cloudflare.
