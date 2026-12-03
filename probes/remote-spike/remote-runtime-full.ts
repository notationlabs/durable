import {
  CasStoreClient,
  InfrastructureError,
  Runtime,
  decodeThrownValue,
  durableValueCodec,
  encodeThrownValue,
  isLeaseLost,
  prepareEffectBegin,
  prepareEffectSettle,
  prepareEffectWatch,
  prepareExecutionStart,
  prepareExecutionAdmission,
  prepareExecutionListRequest,
  encodeWorkflowRunOutcome,
  decodeWorkflowRunOutcome,
  ReadOnlyMap,
  type EffectClient,
  type ExecutionClient,
  type HeapClient,
  type HeapRecord,
  type JoinClient,
  type RuntimeOptions,
  type StoreDefinition,
  type StoreDeletion,
  type StoreMutation,
  type StoreMutationCommitResult,
  type StoreSnapshot,
  type StoreStepId,
  type StoreWaiter,
} from "@durable/core";

// The runtime methods that a delivery may call. The `stores` methods are the
// compare-and-swap methods of `CasStoreClient`. The SQLite store client
// declares them protected, but `protected` exists only in TypeScript, so
// `serveRuntime` can still call them.
const METHODS = {
  executions: ["admit","get","list","start","cancel","requestWake","claimDue","renew","release","acknowledge"],
  effects: ["begin", "settle", "watch", "getEffect"],
  heap: ["readStep", "writeStep", "recordCancellation"],
  joins: ["join"],
  stores: [
    "readStore",
    "insertStore",
    "getAppliedStoreStep",
    "commitStoreMutation",
    "commitStoreDeletion",
    "registerWaiter",
    "listStores",
    "deleteStore",
  ],
} as const;

type ClientName = keyof typeof METHODS;

export type RuntimeReply = { ok: true; value: string } | ({ ok: false } & EncodedError);

/**
 * `error` is an `encodeThrownValue` encoding. The codec would decode an
 * `InfrastructureError` as a plain `Error`. So for an `InfrastructureError`,
 * `error` encodes the cause, and `infrastructure` is true.
 */
export type EncodedError = { error: string; infrastructure: boolean };

export function encodeError(error: unknown): EncodedError {
  return InfrastructureError.is(error)
    ? { error: encodeThrownValue(error.cause), infrastructure: true }
    : { error: encodeThrownValue(error), infrastructure: false };
}

export function decodeError(encoded: EncodedError): Error {
  const error = decodeThrownValue(encoded.error);
  return encoded.infrastructure ? new InfrastructureError(error) : error;
}

/**
 * Calls one method of one runtime client. `args` and the reply's `value` are
 * durable value encodings, and the reply's `error` is an `encodeThrownValue`
 * encoding, so values and errors keep their class across isolates.
 */
export type RuntimeCall = (
  client: ClientName,
  method: string,
  args: string
) => Promise<RuntimeReply>;

function encode(value: unknown, what: string): string {
  const encoding = durableValueCodec.encode(value);
  if (encoding.status === "invalid") {
    throw new Error(`${what} is not a durable value: ${encoding.message}`);
  }
  return encoding.canonical;
}

function decode(canonical: string, what: string): unknown {
  const decoding = durableValueCodec.decode(canonical);
  if (decoding.status === "invalid") {
    throw new Error(`${what} has an invalid encoding: ${decoding.message}`);
  }
  return decoding.value;
}

/**
 * Returns a `RuntimeCall` that runs each call on `runtime`. A `RemoteRuntime`
 * in another isolate sends its calls to this function.
 */
export function serveRuntime(runtime: Runtime): RuntimeCall {
  return async (client, method, args) => {
    try {
      const name = `${client}.${method}`;
      const methods: readonly string[] | undefined = Object.hasOwn(METHODS, client)
        ? METHODS[client]
        : undefined;
      if (!methods?.includes(method)) {
        throw new Error(`A delivery cannot call "${name}" on the runtime`);
      }
      const target = runtime[client] as unknown as Record<
        string,
        (...args: unknown[]) => unknown
      >;
      const decoded = decode(args, `The call to ${name}`) as unknown[];
      const limited: { executionId: string; deliveries: number }[] = [];
      if (name === "executions.claimDue" && (decoded[0] as any)?.onDeliveryLimit === true) {
        decoded[0] = { ...(decoded[0] as object), onDeliveryLimit: (e: any) => limited.push(e) };
      }
      let value = await target[method](...decoded);
      if (name === "executions.claimDue") value = { leases: value, limited };
      return { ok: true, value: encode(toWire(value), `The result of ${name}`) };
    } catch (err) {
      return { ok: false, ...encodeError(err) };
    }
  };
}

