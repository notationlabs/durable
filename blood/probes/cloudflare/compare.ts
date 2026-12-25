// Runs ../interop/interop.ts and ../interop/state.ts in a Durable Object.
import { DurableObject } from "cloudflare:workers";
import * as interop from "../interop/interop";
import * as state from "../interop/state";
import { choose } from "./side";
import { useStorage } from "./sqlite";

export class Compare extends DurableObject {
  async fetch(request: Request) {
    const { pathname, searchParams } = new URL(request.url);
    choose(searchParams.get("only") ?? undefined);
    useStorage((this.ctx as any).storage);
    const failures = await (pathname === "/state" ? state : interop).main();
    return Response.json({ failures });
  }
}

export default {
  fetch: (request: Request, env: any) => env.COMPARE.getByName("compare").fetch(request),
};
