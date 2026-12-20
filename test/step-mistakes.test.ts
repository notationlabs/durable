import { expect, test, vi } from "vitest";
import type { Logger } from "pino";
import { WorkflowRunner, type WorkflowGenerator } from "@durable/core";
import { defineStore, workflow } from "@durable/sdk";
import { MemoryRuntime } from "@durable/test-runtime";
import { createTestSdk, testSchema } from "@durable/test-utils";

const Stock = defineStore("stock", testSchema<{ left: number }>(), {
  initial: () => ({ left: 1 }),
});

const charge = vi.fn(() => "charged");

/** Runs a workflow and returns its result, or the message of the error that it failed with. */
async function outcome(
  fn: (step: any) => AsyncGenerator<any, any>,
  options: { warn?: (...args: any[]) => void } = {}
) {
  charge.mockClear();
  const logger = {
    info() {},
    error() {},
    debug() {},
    warn: options.warn ?? (() => {}),
  } as unknown as Logger;
  const child = workflow(async function* () {
    return "child result";
  });
  const main = workflow(fn as never) as WorkflowGenerator<any, any, any>;
  const sdk = createTestSdk({ main, child }, { logger });
  try {
    return { result: await sdk.triggerAndWait({ workflowId: "main" }) };
  } catch (err) {
    return { error: (err as Error).message };
  }
}

const effect = {
  effectId: "e",
  operation: "charge@1",
  input: {},
  retryIn: 1,
  lookup: async () => ({ status: "not-found" }),
  perform: async () => charge(),
};

const everyStep: [label: string, make: (step: any) => unknown][] = [
  ['step.run "a"', (step) => step.run("a", charge)],
  ['step.delay "a"', (step) => step.delay("a", 1)],
  ['step.poll "a"', (step) => step.poll("a", { maxAttempts: 1, retryInterval: 1 }, () => true)],
  ['step.start "a"', (step) => step.start("a", { workflowId: "child" })],
  ['step.join "a"', (step) => step.join("a", "some-execution")],
  ['step.call "a"', (step) => step.call("a", { workflowId: "child" })],
  ['step.effect "a"', (step) => step.effect("a", effect)],
  ['step.all "a"', (step) => step.all("a", [step.run("b", charge)])],
  ['step.race "a"', (step) => step.race("a", [step.run("b", charge)])],
  ['step.dag "a"', (step) => step.dag("a", (node: any) => node("b", () => step.run("b", charge)))],
  ['store.get "a"', (step) => step.store(Stock).get("a")],
  ['store.select "a"', (step) => step.store(Stock).select("a", (s: any) => s.left)],
  ['store.update "a"', (step) => step.store(Stock).update("a", (s: any) => void s.left--)],
  ['store.updateFrom "a"', (step) => step.store(Stock).updateFrom("a", {}, () => {})],
  ['store.deleteFrom "a"', (step) => step.store(Stock).deleteFrom("a", {})],
  ['store.when "a"', (step) => step.store(Stock).when("a", (s: any) => s.left)],
  ['store.when "a"', (step) => step.store(Stock).when("a", (s: any) => s.left, { deadline: 1 })],
  ['store.take "a"', (step) => step.store(Stock).take("a", (s: any) => s.left, () => {})],
];

test.each(everyStep)("%s with plain yield says to use yield*", async (label, make) => {
  expect(
    await outcome(async function* (step) {
      yield make(step);
    })
  ).toEqual({ error: `${label} was called with yield. Use yield* to run a step.` });
});

test("a repeated key is named", async () => {
  expect(
    await outcome(async function* (step) {
      yield* step.run("a", charge);
      yield* step.delay("a", 1);
    })
  ).toEqual({
    error: 'Step key "a" is already used in this execution. Give each step its own key.',
  });
});

test("a step without a key that runs twice is named by the place that calls it", async () => {
  const { error } = await outcome(async function* (step) {
    for (let i = 0; i < 2; i++) yield* step.run(charge);
  });
  expect(error).toMatch(
    /^step\.run without a key, at .*step-mistakes\.test\.ts:\d+:\d+\)?, ran more than once\. Give it a step key that is different each time\.$/
  );
});

test("yielding something that is not a step says to use yield*", async () => {
  const error = "The workflow yielded a value that is not a step. Use yield* to run a step.";
  expect(
    await outcome(async function* () {
      yield 1;
    })
  ).toEqual({ error });
  expect(
    await outcome(async function* (step) {
      async function* helper() {
        yield* step.run("a", charge);
      }
      yield helper();
    })
  ).toEqual({ error });
});

class StockHold {
  id = "hold-42";
}

test("a value that is not durable is described in plain words", async () => {
  const result = async (value: unknown) =>
    (
      await outcome(async function* (step) {
        yield* step.run("reserve", () => value);
      })
    ).error;
  const prefix = 'Step "reserve" result is not a durable value: ';
  expect(await result(new StockHold())).toBe(
    `${prefix}it is an instance of the class StockHold, not a plain object`
  );
  expect(await result({ holds: [new StockHold()] })).toBe(
    `${prefix}the value at "holds[0]" is an instance of the class StockHold, not a plain object`
  );
  expect(await result({ total: NaN })).toBe(`${prefix}the value at "total" is NaN`);
});

test("params that are not durable are described in plain words", async () => {
  const sdk = createTestSdk({ main: workflow<any>(async function* () {}) });
  const trigger = (event: object) =>
    sdk.trigger({ workflowId: "main", ...event } as never).then(
      () => undefined,
      (err: Error) => err.message
    );
  expect(await trigger({ params: { notify() {} } })).toBe('params: the value at "notify" is a function');
  expect(await trigger({ params: {}, context: { user: new StockHold() } })).toBe(
    'context "user": it is an instance of the class StockHold, not a plain object'
  );
});

/** Runs one delivery after `records` were written to the heap, as by an earlier version. */
async function deliverWithRecords(
  fn: (step: any) => AsyncGenerator<any, any>,
  records: Record<string, object>
) {
  const runtime = new MemoryRuntime();
  const logger = { info() {}, error() {}, warn() {}, debug() {} } as unknown as Logger;
  const router = { main: workflow(fn as never) as WorkflowGenerator<any, any, any> };
  const { executions, heap } = runtime;
  const executionId = "order-42";
  await executions.admit({ executionId, workflowId: "main", params: undefined, context: new Map() });
  const [lease] = await executions.claimDue({ limit: 1, duration: 60_000 });
  for (const [stepKey, record] of Object.entries(records)) {
    await heap.writeStep({
      lease: lease!,
      stepKey,
      stepAttempt: 0,
      done: true,
      stepResponseJson: JSON.stringify(record),
    });
  }
  return new WorkflowRunner(runtime, { router, logger }).run(
    { executionId, workflowId: "main", params: undefined, context: new Map() },
    { lease: lease!, signal: new AbortController().signal }
  );
}

test("replay throws a recorded error with the text that it was recorded with", async () => {
  const message = 'Step "a" result is not a durable value: $: StockHold instances are not plain objects';
  const outcome = await deliverWithRecords(
    async function* (step) {
      yield* step.run("a", charge);
    },
    {
      a: {
        type: "step-error",
        err: {
          $type: "error",
          name: "WorkflowValueError",
          message,
          code: "INVALID_STEP_VALUE",
          fields: { stepKey: "a" },
        },
      },
    }
  );
  expect(outcome).toMatchObject({ status: "failed", error: { message, code: "INVALID_STEP_VALUE" } });
});
