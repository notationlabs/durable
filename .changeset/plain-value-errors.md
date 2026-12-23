---
"@notation/durable": patch
---

Errors about values that are not durable say in plain words where the problem is and what is wrong. For example, `$["hold"]: StockHold instances are not plain objects` is now `the value at "hold" is an instance of the class StockHold, not a plain object`. Error classes and codes are unchanged, and errors that are already recorded keep their text.
