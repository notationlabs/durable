# Quickstart

In this guide, you run a workflow that sends an email, waits three seconds, and then sends another email.

You need Bun 1.3 or newer, or Node 24 or newer. Node 22.13 and later 22 versions also work, but some of them [need a flag](../environments/bun-and-node.md#running-and-compiling-on-node-node-versions).

## Install

In a new folder, install `@notation/durable` and the `pino` logger:

```sh [Terminal]
@pm.add("@notation/durable pino")
```

You do not need a database package, because Durable uses the SQLite module that is built into Bun and Node.

## Project setup

Create these seven files:

::code-tree{expand-all default-value="src/workflows/onboarding.ts"}

```ts [src/workflows/onboarding.ts]
import { workflow } from "@notation/durable";
import { sendEmail } from "../email.ts";

type Params = { email: string };

export const onboarding = workflow<Params, void>(
  async function* (step, event) {
    const { email } = event.params;

    yield* step.run("send-welcome", () =>
      sendEmail(email, "Welcome to Acme")
    );

    yield* step.delay("wait", 3_000);

    yield* step.run("send-tips", () =>
      sendEmail(email, "Tips for your first week")
    );
  }
);
```

```ts [src/workflows/router.ts]
import {
  createWorkflowRouter,
} from "@notation/durable";
import { onboarding } from "./onboarding.ts";

export const router = createWorkflowRouter({
  onboarding,
});

export type Router = typeof router;
```

```ts [src/email.ts]
export async function sendEmail(
  to: string,
  subject: string
) {
  console.log(`Sending "${subject}" to ${to}`);
}
```

```ts [src/durable/runtime.ts]
// On Node, use "@notation/durable/sqlite/node"
import {
  SqliteRuntime,
  createSqliteDb,
} from "@notation/durable/sqlite/bun";

const db = createSqliteDb({
  path: "./.db/durable.sqlite",
});

export const runtime = new SqliteRuntime(db);
```

```ts [src/durable/worker.ts]
import pino from "pino";
import { WorkflowRunner } from "@notation/durable";
import {
  createWorkflowWorker,
} from "@notation/durable/worker";
import { router } from "../workflows/router.ts";
import { runtime } from "./runtime.ts";

const logger = pino({ level: "warn" });

const runner = new WorkflowRunner(runtime, {
  router,
  logger,
});

createWorkflowWorker(runner, logger).listen();
```

```ts [src/durable/client.ts]
import pino from "pino";
import {
  ExecutionDispatcher,
  createLocalSdk,
} from "@notation/durable";
import {
  createWorkflowInvoker,
} from "@notation/durable/worker";
import type { Router } from "../workflows/router.ts";
import { runtime } from "./runtime.ts";

const logger = pino({ level: "warn" });

export const invoker = createWorkflowInvoker({
  workerPath: new URL("./worker.ts", import.meta.url)
    .href,
  logger,
});

export const dispatcher = new ExecutionDispatcher(
  runtime,
  { invoker, logger }
);

export const sdk = createLocalSdk<Router>(runtime, {
  invoker,
});
```

```ts [src/main.ts]
import { dispatcher, sdk } from "./durable/client.ts";

dispatcher.start();

await sdk.triggerAndWait({
  workflowId: "onboarding",
  params: { email: "ada@example.com" },
});

console.log("Onboarding finished");

await dispatcher.stop();
```

::

On Node, also make these changes:

- In `src/durable/runtime.ts`, import from `@notation/durable/sqlite/node`.
- Run `npm pkg set type=module`, so that Node reads the files as ES modules.

## Run the workflow

::code-group

```sh [Bun]
bun src/main.ts
```

```sh [Node]
node src/main.ts
```

::

```text output
Sending "Welcome to Acme" to ada@example.com
Sending "Tips for your first week" to ada@example.com
Onboarding finished
```

The second email is sent three seconds after the first.

Some versions of Node also print a warning that SQLite is experimental. You can [turn it off](../environments/bun-and-node.md#running-and-compiling-on-node-node-versions).

## What each file does

| File | What it does |
| :--- | :--- |
| `workflows/onboarding.ts` | Defines the steps of the workflow |
| `workflows/router.ts` | Gives each workflow the ID that you use to start it, and gives the SDK its types |
| `email.ts` | Prints each email instead of sending it |
| `durable/runtime.ts` | Opens the SQLite database, which stores every [execution]{term}, step result and [store]{term} |
| `durable/worker.ts` | Runs the workflow code in a separate process |
| `durable/client.ts` | Creates the `dispatcher`, the `invoker` and the `sdk` |
| `main.ts` | Starts the workflow and waits for it to finish |

The exports of `durable/client.ts` work together:

1. The `sdk` saves a new execution in the database. It does not run the workflow code itself.
2. The `dispatcher` finds executions that are ready to run, and passes them to the `invoker`.
3. The `invoker` starts a worker process for each [delivery]{term}.

The worker exits when the workflow reaches `step.delay`, so no worker runs during the three seconds. The dispatcher then starts a new worker, which uses the saved result of `send-welcome` and runs `send-tips`.

[Bun/Node](../environments/bun-and-node.md#server-and-worker-processes) explains why workers are separate processes, and how to use Durable in a server.
