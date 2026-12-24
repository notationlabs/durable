/**
 * Runs the TypeScript HTTP SDK against the Blood server, and the Blood client
 * against the TypeScript routes. From the repository root:
 *
 *   (cd blood && blood build http_probe.server.main -o /tmp/probe-server \
 *             && blood build http_probe.client.main -o /tmp/probe-client)
 *   node node_modules/tsx/dist/cli.mjs blood/probes/http/interop.ts /tmp/probe-server /tmp/probe-client
 */
import { spawn } from "node:child_process";
import { deepStrictEqual } from "node:assert";
import { createServer } from "node:http";
import { createRoutes } from "../../../packages/http-server/src/index";
import {
  ExecutionAdmissionError,
  ExecutionListRequestError,
  ExecutionPrunedError,
  HttpRouteError,
  WorkflowCancelledError,
  createHttpSdkFactory,
  registerErrorClass,
} from "../../../packages/sdk/src/index";
import { MemoryRuntime } from "../../../packages/test-runtime/src/index";

const [serverBinary, clientBinary] = process.argv.slice(2);
let failures = 0;

class CardDeclinedError extends Error {}
registerErrorClass("CardDeclinedError", CardDeclinedError);

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function check(what: string, body: () => Promise<void>) {
  try {
    await body();
    console.log(`ok ${what}`);
  } catch (err) {
    failures++;
    console.log(`FAIL ${what}\n${(err as Error).message}`);
  }
}

async function rejection(promise: Promise<unknown>): Promise<any> {
  return promise.then(
    (value) => {
      throw new Error(`expected a rejection, got ${JSON.stringify(value)}`);
    },
    (err) => err
  );
}

function expectInstance(value: unknown, type: new (...args: any[]) => unknown) {
  if (!(value instanceof type)) throw new Error(`expected ${type.name}, got ${value}`);
}

async function typescriptClient(url: string) {
  const sdk = createHttpSdkFactory<any>()({ url });
  const run = async (workflowId: string, params?: unknown, context?: Record<string, unknown>) =>
    (await sdk.trigger({ workflowId, params, context } as never)).waitForResult() as Promise<unknown>;

  await check("a plain result keeps its shape", async () => {
    const params = { b: [1, 2.5, null, true], a: { text: "café 😀", $type: "mine" }, n: -0.00001 };
    deepStrictEqual(await run("echo", params), params);
  });
  await check("context reaches the server", async () => {
    deepStrictEqual(await run("context", {}, { user: "ada" }), "ada");
  });
  await check("a u64 beyond 2^53 arrives as a bigint", async () => {
    deepStrictEqual(await run("large"), { n: 18446744073709551615n });
    deepStrictEqual(await run("echo", { n: 2n ** 60n }), { n: 2n ** 60n });
  });
  await check("a small bigint comes back as a number, a date as text, and undefined is left out", async () => {
    const at = new Date(0);
    deepStrictEqual(await run("echo", { n: 12n, at, gone: undefined, set: new Set([1]), map: new Map([["a", 1]]) }), {
      n: 12,
      at: at.toISOString(),
      set: [1],
      map: [["a", 1]],
    });
  });
  await check("a trigger without params has an undefined result", async () => {
    deepStrictEqual(await run("echo"), undefined);
  });
  await check("a Blood failure is revived as the registered class", async () => {
    const err = await rejection(run("decline"));
    expectInstance(err, CardDeclinedError);
    deepStrictEqual([err.message, err.code, err.pence], ["card declined", "CARD_DECLINED", 1200]);
  });
  await check("a failure without a message has its name as the message", async () => {
    const err = await rejection(run("bare-failure"));
    deepStrictEqual([err.name, err.message], ["Declined", "Declined"]);
  });
  await check("a pruned execution throws ExecutionPrunedError", async () => {
    const err = await rejection(run("prune"));
    expectInstance(err, ExecutionPrunedError);
    deepStrictEqual(err.terminalStatus, "completed");
  });
  await check("wait repeats requests past the server's cap, and times out", async () => {
    const { executionId } = await sdk.trigger({ workflowId: "hold" } as never);
    const start = Date.now();
    const result = await sdk.wait(executionId, { timeout: 700 });
    deepStrictEqual(result?.status, "timed-out");
    if (Date.now() - start < 690) throw new Error("the wait ended early");
  });
  await check("aborting a wait rejects with the reason", async () => {
    const { executionId } = await sdk.trigger({ workflowId: "hold" } as never);
    const controller = new AbortController();
    const reason = new Error("stop");
    setTimeout(() => controller.abort(reason), 50);
    deepStrictEqual(await rejection(sdk.wait(executionId, { signal: controller.signal })), reason);
  });
  await check("cancel is requested, and force ends the execution", async () => {
    const { executionId } = await sdk.trigger({ workflowId: "hold" } as never);
    const requested = await sdk.cancel(executionId, { reason: "abandoned" });
    deepStrictEqual(requested?.status, "requested");
    const ended = await sdk.cancel(executionId, { force: true });
    deepStrictEqual([ended?.status, (ended as any).reason], ["cancelled", "abandoned"]);
    const err = await rejection(sdk.waitForResult({ executionId }));
    expectInstance(err, WorkflowCancelledError);
    deepStrictEqual(err.reason, "abandoned");
  });
  await check("a divergence is shown and cleared", async () => {
    const { executionId } = await sdk.trigger({ workflowId: "diverge" } as never);
    await sleep(150);
    const view = (await sdk.poll(executionId)) as any;
    deepStrictEqual(view.divergence, {
      code: "NONDETERMINISTIC_REPLAY",
      detectedAt: 1,
      message: "Replay diverged",
      stepKey: "2",
    });
    deepStrictEqual(await sdk.clearDivergence(executionId), { status: "cleared" });
  });
  await check("idempotent triggers match canonical params", async () => {
    const event = { workflowId: "hold", executionId: "order-42", idempotent: true };
    deepStrictEqual((await sdk.trigger({ ...event, params: { a: 1, b: 2 } } as never)).status, "accepted");
    deepStrictEqual((await sdk.trigger({ ...event, params: { b: 2, a: 1 } } as never)).status, "existing");
    const mismatch = await rejection(sdk.trigger({ ...event, params: { a: 2 } } as never));
    expectInstance(mismatch, ExecutionAdmissionError);
    deepStrictEqual(mismatch.code, "EXECUTION_REQUEST_MISMATCH");
  });
  await check("list pages and filters, and refuses a bad limit", async () => {
    const page = await sdk.list({ limit: 2 });
    deepStrictEqual(page.executions.length, 2);
    const next = await sdk.list({ limit: 2, cursor: page.cursor });
    deepStrictEqual(next.executions.length, 2);
    deepStrictEqual((await sdk.list({ status: "failed" })).executions.length, 2);
    expectInstance(await rejection(sdk.list({ limit: 0 })), ExecutionListRequestError);
  });
  await check("an unknown ID is undefined, and a wrong path or a denial throws", async () => {
    deepStrictEqual(await sdk.poll("unknown"), undefined);
    deepStrictEqual(await sdk.wait("unknown"), undefined);
    deepStrictEqual(await sdk.cancel("unknown"), undefined);
    const astray = createHttpSdkFactory<any>()({ url: `${url}/v2` });
    const missed = await rejection(astray.poll("unknown"));
    expectInstance(missed, HttpRouteError);
    deepStrictEqual(missed.status, 404);
    const intruder = createHttpSdkFactory<any>()({
      url,
      fetchOptions: { headers: { Authorization: "Bearer intruder" } },
    });
    deepStrictEqual((await rejection(intruder.poll("order-42"))).code, "FORBIDDEN");
  });
  await check("a hundred waits are open at once", async () => {
    const results = await Promise.all(Array.from({ length: 100 }, (_, i) => run("echo", { i })));
    deepStrictEqual(results, Array.from({ length: 100 }, (_, i) => ({ i })));
  });
}

