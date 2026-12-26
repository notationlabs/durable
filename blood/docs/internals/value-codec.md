# Value codec and errors

`packages/durable/values.blood` and TypeScript's `packages/core/src/base/durable-value.ts` define the common representation. The same value must compare equal when a trigger, child start or effect is repeated by a different language.

## Encoding

`encode_value` first uses `std.Json`. `canonical` converts plain JSON to the stored form. `canonical_record` takes data already in that form. Mixing the two can escape a tag a second time.

- Sort object keys by UTF-16 code units, as JavaScript does. Array order stays significant.
- Convert numbers to the representation the other runtime expects. Safe short integers, booleans, null and empty containers can bypass the full tree walk.
- Use `$type` tags for values outside ordinary JSON. If application data has a field named `$type`, wrap that object so the field is still data.
- Compare primitive map keys and set members by their canonical records. Use a separate position for each object, including arrays and dates. This preserves distinct objects that happen to have identical contents.
- Omit object properties marked `.Missing`. Store `.Undefined` with the same `undefined` tag as a call without a result. An explicit `.Null` stays `null`.

`decode_value<T>` undoes the stored representation and decodes the result into `T`. A failure to fit a previously recorded response can indicate a deployment incompatible with existing history. See [Step Values](../core/step-values.md) for the types and limits.

## Invalid values

`invalid_values.blood` checks numbers and nesting. The encoder can mark an invalid value with its location. A trigger rejects the request before admission. A step can report `InvalidValue` with the key of the offending operation. For `durable.Optional<f64>` and `durable.Optional<f32>`, the encoder checks the number inside `.Value` before reading back the nullable field. Otherwise `std.Json` would turn a non-finite number into `null`. Blood’s built-in `Option` still reads that null as `.None`.

## Errors

A `Thrown` carries a name, message, optional code and encoded fields. The failure derive writes the conversion to and from that representation. Keep names and serialized fields stable when changing the Blood type. A failure can contain a cause. Cross-language comparisons ignore stack text, which depends on the process that created it.

Inspect `response.blood` for the outer step response. A step failure and a successful result that contains an error are different responses. See [Errors](../reference/errors.md).
