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
    fn is_recorded() -> bool { false }
}

@derive(durable.Activity)
pub service Mailer {
    fn send(to: str, attachment: str) fails { durable.Stopped }
    fn is_recorded() -> bool { false }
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

### Forbidden services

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

Your own services have to be activities. A service without `@derive(durable.Activity)` has no `is_recorded`, so a workflow can't use it:

::dont[The service reads the clock, and Durable can't record it]

```blood [refused/not_an_activity.blood]
service Today {
    fn day() -> u64
}

@derive(durable.Workflow)
fn send_report(email: str) needs { Reports, Today } fails { durable.Stopped } {
    Reports.send(email, Today.day())?
}
```

```text [refused/not_an_activity.txt]
no method `is_recorded` on `refused.Today`
```

::

Every activity therefore declares `fn is_recorded() -> bool { false }`. The derive tells you to add this line if it is missing. [Steps](./steps.md#the-layer-that-records) explains what it does.

`durable.Log` isn't recorded either, so a workflow writes a log line again in every delivery that reaches it.

## Params and results

Params and results can have any type with `std.Json`. See [Step Values](./step-values.md).

The derive writes these functions for each workflow:

| Function | Description |
| :--- | :--- |
| `send_invoice.Route` | A layer that adds the workflow to a [worker](#workflow-router) |
| `send_invoice.trigger(invoice_id, email)` | Returns a `durable.Trigger`, with the ID and the params |
| `send_invoice.trigger_and_wait(invoice_id, email)?` | [Starts an execution](./executions.md#starting-and-waiting-in-one-call) and returns its result |
| `send_invoice.id()` | Returns the ID of the workflow, `"send-invoice"` |
| `send_invoice.params(invoice_id, email)` | Returns the params as JSON |
| `send_invoice.result(outcome)?` | Returns the result, with its type, or raises the failure of the workflow |
| `send_invoice.deliver(delivery)?` | Runs one delivery. `send_invoice.Route` calls it |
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
    let trigger = send_reminder.trigger(email).with_context("requestedBy", user)
    durable.Executions.trigger(trigger)?.execution_id
}
```

::

`with_context` adds one value of any type with `std.Json`, and replaces an earlier value with the same name. `text` returns `.None` if the value isn't text. To read other values, decode `context`.

A layer of the HTTP server can also put values in the context before [admission]{term}, such as the ID of the user. See [HTTP Server](./http-server.md).

## Workflow router

A worker finds the workflow for each delivery with the service `durable.Router`. You add a workflow to it with the layer `Route`:

```blood [workflows_tests.blood]
Mailer.Fake,
Mailer.Recorded,
send_invoice.Route,
send_reminder.Route,
```

Each `Route` delivers its own workflow, and passes other deliveries on to the layer before it. The first layer is `durable.Router.Empty`, which is part of the bundle `durable.Worker`. See [Running a Program](../environments/running-a-program.md).

The ID of a workflow is the name of its function, with hyphens. It is in every stored execution, so avoid renaming a workflow that has executions. To give the code a better name, move it to another function, and call that from the workflow.

If you rename a workflow all the same, add its old ID, so that the executions that are stored under it still run:

```blood [workflows_tests.blood]
durable.Router.Renamed("remind", send_reminder.id()),
```

This is only about deliveries. Everything else treats the old and the new ID as different workflows:

- A parent that started the workflow as a [child](./child-workflows.md) before the change is parked at its next delivery.
- `join` raises `durable.JoinError.NotFound` for an execution with the old ID.
- An idempotent trigger, such as `.once(id)`, is refused if the execution has the old ID.
- A list, a `ClaimFilter` and a [retention](./retention.md) policy need both IDs.

A worker with two workflows of the same ID doesn't start. An execution with an ID that no `Route` has fails in its first delivery. The failure has the name `UnknownWorkflow` and the message `No workflow registered for "<workflow_id>"`.

You can also write a layer for `durable.Router` yourself, with a `match` on `delivery.workflow_id`.

## Compared with TypeScript

| TypeScript | Blood |
| :--- | :--- |
| `step`, `event` and `logger` are arguments of the generator | They are the services `durable.Step` and `durable.Log`, and `durable.Step.event()` |
| `yield*` before each step | `?` after each step |
| `Router` gives a trigger its types | `send_invoice.trigger(..)` has the ID, and checks the params |
| `workflow({ version }, fn)` | `durable.Step.version(3)?` before the first step |

The compiler checks the params where they are written:

::dont[The email address is a number]

```blood [refused/wrong_params.blood]
let _ = durable.Executions.trigger(welcome.trigger(42))?
```

```text [refused/wrong_params.txt]
expected `str`, found `u64` (refused.start)
```

::
