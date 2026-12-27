import { createTestSdk } from "@durable/test-utils";
import type { WorkflowFn } from "@durable/sdk";
import { expect, test, vi } from "vitest";
import { createWorkflow } from "@durable/sdk";
import { EventContext } from "@durable/core";
import { createSdk } from "./sdk";

test("running sync workflows to completion", async () => {
  const mockWorkflowGenerator = vi.fn<
    WorkflowFn<undefined, number, EventContext>
  >(async function* (step) {
    let num = yield* step.run(() => {
      return 1;
    });

    num = yield* step.run(() => {
      return Promise.resolve(num * 2);
    });

    return num;
  });

  const workflow = createWorkflow(mockWorkflowGenerator);
  const sdk = createSdk({ workflow });

  await sdk.triggerAndWait({ workflowId: "workflow" });

  expect(mockWorkflowGenerator).toBeCalledTimes(1);
});

test("deferring workflow execution", async () => {
  const mockWorkflowGenerator = vi.fn(async function* (step: any) {
    let num = yield* step.run(() => {
      return 1;
    });

    yield* step.delay(5);

    num = yield* step.run(() => {
      return Promise.resolve(num * 2);
    });

    return num;
  });

  const workflow = createWorkflow(mockWorkflowGenerator);

  const sdk = createSdk({ workflow });
  await sdk.triggerAndWait({ workflowId: "workflow" });

  expect(mockWorkflowGenerator).toBeCalledTimes(2);
});

test("resumes workflow after a set delay", async () => {
  const start = 1_800_000_000_000;
  let now = start;
  const workflow = createWorkflow(async function* (step) {
    const first = yield* step.run("before", () => now);
    yield* step.delay("wait", 10);
    const second = yield* step.run("after", () => now);
    return { first, second };
  });
  const { runtime, dispatcher } = createTestSdk({ workflow }, { clock: () => now });
  const executionId = "timed";
  await runtime.executions.admit({
    workflowId: "workflow",
    executionId,
    params: undefined,
    context: new Map(),
  });

  expect(await dispatcher.tick()).toBe(1);
  await dispatcher.drain();
  expect(await runtime.executions.get(executionId)).toMatchObject({ status: "suspended" });

  now = start + 9;
  expect(await dispatcher.tick()).toBe(0);
  now = start + 10;
  expect(await dispatcher.tick()).toBe(1);
  await dispatcher.drain();
  expect(await runtime.executions.get(executionId)).toMatchObject({
    outcome: { status: "completed", result: { first: start, second: start + 10 } },
  });
});
