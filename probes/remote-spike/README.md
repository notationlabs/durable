# Remote runtime spike

A copy of `packages/cloudflare/src/remote-runtime.ts` that sends every method of the five runtime clients, with the changes that the conformance suites need. It ran on 2026-12-03, and all suites passed.

To run it, link the test folder's packages and run vitest with the spike's config:

```sh
ln -s ../../test/node_modules probes/remote-spike/node_modules
npx vitest run --config probes/remote-spike/vitest.config.ts
```
