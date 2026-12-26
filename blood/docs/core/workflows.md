<!-- code: code/steps -->

# Workflows

A workflow is a function with `@derive(durable.Workflow)`. Notation Durable runs the function inside [deliveries]{term}, and each delivery starts at the first line.

This workflow renders an invoice and sends it by email. The services that it calls are in the second tab:

::code-group

```blood [send_invoice.blood]
@derive(Eq, std.Json)
pub struct Sent {
    pub sent_to: str
}

@derive(durable.Workflow)
pub fn send_invoice(
    @durable.Workflow(name: "invoiceId") invoice_id: str,
    email: str,
) -> Sent needs { durable.Step, Invoices, Mailer, durable.Log } fails { durable.WorkflowCancelled, durable.Stopped } {
    let pdf = durable.Step.run("render-pdf") { Invoices.render_pdf(invoice_id) }?
    durable.Step.run_unit("send-email") { Mailer.send(email, pdf) }?

    durable.Log.info("Sent invoice", [.Str("invoiceId", invoice_id)])
    Sent { sent_to: email.clone() }
}
```

```blood [services.blood]
@derive(durable.Activity)
pub service Invoices {
    /// Returns the URL of the PDF.
    @durable.Activity(idempotent)
    fn render_pdf(invoice_id: str) -> str
}

@derive(durable.Activity)
pub service Mailer {
    fn send(to: str, attachment: str)
}
```

::

## Function signature

The signature of the function tells Durable what the workflow takes, returns and uses:

| Part | Description |
| :--- | :--- |
| Parameters | The params of the workflow, which the caller passes when it triggers the execution |
| Return type | The result, which the caller receives |
| `needs` | The services that the workflow uses, both those of Durable and those of the app |
| `fails` | The failures that can end the function, including the two that every step can raise |

A workflow can use these services of Durable:

| Service | What it has |
| :--- | :--- |
| `durable.Step` | `run`, `delay`, `poll`, `event`, `patched` and `cancellation` |
| `durable.StoreSteps` | The operations of a [store](./stores.md) |
| `durable.EffectSteps` | [External effects](./external-effects.md) |
| `durable.Children` | [Child workflows](./child-workflows.md) |
| `durable.Branches` | [Concurrent steps](./concurrent-steps.md) and [step graphs](./step-graphs.md) |
| `durable.Log` | `debug`, `info`, `warn` and `error` with optional fields |

Code outside steps runs again in every delivery, so a workflow writes a log line again in each delivery that reaches it.

### Failures of a step

Every step can raise two failures, so a workflow with a step has both in its `fails`:

| Failure | When a step raises it |
| :--- | :--- |
| `durable.Stopped` | The workflow has to wait, so the delivery ends here. A workflow never catches it |
| `durable.WorkflowCancelled` | Somebody [cancelled](./cancellation.md) the execution. A workflow can catch it to clean up, and raises it again |

End every step with `?`, which passes both on:

::dont[The step has no `?`]

```blood [refused/no_question_mark.blood]
@derive(durable.Workflow)
fn send_welcome(email: str) needs { durable.Step, Mailer } fails { durable.WorkflowCancelled, durable.Stopped } {
    durable.Step.run_unit("send-email") { Mailer.send(email) }
}
```

```text [refused/no_question_mark.txt]
`durable.Step.run_unit` raises `durable.WorkflowCancelled`, `durable.Stopped`, which are not handled here — write `try ...`, or handle them with `catch`
```

::

::do[The compiler accepts the step with `?`]

```blood [send_reminder.blood]
durable.Step.run_unit("send-email") { Mailer.send(email, "reminder.pdf") }?
```

::

### Services of the app

A workflow calls the outside world through services of your app, and does so inside a step. `@derive(durable.Activity)` on a service writes a stand-in for the [checker](./testing.md), such as `Mailer.Checked`. The derive changes nothing in production.

`@durable.Activity(idempotent)` says that a repeated call has no further effect. This is also only for the checker.

### Forbidden services

The clock, a random number or a file can give a different answer in each delivery. The compiler refuses a workflow that needs the services of the standard library for them:

::dont[The workflow reads the clock]

```blood [refused/clock.blood]
@derive(durable.Workflow)
fn verify_email(
    email: str,
) needs { Codes, durable.Step, std.sys.Clock } fails { durable.WorkflowCancelled, durable.Stopped } {
    let code = "${std.sys.Clock.now()}"
    durable.Step.run_unit("email-code") { Codes.send(email, code) }?
}
```

```text [refused/clock.txt]
a workflow can't use `std.sys.Clock`, because a replay would get a different answer
```

::

::do[A service creates the code, and a step records it]

```blood [verify_email.blood]
let code = durable.Step.run("create-code") { Codes.create() }?

durable.Step.run_unit("email-code") { Codes.send(email, code) }?
```

::