// SPIKE: an ExecutionRecord holds its context as a ReadOnlyMap, which the
// codec does not encode. Send it as a Map and wrap it again on arrival.
function toWire(value: any): any {
  if (value instanceof ReadOnlyMap) return new Map(value.entries());
  if (Array.isArray(value)) return value.map(toWire);
  if (value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, toWire(v)]));
  }
  return value;
}
function withContext(record: any) {
  return record && record.context instanceof Map
    ? { ...record, context: new ReadOnlyMap(record.context) }
    : record;
}

async function invoke(call: RuntimeCall, client: ClientName, method: string, args: unknown[]) {
  const name = `${client}.${method}`;
  const reply = await call(client, method, encode(args, `The call to ${name}`));
  if (reply.ok) return decode(reply.value, `The result of ${name}`);
  throw decodeError(reply);
}

// Methods that are not in `METHODS` reject with a clear error. So if code
// starts to call such a method in a delivery, the error shows the place of
// the call.
function remoteClient<Client extends object>(
  call: RuntimeCall,
  client: ClientName,
  methods: Partial<Client> = {}
): Client {
  const allowed: readonly string[] = METHODS[client];
  return new Proxy(methods, {
    get: (target, method, receiver) => {
      if (typeof method !== "string" || Reflect.has(target, method)) {
        return Reflect.get(target, method, receiver);
      }
      // Without this, `await` and `Promise.resolve` would treat the client
      // as a promise and call `then`.
      if (method === "then") return undefined;
      if (allowed.includes(method)) {
        return (...args: unknown[]) => invoke(call, client, method, args);
      }
      return async () => {
        throw new Error(`A delivery cannot call "${client}.${method}" on the runtime`);
      };
    },
  }) as Client;
}

/**
 * The latest record of each step of one execution at the start of the
 * delivery, keyed by step key. `null` means that the record was too large to
 * send, and the delivery must read it from the runtime. A missing key means
 * that the step has no record.
 */
export type StepRecords = Record<string, HeapRecord | null>;

/**
 * Returns a heap client that reads the steps of one execution from `records`
 * and from the delivery's own writes, without a call to the runtime. This
 * cache is correct only for the delivery that holds the execution's lease.
 * Every write to the execution's records must carry that lease, so no other
 * writer can change the records during the delivery.
 */
function cachedHeap(remote: HeapClient, executionId: string, records: StepRecords): HeapClient {
  const known = new Map<string, HeapRecord | null>(Object.entries(records));
  return {
    async readStep(params) {
      if (params.executionId !== executionId) return remote.readStep(params);
      const record = known.get(params.stepKey);
      if (record === undefined) return null;
      if (record !== null) return record;
      const read = await remote.readStep(params);
      if (read) known.set(params.stepKey, read);
      else known.delete(params.stepKey);
      return read;
    },
    async writeStep(params) {
      const written = await remote.writeStep(params);
      if (params.lease.executionId === executionId && !isLeaseLost(written)) {
        const latest = known.get(params.stepKey);
        // `readStep` must return the latest attempt. If the cached record is
        // `null` because it was too large to send, the latest attempt is not
        // known here, so the entry stays `null`.
        if (latest === undefined || (latest && latest.meta.attempt <= written.meta.attempt)) {
          known.set(params.stepKey, written);
        }
      }
      return written;
    },
    async recordCancellation(params) {
      const result = await remote.recordCancellation(params);
      // The call either wrote the records or found conflicting records. In
      // both cases, the next read of these steps must go to the runtime.
      if (params.lease.executionId === executionId) {
        for (const { stepKey } of params.steps) known.set(stepKey, null);
      }
      return result;
    },
  } as HeapClient;
}

// Send only the name of a store definition. The definition also holds a
// schema and an `initial` function, which cannot be sent. The runtime's
// store client reads only the name.
const named = (definition: StoreDefinition) => ({ name: definition.name });

/**
 * Runs updaters, selectors, claims and `initial` in this isolate. Sends each
 * read and each compare-and-swap to the runtime through `call`.
 */
class RemoteStoreClient extends CasStoreClient {
  constructor(private call: RuntimeCall) {
    super();
  }

  private send<Result>(method: string, ...args: unknown[]) {
    return invoke(this.call, "stores", method, args) as Promise<Result>;
  }

  protected readStore(params: { definition: StoreDefinition; id: string }) {
    return this.send<StoreSnapshot<unknown> | undefined>("readStore", {
      ...params,
      definition: named(params.definition),
    });
  }

