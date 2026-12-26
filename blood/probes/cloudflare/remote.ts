// The Worker that ../remote connects to.
import { RuntimeObject, runtimeFetch } from "@notation/durable/cloudflare";

export class State extends RuntimeObject() {
  #dropped?: string;

  override async webSocketMessage(socket: WebSocket, message: string | ArrayBuffer) {
    const call = typeof message === "string" && JSON.parse(message);
    if (call.method === "admit" && call.args.includes('"order"') && !this.#dropped) {
      // Close after the object commits the first admission, before its reply
      // reaches the program. A new call ID would return "existing".
      this.#dropped = call.id;
      await super.webSocketMessage({ send: () => socket.close(4000, "lost reply") }, message);
      return;
    }
    await super.webSocketMessage(socket, message);
  }
}

export default {
  fetch: runtimeFetch({ namespace: (env: any) => env.STATE, token: (env: any) => env.TOKEN }),
};
