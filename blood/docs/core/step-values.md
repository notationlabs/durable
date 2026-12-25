<!-- code: ../examples -->

# Step Values

Notation Durable records every step result, workflow param, workflow result and store state, and reads the recorded value on [replay]{term}. In Blood, a value can be recorded if its type has `std.Json`. The compiler checks this.

This workflow reserves stock, and gets a result with several types in it:

::code-group

```blood [reserve_stock.blood]
@derive(durable.Workflow)
pub fn reserve_stock(
    order: str,
    sku: str,
    quantity: u64,
) -> Reserved needs { durable.Step, Stock } fails { durable.WorkflowCancelled, durable.Stopped } {
    let reservation = durable.Step.run("reserve-stock") { Stock.reserve(order, sku, quantity) }?

    Reserved {
        reservation: reservation.id.clone(),
        expires_at: reservation.expires_at,
        quantity: reservation.lines.lookup(sku) ?? 0,
        has_priority: reservation.tags.contains("priority"),
        note: reservation.note.clone(),
    }
}
```

```blood [reserve_stock.blood (services)]
@derive(Eq, std.Json)
pub struct Reservation {
    pub id: str
    /// Milliseconds since the epoch.
    pub expires_at: u64
    pub lines: Map<str, u64>
    pub tags: Vec<str>
    pub note: Option<str>
}

@derive(durable.Activity)
pub service Stock {
    @durable.Activity(idempotent)
    fn reserve(order: str, sku: str, quantity: u64) -> Reservation
}

@derive(Eq, std.Json)
pub struct Reserved {
    pub reservation: str
    pub expires_at: u64
    pub quantity: u64
    pub has_priority: bool
    pub note: Option<str>
}
```

::

## Durable types

Add `std.Json` to the derive of a struct or an enum to make it durable. The types of all its fields need `std.Json` too.

| Value | Blood type |
| :--- | :--- |
| Text and booleans | `str`, `bool` |
| Numbers | `u64`, `i64`, `f64` and the smaller types |
| A value that can be missing | `Option<T>` |
| Lists | `Vec<T>` |
| Maps with text as keys | `Map<str, T>` |
| Several shapes | An enum |
| Failures | A type with [`durable.Failure`](./errors-and-retries.md), or `durable.Thrown` for any error |

### Values that TypeScript records

A Blood worker can read the records of a TypeScript worker, and the other way round. JavaScript has some types that plain JSON doesn't have, and Durable has a Blood type for each of them:

| TypeScript | Blood | Contents |
| :--- | :--- | :--- |
| `Date` | `durable.Date` | `ms`, the milliseconds since the epoch |
| `Map` | `durable.Entries<K, V>` | `entries`, the pairs in their order |
| `Set` | `durable.Values<T>` | `values`, in their order |
| `bigint` | `durable.BigInt` | `value`, an `i64` |
| `undefined` or `null` | `Option<T>` | Both are `.None` |

Use these types when both languages share an execution or a store. For a workflow that only Blood runs, the types in the first table are enough.

[Moving from TypeScript](./moving-from-typescript.md#types) shows a struct that reads the record of a TypeScript step.

## Where durability applies

These values need a durable type:

- **Step results** – What the block of a step returns, or fails with.
- **Workflow inputs and outputs** – Params, values in the context, results and failures.
- **Effect inputs** – The input of an [external effect](./external-effects.md).
- **Store state and selections** – The state, and each value that a store operation returns to the workflow.

## Non-durable types

A step whose result has no `std.Json` doesn't compile:

::dont[`StockHold` has no `std.Json`]

```blood [refused/no_json.blood]
struct StockHold {
    id: str
    expires_at: u64
}

@derive(durable.Activity)
service Stock {
    fn reserve(sku: str) -> StockHold
}

@derive(durable.Workflow)
fn reserve_stock(sku: str) -> str needs { durable.Step, Stock } fails { durable.WorkflowCancelled, durable.Stopped } {
    let hold = durable.Step.run("reserve-stock") { Stock.reserve(sku) }?
    hold.id
}
```

```text [refused/no_json.txt]
no impl of `std.Json` for `refused.StockHold` (refused.reserve_stock)
```

::

::do[Add `std.Json` to the derive]

```blood [reserve_stock.blood]
@derive(Eq, std.Json)
pub struct Reservation {
    pub id: str
    /// Milliseconds since the epoch.
    pub expires_at: u64
    pub lines: Map<str, u64>
    pub tags: Vec<str>
    pub note: Option<str>
}
```

::

### Numbers that JSON doesn't have

`NaN` and infinite numbers are values of `f64`, but JSON can't store them. If a step or a workflow returns such a number, the execution fails with a `WorkflowValueError`, which has the code `INVALID_STEP_VALUE` and the key of the step. An update of a store with such a state also fails, and the store doesn't change.

In an `Option<f64>`, such a number is recorded as a missing value.

## Decode-copy guarantees

A step never returns the exact value that its block produced. Durable writes the value to the record, and returns what it reads from there, on the first run and on every replay. If a type writes something else than it reads, the workflow therefore sees the same value in every delivery.

## Step schemas

The type of the result is the schema of a step. `durable.Step.run` reads the record with the type that the code has now:

- A struct field that isn't in the record gets its default. A field without a default doesn't fit.
- If the record doesn't fit the type, the delivery [diverges](./replay-stability.md#type-changes) with `STEP_SCHEMA_CHANGED`, and the workflow doesn't go on.

A rule that a type can't express, such as a price above zero, belongs in the block of the step. Use `durable.Step.try_run` and fail there.

## Example values for the checker

The [checker](./testing.md) decides what each call of a service returns, so it needs example values of the result type. They come from the trait `durable.Sample`. Text, numbers, `bool`, `Option`, `Vec` and `Map` have it, and a struct or an enum can derive it.

The sample of a text is `"example"`, and that of a number is `1`. If the workflow looks for a certain value, write the samples yourself. `reserve_stock` looks up a product and a tag, so its samples need them:

```blood [sample.blood]
impl durable.Sample for Reservation {
    fn sample(i: u64) -> Option<Self> {
        if i > 0 {
            return .None
        }
        let lines: Map<str, u64> = Map.new()
        lines.insert("tea", 2)
        .Some(Reservation { id: "res-42", expires_at: 900_000, lines, tags: ["priority"], note: .None })
    }
}
```

`sample(i)` returns the example with the number `i`, and `.None` when there are no more. The checker tries each of them.

For a `Vec`, the checker tries an empty one, one with each sample of the item, and one with all of the samples. To test a loop with several items, give the type of the item several samples.
