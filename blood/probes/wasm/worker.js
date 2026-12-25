// Runs the `contact` workflow in workerd, the runtime of Cloudflare Workers. The CRM answers
// asynchronously, and WebAssembly waits for it with JSPI. From the `blood` directory:
//
//   blood build wasm_probe --target wasm32-unknown-unknown --emit cdylib -o probes/wasm/probe.wasm
//   (cd probes/wasm && workerd serve workerd.capnp)
//   curl http://127.0.0.1:18799/
//
// The answer has to be [{"seconds":120,"calls":3},{"seconds":-240,"calls":5}]. A negative time
// says that the workflow failed.
import module from "./probe.wasm";

/** Makes the CRM give `answers` one after another. The last one repeats. */
async function play(answers) {
  let calls = 0;
  const upsert = async () => {
    await new Promise((resolve) => setTimeout(resolve, 5));
    return answers[Math.min(calls++, answers.length - 1)];
  };
  const { exports } = await WebAssembly.instantiate(module, {
    env: { host_upsert: new WebAssembly.Suspending(upsert) },
  });
  exports.__wasm_call_ctors?.();
  return { seconds: await WebAssembly.promising(exports.play)(), calls };
}

export default {
  async fetch() {
    return Response.json([await play([1, 1, 0]), await play([1])]);
  },
};
