import { expect, test, vi } from "vitest";
import type { Logger } from "pino";
import { type WorkflowGenerator } from "@durable/core";
import { workflow } from "@durable/sdk";
import { createTestSdk } from "@durable/test-utils";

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

