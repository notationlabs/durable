import { WorkflowService } from "../../packages/durable/dist/cloudflare.js";
import { router } from "./durable";
import { recording } from "./remote";
import type { Ledger, Namespace } from "./shared";

type Env = { LEDGER: Namespace<Ledger> };
const Base = WorkflowService({ router });
type Start = Parameters<InstanceType<typeof Base>["durableStartDelivery"]>;

export class Workflows extends Base {
  async durableStartDelivery(request: Start[0] & { ledger: string }, dispatcher: Start[1]) {
    const ctx = this.ctx;
    this.ctx = recording(ctx, (this.env as Env).LEDGER, request.ledger);
    try {
      return await super.durableStartDelivery(request, dispatcher);
    } finally {
      this.ctx = ctx;
    }
  }
}

export default { fetch: () => new Response(null, { status: 404 }) };
