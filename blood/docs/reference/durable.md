<!-- code: code/workflows -->

# durable

`durable` contains the workflow API, clients, dispatcher and storage contracts. A workflow names the services it uses in `needs`. A program supplies their layers in `provide`.

```blood [send_invoice.blood]
@derive(durable.Workflow)
pub fn send_invoice(
    @durable.Workflow(name: "invoiceId") invoice_id: str,
    email: str,
) -> Sent needs { durable.Step, Invoices, Mailer, durable.Log } fails { durable.WorkflowCancelled, durable.Stopped } {
    let pdf = durable.Step.run("render-pdf") { Invoices.render_pdf(invoice_id) }?
    durable.Step.run_unit("send-email") { Mailer.send(email, pdf) }?
    // ...
    Sent { sent_to: email.clone() }
}
```

## Workflow

`@derive(durable.Workflow)` generates these members for a function `f`. By default the ID uses hyphens in place of underscores and the version is 1. Put `@durable.Workflow(id: "...", version: 2)` on the first parameter to set them. Use `name` on a parameter to preserve the field name used by a TypeScript trigger.

| Member | Use |
| --- | --- |
| `f.id()`, `f.params(args)` | Workflow ID and encoded parameters |
| `f.trigger(args)` | Build a `Trigger` for [an execution client](./client.md) |
| `f.trigger_and_wait(args)` | Start, wait and return the typed result or raise a failure |
| `f.result(outcome)` | Decode a `RunOutcome` or raise its [failure](./errors.md) |
| `f.child(args)` | Build a `ChildRequest` |
| `f.Route` | Register the workflow with a [worker](./worker.md) |
| `f.run(args)` | Run a delivery in the [checker](./testing.md) |
| `f.start_count(path)`, `f.completed_count(path)` | Count starts and results returned to parents on a checked path |

## Step

Give each step a stable key. It identifies the operation across deployments, including in loops and branches. Keep the same keys, step kinds, workflow ID and encoded values when [moving from TypeScript](../core/moving-from-typescript.md).

| `durable.Step` call | Result or behaviour |
| --- | --- |
| `event()` | `Event` with `workflow_id`, `execution_id`, `workflow_version` and the context methods `context_keys()` and `value<T>(name)` |
| `run(key) { ... }`, `run_unit(key) { ... }` | Save a block's return value or successful completion |
| `try_run(key, F.raise) { ... }`, `try_run_unit(key, F.raise) { ... }` | Take a block returning `Result<T, F>` or `Result<(), F>`. Raise saved failures as `F` |
| `delay(key, ms)` | Suspend until the recorded time |
| `poll(key, retry) { ... }`, `try_poll(key, retry, F.raise) { ... }` | Retry a false answer according to `Retry` |
| `patched(id)` | Record or replay the choice of a [versioned path](../core/replay-stability.md) |
| `cancellation()` | The `Cancellation` after the workflow has received it |

Propagate `durable.Stopped`. A workflow may catch `durable.WorkflowCancelled` to clean up. [Activities](../core/workflows.md) provide the I/O in step blocks. `durable.Log` accepts `debug`, `info`, `warn` and `error`. A log line outside a step can run again on replay.

The second argument is an optional list of `std.log.Field` values. For example, `durable.Log.info("Sent invoice", [.Str("invoiceId", invoice_id)])` attaches the invoice ID to the message. Use `.Int`, `.Uint`, `.Float` and `.Bool` for other field types. `durable.Log.Live` forwards fields to `std.Log`. The built-in stderr logger prints messages from `info` upwards. The Worker attaches the current execution ID to every message.

## Branches and graphs

Add `durable.Branches` to `needs` and use shareable services for concurrent work.

| Call | Returns |
| --- | --- |
| `Step.all2`, `all3`, `all4` | A tuple of branch results in argument order |
| `Step.all_of` | A vector in input order |
| `Step.race2`, `race3` | `First2` or `First3` identifying the winning branch |
| `Step.race_of` | `Winner` with `index` and `value` |
| `Step.graph` | The result built with typed nodes and `Graph.get` |
| `Step.graph_of` | A vector of results in the order of the `Job` list |

`AllOptions.at_once` and `GraphOptions.at_once` limit simultaneous calls. The provided layer can set a lower limit. `AllOptions.settles` defaults to `false`. With `true`, let each branch return a result that represents its own failure. See [Concurrent Steps](../core/concurrent-steps.md).

`Graph.node` creates an independent node. Use `after`, `after2`, `after3` or `after_all` for dependencies. Each `Job` for `graph_of` names an `id` and lists earlier jobs in `after`. See [Step Graphs](../core/step-graphs.md).

## Stores

Derive `durable.Store` and `std.Json` on the state. `@durable.Store(name: "...")` sets a stable name. `Step.store<T>(id)` and `Step.own_store<T>()` open a `WorkflowStore<T>`. Add `durable.StoreSteps` to `needs`.

| Operation | Use |
| --- | --- |
| `get`, `select`, `try_select` | Read a snapshot or compute a result from state |
| `update`, `try_update`, `update_and_get` | Change state and return a value or snapshot |
| `update_from`, `try_update_from`, `delete_from` | Change or delete an instance only if the snapshot is current |
| `when`, `when_some`, `try_when_some` | Wait for a condition or a selected value |
| `when_by`, `when_some_by`, `try_when_some_by` | Bound the wait with `Deadline.After(ms)` or `Deadline.At(epoch_ms)` |
| `take`, `try_take` | Select and change state together, waiting when nothing matches |

Outside a workflow, use `Stores.store<T>(id)`, `Stores.list<T>()` and `Stores.delete<T>(id)`. A handle’s `update_and_get` and `update_from_and_get` return `Updated<T>` with the committed state and both versions. See [External Store Access](../core/external-store-access.md).

## Children and effects

Derive `durable.Child` alongside `durable.Workflow` to generate `f.start`, `f.join`, `f.call`, `f.join_by` and `f.call_by`. A deadline bounds the wait. The child can continue. `f.child(args).as_detached()` also opts out of parent cancellation. These operations need `durable.Children`. See [Child Workflows](../core/child-workflows.md).

`Step.effect`, `effect_unit`, `try_effect` and `try_effect_unit` need `durable.EffectSteps`. Pass an `EffectRequest` with `effect_id`, `operation`, `input`, `retry_in_ms` and optional `max_attempts`. The provider returns `Performed` from the operation and `Found` from lookup. Return `.Unknown` after a timeout. Only `.NotFound` guarantees that the first call cannot still take effect. See [External Effects](../core/external-effects.md).

## Values

For plain JSON supplied by a caller, use `durable.canonical(text)`. It returns `.None` for invalid JSON. For an existing Durable record use `durable.canonical_record(text)`. For a typed Blood value use `durable.encode_value(value)`. Its intermediate JSON reserves objects with the special key `\u0000durable` and an internal tag payload. Keep arbitrary JSON input on the plain JSON path.

For a canonical record, `durable.is_object_record(text)` tells you whether decoding it creates a new JavaScript object. Maps and sets keep separate entries for those objects. Tagged bigints and `undefined` are primitives.

Use `std.Json` for records and `durable.Failure` for typed errors. `durable.Date`, `BigInt`, `Entries` and `Values` represent JavaScript dates, arbitrary-precision bigints, maps and sets. `durable.Optional<T>` preserves the distinction between an omitted property, `undefined`, `null` and a value. See [Step Values](../core/step-values.md) for limits, field names and the difference between `null` and `undefined`.
