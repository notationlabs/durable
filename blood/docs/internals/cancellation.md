# Cancellation

A request and its delivery are separate writes. Look at `requested_at` and `delivered_at` on the execution to tell them apart.

## Request

`ExecutionState.cancel` in `packages/durable/execution.blood` saves the first reason and wakes the execution. A request made during a delivery stays pending when that delivery suspends. Repeating a cooperative request preserves the original reason and time.

Storage also walks the attached descendants. A descendant keeps the source execution ID where the request began. A detached child is outside this propagation. If a child starts while the parent has an undelivered request, the start transaction includes the inherited cancellation.

## Delivery

A worker gets the cancellation with its claim. Replay returns the earlier recorded results as usual. When the workflow reaches an unfinished step, the runner writes the cancellation response and the receipt time. In branches, it collects the affected steps and surrounding decisions first.

`Heap.write_cancellation` checks for conflicts and commits the collection in one transaction. A crash before that commit leaves the request available. A crash after it lets replay raise the recorded failure at the same point. The workflow can catch `WorkflowCancelled` and run cleanup steps. It can inspect `Step.cancellation()` after receipt.

## Force

A force request can upgrade a cooperative request. It ends the execution, advances the token, drops its waits and wakes its joiners. A stale worker cannot commit another step. A worker process can also be stopped on a failed renewal. External calls that already reached a provider still need reconciliation.

A terminal execution keeps its outcome on any later request. Use the [cancellation suite](../authoring/conformance.md) to check first-reason preservation, propagation, receipt and force cancellation under write faults.
