import type { Ledger, Namespace, Remote } from "./shared";

type Context = { waitUntil(promise: Promise<unknown>): void };

export const ledgerOf = (ledger: Namespace<Ledger>, dispatcherId: string) =>
  ledger.get(ledger.idFromName(dispatcherId));

// A `ctx` whose `waitUntil` reports the promise's wall time to the `Ledger`
// of the dispatcher, once the promise has settled. The report is part of the
// same `waitUntil`, so it is sent before Cloudflare ends the invocation.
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
