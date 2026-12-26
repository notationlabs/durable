/**
 * Runs the TypeScript HTTP SDK against the Blood server, and the Blood client
 * against the TypeScript routes. From the repository root:
 *
 *   (cd blood && blood build http_probe.server.main -o /tmp/probe-server \
 *             && blood build http_probe.client.main -o /tmp/probe-client)
 *   node node_modules/tsx/dist/cli.mjs blood/probes/http/interop.ts /tmp/probe-server /tmp/probe-client
 */
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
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
    const at = new Date(5);
    deepStrictEqual(await run("context", {}, { user: "ada", at, gone: undefined }), [["at", at], ["gone", undefined], ["user", "ada"]]);
  });
  await check("a u64 beyond 2^53 arrives as a bigint", async () => {
    deepStrictEqual(await run("large"), { n: 18446744073709551615n });
    deepStrictEqual(await run("echo", { n: 2n ** 60n }), { n: 2n ** 60n });
  });
  await check("every kind of value comes back as it was", async () => {
    const inner = Object.assign(new RangeError("inner"), { code: "E_INNER", limit: 5n });
    const params = {
      n: 12n,
      at: new Date(0),
      gone: undefined,
      set: new Set([1, "1", undefined]),
      map: new Map<unknown, unknown>([["a", 1], [new Date(1), { $type: "date" }]]),
      error: new Error("outer", { cause: inner }),
      "": [[]],
    };
    deepStrictEqual(await run("echo", params), params);
  });
  await check("a trigger without params has an undefined result", async () => {
    deepStrictEqual(await run("echo"), undefined);
  });
  await check("a Blood failure is revived as the registered class", async () => {
    const err = await rejection(run("decline"));
    expectInstance(err, CardDeclinedError);
    deepStrictEqual([err.message, err.code, err.pence, err.at], ["card declined", "CARD_DECLINED", 1200, new Date(0)]);
  });
  await check("an error that TypeScript recorded comes back whole", async () => {
    const error = Object.assign(new CardDeclinedError("no", { cause: "limit" }), { name: "CardDeclinedError", pence: 5n, tries: [new Date(2)] });
    const err = await rejection(run("throw", { error }));
    expectInstance(err, CardDeclinedError);
    deepStrictEqual([err.message, err.stack, err.cause, err.pence, err.tries], ["no", error.stack, "limit", 5n, [new Date(2)]]);
    const text = await rejection(run("throw", { error: "only text" }));
    deepStrictEqual([text.name, text.message], ["Error", "only text"]);
  });
  await check("a failure without a message has its name as the message", async () => {
    const err = await rejection(run("bare-failure"));
    deepStrictEqual([err.name, err.message], ["Declined", "Declined"]);
  });
  await check("a pruned execution throws ExecutionPrunedError", async () => {
    const err = await rejection(run("prune"));
    expectInstance(err, ExecutionPrunedError);
    deepStrictEqual(err.terminalStatus, "completed");
    const { executions } = await sdk.list({ status: "pruned" });
    deepStrictEqual(executions.map((e) => [e.executionId, e.status]), [[err.executionId, "pruned"]]);
    const again = await rejection(sdk.trigger({ workflowId: "prune", executionId: err.executionId, idempotent: true } as never));
    deepStrictEqual(again.code, "EXECUTION_PRUNED");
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
      stepKey: "charge",
    });
    deepStrictEqual(await sdk.clearDivergence(executionId), { status: "cleared" });
  });
  await check("idempotent triggers match canonical params", async () => {
    const event = { workflowId: "hold", executionId: "order-42", idempotent: true };
    deepStrictEqual((await sdk.trigger({ ...event, params: { a: 1, b: 2 } } as never)).status, "accepted");
    deepStrictEqual((await sdk.trigger({ ...event, params: { b: 2, a: 1 } } as never)).status, "existing");
    const tagged = { ...event, executionId: "order-43", params: { at: new Date(3), n: 1n, gone: undefined } };
    deepStrictEqual((await sdk.trigger(tagged as never)).status, "accepted");
    deepStrictEqual((await sdk.trigger(tagged as never)).status, "existing");
    const other = await rejection(sdk.trigger({ ...tagged, params: { at: new Date(3), n: 1n } } as never));
    deepStrictEqual(other.code, "EXECUTION_REQUEST_MISMATCH");
    const mismatch = await rejection(sdk.trigger({ ...event, params: { a: 2 } } as never));
    expectInstance(mismatch, ExecutionAdmissionError);
    deepStrictEqual(mismatch.code, "EXECUTION_REQUEST_MISMATCH");
  });
  await check("list pages and filters, and refuses a bad limit", async () => {
    const page = await sdk.list({ limit: 2 });
    deepStrictEqual(page.executions.length, 2);
    const next = await sdk.list({ limit: 2, cursor: page.cursor });
    deepStrictEqual(next.executions.length, 2);
    deepStrictEqual((await sdk.list({ status: "failed" })).executions.length, 4);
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

/**
 * Bodies as any client can send them. Both servers have to answer each of them with the same
 * status and the same body. Only the message about a malformed trigger has other words.
 * `after` is a wait for an execution before the request is sent.
 */
const REQUESTS: { route: string; body: string; after?: string }[] = [
  ...[
    "{",
    "[]",
    "null",
    "7",
    "{}",
    '{"$type":"map","entries":[]}',
    '{"$type":"widget"}',
    '{"workflowId":7}',
    '{"workflowId":""}',
    '{"workflowId":"echo","executionId":""}',
    '{"workflowId":"echo","executionId":null}',
    '{"workflowId":"echo","context":[]}',
    '{"workflowId":"echo","context":{"$type":"set","values":[]}}',
    '{"workflowId":"echo","idempotent":true}',
    '{"workflowId":"echo","executionId":"x","idempotent":"yes"}',
    '{"workflowId":"echo","params":{"at":{"$type":"date","value":"2026-02-30T00:00:00.000Z"}}}',
    '{"workflowId":"echo","params":{"n":{"$type":"bigint","value":"-0"}}}',
    '{"workflowId":"echo","params":{"n":1e400}}',
    '{"workflowId":"echo","params":{"m":{"$type":"map","entries":[["a",1],["a",2]]}}}',
    '{"workflowId":"echo","params":{"e":{"$type":"error","name":"E"}}}',
    '{"workflowId":"echo","executionId":"r1","idempotent":true,"params":{"b":1.50,"a":[1e3,-0,9007199254740993],"é":"\\u00e9\\u2028"}}',
    '{"workflowId":"echo","executionId":"r1","idempotent":true,"params":{"é":"é\\u2028","a":[1000,0,9007199254740992],"b":1.5}}',
    '{"workflowId":"echo","executionId":"r1","params":{}}',
    '{"workflowId":"other","executionId":"r1","idempotent":true,"params":{}}',
    '{"$type":"object","value":{"workflowId":"echo","executionId":"r2","params":{"$type":"object","value":{"z":1,"$type":"mine"}}}}',
    '{"workflowId":"echo","executionId":"r3","params":{"$type":"undefined"},"idempotent":{"$type":"undefined"}}',
    '{"workflowId":"echo","executionId":"r4","params":[1,"two"]}',
    '{"workflowId":"context","executionId":"r5","context":{"a":{"$type":"date","value":"1970-01-01T00:00:00.000Z"},"b":{"$type":"undefined"}}}',
    '{"workflowId":"throw","executionId":"r6","params":{"error":{"$type":"error","name":"E","message":"m","stack":"at x","cause":{"$type":"undefined"},"fields":{}}}}',
    '{"workflowId":"throw","executionId":"r7","params":{"error":7}}',
    '{"workflowId":"hold","executionId":"h1"}',
    '{"workflowId":"hold","executionId":"h2"}',
    '{"workflowId":"prune","executionId":"p1"}',
  ].map((body) => ({ route: "trigger", body })),
  ...["r1", "r2", "r3", "r4", "r5", "r6", "r7", "p1"].flatMap((id) =>
    ["poll", "wait", "events", "cancel", "clear-divergence"].map((route) => ({
      route,
      body: JSON.stringify({ executionId: id }),
      after: id,
    }))
  ),
  { route: "trigger", body: '{"workflowId":"prune","executionId":"p1"}' },
  { route: "trigger", body: '{"workflowId":"prune","executionId":"p1","idempotent":true}' },
  ...["poll", "wait", "events", "cancel", "clear-divergence", "list"].flatMap((route) =>
    ["{", "[]", '{"executionId":7}', '{"executionId":""}', '{"$type":"set","values":[]}'].map((body) => ({ route, body }))
  ),
  ...["poll", "wait", "events", "cancel", "clear-divergence"].map((route) => ({ route, body: '{"executionId":"nobody"}' })),
  ...['{"executionId":"h1","timeout":0}', '{"executionId":"h1","timeout":-1}', '{"executionId":"h1","timeout":"5"}', '{"executionId":"h1","timeout":null}', '{"executionId":"h1","timeout":20.5}'].map(
    (body) => ({ route: "wait", body })
  ),
  { route: "cancel", body: '{"executionId":"h1","reason":7}' },
  { route: "cancel", body: '{"executionId":"h1","force":"yes"}' },
  { route: "cancel", body: '{"executionId":"h1","reason":"late","force":{"$type":"undefined"}}' },
  { route: "cancel", body: '{"executionId":"h1","reason":"later","force":true}' },
  { route: "events", body: '{"executionId":"h1"}' },
  { route: "cancel", body: '{"executionId":"h2","force":true}' },
  { route: "events", body: '{"executionId":"h2"}' },
  ...[
    "{}",
    '{"limit":0}',
    '{"limit":1.5}',
    '{"limit":"5"}',
    '{"limit":2}',
    '{"limit":2,"cursor":"4"}',
    '{"limit":100000}',
    '{"cursor":"x"}',
    '{"cursor":4}',
    '{"status":"done"}',
    '{"status":"pruned"}',
    '{"status":"pruned","diverged":true}',
    '{"status":"pruned","diverged":false}',
    '{"status":"failed","workflowId":"throw"}',
    '{"workflowId":7}',
    '{"diverged":1}',
    '{"diverged":true}',
  ].map((body) => ({ route: "list", body })),
];

async function answers(url: string) {
  const call = async (route: string, body: string) => {
    const response = await fetch(`${url}/${route}`, { method: "POST", body, signal: AbortSignal.timeout(10_000) });
    // The two servers have other clocks.
    let text = (await response.text()).replace(/"(\w+At)":\d+/g, '"$1":0');
    // TypeScript adds the stack where it makes an error.
    text = text.replace(/,"stack":"(?:[^"\\]|\\.)*?\\n(?:[^"\\]|\\.)*"/g, "");
    if (route === "trigger" && response.status === 400) text = JSON.parse(text).code;
    return `${response.status} ${response.headers.get("content-type")?.split(";")[0]} ${text}`;
  };
  const out: string[] = [];
  for (const { route, body, after } of REQUESTS) {
    const settled = after === "p1" ? '"pruned"' : '"result"|"error"';
    const deadline = Date.now() + 10_000;
    while (after && !new RegExp(settled).test(await call("poll", JSON.stringify({ executionId: after })))) {
      if (Date.now() >= deadline) throw new Error(`Wait for ${after} timed out at ${url}`);
      await sleep(20);
    }
    out.push(await call(route, body));
  }
  return out;
}

async function activeEvents(url: string) {
  const post = (route: string, fields: Record<string, unknown> = {}) =>
    fetch(`${url}/${route}`, {
      method: "POST",
      body: JSON.stringify({ executionId: "active-events", ...fields }),
      signal: AbortSignal.timeout(10_000),
    });
  const trigger = await post("trigger", { workflowId: "hold" });
  deepStrictEqual(trigger.status, 202);
  await trigger.text();
  const [response] = await Promise.all([
    post("events"),
    sleep(100).then(async () => {
      const cancel = await post("cancel", { force: true, reason: "abandoned" });
      deepStrictEqual(cancel.status, 200);
      await cancel.text();
    }),
  ]);
  deepStrictEqual(response.status, 500);
  return response.json();
}

async function sameAnswers(blood: string, typescript: string) {
  await check("an open /events receives the cancellation from another request", async () => {
    deepStrictEqual(await activeEvents(blood), await activeEvents(typescript));
  });
  const [ours, theirs] = [await answers(blood), await answers(typescript)];
  for (const [i, { route, body }] of REQUESTS.entries()) {
    await check(`/${route} ${body}`, async () => deepStrictEqual(ours[i], theirs[i]));
  }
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
        const error = Object.assign(new CardDeclinedError("card declined", { cause: new Error("no money") }), { code: "CARD_DECLINED", pence: 1200 });
        error.name = "CardDeclinedError";
        return { status: "failed", error };
      },
      hold: () => ({ status: "suspended" }),
      context: () => ({ status: "completed", result: [...record.context.entries()] }),
      throw: () => ({ status: "failed", error: record.params.error }),
      prune: () => ({ status: "completed", result: undefined }),
    };
    await executions.acknowledge({ lease, outcome: outcomes[record.workflowId]() });
    if (record.workflowId === "prune") await runtime.prune();
  }
}

