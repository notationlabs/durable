import { createWorkflow } from "@durable/sdk";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export class StepFailure extends Error {
  name = "StepFailure";
}

const double = createWorkflow(async function* (step, event: { params: { n: number } }) {
  const doubled = yield* step.run(() => event.params.n * 2);
  return doubled + 1;
});

const delayed = createWorkflow(async function* (step, event: { params: { ms: number } }) {
  const before = yield* step.run(() => Date.now());
  yield* step.delay(event.params.ms);
  const after = yield* step.run(() => Date.now());
  return after - before;
});

const child = createWorkflow(async function* (step, event: { params: { n: number } }) {
  yield* step.delay(20);
  return event.params.n * 3;
});

const parent = createWorkflow(async function* (step) {
  const { executionId } = yield* step.start("start-child", {
    workflowId: "child",
    params: { n: 7 },
  });
  return yield* step.join("join-child", executionId);
});

const failing = createWorkflow(async function* (step) {
  yield* step.run(() => {
    throw new StepFailure("the step failed");
  });
});

const hold = createWorkflow(async function* (step, event: { params: { ms: number } }) {
  return yield* step.run(async () => {
    await sleep(event.params.ms);
    return "held";
  });
});

export const router = { double, delayed, child, parent, failing, hold };
export type Router = typeof router;
