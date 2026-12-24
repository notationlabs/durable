<!-- code: code/steps -->

# Workflows

A workflow is a function with `@derive(durable.Workflow)`. Durable runs the function in [deliveries]{term}, and each delivery starts at the first line.

This workflow renders an invoice and sends it by email. The services that it calls are in the second tab:

::code-group

```blood [send_invoice.blood]
@derive(Eq, std.Json)
pub struct Sent {
    pub sent_to: str
}

@derive(durable.Workflow)
pub fn send_invoice(
    invoice_id: str,
    email: str,
) -> Sent needs { Invoices, Mailer, durable.Log } fails { durable.Stopped } {
    let pdf = Invoices.render_pdf(invoice_id)?
    Mailer.send(email, pdf)?

    durable.Log.info("Sent invoice $invoice_id")
    Sent { sent_to: email.clone() }
}
```

```blood [services.blood]
@derive(durable.Activity)
pub service Invoices {
    /// Returns the URL of the PDF.
    @durable.Activity(idempotent)
    fn render_pdf(invoice_id: str) -> str fails { durable.Stopped }
}

@derive(durable.Activity)
pub service Mailer {
    fn send(to: str, attachment: str) fails { durable.Stopped }
}
```

::

## Function signature

The signature contains everything that Durable needs to know about the workflow:

| Part | Description |
| :--- | :--- |
| Arguments | The params of the workflow. Durable stores them as JSON when the execution is triggered |
| Return type | The result, which the caller receives |
| `needs` | The services that the workflow uses |
| `fails` | The failures that can end the workflow. It contains `durable.Stopped` if the workflow has a step |

These services of Durable can be in `needs`:

| Service | What a workflow can use it for |
| :--- | :--- |
| `durable.Step` | `durable.Step.delay`, `event`, `store`, `version`, `patched` and `cancellation` |
| `durable.StoreSteps` | The operations of a [store](./stores.md) |
| `durable.Children` | [Child workflows](./child-workflows.md) |
| `durable.Branches` | [Concurrent steps](./concurrent-steps.md) and [step graphs](./step-graphs.md) |
| `durable.Log` | `info`, `warn` and `error` |

### Steps end with `?`

The call of a step ends with `?`, which passes `durable.Stopped` on when the workflow has to wait:

::dont[The call has no `?`]

```blood [refused/no_question_mark.blood]
@derive(durable.Workflow)
fn send_welcome(email: str) needs { Mailer } fails { durable.Stopped } {
    Mailer.send(email)
}
```

```text [refused/no_question_mark.txt]
`refused.Mailer.send` raises `durable.Stopped`, which is not handled here — write `try ...`, or handle them with `catch`
```

::

::do[The compiler accepts the call with `?`]

```blood [send_reminder.blood]
Mailer.send(email, "reminder.pdf")?
```

::

### Services that a workflow can't use

The result of the clock, a random number or a file can be different in each delivery. The compiler refuses a workflow that uses the services of the standard library for them:

::dont[The workflow reads the clock]

```blood [refused/clock.blood]
@derive(durable.Workflow)
fn verify_email(email: str) needs { Codes, durable.Step, std.sys.Clock } fails { durable.Stopped } {
    let code = "${std.sys.Clock.now()}"
    Codes.send(email, code)?
    durable.Step.delay(60_000)?
}
```

```text [refused/clock.txt]
a workflow can't use `std.sys.Clock`, because a replay would get a different answer
```

::

::do[An activity creates the code, and Durable records it]

```blood [verify_email.blood]
@derive(durable.Workflow)
pub fn verify_email(email: str) needs { Codes, durable.Step } fails { durable.Stopped } {
    let code = Codes.create()?

    Codes.send(email, code)?
    durable.Step.delay(60_000)?
    Codes.save(email, code)?
}
```

::

