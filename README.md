# Notation Durable

[![BloodPkg](https://bloodpkg.org/badge/notationlabs/durable.svg)](https://bloodpkg.org/pkg/notationlabs/durable/)

Durable workflows and shared state for TypeScript and [Blood](blood/README.md).

- Run on a local SQLite file or a Cloudflare Durable Object — no separate server or queue
- Share transactional stores between workflows and HTTP handlers
- Test multi-day workflows in memory with a fake clock
- Use lookup-before-retry effects for once-only calls, and run typed step DAGs
- Interoperable TypeScript and Blood runtimes sharing the same SQLite schema, value codec and HTTP protocol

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

See [Moving to Blood](https://notation.dev/durable/core/moving-to-blood) for what has to match across both workers (workflow ID, version, step keys and value shapes).

[TypeScript quickstart](https://notation.dev/durable/core/quickstart) · [Blood quickstart](https://notation.dev/durable/blood/core/quickstart) · [Documentation](https://notation.dev/durable)

## Packages

| Package | Purpose |
| --- | --- |
| [`@notation/durable`](packages/durable) | The TypeScript library |
| [`@notation/durable-conformance`](packages/durable-conformance) | Test suites for authors of other runtimes |

## Contributing

Please open an issue to discuss a significant change before you submit a pull request. See [CONTRIBUTING.md](CONTRIBUTING.md) for the repository layout, the development commands and releases.

## Security

See [SECURITY.md](SECURITY.md) to report a vulnerability.

## License

[MIT](LICENSE)
