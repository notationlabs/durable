# Bun/Node Execution

Notation Durable runs on Bun 1.3 or newer and Node 22.13 or newer. Workflow and router files stay identical on both runtimes; your process runs `ExecutionDispatcher` and executes [deliveries]{term} either in forked worker processes (`createWorkflowInvoker`) or in-process (`createInProcessInvoker`).

Pair Bun/Node execution with either [Local SQLite](./local-sqlite.md) on a single machine or [Cloudflare coordination](./cloudflare-coordination.md) when multiple machines or CI jobs need to share state.

## Server and worker processes

A long-lived server runs your HTTP routes, SDK, and `ExecutionDispatcher`, delegating each claimed delivery to a fresh forked worker process via `createWorkflowInvoker`:

| Process | Role |
| :--- | :--- |
| Server | Runs HTTP routes, SDK calls, and `ExecutionDispatcher` until stopped |
| Worker | Runs workflow code for a single delivery until the [execution]{term} suspends or finishes |

If workflow code crashes, uses too much memory or keeps the CPU busy, the server and the other deliveries keep running, because each delivery has its own process.

Because each delivery starts a fresh worker process, module-level variables, in-memory caches, and database connection pools in `worker.ts` do not persist between deliveries, and top-level initialization runs on every delivery. Workers inherit the server's standard output and standard error streams.

For short-lived CLIs or CI jobs where process isolation per delivery is unnecessary, pass `createInProcessInvoker` from `@notation/durable` to `ExecutionDispatcher` to run deliveries inside the current process.

## Setup on Bun vs. Node

Swap `@notation/durable/sqlite/bun` for `@notation/durable/sqlite/node`, replace `Bun.serve` with `node:http`, and include `.ts` extensions on relative imports when running TypeScript directly on Node:

::code-group

```ts [src/server.ts (Bun)]
import { dispatcher, sdk } from "./durable/client";

dispatcher.start();

const server = Bun.serve({
  port: 3000,
  routes: {
    "/signup": {
      POST: async (req) => {
        const { email } = await req.json();

        const { executionId } = await sdk.trigger({
          workflowId: "onboarding",
          params: { email },
        });

        return Response.json({ executionId }, { status: 202 });
      },
    },
  },
});

process.on("SIGTERM", async () => {
  await server.stop();
  await dispatcher.stop();
  process.exit(0);
});
```

```ts [src/server.ts (Node)]
import { createServer } from "node:http";
import { dispatcher, sdk } from "./durable/client.ts";

dispatcher.start();

const server = createServer(async (req, res) => {
  if (req.method !== "POST" || req.url !== "/signup") {
    res.writeHead(404).end();
    return;
  }

  let body = "";
  for await (const chunk of req) body += chunk;
  const { email } = JSON.parse(body);

  const { executionId } = await sdk.trigger({
    workflowId: "onboarding",
    params: { email },
  });

  res.writeHead(202, { "content-type": "application/json" });
  res.end(JSON.stringify({ executionId }));
});

server.listen(3000);

process.on("SIGTERM", async () => {
  server.close();
  await dispatcher.stop();
  process.exit(0);
});
```

```ts [src/durable/worker.ts (Node)]
import pino from "pino";
import { WorkflowRunner } from "@notation/durable";
import { createWorkflowWorker } from "@notation/durable/worker";
import { router } from "../workflows/router.ts";
import { runtime } from "./runtime.ts";

const logger = pino({ level: "warn" });

const runner = new WorkflowRunner(runtime, {
  router,
  logger,
});

createWorkflowWorker(runner, logger).listen();
```

```ts [src/durable/runtime.ts (Bun)]
import { SqliteRuntime, createSqliteDb } from "@notation/durable/sqlite/bun";

const db = createSqliteDb({
  path: "./.db/durable.sqlite",
});

export const runtime = new SqliteRuntime(db);
```

```ts [src/durable/runtime.ts (Node)]
import { SqliteRuntime, createSqliteDb } from "@notation/durable/sqlite/node";

const db = createSqliteDb({
  path: "./.db/durable.sqlite",
});

export const runtime = new SqliteRuntime(db);
```

::

`createRoutes` from `@notation/durable/http` works with Web `Request` and `Response` objects, mounting directly into Bun or into Node through any Web-to-Node HTTP adapter.

## Worker-executable consistency

`createWorkflowInvoker` forks each worker with `process.execPath` by default, or with `execPath` if configured, using advanced IPC serialization.

**The server and its workers must run on the same JavaScript runtime** because Bun and Node serialize IPC frames in incompatible formats:

- **Bun server** – Must launch Bun workers. A Node worker cannot decode Bun's IPC frames and exits before replying.
- **Node server** – Must launch Node workers. A Bun worker never answers the `ready` handshake, causing the invoker to time out after 5 seconds and retry repeatedly.

## Bundling a Bun server

Resolving the worker with `new URL("./worker.ts", import.meta.url).href` breaks once `server.ts` is bundled into `dist/server.js`. Read `DURABLE_WORKER_PATH` so the server locates the built worker file:

