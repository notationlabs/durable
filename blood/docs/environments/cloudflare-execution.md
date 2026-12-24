# Cloudflare Execution

Durable for Blood doesn't run on Cloudflare. Use [TypeScript](../../../docs/environments/cloudflare-execution.md) for this environment, or run a [native program](./running-a-program.md).

Blood can compile to WebAssembly, but a workflow doesn't compile for that target yet. The build of an example was refused, because the code that runs steps can reach `pthread_self`, which doesn't exist there.

A Blood program can use Durable on Cloudflare from outside. `durable_http.Client` can call the [HTTP routes](../core/http-sdk.md) of a TypeScript deployment.
