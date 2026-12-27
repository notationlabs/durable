# Notation Durable

Notation Durable is a workflow and durable state library for TypeScript and [Blood](blood/README.md). It runs on Bun, Node, Cloudflare Workers and native Blood using a local SQLite file or a Cloudflare Durable Object, with no separate database server or message queue.

- The runtime saves each step result before advancing, so a worker can replay a workflow after a crash, restart or multi-day delay without repeating finished steps.
- No worker runs while a workflow waits on a delay, a poll or a store.
- Workflows and application code share typed durable stores, and a workflow can pause until a store matches a condition.
- The runtime supports retries, concurrent branches, child workflows and external effects that check whether an operation already ran before retrying.

## TypeScript

```sh
npm install @notation/durable pino
```

```ts
import { workflow } from "@notation/durable";
import { sendEmail } from "./email.ts";

const THREE_DAYS = 3 * 24 * 60 * 60 * 1000;

export const onboarding = workflow<{ email: string }>(async function* (step, event) {
  const { email } = event.params;

  yield* step.run("send-welcome", () => sendEmail(email, "Welcome to Acme"));
  yield* step.delay("wait", THREE_DAYS);
  yield* step.run("send-tips", () => sendEmail(email, "Tips for your first week"));
});
```

## Blood

```blood
const THREE_DAYS: u64 = 3 * 24 * 60 * 60 * 1000

@derive(durable.Activity)
pub service Email {
    fn send(to: str, subject: str)
}

@derive(durable.Workflow)
pub fn onboarding(email: str) needs { Email, durable.Step } fails {
    durable.WorkflowCancelled, durable.Stopped,
} {
    durable.Step.run_unit("send-welcome") { Email.send(email, "Welcome to Acme") }?
    durable.Step.delay("wait", THREE_DAYS)?
    durable.Step.run_unit("send-tips") { Email.send(email, "Tips for your first week") }?
}
```

A workflow can [start in TypeScript and finish in Blood](https://notation.dev/durable/core/moving-to-blood) without a data migration. Keep the same workflow ID, version and step keys, and make sure both workers can read the saved values.

[TypeScript quickstart](https://notation.dev/durable/core/quickstart) · [Blood quickstart](https://notation.dev/durable/blood/core/quickstart) · [Documentation](https://notation.dev/durable)

## Packages

| Package | Purpose |
| --- | --- |
| [`@notation/durable`](packages/durable) | The TypeScript library |
| [`@notation/durable-conformance`](packages/durable-conformance) | Test suites for authors of other runtimes |

## Contributing

Please open an issue to discuss a significant change before you submit a pull request. See [CONTRIBUTING.md](CONTRIBUTING.md) for the repository layout, the development commands and releases.

## License

MIT
