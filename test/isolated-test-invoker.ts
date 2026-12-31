import { EventEmitter } from "node:events";
import type { Logger } from "pino";
import {
  InfrastructureError,
  LeaseLostError,
  decodeWorkflowRunOutcome,
  encodeExecutionEvent,
  type HeapRecord,
  type Runtime,
  type WorkflowInvoker,
  type WorkflowRouter,
  type WorkflowRunner,
} from "@durable/core";
import {
  DELIVERY_PROTOCOL,
  runRemoteDelivery,
  type DeliveryReply,
  type DispatcherDeliveryMethods,
} from "../packages/cloudflare/src/remote-delivery";
import {
  DELIVERY_METHODS,
  collectSteps,
  decodeError,
  encodeError,
  serveRuntime,
} from "../packages/cloudflare/src/remote-runtime";

type MemoryHeap = {
  cache: Record<string, HeapRecord[]>;
  getKey(params: { executionId: string; stepKey: string }): string;
};
type SqliteHeap = { readSteps(executionId: string): Iterable<[string, HeapRecord]> };

function* memorySteps(heap: MemoryHeap, executionId: string): Iterable<[string, HeapRecord]> {
  const prefix = heap.getKey({ executionId, stepKey: "" });
  for (const [key, attempts] of Object.entries(heap.cache)) {
    if (key.startsWith(prefix)) yield [key.slice(prefix.length), structuredClone(attempts[0])];
  }
}

/**
 * Replaces `@durable/test-invoker` when `DURABLE_TEST_DELIVERIES` is
 * `isolated` (see vitest.config.ts). In this mode, each delivery runs the
 * way the Cloudflare dispatcher runs a delivery outside its isolate. The
 * request, each call and the report are encoded and cloned. The workflow
 * reaches the runner's runtime through the remote runtime. So every suite
 * that uses the test invoker also tests this path.
 *
 * A delivery outside the dispatcher behaves differently from a delivery in
 * the same process. The tests that depend on these differences are skipped
 * in this mode:
 *
 * - The delivery's signal aborts only at its next call to the dispatcher
 *   after the lease is lost. `deliver` rejects at once.
 * - The delivery checks a start or effect request before it sends the
 *   request. So an invalid request does not reach the runtime's client.
 * - The delivery calls the store client's compare-and-swap methods, not
 *   `updateStore`.
 */
export const ISOLATED_DELIVERIES = process.env.DURABLE_TEST_DELIVERIES === "isolated";

/** See the differences listed above `ISOLATED_DELIVERIES`. */
export function createWorkflowInvoker(params: {
  logger: Logger;
  runner: WorkflowRunner<any>;
}): WorkflowInvoker {
  const { logger, runner } = params;
  const { runtime, router } = runner as unknown as {
    runtime?: Runtime;
    router: WorkflowRouter;
  };
  // Some suites pass their own object instead of a runner. Those suites test
  // the dispatcher, not a delivery, so the delivery runs directly.
  if (!runtime) {
    return {
      workflowEndEmitter: new EventEmitter(),
      deliver: (event, options) => runner.run(event, { ...options, logger }),
    };
  }
  const heap = runtime.heap as unknown as Partial<MemoryHeap & SqliteHeap>;
  // `in`, because a remote runtime's heap returns a function for every name.
  const readSteps = "readSteps" in heap
    ? (executionId: string) => heap.readSteps!(executionId)
    : "cache" in heap
      ? (executionId: string) => memorySteps(heap as MemoryHeap, executionId)
      : undefined;
  return {
    workflowEndEmitter: new EventEmitter(),
    deliver: (event, { lease, signal, cancellation }) =>
      new Promise((resolve, reject) => {
        if (signal.aborted) return reject(new InfrastructureError(signal.reason));
        const onAbort = () => reject(new InfrastructureError(signal.reason));
        signal.addEventListener("abort", onAbort, { once: true });
        const lost = () => ({
          ok: false as const,
          ...encodeError(new InfrastructureError(new LeaseLostError(lease.executionId))),
          lease: "lost" as const,
        });
        const dispatcher: DispatcherDeliveryMethods = {
          async durableBeginDelivery() {
            return null;
          },
          async durableDeliveryCall(_, client, method, args) {
            if (signal.aborted) return lost();
            const call = serveRuntime(runtime, DELIVERY_METHODS, lease.executionId);
            const reply = await call(client, method, structuredClone(args));
            return structuredClone({ ...reply, lease: "current" as const });
          },
          async durableRenewDelivery() {
            return signal.aborted ? "lost" : "current";
          },
          async durableReportDelivery(_, reply: DeliveryReply) {
            signal.removeEventListener("abort", onAbort);
            reply = structuredClone(reply);
            if (reply.status === "error") return reject(decodeError(reply));
            try {
              resolve(decodeWorkflowRunOutcome(reply.outcome));
            } catch (error) {
              reject(error);
            }
          },
        };
        const request = structuredClone({
          protocol: DELIVERY_PROTOCOL,
          dispatcherId: "dispatcher",
          event: { ...event, ...encodeExecutionEvent(event) },
          lease,
          ...(cancellation ? { cancellation } : {}),
          ...(readSteps ? { steps: collectSteps(readSteps(event.executionId)) } : {}),
        });
        void runRemoteDelivery(request, {
          router,
          logger,
          clock: runtime.clock,
          namespace: { idFromString: (id) => id, idFromName: (name) => name, get: () => dispatcher },
        });
      }),
  };
}
