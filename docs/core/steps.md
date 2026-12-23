# Steps

Steps perform actions, pauses, and polling inside a workflow. Notation Durable records each step's outcome under its key so replays return saved results instead of running finished work again.

```ts [src/workflows/deploy-site.ts]
import { workflow } from "@notation/durable";
import { builds, cdn, hosting } from "../services.ts";

export const deploySite = workflow<{ siteId: string }, void>(async function* (
  step,
  event
) {
  const { siteId } = event.params;

  const build = yield* step.run("start-build", async () => {
    return await builds.start(siteId);
  });

  yield* step.poll(
    "wait-for-build",
    { retryInterval: 10_000, maxAttempts: 30 },
    async () => {
      const status = await builds.status(build.id);
      return status === "finished";
    }
  );

  yield* step.run("publish", async () => {
    await hosting.publish(siteId, build.id);
  });

  yield* step.delay("settle", 5 * 60_000);

  yield* step.run("purge-cache", async () => {
    await cdn.purge(siteId);
  });
});
```

## `step.run`

`step.run` runs a synchronous or async function and saves its return value:

```ts [src/workflows/deploy-site.ts]
const build = yield* step.run("start-build", async () => {
  return await builds.start(siteId);
});
```

- The [key]{mark='"start-build"'} is the name of the step.
- The function [starts the build]{mark="builds.start(siteId)"}.
- Durable saves the [result]{mark="const build"} under the key.

After the result is saved, a replay returns it and does not run the function again.

If the process stops before the result is saved, the function runs again. For a payment, or anything else that must not happen twice, use [`step.effect`](./external-effects.md).

On both the initial run and every subsequent replay, `step.run` returns the decoded copy of the recorded value so workflow code always observes the same representation.

If the step function throws a standard error, `step.run` records it and throws it into the workflow for handling. When it throws `RetryableError`, the step suspends and retries up to its configured attempt limit and interval before throwing the final error (see [Errors & Retries](./errors-and-retries.md)).

You can also pass `{ schema }` as the options argument (`step.run("start-build", fn, { schema })`) using any Standard Schema validator to validate the decoded value on the first run and on every replay. See [Step Values](./step-values.md) for schema validation.

## `step.delay`

`step.delay` pauses execution for a duration in milliseconds:

```ts [src/workflows/deploy-site.ts]
yield* step.delay("settle", 5 * 60_000);
```

When `step.delay` is reached for the first time, it computes the wake timestamp from the [runtime]{term} clock (`clock() + ms`) and suspends the delivery. No worker stays alive during the wait.

Once the wake time passes, the [dispatcher]{term} starts a new delivery, marks the delay as passed, and resumes past it. Subsequent replays pass a completed delay immediately without consulting the clock again.

## `step.poll`

`step.poll` evaluates a synchronous or async predicate on an interval until it returns `true`:

```ts [src/workflows/deploy-site.ts]
yield* step.poll(
  "wait-for-build",
  { retryInterval: 10_000, maxAttempts: 30 },
  async () => {
    const status = await builds.status(build.id);
    return status === "finished";
  }
);
```

| Option | Description |
| :--- | :--- |
| `retryInterval` | Milliseconds to wait between predicate checks |
| `maxAttempts` | Maximum number of checks to perform, including the first |

Each check follows the predicate's return value or thrown error:

| Predicate result | Step behavior |
| :--- | :--- |
| Returns true | Completes with `void` and advances the workflow |
| Returns false | Retries every `retryInterval` ms until `maxAttempts` checks fail with `RetryableError` |
| Throws `RetryableError` | Retries with the `maxAttempts` and `retryInterval` of that error |
| Throws any other error | Records the error and throws without further attempts |

Both `RetryableError` and errors thrown by the predicate can be caught with `try` / `catch`.

## Deliveries and replay

A workflow runs in **deliveries**. Each delivery runs the workflow from its first line. When the workflow has to wait, the delivery ends and the worker stops. When the wait is over, the [dispatcher]{term} starts a new delivery.

For example, the workflow in the [Quickstart](./quickstart.md) sends an email, waits three seconds and sends another email. It needs two deliveries:

| Step | Delivery 1 | Delivery 2 |
| :--- | :--- | :--- |
| `send-welcome` | Runs | Returns the saved result |
| `wait` | Starts to wait | Has finished |
| `send-tips` | Not reached | Runs |

