# @notation/durable-conformance

## 0.16.1

### Patch Changes

- 769b65d: Publish from GitHub Actions, with a provenance statement that links the package to its source commit.
- Updated dependencies [769b65d]
  - @notation/durable@0.16.1

## 0.16.0

### Patch Changes

- Updated dependencies [96e093b]
  - @notation/durable@0.16.0

## 0.15.0

### Patch Changes

- Updated dependencies [79ea4f6]
- Updated dependencies [8852c9b]
  - @notation/durable@0.15.0

## 0.14.0

### Patch Changes

- Updated dependencies [c6d8225]
  - @notation/durable@0.14.0

## 0.13.0

### Patch Changes

- Updated dependencies [7191be2]
  - @notation/durable@0.13.0

## 0.12.1

### Patch Changes

- e784177: Deliveries now supply their lease when starting a child and reading replay history. The SQLite and memory runtimes reject a stale lease, so a worker that lost its claim cannot start a detached child or repeat completed calls after pruning. Custom runtimes should check the supplied lease in `start` and `readHistory`. The execution and replay conformance suites cover both cases.

  Workflow store writes and waiter registrations also check the lease inside their transaction. A delivery that loses its lease can no longer modify a store after a forced cancellation. External store clients continue to work without a lease.

  Update the state Worker before moving clients to the new release. Its WebSocket greeting now advertises `delivery-leases` so native Blood workers can detect an older runtime.

  Store waiters now observe changes to a root array’s length, the presence of a property and selectors on primitive state. Property names containing a zero byte or a large decimal integer stay distinct. Existing waiters with rounded numeric paths can still wake.

  Concurrent waits can now register even when every delivery starts past its handover deadline. Rechecking the first wait no longer prevents a sibling branch from making progress.

  The HTTP client exports `ExecutionPrunedError`. The deprecated `/events` route omits the server stack when it returns a cancellation.

- Updated dependencies [e784177]
  - @notation/durable@0.12.1

## 0.12.0

### Patch Changes

- Updated dependencies [25366db]
- Updated dependencies [dc17b62]
- Updated dependencies [29865ed]
- Updated dependencies [6a16e99]
  - @notation/durable@0.12.0
