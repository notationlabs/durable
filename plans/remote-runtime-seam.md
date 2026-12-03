# The seam between a remote runtime and the local process

A remote runtime gives the local process two things that a local runtime does not: pushed wakes, and a call that reads all the step records of an execution. Both are optional members of `Runtime` in `packages/core/src/base/runtime.ts`, and `@durable/core` exports their types. `SqliteRuntime`, `MemoryRuntime` and the Cloudflare runtimes do not set them, so they behave as before.

## Types

```ts
// packages/core/src/base/runtime.ts

/**
 * `executionId` names the execution that became due. Without it, any
 * execution may have become due.
 */
export type ExecutionWakeListener = (executionId?: string) => void;

export interface RuntimeWakes {
  /** Calls `listener` each time an execution may have become due. Returns a function that removes the listener. */
  subscribe(listener: ExecutionWakeListener): () => void;
}

/**
 * The latest record of each step of one execution, by step key. A `null`
 * record was left out, for example because it is too large to send. A read
 * of that step goes to the runtime. A step that is not in the map has no
 * record.
 */
export type StepRecordCopy = ReadonlyMap<string, HeapRecord | null>;

export abstract class Runtime {
  // ...the clients, as before...
  declare readonly wakes?: RuntimeWakes;
  readStepRecords?(executionId: string): Promise<StepRecordCopy>;
}
```

`wakes` is declared with `declare`, so the base class does not define the field. A subclass can set it in its constructor or define it as a getter.

## `wakes`

The remote runtime calls the listener when the store tells it that an execution became due. Examples are an admission, a store commit that wakes a waiter, an effect settlement, a join, a cancellation request, a released lease, and an acknowledgement that leaves the execution due. It passes the execution ID when it knows it.

After a reconnect, wakes may have been lost. The runtime should then call the listener once without an ID.

The listener must not throw, and it does no I/O itself. It may be called at any time, also during a call to the runtime.

When `runtime.wakes` is set, `ExecutionDispatcher` works like this:

- It subscribes in `start()` and unsubscribes in `stop()`.
- It ignores a wake whose ID is not in `filter.executionIds`. A wake without an ID always counts.
- On a wake, it claims at once. If a claim is in flight, it claims again when that claim ends. A delivery that ends counts as a wake.
- After a claim that took fewer leases than it had free slots, it does not claim again at once. It waits for a wake, a wake time or the poll.
- When a delivery ends `suspended` with a `wakeAt`, it claims at that time. It computes the delay with `runtime.clock`, so the clock of a remote runtime should follow the store's clock.
- The poll remains as a fallback, for a lost wake and an expired lease. Its default is `DEFAULT_WAKE_POLL_INTERVAL` (5,000 ms) instead of 10 ms. `pollInterval` overrides it.

## `readStepRecords`

`WorkflowRunner.run` calls `runtime.readStepRecords(executionId)` once at the start of each delivery, when the method exists. For the rest of that delivery, the heap client answers `readStep` for that execution from the copy and from the delivery's own writes (`cachedHeap` in `packages/core/src/lib/cached-heap.ts`). It calls the runtime only for a `null` record, for another execution, and for the first read after `recordCancellation`. Writes still go to the runtime.

The copy is correct only because the delivery holds the lease, and every write to the execution's step records carries the lease. Call `readStepRecords` after the claim, not before.

If `readStepRecords` rejects, the delivery rejects with an `InfrastructureError`, and the dispatcher releases the lease.

## The end of an execution

The dispatcher emits the end of each execution that it acknowledges on the invoker's `workflowEndEmitter`. A `createExecutionObserver` with that emitter as its `notifier` reads the record at once, so a slow `pollInterval` does not delay the result. `createLocalSdk(runtime, { invoker, pollInterval })` passes the emitter for you. The remote runtime does not need to do anything for this.
