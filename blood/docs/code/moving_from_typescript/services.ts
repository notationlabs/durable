import { NoCourierError } from "./place-order.ts";

export const calls: string[] = [];

function record(call: string) {
  calls.push(call);
  console.error(call);
}

export const warehouse = {
  async reserve(orderId: string, _quantity: number): Promise<{ holdId: string; expiresAt: Date; shelf?: string }> {
    record(`reserve ${orderId}`);
    return { holdId: `hold-${orderId}`, expiresAt: new Date(1_800_000_000_000) };
  },
  async release(holdId: string) {
    record(`release ${holdId}`);
  },
};

export const courier = {
  async book(orderId: string) {
    record(`book ${orderId}`);
    if (orderId.startsWith("remote")) throw new NoCourierError("No courier goes there", "IM1");
  },
};
