import { env } from "cloudflare:test";
import { expect, test } from "vitest";
import { createHttpSdkFactory } from "@durable/sdk";
import { written, type Router } from "./worker";

type Stub = { fetch(request: Request): Promise<Response> };
type Namespace = { newUniqueId(): unknown; get(id: unknown): Stub };

// Runs one execution in a new object, and returns the rows written and alarm
// writes that Cloudflare bills for it. The first `poll` creates the tables
// before the count starts.
async function rowsWritten(event: Parameters<ReturnType<typeof createSdk>["trigger"]>[0]) {
  const sdk = createSdk();
  await sdk.poll("none");
  written.rows = 0;
  written.alarmWrites = 0;
  const execution = await sdk.trigger(event);
  await execution.waitForResult();
  // The last delivery is acknowledged after the result is available, so wait
  // a little.
  await new Promise((resolve) => setTimeout(resolve, 100));
  return { ...written };
}

function createSdk() {
  const namespace = (env as unknown as { COUNTED: Namespace }).COUNTED;
  const stub = namespace.get(namespace.newUniqueId());
  return createHttpSdkFactory<Router>()({
    url: "http://object/durable",
    fetch: (input, init) => stub.fetch(new Request(input, init)),
  });
}

// Cloudflare bills one millionth of a dollar for each row written. A change
// that raises one of these counts makes an execution cost more.

test("an execution with one step writes 13 rows and the alarm once", async () => {
  // 5 for the execution and its four index entries, 2 for the claim, 1 for
  // the recorded workflow version, 1 for the step record, 1 for the
  // workflow's result, 2 for the outcome and 1 for the unpruned-terminal
  // index entry.
  expect(await rowsWritten({ workflowId: "steps", params: { steps: 1 } })).toEqual({
    rows: 13,
    alarmWrites: 1,
  });
});

test("each further step writes one row", async () => {
  expect(await rowsWritten({ workflowId: "steps", params: { steps: 21 } })).toEqual({
    rows: 33,
    alarmWrites: 1,
  });
});

test("each delay writes 7 rows and the alarm twice", async () => {
  const one = await rowsWritten({ workflowId: "delays", params: { delays: 1 } });
  const four = await rowsWritten({ workflowId: "delays", params: { delays: 4 } });
  // Each delay after the first writes 7 rows: 2 when the delivery suspends,
  // 2 for the claim when the alarm fires, 2 for the two records of the delay,
  // and 1 for the step. It writes the alarm twice: once for the end of the
  // delay, and once for the end of the lease after the alarm has fired. The
  // first delay writes one more row, for the status index.
  expect((four.rows - one.rows) / 3).toBe(7);
  expect((four.alarmWrites - one.alarmWrites) / 3).toBe(2);
  expect(one).toEqual({ rows: 20, alarmWrites: 3 });
});
