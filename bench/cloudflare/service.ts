import { WorkflowService } from "../../packages/durable/dist/cloudflare.js";
import { router } from "./durable";
import { recording } from "./remote";
import type { Ledger, Namespace } from "./shared";

type Env = { LEDGER: Namespace<Ledger> };
const Base = WorkflowService({ router, dispatcher: (env) => env.SERVICE });
type Request = Parameters<InstanceType<typeof Base>["durableStartDelivery"]>[0];

// The delivery Worker of `toService`, in its own script.
export class Workflows extends Base {
  async durableStartDelivery(request: Request) {
    const ctx = this.ctx;
    this.ctx = recording(ctx, (this.env as Env).LEDGER, request.dispatcherId);
    try {
      return await super.durableStartDelivery(request);
    } finally {
      this.ctx = ctx;
    }
  }
}

export default { fetch: () => new Response(null, { status: 404 }) };
