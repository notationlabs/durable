import type { Ledger, Namespace, Remote } from "./shared";

type Context = { waitUntil(promise: Promise<unknown>): void };

export const ledgerOf = (ledger: Namespace<Ledger>, dispatcherId: string) =>
  ledger.get(ledger.idFromName(dispatcherId));

// Wrap `ctx` so that `waitUntil` reports the wall time of each promise to the
// dispatcher's `Ledger` after the promise settles. The report is inside the
// same `waitUntil`, so Cloudflare does not end the invocation before the
// report is sent.
export function recording<C extends Context>(ctx: C, ledger: Namespace<Ledger>, dispatcherId: string): C {
  const started = Date.now();
  return new Proxy(ctx, {
    get(target, key) {
      if (key === "waitUntil") {
        return (promise: Promise<unknown>) =>
          target.waitUntil(
            promise
              .catch(() => {})
              .then(() =>
                ledgerOf(ledger, dispatcherId).add({ deliveries: 1, deliveryMs: Date.now() - started })
              )
              .catch(() => {})
          );
      }
      const value = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

export type { Remote };