> [!WARNING]
> The compiler doesn't know what your own services do. If you write a service that reads the clock and it doesn't have `@derive(durable.Activity)`, a workflow can use it, and Durable doesn't record its result.

`durable.Log` isn't recorded either, so a workflow writes a log line again in every delivery that reaches it.

## Params and results

Params and results can have any type with `std.Json`. See [Step Values](./step-values.md).

The derive writes these functions for each workflow:

| Function | Description |
| :--- | :--- |
| `send_invoice.params(invoice_id, email)` | Returns the params as JSON, for a trigger |
| `send_invoice.result(outcome)?` | Returns the result, with its type, or raises the failure of the workflow |
| `send_invoice.deliver(delivery)?` | Runs one delivery. The router calls it |
| `send_invoice.run(invoice_id, email)` | Runs the workflow in the [checker](./testing.md) |

## The event

`durable.Step.event()` returns what Durable knows about the execution:

| Field | Description |
| :--- | :--- |
| `workflow_id` | The ID of the workflow in the router |
| `execution_id` | The ID of this execution |
| `workflow_version` | The [version](./replay-stability.md#workflow-versions) that the execution started with |
| `context` | A JSON object with metadata, which the caller attached to the execution |

The caller sets the context when it triggers the execution, and the workflow reads it with `event().text(name)`:

::code-group

```blood [send_reminder.blood]
@derive(durable.Workflow)
pub fn send_reminder(
    email: str,
) -> str needs { Mailer, durable.Step } fails { durable.Stopped } {
    let event = durable.Step.event()
    let requested_by = event.text("requestedBy") ?? "nobody"

    Mailer.send(email, "reminder.pdf")?
    "${event.execution_id} was requested by $requested_by"
}
```

```blood [trigger.blood]
pub fn remind(email: str, user: str) -> str needs { durable.Executions } fails { durable.TriggerError, durable.Infrastructure } {
    let ack = durable.Executions.trigger(durable.Trigger {
        workflow_id: "send-reminder",
        params: send_reminder.params(email),
        context: durable.with_param("{}", "requestedBy", user),
    })?
    ack.execution_id
}
```

::

The context is JSON text in Blood, so the caller builds it with `durable.with_param`. `text` returns `.None` if the value isn't text. To read other values, decode `context`.

A layer of the HTTP server can also put values in the context before [admission]{term}, such as the ID of the user. See [HTTP Server](./http-server.md).

## Workflow router

The router is a layer that finds the workflow for each delivery:

```blood [router.blood]
pub layer Workflows: durable.Router needs { Invoices, Mailer, durable.Step, durable.Log } {
    fn deliver(delivery: durable.Delivery) -> durable.RunOutcome fails { durable.LeaseLost, durable.Infrastructure } {
        match delivery.workflow_id {
            "send-invoice" => send_invoice.deliver(delivery)?,
            "send-reminder" => send_reminder.deliver(delivery)?,
            _ => durable.unknown_workflow(delivery),
        }
    }
}
```

An execution with an ID that the router doesn't have fails in its first delivery. The failure has the name `UnknownWorkflow` and the message `No workflow registered for "<workflow_id>"`.

## Compared with TypeScript

| TypeScript | Blood |
| :--- | :--- |
| `step`, `event` and `logger` are arguments of the generator | They are the services `durable.Step` and `durable.Log`, and `durable.Step.event()` |
| `yield*` before each step | `?` after each step |
| `Router` gives a trigger its types | `send_invoice.params(..)` checks the params. The compiler doesn't check the ID |
| `workflow({ version }, fn)` | `durable.Step.version(3)?` before the first step |

The compiler checks the params where they are written:

::dont[The email address is a number]

```blood [refused/wrong_params.blood]
let _ = durable.Executions.trigger(durable.Trigger {
    workflow_id: "welcome",
    params: welcome.params(42),
})?
```

```text [refused/wrong_params.txt]
expected `str`, found `u64` (refused.start)
```

::
