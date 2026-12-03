import { RuntimeObject, runtimeFetch } from "@durable/cloudflare";

export class State extends RuntimeObject() {}

export default {
  fetch: runtimeFetch({
    namespace: (env) => env.STATE,
    token: (env) => env.RUNTIME_TOKEN,
  }),
};
