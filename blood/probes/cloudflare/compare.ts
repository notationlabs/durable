// Runs ../interop/interop.ts and ../interop/state.ts in a Durable Object.
import { DurableObject } from "cloudflare:workers";
import * as interop from "../interop/interop";
import * as state from "../interop/state";
import { choose } from "./side";
import { useStorage } from "./sqlite";

export class Compare extends DurableObject {
  async fetch(request: Request) {
    const { pathname, searchParams } = new URL(request.url);
    // Thousands of plays in a single request can keep the output gate closed
    // past the storage timeout. Flush each scene before starting the next.
    choose(searchParams.get("only") ?? undefined, () => this.ctx.storage.sync());
    useStorage((this.ctx as any).storage);
    const failures = await (pathname === "/state" ? state : interop).main();
    return Response.json({ failures });
  }
}

export default {
  fetch: (request: Request, env: any) => env.COMPARE.getByName("compare").fetch(request),
};