  protected insertStore(params: {
    definition: StoreDefinition;
    id: string;
    snapshot: StoreSnapshot<unknown>;
  }) {
    return this.send<StoreSnapshot<unknown>>("insertStore", {
      ...params,
      definition: named(params.definition),
    });
  }

  protected getAppliedStoreStep(params: {
    definition: StoreDefinition;
    id: string;
    stepId: StoreStepId;
  }) {
    return this.send<{ result: unknown } | undefined>("getAppliedStoreStep", {
      ...params,
      definition: named(params.definition),
    });
  }

  protected commitStoreMutation(mutation: StoreMutation) {
    return this.send<StoreMutationCommitResult>("commitStoreMutation", {
      ...mutation,
      definition: named(mutation.definition),
    });
  }

  protected commitStoreDeletion(deletion: StoreDeletion) {
    return this.send<StoreMutationCommitResult>("commitStoreDeletion", {
      ...deletion,
      definition: named(deletion.definition),
    });
  }

  registerWaiter(waiter: StoreWaiter) {
    return this.send<void>("registerWaiter", waiter);
  }

  listStores(definition: StoreDefinition) {
    return this.send<string[]>("listStores", named(definition));
  }

  deleteStore(params: { definition: StoreDefinition; id: string }) {
    return this.send<void>("deleteStore", {
      ...params,
      definition: named(params.definition),
    });
  }
}

/**
 * A runtime for a delivery that runs in a different isolate from the
 * runtime's database. Its clients send each call through `call`. It supports
 * only the methods that a delivery calls. Claiming, acknowledging and the
 * other methods of a dispatcher or an SDK reject.
 */
export class RemoteRuntime extends Runtime {
  readonly clock: () => number;
  readonly executions: ExecutionClient;
  readonly effects: EffectClient;
  readonly heap: HeapClient;
  readonly joins: JoinClient;
  readonly stores: CasStoreClient;

  constructor(
    call: RuntimeCall,
    options: RuntimeOptions & {
      /**
       * The step records of the delivery's execution. When set, the heap
       * client reads these steps without a call to the runtime.
       */
      steps?: { executionId: string; records: StepRecords };
    } = {}
  ) {
    super();
    this.clock = options.clock ?? (() => Date.now());
    const send = <Result>(client: ClientName, method: string, request: unknown) =>
      invoke(call, client, method, [request]) as Promise<Result>;
    // Run the runtime's request checks here, before encoding. An invalid
    // request may fail to encode, and would then give a different error
    // from the one that a local runtime gives.
    this.executions = remoteClient<ExecutionClient>(call, "executions", {
      async admit(request) {
        const prepared = prepareExecutionAdmission(request);
        if (!prepared.ok) {
          return { status: "rejected", code: prepared.code, message: prepared.message } as any;
        }
        return send("executions", "admit", request);
      },
      async get(executionId) {
        return withContext(await invoke(call, "executions", "get", [executionId]));
      },
      async list(request) {
        prepareExecutionListRequest(request);
        const page: any = await invoke(call, "executions", "list", request === undefined ? [] : [request]);
        return { ...page, executions: page.executions.map(withContext) };
      },
      async acknowledge(request) {
        const outcome = decodeWorkflowRunOutcome(encodeWorkflowRunOutcome(request.outcome));
        return send("executions", "acknowledge", { ...request, outcome });
      },
      async claimDue(request) {
        const { onDeliveryLimit, ...rest } = request;
        const reply: any = await send("executions", "claimDue", {
          ...rest,
          ...(onDeliveryLimit ? { onDeliveryLimit: true } : {}),
        });
        for (const event of reply.limited) onDeliveryLimit?.(event);
        return reply.leases;
      },
      async start(request) {
        const prepared = prepareExecutionStart(request);
        return prepared.ok ? send("executions", "start", request) : prepared.result;
      },
    });
    this.effects = remoteClient<EffectClient>(call, "effects", {
      async begin(request) {
        prepareEffectBegin(request);
        return send("effects", "begin", request);
      },
      async settle(request) {
        prepareEffectSettle(request);
        return send("effects", "settle", request);
      },
      async watch(request) {
        prepareEffectWatch(request);
        return send("effects", "watch", request);
      },
    });
    const heap = remoteClient<HeapClient>(call, "heap");
    const { steps } = options;
    this.heap = steps ? cachedHeap(heap, steps.executionId, steps.records) : heap;
    this.joins = remoteClient<JoinClient>(call, "joins");
    this.stores = new RemoteStoreClient(call);
  }
}
