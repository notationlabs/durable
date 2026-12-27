# SQLite storage

Each `durable.sqlite.File` layer owns one connection. Threads that share that layer can share a commit. Another layer, even in the same process, opens a separate connection. SQLite arbitrates writers between connections.

## Opening a file

`packages/durable/sqlite/sqlite.blood` opens and checks the file, closes that handle and reopens it in trusted mode. This avoids a repeated full check after a write from another connection. It configures a busy timeout, WAL and `synchronous = FULL`. Use a local file shared by trusted processes.

`packages/durable/schema.blood` compares the tables, indexes and columns with the expected schema. An empty file gets the complete schema. An older file can acquire missing columns and indexes. A TypeScript worker reads the same executions, responses, requests and waiters.

## Group commit

Suppose A and B both want to store a step. B is waiting for the same connection when A asks to commit.

1. A began with `BEGIN IMMEDIATE`. A passes the open transaction to B and waits on a channel. A has received no acknowledgement.
2. B starts `SAVEPOINT _gc`. Its writes see A's staged changes. If B succeeds, it releases the savepoint. Releasing that savepoint still does not acknowledge either step.
3. The last writer executes `COMMIT` and sends the result to every waiting writer. Only now can each step report success.

Only queued immediate transactions can join. The oldest such waiter goes first. The group ends at 64 writers or when there is no eligible waiter. The connection does not wait for more work to arrive. Readers, deferred and exclusive transactions use the connection outside the group.

## Failure paths

| Failure | Required behaviour |
| --- | --- |
| B asks to roll back | Roll back to its savepoint and release it. Commit the earlier writers and finish the group |
| Rollback to the savepoint or release fails | Fail the group and roll back the open transaction. B's changes could still be present |
| Outer commit fails | Report failure to all staged writers. Clean up the transaction before reusing the connection |
| Connection remains in a transaction or is poisoned | Close it. A later caller can reopen a file |
| A delayed rollback names a previous transaction | Reject it without taking the new owner's connection |

Each logical transaction has an ID. Access to the active connection and the ID check share a lock. Queued callers time out independently. A writer that handed over a transaction waits for its commit result.

## Prepared statements

`statements.blood` keeps up to 64 statements per connection. SQL text maps to a slot. Eviction updates the index for any moved statement. A failed step or reset evicts the statement. A schema change can recompile a query during its first step, so the adapter reads column names and counts after that step.

Run the [SQLite tests and process probes](./testing.md) after changing these paths. A successful integrity check alone cannot tell whether every acknowledged write survived.
