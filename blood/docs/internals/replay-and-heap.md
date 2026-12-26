# Replay and the step heap

A delivery reconstructs local values by running the function again. A worker needs the encoded arguments, the first recorded workflow version and the latest attempt of each key. There is no saved stack.

## Loading a delivery

`Heap.read_steps` loads the records and verifies the delivery’s lease before the runner enters workflow code. `Replay.new` in `packages/durable/step.blood` indexes records by the author's key. It also builds an `unconsumed` set. A step removes its key from that set when the current code encounters the record.

`Replay.request` checks whether a key belongs to the same operation. A duplicate use in one run or a change of step kind can indicate divergence. A record from an older TypeScript runtime can lack the kind. The response still has to fit the operation and the result type.

## Reading and writing

| What the runner sees | Action |
| --- | --- |
| Finished attempt | Decode and return its result or raise its failure |
| Unfinished attempt | Resume the operation using the saved deadline, retry or wait data |
| No attempt | Check replay progress, cancellation and handover before starting work |
| Different record already saved for this attempt | Preserve it and stop the conflicting run |

`Replay.response_of` parses a response once and reuses it in other runs of the same delivery. `Replay.wrote` invalidates the parsed entry when another attempt for that key becomes current. The cache is private to the delivery.

The heap stores attempt numbers from zero. `Heap.write_step` compares the lease and returns the actual record, including after a repeated write. `write_decision` also removes abandoned waits. `write_cancellation` commits all affected records and the delivery of the cancellation together. See [Heap Client](../authoring/heap-client.md).

## Detecting incompatible code

Before taking new work outside a branch, the runner checks for records the new code has skipped. A workflow that used to call `charge` cannot simply remove it and proceed to `ship`. The check inside a combinator accounts for other branches still replaying their records.

Divergence parks the execution. Pending wakes survive. Read the diagnostic, restore a compatible path, then clear the divergence. Clearing it never deletes history. See [Replay Stability](../core/replay-stability.md) for version and patch examples.