The services of Durable that are for code outside a workflow are refused too. `durable.Stores` is an example. A workflow uses [`durable.Step.store`](./stores.md) instead, which records what it reads.

```text [refused/stores_in_workflow.txt]
a workflow can't use `durable.Stores`, because its calls aren't recorded
```

The compiler can't see whether a service of your app is called inside a step. The checker finds a call that isn't. See [Code outside steps](./steps.md#deliveries-and-replay-code-outside-steps).

### Attributes

Blood has no attributes on functions, so the settings of a workflow go on its parameters:

| Attribute | Description |
| :--- | :--- |
| `@durable.Workflow(id: "sendInvoice")` | On the first parameter. The ID of the workflow. Without it, the ID is the name of the function with hyphens, such as `send-invoice` |
| `@durable.Workflow(version: 3)` | On the first parameter. The [version](./replay-stability.md#workflow-versions) of the workflow. Without it, the version is 1 |
| `@durable.Workflow(name: "invoiceId")` | On any parameter. The name of the param in the database and in HTTP requests. Without it, that is the name of the parameter |

A workflow without params has the parameter `_p: ()`, which can have the ID and the version. Durable doesn't store it.

## Params and results

The types of the parameters and of the result must be [durable](./step-values.md), which means that they have `std.Json`. Leave out the return type if the workflow returns nothing.

The compiler checks the params where a caller writes them:

::dont[The email address is a number]

```blood [refused/wrong_params.blood]
let _ = durable.Executions.trigger(welcome.trigger(42))?
```

```text [refused/wrong_params.txt]
expected `str`, found `u64` (refused.start)
```

::

`@derive(durable.Workflow)` writes these functions for the callers of `send_invoice`:

| Function | Description |
| :--- | :--- |
| `send_invoice.trigger(invoice_id, email)` | Returns a `durable.Trigger` with the ID and the params, for [`durable.Executions.trigger`](./executions.md#starting-executions) |
| `send_invoice.trigger_and_wait(invoice_id, email)?` | Starts an execution and [returns its result](./executions.md#waiting-for-outcomes-starting-and-waiting-in-one-call) |
| `send_invoice.child(invoice_id, email)` | Returns the request with which another workflow starts this one as a [child](./child-workflows.md) |
| `send_invoice.result(outcome)?` | Reads the result from an outcome, or raises the failure of the workflow |
| `send_invoice.id()` | Returns the ID, `"send-invoice"` |
| `send_invoice.params(invoice_id, email)` | Returns the params as they are stored |

It also writes the layer `send_invoice.Route` for the [workflow router](#workflow-router), and `send_invoice.run(..)` for the [checker](./testing.md).

## The event

`durable.Step.event()` returns what Durable knows about the execution:

| Field | Description |
| :--- | :--- |
| `workflow_id` | The ID of the workflow in the router |
| `execution_id` | The unique ID of this execution |
| `workflow_version` | The [version](./replay-stability.md#workflow-versions) that the execution started with |
| `context` | Metadata that the caller attached to the execution. Read it with `event.value<T>(name)` |

The caller adds a value to the context with `with_context`, and the workflow reads it by its name:

::code-group

```blood [trigger.blood]
pub fn remind(email: str, user: str) -> str needs { durable.Executions } fails { durable.TriggerError, durable.Infrastructure } {
    let trigger = send_reminder.trigger(email).with_context("requestedBy", user)
    durable.Executions.trigger(trigger)?.execution_id
}
```

```blood [send_reminder.blood]
let event = durable.Step.event()
let requested_by = event.value<str>("requestedBy") ?? "nobody"
```

::

`event.value<T>(name)` returns `.None` if the context has no value with this name, or if the value has another type.

A trigger policy of the HTTP server can also put values into the context before [admission]{term}, such as the ID of the user. See [HTTP Server](./http-server.md).

## Workflow router

A worker finds the workflow of an execution with the service `durable.Router`. You add a workflow to the router with its layer `Route`:

```blood [workflows_tests.blood]
Invoices.Fake,
Mailer.Fake,
send_invoice.Route,
send_reminder.Route,
```

Each `Route` runs its own workflow, and passes every other execution on to the `Route` before it. The bundle `durable.Worker` has the start of this chain. A worker with two workflows of the same ID doesn't start.

[Admission]{term} does not check the workflow ID, because the caller and the worker can be different processes. If the worker has no `Route` for an execution, the execution fails in its first delivery with `No workflow registered for "<workflow_id>"`.

### Renaming a workflow

Durable stores the workflow ID with every execution. If you rename the function of a workflow, keep its old ID with `@durable.Workflow(id: "..")`.

If the ID itself has to change, `durable.Router.Renamed` runs the executions that have the old ID:

```blood [workflows_tests.blood]
durable.Router.Renamed("remind", send_reminder.id()),
```

`Renamed` only helps with deliveries. [Child workflows](./child-workflows.md), idempotent triggers, lists and [retention](./retention.md) policies still treat the two IDs as different workflows.
