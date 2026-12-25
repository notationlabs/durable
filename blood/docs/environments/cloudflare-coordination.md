# Cloudflare Coordination

A native Blood program cannot keep its state on Cloudflare yet, so several computers cannot share executions and stores. Use the [TypeScript version](../../../docs/environments/cloudflare-coordination.md) for this environment.

There are two alternatives in Blood:

- Workflows can run on Cloudflare themselves, where a Durable Object keeps their state. See [Cloudflare Execution](./cloudflare-execution.md).
- Processes on the same computer can share a SQLite file. See [Local SQLite](./local-sqlite.md#sharing-one-sqlite-file-across-processes).
