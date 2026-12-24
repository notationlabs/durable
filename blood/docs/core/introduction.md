# Introduction

Durable for Blood is a workflow and state library that runs locally or anywhere with SQLite. A workflow is made of steps, and Durable saves the result of each step.

- :yes Continues after a crash or restart
- :yes Waits for days, with no task or thread for the workflow
- :yes Shares state between workflows and your app
- :yes Needs no database server or message queue
- :yes Checks a workflow against every crash that it can have, in a test

Durable for Blood has the same model as [Durable for TypeScript](../../../docs/core/introduction.md). It is not published yet, and Blood itself is before version 1.0.

## Workflows

A workflow is a function with `@derive(durable.Workflow)`. The actions of a workflow are operations of a service with `@derive(durable.Activity)`. Durable records the result of each operation before the workflow goes on.

This onboarding workflow sends a welcome email, waits three days, and sends a follow-up email:

```blood [onboarding.blood]
const THREE_DAYS: u64 = 3 * 24 * 60 * 60 * 1000

@derive(durable.Activity)
pub service Email {
    fn send(to: str, subject: str) fails { durable.Stopped }
    fn is_recorded() -> bool { false }
}

@derive(durable.Workflow)
pub fn onboarding(email: str) needs { Email, durable.Step } fails { durable.Stopped } {
    Email.send(email, "Welcome to Acme")?
    durable.Step.delay(THREE_DAYS)?
    Email.send(email, "Tips for your first week")?
}
```

The signature says what the workflow uses. `needs` lists the services that it calls, and `fails` lists the ways in which it can fail. `durable.Stopped` is how Durable ends a run of the function when the workflow has to wait.

Use workflows for:

- **Delayed sequences** – Onboarding emails, trial reminders and follow-ups.
- **Retried calls** – Requests to external services that sometimes fail.
- **Payments** – Charges that [must not happen twice](./external-effects.md) after a crash.
- **Child workflows** – Workflows that start other workflows and wait for them.
- **Concurrent branches** – Independent steps that run at the same time.

## Stores

A store is durable state. It has a type, and an ID. Stores live outside any single [execution]{term}. Workflows read, update and wait on a store as steps, and other code, such as an HTTP handler, reads and changes the same store directly.

This example defines an `Approval` store. The workflow waits until a manager approves an expense, and then emails the employee. The application records the approval:

::code-group

```blood [expense.blood]
@derive(durable.Workflow)
pub fn expense(
    expense_id: str,
    email: str,
) needs { Email, durable.Step, durable.StoreSteps } fails { durable.Stopped } {
    let approval = durable.Step.store<Approval>(expense_id)

    approval.when { state => state.approved }?

    Email.send(email, "Expense approved")?
}
```

```blood [approve.blood]
pub fn approve_expense(expense_id: str) needs { durable.Stores } fails { durable.Infrastructure } {
    let approval = durable.Stores.store<Approval>(expense_id)

    approval.update { mut state => state.approved = true }?
}
```

```blood [approval.blood]
@derive(durable.Store, std.Json)
@durable.Store(name: "approval")
pub struct Approval {
    pub approved: bool = false
}
```

::

When `approve_expense` sets `approved` to `true`, Durable makes the waiting workflow ready to run, and it emails the employee.

Use stores for:

- **Approvals and callbacks** – Decisions from a person or a webhook.
- **Mailboxes and queues** – Messages that arrive over time, each claimed by one workflow.
- **Shared coordination** – Counters, locks or records that workflows and HTTP handlers share.

## How Durable runs in your app

An execution runs in [deliveries]{term}. In each delivery, a task of the [dispatcher]{term} runs the workflow from the top. Finished steps return their saved results, and new steps run until the workflow finishes or has to wait.

A workflow that waits in `durable.Step.delay` or `approval.when` uses no task. When the time arrives or the store changes, the dispatcher starts a new delivery.

## Checking a workflow

A worker can die between any two steps, and also after an action but before its result is saved. `durable.check` runs a workflow through each of these cases in an ordinary test. The rule in this test is that a finished onboarding has sent both emails:

```blood [introduction_tests.blood]
test "a new customer gets both emails" {
    provide { durable.Checker, Email.Checked } {
        durable.check(.{}, { => onboarding.run("ada@example.com") }, { path, end =>
            if end is .Done(_) && Email.send_count(path) < 2 { .Some("forgot an email") } else { .None }
        })
    }
}
```

The TypeScript library has no equivalent. [Testing](./testing.md) explains how to write such a rule.

Follow the [Quickstart](./quickstart.md) to run a workflow with SQLite.
