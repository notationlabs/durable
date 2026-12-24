<!-- code: ../examples -->

# Step Values

Durable records every step result, workflow parameter, workflow result and store state as JSON, and reads it back on [replay]{term}. In Blood, a value can be recorded if its type has `std.Json`. The compiler checks this, so there are no checks at runtime.

This activity reserves stock and returns a value with several types in it:

::code-group

```blood [reserve_stock.blood]
@derive(durable.Workflow)
pub fn reserve_stock(
    order: str,
    sku: str,
    quantity: u64,
) -> Reserved needs { Stock } fails { durable.Stopped } {
    let reservation = Stock.reserve(order, sku, quantity)?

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
    fn reserve(order: str, sku: str, quantity: u64) -> Reservation fails { durable.Stopped }
    fn is_recorded() -> bool { false }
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

Add `std.Json` to the derive of a struct or an enum to make it durable. All of its fields need `std.Json` too.

| Value | Blood type |
| :--- | :--- |
| Text, booleans | `str`, `bool` |
| Numbers | `u64`, `i64`, `f64` and the smaller types |
| A value that can be missing | `Option<T>` |
| Lists | `Vec<T>` |
| Maps | `Map<str, T>` |
| Several shapes | An enum |
| Times | `u64`, in milliseconds since the epoch |

TypeScript also records `Date`, `Set`, `bigint`, `undefined` and `Error`. Blood has no equivalent for them:

- A time is a number, so use a name such as `expires_at` to say what it is.
- `Set` exists in Blood, but has no `std.Json`. Use a `Vec`, as `tags` does here.
- A failure is an ordinary struct or enum. See [Errors & Retries](./errors-and-retries.md).

## A type that isn't durable

A result without `std.Json` doesn't compile. In TypeScript, the same mistake can appear at runtime, as a `WorkflowValueError`:

::dont[`StockHold` has no `std.Json`]

```blood [refused/no_json.blood]
struct StockHold {
    id: str
    expires_at: u64
}

@derive(durable.Activity)
service Stock {
    fn reserve(sku: str) -> StockHold fails { durable.Stopped }
    fn is_recorded() -> bool { false }
}
```

```text [refused/no_json.txt]
no impl of `std.Json` for `refused.StockHold` (refused.Stock.Recorded)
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

## Where durability applies

These values need a type with `std.Json`:

- **Activities** – The arguments and the results of every operation, and the failures in its `fails`.
- **Workflows** – The arguments, the result and the failures.
- **Stores** – The state, and each value that an operation on the store returns to the workflow.

## The checker needs examples

The [checker](./testing.md) decides what an activity returns, so it needs example values of the result type. They come from the trait `durable.Sample`. Text, `u64`, `i64`, `bool`, `Option`, `Vec` and `Map` have it, and a struct or an enum can derive it:

```blood [contact/contact.blood]
@derive(std.Json, durable.Sample)
pub struct InvalidContact {
    pub field: str
}
```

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

For a list, the checker tries an empty one, a list with one item for each sample of the item, and a list with all of these items. A map is empty or has one entry.

A loop is therefore only tested with several items if their type has several samples. The type `Invoice` in [Steps](./steps.md#step-positions) has two for this reason.

## Schemas

TypeScript has the option `{ schema }`, which checks a recorded value and turns it into another type. Blood doesn't need it, because the result type of the operation is the schema.

If you deploy a type that can't read a recorded value, the delivery [diverges](./replay-stability.md#type-changes) with the code `STEP_SCHEMA_CHANGED`. A new field with a default doesn't have this problem.
