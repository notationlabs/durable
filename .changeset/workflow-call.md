---
"@notation/durable": minor
---

A library can export functions that describe a call to a workflow. Such a function returns the new type `WorkflowCall<Result>`, and `step.call` infers the type of its result from it:

```ts
const run = (command: string): WorkflowCall<{ passed: boolean }> => ({
  workflowId: "run",
  params: { command },
});

const { passed } = yield* step.call("tests", run("npm test"));
```