```ts [src/durable/client.ts]
import pino from "pino";
import { ExecutionDispatcher, createLocalSdk } from "@notation/durable";
import { createWorkflowInvoker } from "@notation/durable/worker";
import type { Router } from "../workflows/router.ts";
import { runtime } from "./runtime.ts";

const logger = pino({ level: "warn" });

export const invoker = createWorkflowInvoker({
  workerPath: process.env.DURABLE_WORKER_PATH ?? new URL("./worker.ts", import.meta.url).href,
  logger,
});

export const dispatcher = new ExecutionDispatcher(runtime, { invoker, logger });
export const sdk = createLocalSdk<Router>(runtime, { invoker });
```

Bundle `src/server.ts` and `src/durable/worker.ts` as separate entry points, then launch the bundled server with `DURABLE_WORKER_PATH` set:

```sh [Terminal]
bun build src/server.ts src/durable/worker.ts --outdir dist --target bun
DURABLE_WORKER_PATH=dist/durable/worker.js bun dist/server.js
```

## Running and compiling on Node

### Node versions

| Node version | Command |
| :--- | :--- |
| Node 22.13 to 22.17 | `node --experimental-strip-types src/server.ts` |
| Node 22.18 and later 22 versions | `node src/server.ts` |
| Node 23.6 and newer | `node src/server.ts` |

Node 23.0 to 23.5 also need experimental flags. Node 23 is no longer supported, so use a newer version.

On Node 22 and some later versions, `node:sqlite` prints an `ExperimentalWarning` from both the server and every forked worker. Because `createWorkflowInvoker` forwards parent Node flags to child workers, pass `--disable-warning=ExperimentalWarning` once to silence it everywhere:

```sh [Terminal]
node --disable-warning=ExperimentalWarning src/server.ts
```

### Node TypeScript requirements

Node executes `.ts` files by stripping types in place rather than transpiling or rewriting imports:

- **Set `"type": "module"`** – Declare `"type": "module"` in `package.json` so Node treats `.ts` files as ES modules.
- **Include `.ts` extensions on relative imports** – Write `"./runtime.ts"` and `"../workflows/router.ts"` because Node does not resolve extensionless relative imports.
- **Use `import type` for types** – Node removes `import type` statements at runtime, whereas a value import of a type name fails with a missing export error.
- **Stick to erasable syntax** – Avoid TypeScript `enum`, `namespace`, and constructor parameter properties unless you compile with `tsc`.

Configure `tsconfig.json` so `tsc` enforces these rules during type-checking (with `@types/node` installed):

```json [tsconfig.json]
{
  "compilerOptions": {
    "module": "nodenext",
    "target": "esnext",
    "strict": true,
    "noEmit": true,
    "allowImportingTsExtensions": true,
    "verbatimModuleSyntax": true,
    "erasableSyntaxOnly": true,
    "types": ["node"]
  }
}
```

| Option | Behavior |
| :--- | :--- |
| `allowImportingTsExtensions` | Allows `.ts` extensions on relative imports when `noEmit` is set |
| `verbatimModuleSyntax` | Flags type imports written without `import type` |
| `erasableSyntaxOnly` | Rejects enums, namespaces, and parameter properties that Node cannot strip |

### Compiling with `tsc`

To deploy compiled JavaScript instead of running `.ts` files directly, compile with `--rewriteRelativeImportExtensions` so `tsc` rewrites `.ts` specifiers to `.js`:

```sh [Terminal]
tsc --noEmit false --rewriteRelativeImportExtensions --outDir dist
```

Because `tsc` does not rewrite string paths passed to `new URL("./worker.ts", import.meta.url)`, use the same `DURABLE_WORKER_PATH` fallback in `src/durable/client.ts` and start the compiled server from `dist`:

```sh [Terminal]
DURABLE_WORKER_PATH=dist/durable/worker.js node dist/server.js
```

## Graceful shutdown

Stop the HTTP server before calling `dispatcher.stop()`. `dispatcher.stop()` stops claiming new work and waits for every active delivery to finish and record its outcome before your process exits.

**Send `SIGTERM` to the server process only.** Killing a worker mid-delivery prevents it from replying to the server and forces redelivery after its [lease]{term} expires. Under `systemd`, the default `control-group` kill mode sends `SIGTERM` to every process in the cgroup, including forked workers. Switch `KillMode` to `mixed` so only the main server receives the stop signal:

```ini [durable.service]
[Service]
ExecStart=/usr/local/bin/bun /srv/app/src/server.ts
KillMode=mixed
TimeoutStopSec=60
```

If a server process crashes or is killed forcefully before draining:

1. Each active worker detects that its IPC channel closed and exits immediately without writing further steps.
2. The execution's 30-second lease stops renewing and expires.
3. Another dispatcher sharing the [runtime]{term} – or the restarted server – claims the execution, replays recorded steps, and runs the interrupted step again.

Because an interrupted step may have already called an external API before the crash, wrap non-idempotent side effects with `step.effect` as described in [External Effects](../core/external-effects.md).

## Rolling upgrades

When upgrading an application with active executions:

- **Deploy matching server and worker code** – Run server and worker entrypoints from the same `@notation/durable` version and workflow build so step codecs and worker IPC messages match.
- **Keep replay paths compatible** – Resuming a suspended execution replays from line 1 against recorded step results. Preserve existing step keys and result shapes for in-flight workflows, or drain active executions before shipping breaking changes.
- **Drain across major record-format upgrades** – Drain active executions before upgrading across major releases that change step-record encoding.