A step that has finished returns its saved result, or throws its saved error. Its function does not run again.

### Code outside steps

Code outside steps runs again in every delivery that reaches it. Put random values, the current time and side effects inside a step, so that every delivery sees the same result.

::dont[The saved code is not the code in the email]

```ts [src/workflows/verify-email.ts]
const code = crypto.randomUUID(); // [!code highlight]

yield* step.run("email-code", () => sendCode(email, code));
yield* step.delay("wait", 60_000);
yield* step.run("save-code", () => saveCode(email, code));
```

The wait ends the first delivery. The second delivery creates a new code, and saves that one.

::

::do[Create the code in a step]

```ts [src/workflows/verify-email.ts]
const code = yield* step.run("create-code", () => crypto.randomUUID()); // [!code highlight]

yield* step.run("email-code", () => sendCode(email, code));
yield* step.delay("wait", 60_000);
yield* step.run("save-code", () => saveCode(email, code));
```

::

## Execution statuses

Every execution has one of six statuses exposed through the SDK:

| Status | Description |
| :--- | :--- |
| `admitted` | Execution is recorded and no delivery has finished yet |
| `running` | A worker is currently running a delivery for the execution |
| `suspended` | Last delivery paused at a delay, poll, retry backoff, store wait, effect, or join |
| `completed` | Workflow returned a value and finished |
| `failed` | Workflow threw an uncaught error or produced an invalid value |
| `cancelled` | Execution stopped due to a cancellation request |

`completed`, `failed`, and `cancelled` are terminal statuses. Once an execution reaches a terminal status, Durable never delivers workflow code for it again.

## Step keys

Every step has a string key that identifies its recorded outcome within an execution. When a workflow replays, Durable matches each step to its stored record by key.

```ts [src/workflows/reminders.ts]
const overdue = yield* step.run("load-overdue", async () => {
  return await invoices.overdue(customerId);
});
```

### Unique keys and loops

No two steps in the same execution may share a key. Inside a loop, put something that is different in each iteration in the key, such as an ID or the loop index:

::dont[Every reminder has the same key]

```ts [src/workflows/reminders.ts]
for (const invoice of overdue) {
  yield* step.run("remind", () => mailer.sendReminder(invoice));
  //              ^^^^^^^^! Error: Each step in a loop must have a unique cache key.
}
```

::

::do[Put the invoice ID in the key]

```ts [src/workflows/reminders.ts]
for (const invoice of overdue) {
  yield* step.run(`remind:${invoice.id}`, () => mailer.sendReminder(invoice));
}
```

::

Workflow `try` / `catch` blocks cannot catch this error.

Every step other than `step.run`, `step.delay`, `step.poll`, `store.get`, and untimed `store.when` requires an explicit key.

### Keyless steps

`step.run`, `step.delay`, and `step.poll` allow omitting the key argument:

```ts [src/workflows/reminders.ts]
const overdue = yield* step.run(async () => {
  return await invoices.overdue(customerId);
});
```

When you omit the key, Durable hashes the call site's file path, line, and column to generate a key automatically. Relying on source positions introduces two risks:

- **Code edits shift keys** – Adding or removing lines above the step, reformatting, moving the file, or changing bundler output produces a different call-site hash. If a suspended execution replays after that deploy, Durable finds no record under the new hash. The delivery [diverges](./replay-stability.md#divergence) and the step does not run again.
- **Loops fail immediately** – Every pass through a loop calls the same source line and column, so the second iteration hits the duplicate key error.

Always provide explicit string keys in production workflows so records stay stable across edits and deploys. Keyless steps are deprecated; see [Replay Stability](./replay-stability.md).

## Changing workflows across deploys

Durable matches step records solely by step key rather than by step order or index. When you deploy updated workflow code while executions are suspended, the next delivery behaves according to how the keys changed:

| Code change | Next delivery behavior |
| :--- | :--- |
| Remove a finished step | The delivery diverges, because the recorded key is never requested |
| Add a new step before the suspended point | The delivery diverges, because a recorded step after it has not been requested |
| Rename a finished step key | The delivery diverges under the new key |
| Change code inside a finished step | Stored result is returned without running the new code |
| Reorder finished steps | Each step receives its own stored result by key |

Keep a step's key unchanged when updating its code. To change which steps an in-flight execution runs, gate the edit on a [workflow version or a patch](./replay-stability.md).
