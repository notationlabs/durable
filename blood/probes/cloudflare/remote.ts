// The Worker that ../remote connects to.
import { RuntimeObject, runtimeFetch } from "@notation/durable/cloudflare";

export class State extends RuntimeObject() {}

export default {
  fetch: runtimeFetch({ namespace: (env: any) => env.STATE, token: (env: any) => env.TOKEN }),
};
