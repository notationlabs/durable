# Notation Durable

Notation Durable runs workflows with durable steps, stores and external effects. Use the TypeScript library below or [Durable for Blood](blood/README.md). The same execution can move between them when the workflow ID, version, step keys and recorded values match.

```sh
npm install @notation/durable pino
```

A workflow is an async generator function made of steps. Durable records the result of each step as it finishes, so a workflow can wait for days and survive a restart without repeating the steps that already finished:

```ts
import { workflow } from "@notation/durable";
import { sendEmail } from "./email.ts";

export const onboarding = workflow<{ email: string }>(async function* (step, event) {
  const { email } = event.params;

  yield* step.run("send-welcome", async () => {
    await sendEmail(email, "Welcome to Acme");
  });

  yield* step.delay("wait", 3 * 24 * 60 * 60 * 1000);

  yield* step.run("send-tips", async () => {
    await sendEmail(email, "Tips for your first week");
  });
});
```

The [Quick start](https://notation.dev/durable/core/quickstart) sets up the runtime and the worker process, and starts this workflow. The [documentation](https://notation.dev/durable) covers workflows, stores, deployment and the API.

## Packages

| Package | Is |
| --- | --- |
| [`@notation/durable`](packages/durable) | The library |
| [`@notation/durable-conformance`](packages/durable-conformance) | Test suites for authors of other runtimes |

## Contributing

Please open an issue to discuss a significant change before you submit a pull request. See [CONTRIBUTING.md](CONTRIBUTING.md) for the repository layout, the development commands and releases.

## License

MIT
