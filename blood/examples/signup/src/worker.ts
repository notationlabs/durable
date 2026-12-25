import { DispatcherObject, inDispatcher } from "@notation/durable/cloudflare";
import { bloodWorkflows } from "@notation/durable-blood-cloudflare";
import module from "../build/signup.wasm";
import { sendEmail } from "./email";

const router = bloodWorkflows(module, { functions: { sendEmail } });

export class Dispatcher extends DispatcherObject({
  workflows: inDispatcher(router),
}) {}

export default {
  fetch: (request, env) => env.DISPATCHER_DO.getByName("default").fetch(request),
} satisfies ExportedHandler<Env>;
