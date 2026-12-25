import { registerErrorClass, workflow } from "@notation/durable";
import { courier, warehouse } from "./services.ts";

type Params = { orderId: string; quantity: number };

const DAY = 24 * 60 * 60 * 1000;

export class NoCourierError extends Error {
  name = "NoCourierError";

  constructor(
    message: string,
    public postcode: string
  ) {
    super(message);
  }
}
registerErrorClass("NoCourierError", NoCourierError);

export const placeOrder = workflow<Params, { status: "shipped" | "cancelled" }>(
  async function* (step, event) {
    const { orderId, quantity } = event.params;

    // Returns { holdId: string, expiresAt: Date, shelf?: string }
    const hold = yield* step.run("reserve-stock", () =>
      warehouse.reserve(orderId, quantity)
    );

    yield* step.delay("packing", 2 * DAY);

    try {
      yield* step.run("book-courier", () => courier.book(orderId));
    } catch (err) {
      if (!(err instanceof NoCourierError)) throw err;
      yield* step.run("release-stock", () => warehouse.release(hold.holdId));
      return { status: "cancelled" };
    }

    return { status: "shipped" };
  }
);
