# Waiting on State

A workflow can wait until a [store]{term} changes. This workflow waits until a manager approves an expense, and then emails the employee:

```ts [src/workflows/expense.ts]
import { workflow } from "@notation/durable";
import { sendEmail } from "../email.ts";
import { Approval } from "../stores/approval.ts";

export const expense = workflow<{ expenseId: string; email: string }>(
  async function* (step, event) {
    const { expenseId, email } = event.params;
    const approval = step.store(Approval, { id: expenseId });

    yield* approval.when("approved", (state) => state.approved); // [!code highlight]

    yield* step.run("send-email", () => sendEmail(email, "Expense approved"));
  }
);
```

No worker runs during the wait. When [your application code](./external-store-access.md) or another workflow sets `approved` to `true`, Durable wakes the workflow. The [Introduction](./introduction.md#stores) shows the `Approval` store and the code that approves the expense.

## Waiting with `when([key,] selector)`

`when` runs a function on the state of the store. This function is the selector. In the example, the selector is `(state) => state.approved`.

| Selector returns | What happens |
| :--- | :--- |
| `undefined`, `null` or `false` | The [execution]{term} is suspended until the store changes |
| Any other [durable value]{term}, including `0` and `""` | Durable saves the value, and `when` returns it |

`when` does not change the store. The selector must be synchronous and must not change the state. If it throws an error, Durable saves the error, and a replay throws it again.

You can leave out the key when you do not set a deadline. In a loop, use a different key each time, such as `` `wait:${turn}` ``.

## Path tracking and wake triggers

While the selector runs, Durable records which parts of the state it reads. If it does not match, the [delivery]{term} ends, and only a change to those parts wakes the execution. Durable saves the change and wakes the execution in the same atomic write.

For example, these selectors read the [`Conversation` store](./stores.md):

| Selector expression | Wake trigger |
| :--- | :--- |
| `state.inbox.length > 0` | Wakes on changes to `state.inbox` and ignores `state.status` |
| `state.messages[0]?.role` | Wakes on changes to `state.messages[0]` or `state.messages` |

Changes inside `Date`, `Map` and `Set` values also wake the [waiters]{term} that read them. If several changes arrive before the workflow runs, they wake it once.

After a wake, the workflow replays and the selector runs on the current state. If it still does not match, the workflow waits again.

## Timed waits with `when(key, selector, { deadline })`

Set a `deadline` to stop waiting at a certain time. This workflow waits up to two days for the approval:

```ts [src/workflows/expense.ts]
const decision = yield* approval.when("approved", (state) => state.approved, {
  deadline: Date.now() + 2 * DAY, // [!code highlight]
});

if (decision.status === "timed-out") {
  return "expired";
}
```

The `deadline` is a time in milliseconds since the epoch. With a deadline, `when` needs a key, and it returns a `TimedWhenResult`:

| Result | Meaning |
| :--- | :--- |
| `{ status: "matched", value }` | Selector returned a matching value |
| `{ status: "timed-out" }` | `deadline` passed before the selector matched |

These rules decide the result:

- **The deadline does not move** – Durable saves the deadline the first time the workflow waits. A replay computes `Date.now() + 2 * DAY` again, but Durable uses the saved deadline.
- **The selector runs first** – Durable runs the selector before it checks the deadline. If the expense is approved when the workflow wakes, the result is `matched`, even after the deadline.
- **The result does not change** – After Durable saves `timed-out`, a later approval does not change it.

In tests using a custom runtime clock, step delays, retries, and `deadline` checks advance with the mock clock rather than `Date.now()`. Compute deadlines from workflow parameters or fake system time in your test runner so clocks stay aligned.

## Atomic queues and mailboxes with `take`

When two workflows use `when` to wait for the same item, both of them wake and receive it. Use `take` when only one workflow must get each item. It selects the item and changes the store in one atomic write:

```ts [src/workflows/claim-job.ts]
const job = yield* queue.take(
  "claim-next",
  (state) => state.jobs.find((item) => !item.claimedBy),
  (draft, selected) => {
    selected.claimedBy = event.executionId;
  }
);
```

`take` needs a key, a selector and a claim function. Both functions must be synchronous.

1. If the selector returns `undefined`, `null` or `false`, `take` does not change the store, and waits in the same way as `when`.
2. If the selector matches, the claim function changes the state. Durable checks the new state against the schema and saves it.
3. If two executions select the same item, only one of them gets it. The other runs its selector again on the new state, and takes another item or waits.

`take` returns the selected item with the changes from the claim function. After Durable saves the result, a replay returns the same item and does not run the selector or the claim function again.

If `take` throws one of these errors, the store does not change:

| Problem | Error |
| :--- | :--- |
| The new state does not match the schema | `StoreValidationError` |
| The claim function returns a promise | `Error` |
| The selected item is not a durable value | `WorkflowValueError` |

### Messages in a loop

`take` has no deadline. To stop after a time without messages, wait with `when` first, and then take the message. This workflow answers the messages of a conversation, and closes it after 30 minutes without a new one:

```ts [src/workflows/answer-messages.ts]
for (let turn = 0; ; turn++) {
  const waited = yield* conversation.when(
    `wait:${turn}`,
    (state) => state.inbox.length > 0,
    { deadline: Date.now() + 30 * MINUTE }
  );

  if (waited.status === "timed-out") {
    const after = yield* conversation.update(`close:${turn}`, (draft) => {
      if (draft.inbox.length === 0) {
        draft.status = "closed";
      }
    });
    if (after.state.status === "closed") {
      return "closed";
    }
    continue;
  }

  const message = yield* conversation.take(
    `take:${turn}`,
    (state) => state.inbox[0],
    (draft, selected) => {
      draft.inbox.shift();
      draft.messages.push(selected);
    }
  );

  yield* step.run(`reply:${turn}`, () => sendReply(message));
}
```

A message can arrive between the timeout and the update. Check the inbox again in the update, so a competing write makes the updater reconsider whether to close. Each step in the loop has a key that includes `turn`. If another workflow takes the message first, `take` waits for the next message, without a deadline.
