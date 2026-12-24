# Cloudflare Coordination

Durable for Blood can't keep its state on Cloudflare. The equivalent of `connectRemoteRuntime` doesn't exist, so several computers can't share executions and stores. Use [TypeScript](../../../docs/environments/cloudflare-coordination.md) for this environment.

Processes on the same computer can share a file. See [Local SQLite](./local-sqlite.md#sharing-the-file-between-processes).
