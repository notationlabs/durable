# Concurrent combinators

Blood re-enters the workflow to run branches. `packages/durable/branches.blood` exposes the workflow API, `branch.blood` tracks the groups of branches, and `drive.blood` schedules runs within a delivery.

## One delivery, several runs

The main run visits branch bodies and finds the calls that are ready. A call gets a run of its own. On a native worker a task replays the function to that call, executes it and records the result. The main run can then replay the branch with the new record. This is why an activity belongs inside its step even when the surrounding code appears to run once.

The scheduler can start a call, run the function again, wait for a completion or end the delivery. It drains completions that are already available before running the function again. It joins every task before returning the outcome.

On Cloudflare a separate module instance can handle a call. It receives the progress needed to replay up to that call and returns a landing with the new information. The dispatcher still owns the stored records.

## Graphs

A node is ready only when its dependencies returned. A node with several parents may need values computed by several earlier branches. A call can follow a known chain of single-parent dependencies in the same native task, saving a trip through the main run for each link.

The runner reserves a downstream node before it enters it. A node already claimed, queued or running cannot run a second time. The optimisation is limited to eligible top-level graphs with parallelism available. Cancellation, a closed group, abandonment and a shutdown request inhibit further calls. Each step still has a separate key and commit.

## Decisions

| Combinator | What ends it |
| --- | --- |
| All | Every branch returned, or a branch failed |
| Settle | Every branch returned or failed |
| Race | A branch returned, or all failed |
| Graph | All required nodes returned, or a node failed |

A graph uses the same stored kind as an all operation. A decision records the verdict and, where needed, a branch index. Replay reconstructs each value from its own step records. A race also replays the losing branches up to the steps held by the decision. A recorded failure in one of those branches cannot replace the winner. A decision and the removal of abandoned waits commit together.

A losing branch may already have started an external call. Its result can still be recorded. Abandonment prevents further work in that branch. It cannot undo a call to another system. See [Concurrent Steps](../core/concurrent-steps.md).
