# Parity with TypeScript

| TypeScript | Blood | Status |
|---|---|---|
| `step.run` | `@derive(durable.Activity)` on a service | Works |
| Typed errors with `registerErrorClass` | `fails` | Works |
| No equivalent | `durable.check` tries every path | Works for activities |
| No equivalent | `durable.upgrade` tries a deploy at every point | Works for activities |
