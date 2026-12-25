import { NoCourierError } from "./place-order.ts";

export const warehouse = {
  async reserve(orderId: string, _quantity: number): Promise<{ holdId: string; expiresAt: Date; shelf?: string }> {
    console.error(`reserve ${orderId}`);
    return { holdId: `hold-${orderId}`, expiresAt: new Date(1_800_000_000_000) };
  },
  async release(holdId: string) {
    console.error(`release ${holdId}`);
  },
};

export const courier = {
  async book(orderId: string) {
    console.error(`book ${orderId}`);
    if (orderId.startsWith("remote")) throw new NoCourierError("No courier goes there", "IM1");
  },
};
