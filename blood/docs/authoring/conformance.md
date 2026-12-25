# Conformance

`@notation/durable-conformance` has test suites that verify a [runtime]{term} written in TypeScript. The equivalent for Blood, the package `durable_conformance`, is being rewritten for the current version of Durable, and you cannot use it yet.

Until then, these checks in the repository test the SQLite runtime of Blood. They can be a starting point for tests of your own layers:

| Folder | What it tests |
| :--- | :--- |
| `blood/packages/durable` | The rules for leases, stores, effects, children and retention. A model tries the orders in which the operations of two workers can happen |
| `blood/probes/sqlite` | Processes that are killed at random moments while they write to the same file |
| `blood/probes/interop` | Workflows that alternate between a Blood worker and a TypeScript worker on the same file. The test compares the rows of both |

To verify a runtime written in TypeScript, use the [TypeScript suites](../../../docs/authoring/conformance.md).
