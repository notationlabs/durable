---
"@notation/durable": patch
"@notation/durable-conformance": patch
---

Deliveries now supply their lease when starting a child and reading replay history. The SQLite and memory runtimes reject a stale lease, so a worker that lost its claim cannot start a detached child or repeat completed calls after pruning. Custom runtimes should check the supplied lease in `start` and `readHistory`. The execution and replay conformance suites cover both cases.

Concurrent waits can now register even when every delivery starts past its handover deadline. Rechecking the first wait no longer prevents a sibling branch from making progress.

The HTTP client exports `ExecutionPrunedError`. The deprecated `/events` route omits the server stack when it returns a cancellation.
