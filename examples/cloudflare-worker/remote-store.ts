import { RuntimeObject, runtimeFetch } from "@notation/durable/cloudflare";

// Keeps the records of a remote store. Each deployment ID in the URL path has
// its own object. Processes connect with `connectRemoteRuntime` from
// `@notation/durable/remote`.
export class State extends RuntimeObject() {}

type StateEnv = { STATE_DO: DurableObjectNamespace; STATE_TOKEN: string };

export default {
  fetch: runtimeFetch({
    namespace: (env: StateEnv) => env.STATE_DO,
    token: (env: StateEnv) => env.STATE_TOKEN,
  }),
};
