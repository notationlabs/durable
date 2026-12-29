---
"@notation/durable": minor
---

A workflow in a Durable Object writes fewer rows. With `inDispatcher`, an execution with one step writes 6 rows instead of 13, and an execution with ten steps writes 15 instead of 22.

Blood workflows in a Durable Object save the same rows.

If the process stops after a workflow returns but before its result is stored, and the next delivery runs code with a new step at the end, that step now runs. Before, the execution diverged.

A Durable Object from version 0.10 to 0.12 moves to the new table layout the first time this version opens it. Running workflows continue. The move writes one row for each finished execution, and another if you use retention. A Durable Object from 0.10 or 0.11 also writes one for each store update that a workflow step has made. The next minor release removes this migration, so deploy this version and let every Durable Object run on it before you upgrade further.

If you roll back to an earlier version, that version treats an execution in its first delivery as workflow version 1. Finish or cancel those executions first if you use workflow versions.
