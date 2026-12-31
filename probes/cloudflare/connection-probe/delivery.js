import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Makes `calls` calls to the dispatcher, which saves a row for each. A call that fails is tried once more with its
 * number negated, so that the rows show the failure. With `direct`, the calls go to the object through a namespace
 * binding, as a comparison.
 */
async function deliver({ calls, every, direct, session, env }, connection) {
  if (direct) connection = { save: (call) => env.DISPATCHER.get(env.DISPATCHER.idFromString(direct.id)).save(direct.run, call) };
  // With `session`, one call opens the connection, and the rest go to the object that it returns.
  if (session) connection = await connection.open();
  for (let call = 0; call < calls; call++) {
    try {
      await connection.save(call);
    } catch (err) {
      console.log(JSON.stringify({ call, direct: !!direct, session, err: String(err) }));
      if (/subrequests/i.test(String(err))) return;
      await sleep(50);
      await connection.save(-call).catch(() => {});
    }
    if (every) await sleep(every);
  }
}

export class Delivery extends WorkerEntrypoint {
  start(options, connection) {
    this.ctx.waitUntil(deliver({ ...options, env: this.env }, connection));
  }
}

export class Objects extends DurableObject {
  start(options, connection) {
    this.ctx.waitUntil(deliver({ ...options, env: this.env }, connection));
  }
}

export default { fetch: () => new Response(null, { status: 404 }) };
