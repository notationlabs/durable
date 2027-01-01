// Runs workflows in Blood with the real `DispatcherObject` of TypeScript, in each of its
// destinations and in real time.
import assert from "node:assert/strict";
import { join } from "node:path";
import { bundle, here, start } from "./build.mjs";

const wasm = { "probe.wasm": join(here, "probe.wasm") };
const objects = () =>
  Object.fromEntries(
    [["TO_SERVICE", "ToService"], ["TO_OBJECT", "ToObject"], ["TO_QUEUE", "ToQueue"]].map(
      ([binding, className]) => [binding, { className, useSQLite: true }]
    )
  );

export async function run(only) {
  const pages = [];
  const mf = start({
    workers: [
      {
        name: "dispatcher",
        modules: await bundle("dispatcher.ts", wasm),
        durableObjects: {
          INSIDE: { className: "Inside", useSQLite: true },
          ...objects(),
          OBJECTS: { className: "Objects", useSQLite: true, scriptName: "deliveries" },
        },
        serviceBindings: { SERVICE: { name: "deliveries", entrypoint: "Service" } },
        queueProducers: { QUEUE: { queueName: "deliveries" } },
      },
      {
        name: "deliveries",
        modules: await bundle("deliveries.ts", wasm),
        durableObjects: {
          TO_QUEUE: { className: "ToQueue", useSQLite: true, scriptName: "dispatcher" },
          OBJECTS: { className: "Objects", useSQLite: true },
        },
        queueConsumers: { deliveries: { maxBatchSize: 10, maxBatchTimeout: 0 } },
        async outboundService(request) {
          pages.push(`${request.method} ${request.headers.get("x-name")} ${await request.text()}`);
          return new Response("naïve 😀", { status: 201, headers: { "x-kind": "test" } });
        },
      },
    ],
  });

  const post = async (dispatcher, path, body) => {
    const response = await mf.dispatchFetch(`http://probe/${dispatcher}/${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return response.json();
  };
  const trigger = async (dispatcher, workflowId, params, plan = "b") =>
    (await post(dispatcher, "trigger", { workflowId, params, context: { plan } })).executionId;
  const ended = async (dispatcher, executionId, ms = 20_000) => {
    const until = Date.now() + ms;
    for (;;) {
      const seen = await post(dispatcher, "wait", { executionId, timeoutMs: 2_000 });
      if (["completed", "failed", "cancelled"].includes(seen.status) || seen.divergence) return seen;
      if (Date.now() > until) throw new Error(`the execution didn't end: ${JSON.stringify(seen)}`);
    }
  };
  const result = async (dispatcher, workflowId, params, plan) => {
    const seen = await ended(dispatcher, await trigger(dispatcher, workflowId, params, plan));
    assert.equal(seen.status, "completed", JSON.stringify(seen));
    return seen.result;
  };

  const tests = {};
  for (const dispatcher of ["INSIDE", "TO_OBJECT", "TO_SERVICE", "TO_QUEUE"]) {
    tests[`${dispatcher}: runs steps and delays`] = async () => {
      assert.equal(await result(dispatcher, "shares", undefined, "b"), "bbbbbb");
    };
    tests[`${dispatcher}: changes the language in the middle of an execution`] = async () => {
      for (const plan of ["tb", "bt"]) {
        const who = await result(dispatcher, "shares", undefined, plan);
        assert.match(who, /t/);
        assert.match(who, /b/);
        console.log(`   ${plan}: ${who}`);
      }
    };
    tests[`${dispatcher}: changes the language between the steps of branches`] = async () => {
      for (const plan of ["tb", "bt"]) {
        const who = await result(dispatcher, "sharesBranches", undefined, plan);
        assert.match(who, /^[tb]{6}$/);
        assert.match(who, /t.*b|b.*t/);
        console.log(`   ${plan}: ${who}`);
      }
    };
    tests[`${dispatcher}: calls a child in either language`] = async () => {
      assert.equal(await result(dispatcher, "asks", { child: "shares" }, "b"), "bbbbbb");
      assert.match(await result(dispatcher, "asks", { child: "shares" }, "t"), /^[tb]{6}$/);
    };
    tests[`${dispatcher}: waits for a store that the other language changes`] = async () => {
      for (const [waits, opens] of ["bt", "tb"]) {
        const gate = `${dispatcher}-${waits}`;
        const id = await trigger(dispatcher, "waits", { gate }, waits);
        await new Promise((resolve) => setTimeout(resolve, 300));
        await result(dispatcher, "opens", { gate }, opens);
        assert.equal((await ended(dispatcher, id)).result, opens);
      }
    };
    tests[`${dispatcher}: runs branches at the same time`] = async () => {
      const started = Date.now();
      assert.equal(await result(dispatcher, "fans", { count: 6, ms: 600 }), 6);
      const took = Date.now() - started;
      console.log(`   6 naps of 600 ms took ${took} ms`);
      // `handOverAfter: 0` lets a delivery start only one call.
      if (dispatcher === "INSIDE" || dispatcher === "TO_OBJECT") assert(took < 1_800, `took ${took}`);
    };
    tests[`${dispatcher}: cancels a workflow, which cleans up`] = async () => {
      const id = await trigger(dispatcher, "cancels", undefined);
      await new Promise((resolve) => setTimeout(resolve, 700));
      await post(dispatcher, "cancel", { executionId: id, reason: "no longer needed" });
      const seen = await ended(dispatcher, id);
      assert.equal(seen.status, "cancelled");
      const records = await (await mf.dispatchFetch(`http://probe/${dispatcher}/records/${id}`)).json();
      assert.deepEqual(records.map((row) => row.step_key).sort(), [
        "book",
        "prepare",
        "release",
        // The delay, and its cancellation.
        "trip",
        "trip",
      ]);
    };
  }
  tests["a trap ends only its delivery"] = async () => {
    for (const in_branch of [false, true]) {
      const [id, other] = [await trigger("INSIDE", "traps", { in_branch }), await trigger("INSIDE", "naps", { ms: 500 })];
      assert.equal((await ended("INSIDE", other)).result, 1);
      assert.equal((await ended("INSIDE", id)).result, 3);
    }
  };
  tests["a step that runs longer than its lease runs once"] = async () => {
    assert.equal(await result("TO_OBJECT", "naps", { ms: 3_500 }), 1);
  };
  tests["a cancellation by force stops a step in a Durable Object"] = async () => {
    const id = await trigger("TO_OBJECT", "naps", { ms: 5_000 });
    await new Promise((resolve) => setTimeout(resolve, 300));
    await post("TO_OBJECT", "cancel", { executionId: id, force: true });
    assert.equal((await ended("TO_OBJECT", id, 1_000)).status, "cancelled");
    await new Promise((resolve) => setTimeout(resolve, 5_200));
    assert.deepEqual(await (await mf.dispatchFetch(`http://probe/TO_OBJECT/records/${id}`)).json(), []);
  };
  tests["structured logs retain their level, fields and execution ID"] = async () => {
    assert.deepEqual(JSON.parse(await result("INSIDE", "logs", undefined)), [
      ["debug", "trace", { name: 'A "B" 😀', delta: -2 }, true],
      ["info", "sent", { items: 3, seconds: 1.5 }, true],
      ["warn", "again", { repeated: true }, true],
      ["error", "failed", {}, true],
    ]);
  };
  tests["fetch passes text, headers and the status"] = async () => {
    assert.equal(await result("TO_SERVICE", "fetches", { url: "http://pages.test/" }), "201 true test naïve 😀");
    assert.deepEqual(pages, ["POST Ada é 😀"]);
    const refused = await ended("TO_SERVICE", await trigger("TO_SERVICE", "fetches", { url: "nowhere" }));
    assert.equal(refused.status, "failed");
    console.log(`   ${JSON.stringify(refused.error)}`);
  };
  tests["errors of functions reach Blood"] = async () => {
    const said = await result("TO_SERVICE", "throws", undefined);
    console.log(`   ${said}`);
    assert.match(said, /^RangeError E_LIMIT 7 ada is not allowed; TypeError - 0 bloodWorkflows has no function "missing"; TypeError - 0 /);
  };
  tests["many executions run at once"] = async () => {
    const started = Date.now();
    const ids = await Promise.all(Array.from({ length: 100 }, (_, i) => trigger("INSIDE", "sharesBranches", undefined, i % 2 ? "tb" : "bt")));
    for (const id of ids) assert.match((await ended("INSIDE", id, 60_000)).result, /^[tb]{6}$/);
    console.log(`   100 executions took ${Date.now() - started} ms`);
  };

  let failures = 0;
  try {
    const pattern = new RegExp(only ?? "");
    const selected = Object.entries(tests).filter(([name]) => pattern.test(name));
    if (!selected.length) {
      throw new Error(`No dispatcher tests matched "${only}"`);
    }
    for (const [name, test] of selected) {
      try {
        await test();
        console.log(`ok ${name}`);
      } catch (err) {
        failures++;
        console.log(`FAIL ${name}\n${err.stack}`);
      }
    }
  } finally {
    await mf.dispose();
  }
  return failures;
}
