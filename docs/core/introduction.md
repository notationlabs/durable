# Introduction

Notation Durable is a TypeScript workflow and state library that runs locally or anywhere with SQLite. A workflow is made of steps, and Durable saves the result of each step.

- :yes Continues after a crash or restart
- :yes Waits for days, with no worker running
- :yes Shares state between workflows and your app
- :yes Needs no database server or message queue

::facts

- Version: :version
- Licence: MIT
- Runs on: [Bun/Node](../environments/bun-and-node.md), [Cloudflare](../environments/cloudflare-execution.md)
- Source: [GitHub](https://github.com/notationlabs/durable)

::

A workflow with explicit step keys can [move to Blood](./moving-to-blood.md) while it is running. The two workers use the same execution records.

## Workflows

A workflow is an async generator function wrapped with `workflow()`. Each durable action inside the generator runs through `yield*`, which records the step result before the function advances to the next line.

This onboarding workflow sends a welcome email, waits three days, and sends a follow-up email:

::code-group

```ts [src/workflows/onboarding.ts]
import { workflow } from "@notation/durable";
import { sendEmail } from "../email.ts";

const THREE_DAYS_MS = 3 * 24 * 60 * 60 * 1000;

export const onboarding = workflow<{ email: string }, void>(async function* (
  step,
  event
) {
  const { email } = event.params;

  yield* step.run("send-welcome", async () => {
    await sendEmail(email, "Welcome to Acme");
  });

  yield* step.delay("wait-three-days", THREE_DAYS_MS);

  yield* step.run("send-tips", async () => {
    await sendEmail(email, "Tips for your first week");
  });
});
```

```ts [src/email.ts]
export async function sendEmail(to: string, subject: string) {
  console.log(`Sending "${subject}" to ${to}`);
}
```

::

Use workflows for:

- **Delayed sequences** – Onboarding emails, trial reminders and follow-ups.
- **Retried calls** – Requests to external services that sometimes fail.
- **Payments** – Charges that [must not happen twice](./external-effects.md) after a crash.
- **Child workflows** – Workflows that start other workflows and wait for them.
- **Concurrent branches** – Independent steps that run at the same time.

## Stores

A store is durable state identified by a name, a Standard Schema validator, and an ID. Stores live outside any single [execution]{term} – workflows read, update, and wait on stores as steps, while external code such as an HTTP route handler reads and mutates the same store through your [runtime]{term} instance.

This example defines an `approval` store, pauses a workflow until a manager approves an expense, and then emails the employee. Application code records the approval:

::code-group

```ts [src/workflows/expense.ts]
import { workflow } from "@notation/durable";
import { sendEmail } from "../email.ts";
import { Approval } from "../stores/approval.ts";

export const expense = workflow<{ expenseId: string; email: string }>(
  async function* (step, event) {
    const { expenseId, email } = event.params;
    const approval = step.store(Approval, { id: expenseId });

    yield* approval.when("approved", (state) => state.approved);

    yield* step.run("send-email", () => sendEmail(email, "Expense approved"));
  }
);
```

```ts [src/durable/runtime.ts]
import { SqliteRuntime, createSqliteDb } from "@notation/durable/sqlite/bun";

const db = createSqliteDb({ path: "./.db/durable.sqlite" });

export const runtime = new SqliteRuntime(db);
```

```ts [src/routes/approve.ts]
import { runtime } from "../durable/runtime.ts";
import { Approval } from "../stores/approval.ts";

export async function approveExpense(expenseId: string) {
  const approval = runtime.stores.store(Approval, expenseId);

  await approval.update((draft) => {
    draft.approved = true;
  });
}
```

```ts [src/stores/approval.ts]
import { defineStore } from "@notation/durable";
import * as v from "valibot";

export const Approval = defineStore(
  "approval",
  v.object({ approved: v.boolean() }),
  { initial: () => ({ approved: false }) }
);
```

```ts [src/email.ts]
export async function sendEmail(to: string, subject: string) {
  console.log(`Sending "${subject}" to ${to}`);
}
```

::

Once `approveExpense` sets `approved` to true, Durable automatically schedules the waiting workflow to resume and email the employee.

Use stores for:

- **Approvals and callbacks** – Decisions from a person or a webhook.
- **Mailboxes and queues** – Messages that arrive over time, each claimed by one workflow.
- **Shared coordination** – Counters, locks or records that workflows and HTTP handlers share.

## How Durable runs in your app

An execution runs in [deliveries]{term}. In each delivery, a worker runs the workflow from the top. Finished steps return their saved results, and new steps run until the workflow finishes or has to wait.

No worker runs while the workflow waits in `step.delay`, `step.poll` or `store.when`. When the time arrives or the store changes, a [dispatcher]{term} starts a new delivery.

Follow the [Quickstart](./quickstart.md) to set up a runtime, worker and dispatcher on Bun or Node.