/** Ends each execution as the workflow ID says, like `deliver` in `server.blood`. */
async function deliverAll(runtime: MemoryRuntime) {
  const { executions } = runtime;
  for (const lease of await executions.claimDue({ limit: 10, duration: 1000 })) {
    const record = (await executions.get(lease.executionId)) as any;
    const outcomes: Record<string, () => any> = {
      echo: () => ({ status: "completed", result: record.params }),
      special: () => ({
        status: "completed",
        result: {
          at: new Date("2026-10-29T12:00:00.123Z"),
          big: 2n ** 53n + 1n,
          gone: undefined,
          map: new Map([["a", 1]]),
          set: new Set([3, 1]),
        },
      }),
      decline: () => {
        const error = Object.assign(new CardDeclinedError("card declined"), { code: "CARD_DECLINED", pence: 1200 });
        error.name = "CardDeclinedError";
        return { status: "failed", error };
      },
      hold: () => ({ status: "suspended" }),
    };
    await executions.acknowledge({ lease, outcome: outcomes[record.workflowId]() });
  }
}

async function bloodClient() {
  const runtime = new MemoryRuntime();
  const logger = { info() {}, warn() {}, error: console.error } as any;
  const routes = createRoutes({ runtime, logger, basePath: "/durable", maxWait: 300 });
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const route = routes[req.url!];
    const response = route
      ? await route.POST(new Request(`http://host${req.url}`, { method: "POST", body: Buffer.concat(chunks) }))
      : new Response("Not found", { status: 404 });
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(await response.text());
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const timer = setInterval(() => void deliverAll(runtime), 20);
  const { port } = server.address() as { port: number };
  const child = spawn(clientBinary, [`http://127.0.0.1:${port}/durable`], { stdio: ["ignore", "pipe", "inherit"] });
  let output = "";
  for await (const chunk of child.stdout) output += chunk;
  process.stdout.write(output);
  failures += output.split("\n").filter((line) => line.startsWith("FAIL")).length;
  if (!output.includes("ok")) failures++;
  clearInterval(timer);
  server.closeAllConnections();
  server.close();
}

console.log("# TypeScript client, Blood server");
const child = spawn(serverBinary, ["0"], { stdio: ["ignore", "pipe", "inherit"] });
const port = await new Promise<string>((resolve, reject) => {
  child.stdout.once("data", (data) => resolve(/listening (\d+)/.exec(String(data))![1]));
  child.once("exit", () => reject(new Error("the Blood server didn't start")));
});
await typescriptClient(`http://127.0.0.1:${port}/durable`);
child.kill();

console.log("# Blood client, TypeScript server");
await bloodClient();
console.log(failures === 0 ? "all passed" : `${failures} failed`);
process.exit(failures === 0 ? 0 : 1);
