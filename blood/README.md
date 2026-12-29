# Notation Durable for Blood

A workflow can keep running while you move it between TypeScript and Blood. Both workers use the same execution IDs, SQLite tables, step records and durable value encoding. A TypeScript dispatcher can also run Blood workflows as WebAssembly, and a native program can use the storage of a Cloudflare `RuntimeObject`.

Keep the same workflow ID and version, parameter and result shapes, error names, store names, branch order and explicit step keys. A completed step returns its recorded value. If a worker died after making a call but before recording the result, the next worker can repeat the call. Give an external operation a stable idempotency key.

Read [Moving from TypeScript](docs/core/moving-from-typescript.md) before moving a live workflow. [Parity](PARITY.md) covers the API differences. [Findings](FINDINGS.md) records test results and limits.

## Run a workflow

Use Blood 0.0.23 and Clang 16 or newer. Blood is pre-alpha. Work from the `blood` directory in a checkout of Durable. The manifests refer to sibling packages in [workspace.blood](../workspace.blood) at the repository root. Keep [package.lock](../package.lock) with the workspace.

```sh
export BLOOD_JOBS=1
blood pkg fetch
out=$(mktemp -d)
nice -n 19 blood build quickstart.main -o "$out/quickstart"
(cd "$out" && ./quickstart)
```

The [quickstart](docs/core/quickstart.md) prints two emails three seconds apart and leaves its SQLite file in the temporary directory. To use Durable in your own project, copy the [manifest with one Git dependency](docs/core/quickstart.md#install). See the [workflow](docs/code/quickstart/onboarding.blood) and [program](docs/code/quickstart/main.blood).

| For | Start with |
| --- | --- |
| A workflow with typed failures, retries and cleanup | [orders](examples/orders) |
| A store, a child workflow and an external effect | [fulfilment](examples/fulfilment) |
| Concurrent steps and graphs | [checkout](examples/checkout) and [cloud](examples/cloud) |
| A worker and an HTTP server | [server](examples/server) |
| A separate child process for each delivery | [isolated](examples/isolated) |
| A native dispatcher backed by a Cloudflare object | [coordinated](examples/coordinated) |
| Blood workflows inside a Worker | [signup](examples/signup) |

## Child processes and native code

`durable.host.Processes` starts a child process for each delivery. The child has the same access to the computer as the user who runs the parent. Your program sets the path and the arguments of the child in `ProcessOptions`. Do not build them from untrusted input. The delivery is sent to the child on stdin, so workflow parameters are never part of the command. The process is only started if you provide this layer.

`durable_cloudflare` needs `allow_ffi: true`, because a WebAssembly module can only call the Worker through imported functions. The other packages do not declare native functions.

## Check a release locally

The cutover example installs the published TypeScript v0.12.0 package. The rest of the cross-language checks use TypeScript from the same checkout. Use the repository’s pnpm version, Node with `node:sqlite`, Bun, npm and the `sqlite3` command. The Cloudflare checks run local workerd processes. We used Clang and `wasm-ld` 19.1.7 on Linux. Set `BLOOD_CC` and `BLOOD_WASM_LD` if the compiler and linker are outside your search path.

From the repository root, prepare the dependencies and the local runtime.

```sh
pnpm --filter '!@notation/durable-docs' install --frozen-lockfile
pnpm --filter './packages/*' --workspace-concurrency=1 run build
cd blood
blood pkg fetch
(cd docs/code/moving_from_typescript && npm ci --ignore-scripts)
(cd probes/cloudflare && npm ci)
(cd examples/signup && npm ci)
```

Run `nice -n 19 bash verify.sh` for the full sequence or pass one suite name. The script runs one suite at a time, stops on failure and defaults to one compiler job. Compiled probe programs go in a temporary directory. On macOS, use `taskpolicy -b nice -n 19 bash verify.sh` to give other applications priority.

**Budget memory separately.** Even with `BLOOD_JOBS=1`, one compiler process can use several gigabytes of RAM. On a shared machine, run the full sequence in a separate build environment. Use `bash verify.sh core` or another suite name for a targeted check.

The recovery suite needs concurrent writers. It uses four processes with two writers each for group commit, then a single writer per process. On a dedicated machine, set `GROUP_THREADS=4` to increase contention.

| Suite | What it checks |
| --- | --- |
| `core` | Compiler, lint, tests, documentation excerpts, rejected programs and quickstart output |
| `package` | Install the **committed** revision from local Git outside the workspace, run the quickstart, build the remote worker and check all five packages |
| `interop` | Native workflows and state on the same SQLite file as TypeScript, then both HTTP clients against the other server |
| `cloudflare` | Type checks for the probes and signup Worker, WebAssembly, all four dispatch destinations, native handoff through the runtime object and signup build |
| `recovery` | Concurrent SQLite writes, process death, graceful shutdown and child process isolation. The scripts signal only their own test processes |

Run [benchmarks](docs/internals/benchmarks.md) separately on an idle machine. The [design](PLAN.md) explains what a storage adapter and the replay engine must preserve. For a new runtime, start with the [storage contracts](docs/authoring/runtimes.md) and [conformance suites](docs/reference/conformance.md).

## Check the language switch

Build a local preview of the site with the [matching docs framework](FINDINGS.md#release-order). The browser check takes its page list from [the site navigation](../docs/site.ts). It requests each HTML and Markdown page, checks links and headings, then tests switching after scrolling, keyboard selection, reload, Back and the remembered language. The three browsers run one at a time at four viewport widths.

Use Node 24 or newer in `blood/probes/docs`. Supply the origin of the preview without the `/durable` path.

```sh
npm ci --ignore-scripts
npx playwright install chromium firefox webkit
npm test -- http://127.0.0.1:3988
```

Run this check with each header layout. Append `--internals` for a preview that includes the private pages.
