// The Worker with the dispatchers of dispatched.mjs. It is all TypeScript, except that
// `Inside` runs workflows in its own isolate.
import {
  DispatcherObject,
  inDispatcher,
  toDurableObject,
  toQueue,
  toService,
} from "@notation/durable/cloudflare";
import { router } from "./router";

export { DispatcherConnection } from "@notation/durable/cloudflare";

const readRecords = (object: any, executionId: string) =>
  object.ctx.storage.sql
    .exec("SELECT step_key, step_kind, step_attempt, step_response FROM step_responses WHERE execution_id = ? AND step_done = 1", executionId)
    .toArray();

export class Inside extends DispatcherObject<any>({ workflows: inDispatcher(router) }) {
  records(id: string) { return readRecords(this, id); }
}
export class ToService extends DispatcherObject<any>({ workflows: toService((env) => env.SERVICE) }) {
  records(id: string) { return readRecords(this, id); }
}
export class ToObject extends DispatcherObject<any>({
  workflows: toDurableObject((env) => env.OBJECTS, { leaseDuration: 1_500 }),
}) {
  records(id: string) { return readRecords(this, id); }
}
export class ToQueue extends DispatcherObject<any>({ workflows: toQueue((env) => env.QUEUE) }) {
  records(id: string) { return readRecords(this, id); }
}

export default {
  async fetch(request: Request, env: any) {
    const url = new URL(request.url);
    const [, dispatcher, ...rest] = url.pathname.split("/");
    const stub = env[dispatcher!].getByName("default");
    if (rest[0] === "records") return Response.json(await stub.records(rest[1]));
    url.pathname = `/${rest.join("/")}`;
    return stub.fetch(new Request(url, request));
  },
};
