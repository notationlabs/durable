import type { DocsSite } from "@notation/docs";

export default {
  slug: "durable",
  label: "Durable",
  root: new URL(".", import.meta.url),
  defaultSlug: "core/introduction",
  version: { packageJson: "package.json" },
  languages: [
    { slug: "typescript", label: "TypeScript" },
    { slug: "blood", label: "Blood", contentDirectory: "../blood/docs" },
  ],
  categories: [
    {
      label: "Core",
      slug: "core",
      sections: [
        {
          heading: "Getting Started",
          icon: "rocket",
          links: [
            { label: "Introduction", slug: "core/introduction" },
            { label: "Quickstart", slug: "core/quickstart" },
            {
              label: "Moving to Blood",
              slug: "core/moving-to-blood",
              labelByLanguage: { blood: "Moving from TypeScript" },
              slugByLanguage: { blood: "core/moving-from-typescript" },
            },
          ],
        },
        {
          heading: "Workflows",
          icon: "cpu",
          links: [
            { label: "Workflows", slug: "core/workflows" },
            { label: "Steps", slug: "core/steps" },
            { label: "Step Values", slug: "core/step-values" },
            { label: "Concurrent Steps", slug: "core/concurrent-steps" },
            { label: "Step Graphs", slug: "core/step-graphs" },
            { label: "Child Workflows", slug: "core/child-workflows" },
            { label: "External Effects", slug: "core/external-effects" },
            { label: "Errors & Retries", slug: "core/errors-and-retries" },
            { label: "Cancellation", slug: "core/cancellation" },
            { label: "Replay Stability", slug: "core/replay-stability" },
            { label: "Execution Retention", slug: "core/retention" },
          ],
        },
        {
          heading: "State",
          icon: "database",
          links: [
            { label: "Stores", slug: "core/stores" },
            { label: "Waiting on State", slug: "core/waiting-on-state" },
            { label: "External Store Access", slug: "core/external-store-access" },
          ],
        },
        {
          heading: "Executions & HTTP",
          icon: "terminal",
          links: [
            { label: "Executions", slug: "core/executions" },
            { label: "Local SDK", slug: "core/local-sdk" },
            { label: "HTTP SDK", slug: "core/http-sdk" },
            { label: "HTTP Server", slug: "core/http-server" },
          ],
        },
        {
          heading: "Testing",
          icon: "bulb",
          links: [{ label: "Testing", slug: "core/testing" }],
        },
      ],
    },
    {
      label: "Environments",
      slug: "environments",
      sections: [
        {
          heading: "Workflow Execution",
          icon: "cpu",
          links: [
            {
              label: "Bun/Node",
              slug: "environments/bun-and-node",
              labelByLanguage: { blood: "Running a Program" },
              slugByLanguage: { blood: "environments/running-a-program" },
            },
            { label: "Cloudflare", slug: "environments/cloudflare-execution" },
          ],
        },
        {
          heading: "Workflow Coordination",
          icon: "database",
          links: [
            { label: "Local SQLite", slug: "environments/local-sqlite" },
            { label: "Cloudflare", slug: "environments/cloudflare-coordination" },
          ],
        },
      ],
    },
    {
      label: "Authoring",
      slug: "authoring",
      sections: [
        {
          heading: "Runtimes",
          icon: "layers",
          links: [
            { label: "Custom Runtimes", slug: "authoring/runtimes" },
            { label: "Leases & Delivery", slug: "authoring/delivery-guarantees" },
          ],
        },
        {
          heading: "Clients",
          icon: "database",
          links: [
            { label: "Execution Client", slug: "authoring/execution-client" },
            { label: "Heap Client", slug: "authoring/heap-client" },
            { label: "Store Client", slug: "authoring/store-client" },
            { label: "Effect Client", slug: "authoring/effect-client" },
            { label: "Join Client", slug: "authoring/join-client" },
          ],
        },
        {
          heading: "Testing",
          icon: "terminal",
          links: [{ label: "Conformance", slug: "authoring/conformance" }],
        },
      ],
    },
    {
      label: "Reference",
      slug: "reference",
      sections: [
        {
          heading: "SDK",
          icon: "layers",
          links: [
            { label: "@notation/durable", labelByLanguage: { blood: "durable" }, slug: "reference/durable" },
            { label: "@notation/durable/client", labelByLanguage: { blood: "Execution Clients" }, slug: "reference/client" },
            { label: "@notation/durable/testing", labelByLanguage: { blood: "Testing Workflows" }, slug: "reference/testing" },
            { label: "Errors", slug: "reference/errors" },
          ],
        },
        {
          heading: "Adapters & Runtime",
          icon: "cpu",
          links: [
            { label: "@notation/durable/http", labelByLanguage: { blood: "durable_http" }, slug: "reference/http" },
            { label: "@notation/durable/worker", labelByLanguage: { blood: "durable_host" }, slug: "reference/worker" },
            { label: "@notation/durable/sqlite", labelByLanguage: { blood: "durable_sqlite" }, slug: "reference/sqlite" },
            { label: "@notation/durable/cloudflare", labelByLanguage: { blood: "durable_cloudflare" }, slug: "reference/cloudflare" },
            { label: "@notation/durable/remote", labelByLanguage: { blood: "durable_remote" }, slug: "reference/remote" },
            { label: "@notation/durable/runtime", labelByLanguage: { blood: "Runtime Services" }, slug: "reference/runtime" },
            { label: "@notation/durable-conformance", labelByLanguage: { blood: "durable_conformance" }, slug: "reference/conformance" },
          ],
        },
      ],
    },
    {
      label: "Internals",
      slug: "internals",
      private: true,
      sections: [
        {
          heading: "Overview",
          icon: "layers",
          links: [{ label: "Architecture", slug: "internals/architecture" }],
        },
        {
          heading: "Execution Engine",
          icon: "cpu",
          links: [
            { label: "Replay & Step Heap", slug: "internals/replay-and-heap" },
            { label: "Concurrent Combinators", slug: "internals/combinators" },
            { label: "Cancellation", slug: "internals/cancellation" },
            { label: "Leases & Dispatcher", slug: "internals/leases-and-dispatcher" },
          ],
        },
        {
          heading: "State & Storage",
          icon: "database",
          links: [
            { label: "Store Wakes", slug: "internals/store-wakes" },
            { label: "Value Codec & Errors", slug: "internals/value-codec" },
            { label: "SQLite Storage", slug: "internals/sqlite-storage" },
          ],
        },
        {
          heading: "Transport",
          icon: "terminal",
          links: [
            { label: "Worker IPC", slug: "internals/worker-ipc" },
            { label: "HTTP Wire Protocol", slug: "internals/http-wire" },
            { label: "Remote Runtime", slug: "internals/remote-runtime" },
          ],
        },
        {
          heading: "Repository",
          icon: "terminal",
          links: [
            { label: "Test Suites", slug: "internals/testing" },
            { label: "Benchmarks & Load", slug: "internals/benchmarks" },
          ],
        },
      ],
    },
  ],
} satisfies DocsSite;
