## Contributing to Durable

The TypeScript packages use pnpm workspaces and Bun. [Durable for Blood](blood/README.md) shares the execution format. Its compiler reads `workspace.blood` and `package.lock` at the repository root so a Git dependency can resolve sibling packages.

### Before You Start

- Please open an issue to discuss significant changes before submitting a pull request. This helps align on scope and approach, and avoids wasted effort.

### Pull Requests

- Keep PRs focused and reasonably small; include a clear description and motivation.
- Add tests if you change behavior or fix a bug.
- Update documentation where relevant.
- Ensure `pok typecheck` and `pok test bun` pass locally.

### Contributor License Agreement (CLA)

By contributing, you affirm that you have the right to submit your contributions and you agree to license them under the project’s license (MIT).

### Repository Layout

Each folder in `packages/` is a private workspace package named `@durable/<folder>`. Packages import each other only through these names, which keeps the boundaries between them. The private packages are not built. Their `exports` point at their TypeScript source.

- `packages/core` – The runtime contracts, the state helpers, `WorkflowRunner` and `ExecutionDispatcher`
- `packages/sdk` – The workflow API, the step runner, and the local and HTTP SDKs
- `packages/http-server` – HTTP route handlers and middleware
- `packages/sqlite-runtime` – `SqliteRuntime`, with the Bun and Node drivers
- `packages/cloudflare` – The SQLite driver for Durable Object storage, the dispatcher that claims on its alarm, the four destinations and their delivery protocol, and the runtime object of a remote store with its client (`src/remote.ts`, published as `@notation/durable/remote`)
- `packages/worker-invoker` – The invoker that runs each delivery in a worker process, and the worker
- `packages/runtime-conformance` – Qualification suites for runtimes
- `packages/load-test` – The load suite: workflows every host mounts, and a driver that triggers them through an SDK
- `packages/test-runtime` – `MemoryRuntime`, which keeps its records in memory
- `packages/test-invoker` – An invoker that runs deliveries in the current process
- `packages/test-utils` – `createTestSdk`, and the repository's test helpers
- `packages/durable` – The published `@notation/durable` package, bundled from the packages above
- `packages/durable-conformance` – The published `@notation/durable-conformance` package, bundled from `runtime-conformance`
- `examples/` – Workflow and runtime examples (HTTP server, local execution, a remote store)
- `test/` – Integration tests with Vitest
- `bench/cloudflare/` – A benchmark of the four destinations and Cloudflare Workflows on deployed Workers. You run it by hand. It is not part of CI.
- `probes/cloudflare/` – Probes of Cloudflare's own behaviour, with dated results. They are not tests of this repository and are not part of CI. `probes/cloudflare/README.md` lists them.
- `blood/` – The Blood libraries, examples, probes and documentation. Run the [local release checks](blood/README.md#check-a-release-locally) when changing the execution format or the contract between the two languages.
- `docs/` – The documentation, published at notation.dev/durable. `docs/site.ts` declares the sidebar. The `internals` category is for contributors, and `site.ts` marks it private.

Workspace configuration is in `pnpm-workspace.yaml`.

### Prerequisites

- pnpm installed
- Bun installed
- Node.js available for tooling where needed

### Install Dependencies

```
pnpm install
```

### Type Checking

```
pok typecheck
```

This runs three TypeScript programs. The first checks the private packages with Node types only, so Bun-only APIs fail outside `sqlite-runtime/src/bun.ts`. The second checks `test/` with Node and Bun types. The third checks `bench/cloudflare/` with Node types. `test/` and `bench/cloudflare/` import the built package, so run `pok build` first.

### Build

```
pok build
```

This runs the `build` script of each published package, then type-checks `examples/`, which imports the published packages.

Each published package has a `tsup.config.ts` that bundles the source of the private packages it ships:

- `@notation/durable` bundles `sdk`, `core`, `http-server`, `worker-invoker`, `sqlite-runtime`, `cloudflare`, `test-invoker`, and for `/testing`, `test-utils` and `test-runtime`. The main entry and `/testing` both export the invoker of `test-invoker`, as `createInProcessInvoker`. Each export path is one tsup entry. Code shared between entries goes into shared chunks, so every export path uses the same classes.
- `@notation/durable-conformance` bundles `runtime-conformance`. A `paths` entry in its `tsconfig.json` resolves `@durable/core` to `src/runtime.ts`, which re-exports `@notation/durable/runtime`. The suites then use the classes in the user's copy of `@notation/durable`. This package builds after `@notation/durable`, because its declarations import the built `@notation/durable`.

Both builds fail if bundled code imports a third-party package that the published `package.json` does not declare (`scripts/declared-imports.ts`).

Tests import the private packages. The examples import the published packages. Code that mixes the two loads two copies of the core classes.

### Run Tests

```
pok test bun
pok test conformance
```

`pok test all` runs every suite in sequence. `pok test isolated` runs the suite again with each delivery run as a delivery outside the Cloudflare dispatcher runs.

Local development runs on Bun. CI also runs the suite under Node, with `NODE_OPTIONS=--import tsx`.

`pok test conformance` builds nothing itself, so run `pok build` first. It runs the conformance suites against the published packages, installed from tarballs.

Five more suites run inside workerd, on real Durable Object storage and alarms. They need no Cloudflare account and no build:

```sh
node ./node_modules/vitest/vitest.mjs run --root test/cloudflare-e2e/conformance
node ./node_modules/vitest/vitest.mjs run --root test/cloudflare-e2e/host
node ./node_modules/vitest/vitest.mjs run --root test/cloudflare-e2e/service
node ./node_modules/vitest/vitest.mjs run --root test/cloudflare-e2e/destinations
node ./node_modules/vitest/vitest.mjs run --root test/cloudflare-e2e/remote
```

The scenarios in `test/cloudflare-e2e/run.ts` run a test Worker on local workerd or on Cloudflare, and are not part of `pok test`. [`docs/internals/testing.md`](docs/internals/testing.md) says what each suite covers, and how to run the scenarios.

### Benchmarks and Load

`bench/cloudflare` (a benchmark on deployed Workers) and `pok load memory|bun|node` (the load suite) print figures. They are not tests and are not part of CI. [`docs/internals/benchmarks.md`](docs/internals/benchmarks.md) says how to run them and how to read their output.

### Dev Workflow

Run type checking and tests in watch mode:

```
pok dev
```

Run `pok` with no arguments for the full command menu.

### Examples

Examples are in `examples/`. They import the published packages, so run `pok build` first.

- Interactive import/inspect helper:
  - `pok start` (select a workflow module to import; it does not execute workflows automatically)
- Direct example runs:
  - `bun examples/local-execution/app.ts`
  - `bun examples/http-server/server.ts` and in a second terminal `bun examples/http-server/app.ts`
  - `pnpm exec wrangler dev -c remote-store.wrangler.jsonc --var STATE_TOKEN:local` in `examples/cloudflare-worker`, and in a second terminal `bun examples/remote-store/app.ts`

### Releases

Releases use the pok-plugins `release()` flow configured in `pok.config.ts`.

- Record a change that should result in a release: `pok changeset`
- Apply the changesets, commit, tag and push: `pok version` (for an alpha, run `pnpm exec changeset pre enter alpha` first)
- Package and inspect every publish target without contacting npm: `pok publish --dry-run`
- Release every version that isn't on npm yet: `pok publish`. It moves the `release` branch to the current commit of `main`, and waits while GitHub Actions publishes it
- Release an alpha from your machine: `pok publish --local` (installs and rebuilds first)

Every manifest is versioned in lockstep. Only `@notation/durable` and `@notation/durable-conformance` are published to npm.

The Blood packages have the same version. Blood users install them from the Git tag, so they need no publish step. `pok version` also updates `blood/packages/*/package.blood` and the tag in the Blood docs.

### Coding Guidelines

- Keep changes minimal and focused on the task.
- Match existing coding style and TypeScript patterns.
- Avoid unrelated refactors in the same change.