/** Serves the TypeScript routes and calls `body` with their URL. */
async function withTypescriptServer(body: (url: string) => Promise<void>) {
  const runtime = new MemoryRuntime({ retain: { workflows: { prune: { completed: 0 } } } } as never);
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
  try {
    await body(`http://127.0.0.1:${port}/durable`);
  } finally {
    clearInterval(timer);
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
  }
}

async function withBloodServer(body: (url: string) => Promise<void>) {
  const child = spawn(serverBinary, ["0"], {
    stdio: ["ignore", "pipe", "inherit"],
    timeout: 60_000,
    killSignal: "SIGKILL",
  });
  const closed = once(child, "close");
  const lines = createInterface({ input: child.stdout });
  async function run() {
    const [line] = await once(lines, "line");
    const port = /^listening (\d+)$/.exec(line)?.[1];
    if (!port) throw new Error(`Unexpected Blood server greeting: ${line}`);
    await body(`http://127.0.0.1:${port}/durable`);
  }
  try {
    await Promise.race([
      run(),
      closed.then(([code, signal]) => {
        throw new Error(`Blood server exited during the test (${signal ?? code})`);
      }),
    ]);
  } finally {
    lines.close();
    child.kill("SIGKILL");
    await closed;
  }
}

async function bloodClient(url: string) {
  const { stdout: output, stderr } = await promisify(execFile)(clientBinary, [url], {
    timeout: 60_000,
    killSignal: "SIGKILL",
  });
  process.stderr.write(stderr);
  process.stdout.write(output);
  failures += output.split("\n").filter((line) => line.startsWith("FAIL")).length;
  if (!/^ok /m.test(output)) failures++;
}

console.log("# TypeScript client, Blood server");
await withBloodServer(typescriptClient);
console.log("# Blood client, TypeScript server");
await withTypescriptServer(bloodClient);
console.log("# The same requests to both servers");
await withBloodServer((blood) => withTypescriptServer((typescript) => sameAnswers(blood, typescript)));
console.log(failures === 0 ? "all passed" : `${failures} failed`);
process.exit(failures === 0 ? 0 : 1);
