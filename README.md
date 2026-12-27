# Notation Durable

A durable workflow and state library for TypeScript and [Blood](blood/README.md).

- **No orchestration server** – Run locally on SQLite or on Cloudflare Workers without changing your workflow code.
- **Shared durable state** – Schema-validated stores that workflows and application code read, update and wait on.
- **In-memory tests** – Run multi-day workflows in your test runner with a fake clock, with no Docker or test server.
- **Live language migration** – Move running workflows between TypeScript and Blood with no data migration.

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

To [move a running workflow between TypeScript and Blood](https://notation.dev/durable/core/moving-to-blood), keep the same workflow ID, version and step keys, and make sure both workers can read the saved values.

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
