import {
  CasStoreClient,
  InfrastructureError,
  Runtime,
  decodeThrownValue,
  durableValueCodec,
  encodeThrownValue,
  prepareEffectBegin,
  prepareEffectSettle,
  prepareEffectWatch,
  prepareExecutionAdmission,
  prepareExecutionListRequest,
  prepareExecutionStart,
  decodeWorkflowRunOutcome,
  encodeWorkflowRunOutcome,
  ReadOnlyMap,
  isPrunedExecution,
  validateRetentionOptions,
  type EffectClient,
  type ExecutionClient,
  type ExecutionLease,
  type ExecutionListPage,
  type ExecutionRecord,
  type HeapClient,
  type HeapRecord,
  type JoinClient,
  type PrunedExecutionRecord,
  type RetentionOptions,
  type RuntimeOptions,
  type StoreDefinition,
  type StoreDeletion,
  type StoreMutation,
  type StoreMutationCommitResult,
  type StoreSnapshot,
  type StoreStepId,
  type StoreWaiter,
} from "@durable/core";

/** The runtime methods that a delivery may call. */
export const DELIVERY_METHODS = {
  executions: ["start"],
  effects: ["begin", "settle", "watch", "getEffect"],
  heap: ["readStep", "readHistory", "writeStep", "recordCancellation"],
  joins: ["join"],
  // These are the compare-and-swap methods of `CasStoreClient`. The SQLite
  // store client declares them protected, but `protected` exists only in
  // TypeScript, so `serveRuntime` can still call them.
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

/**
 * Every method of the five runtime clients, for a process that uses a remote
 * store as its whole runtime.
 */
export const RUNTIME_METHODS = {
  ...DELIVERY_METHODS,
  executions: [
    "admit",
    "get",
    "list",
    "start",
    "cancel",
    "clearDivergence",
    "requestWake",
    "claimDue",
    "renew",
    "release",
    "acknowledge",
    "prune",
    "listPendingPrunes",
    "finishPrune",
  ],
  effects: [...DELIVERY_METHODS.effects, "deleteWaitersForExecution"],
  heap: [...DELIVERY_METHODS.heap, "deleteSteps"],
  joins: [...DELIVERY_METHODS.joins, "getWaiters", "deleteWaitersForExecution"],
  stores: [...DELIVERY_METHODS.stores, "deleteExecutionData"],
} as const;

/**
 * The methods that a runtime object serves: `RUNTIME_METHODS`, and
 * `heap.readSteps`, which returns the latest record of each step of one
 * execution as `StepRecords`.
 */
export const SERVED_METHODS = {
  ...RUNTIME_METHODS,
  heap: [...RUNTIME_METHODS.heap, "readSteps"],
} as const;

export type ClientName = keyof typeof DELIVERY_METHODS;

export type RuntimeMethods = { readonly [Client in ClientName]: readonly string[] };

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
 * in another isolate sends its calls to this function. `methods` lists the
 * methods that the call may run. For a delivery, `executionId` is the
 * execution of its lease. A call then rejects if it reads or writes the steps
 * of another execution.
 */
export function serveRuntime(
  runtime: Runtime,
  methods: RuntimeMethods = DELIVERY_METHODS,
  executionId?: string
): RuntimeCall {
  return async (client, method, args) => {
    try {
      const name = `${client}.${method}`;
      const allowed: readonly string[] | undefined = Object.hasOwn(methods, client)
        ? methods[client]
        : undefined;
      if (!allowed?.includes(method)) {
        throw new Error(`The runtime does not serve "${name}" to this caller`);
      }
      if (name === "heap.readSteps") {
        const [executionId] = decode(args, `The call to ${name}`) as [string];
        const records = (runtime.heap as unknown as StepReader).readSteps(executionId);
        return { ok: true, value: encode(collectSteps(records), `The result of ${name}`) };
      }
      const target = runtime[client] as unknown as Record<
        string,
        (...args: unknown[]) => unknown
      >;
      const decoded = decode(args, `The call to ${name}`) as unknown[];
      if (executionId !== undefined && client === "heap") {
        assertOwnSteps(name, decoded[0] as HeapRequest, executionId);
      }
      // The `onDeliveryLimit` callback cannot be sent. The caller sends
      // `true` in its place, and the reply carries the events.
      const limited: { executionId: string; deliveries: number }[] = [];
      if (name === "executions.claimDue" && (decoded[0] as ClaimRequest)?.onDeliveryLimit) {
        decoded[0] = {
          ...(decoded[0] as object),
          onDeliveryLimit: (event: (typeof limited)[number]) => limited.push(event),
        };
      }
      let value = await target[method](...decoded);
      if (name === "executions.claimDue") value = { leases: value, limited };
      return { ok: true, value: encode(toWire(name, value), `The result of ${name}`) };
    } catch (err) {
      return { ok: false, ...encodeError(err) };
    }
  };
}

// A read names its execution, and a write names it in its lease. The lease of a
// write is checked too, because it can differ from the lease that the call was
// sent with.
type HeapRequest = { executionId?: string; lease?: { executionId?: string } } | undefined;

function assertOwnSteps(name: string, request: HeapRequest, executionId: string) {
  const named = [request?.executionId, request?.lease?.executionId].filter((id) => id !== undefined);
  if (named.length > 0 && named.every((id) => id === executionId)) return;
  throw new Error(
    `The delivery of execution "${executionId}" cannot call "${name}" for the steps of another execution`
  );
}

type ClaimRequest = { onDeliveryLimit?: unknown } | undefined;

type StepReader = { readSteps(executionId: string): Iterable<[string, HeapRecord]> };

// The maximum total length, in characters, of the step records that
// `collectSteps` returns. Each record beyond this limit is `null`, and the
// reader reads it with a separate call.
const MAX_STEP_RECORD_CHARACTERS = 1_000_000;

export function collectSteps(records: Iterable<[string, HeapRecord]>): StepRecords {
  // A plain object, because Cloudflare's RPC cannot send an object without a
  // prototype. Each key is defined rather than assigned, so a step key
  // `__proto__` stays an own key and does not set the prototype.
  const steps: StepRecords = {};
  let characters = 0;
  for (const [stepKey, record] of records) {
    characters += record.stepResponseJson.length;
    Object.defineProperty(steps, stepKey, {
      value: characters <= MAX_STEP_RECORD_CHARACTERS ? record : null,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return steps;
}

// An execution record holds its context as a `ReadOnlyMap`, which the codec
// does not encode. Only `executions.get` and `executions.list` return
// execution records. The context is sent as a `Map`, and `withContext` wraps
// it again. A tombstone has no context.
function toWire(name: string, value: unknown): unknown {
  if (name === "executions.get") {
    return recordToWire(value as ExecutionRecord | PrunedExecutionRecord | undefined);
  }
  if (name === "executions.list") {
    const page = value as ExecutionListPage;
    return { ...page, executions: page.executions.map(recordToWire) };
  }
  return value;
}

function recordToWire(record: ExecutionRecord | PrunedExecutionRecord | undefined) {
  if (!record || isPrunedExecution(record)) return record;
  return { ...record, context: new Map(record.context.entries()) };
}

function withContext<Record extends ExecutionRecord | PrunedExecutionRecord | undefined>(
  record: Record
): Record {
  return record && !isPrunedExecution(record) && record.context instanceof Map
    ? ({ ...record, context: new ReadOnlyMap(record.context) } as Record)
    : record;
}

export async function invoke(call: RuntimeCall, client: ClientName, method: string, args: unknown[]) {
  const name = `${client}.${method}`;
  const reply = await call(client, method, encode(args, `The call to ${name}`));
  if (reply.ok) return decode(reply.value, `The result of ${name}`);
  throw decodeError(reply);
}

// A method in `allowedMethods` is sent through `call`, or runs from `methods`
// when `methods` defines it. Any other method rejects with an error that
// names it. `then` stays undefined, so `await` does not treat the client as a
// promise, and the members of `Object.prototype` stay as they are. `in` is
// true only for the methods in `allowedMethods`, so code that checks for a
// method with `in` sees the methods that the client can call.
function remoteClient<Client extends object>(
  call: RuntimeCall,
  allowedMethods: RuntimeMethods,
  client: ClientName,
  methods: Partial<Client> = {}
): Client {
  const allowed: readonly string[] = allowedMethods[client];
  const defined: Record<string, unknown> = Object.fromEntries(
    Object.entries(methods).filter(([name]) => allowed.includes(name))
  );
  return new Proxy(defined, {
    get: (target, method, receiver) => {
      if (typeof method !== "string" || method === "then" || method in Object.prototype) {
        return Reflect.get(target, method, receiver);
      }
      if (Object.hasOwn(target, method)) return target[method];
      if (allowed.includes(method)) {
        return (...args: unknown[]) => invoke(call, client, method, args);
      }
      return () => Promise.reject(new Error(`Cannot call "${client}.${method}" on this runtime`));
    },
    has: (target, method) =>
      (typeof method === "string" && allowed.includes(method)) || Reflect.has(target, method),
  }) as Client;
}

/**
 * The latest record of each step of one execution at the start of the
 * delivery, keyed by step key. `null` means that the record was too large to
 * send, and the delivery must read it from the runtime. A missing key means
 * that the step has no record.
 */
export type StepRecords = Record<string, HeapRecord | null>;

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
    lease?: ExecutionLease;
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

  deleteExecutionData(params: { executionId: string; deleteExecutionStore: boolean }) {
    return this.send<void>("deleteExecutionData", params);
  }
}

/**
 * A runtime whose clients send each call through `call`. By default it is
 * the runtime of a delivery that runs in a different isolate from the
 * runtime's database. It then supports only the methods that a delivery
 * calls. The other methods, such as those of a dispatcher or an SDK, reject
 * with an error that names the method. With `methods: RUNTIME_METHODS`, it
 * supports every method.
 */
export class RemoteRuntime extends Runtime {
  readonly clock: () => number;
  readonly requireStepKeys: boolean;
  readonly retain?: RetentionOptions;
  readonly executions: ExecutionClient;
  readonly effects: EffectClient;
  readonly heap: HeapClient;
  readonly joins: JoinClient;
  readonly stores: CasStoreClient;

  constructor(
    call: RuntimeCall,
    options: RuntimeOptions & {
      /**
       * The methods that the runtime sends.
       * @default DELIVERY_METHODS
       */
      methods?: RuntimeMethods;
    } = {}
  ) {
    super();
    this.clock = options.clock ?? (() => Date.now());
    this.requireStepKeys = options.requireStepKeys ?? false;
    this.retain = validateRetentionOptions(options.retain);
    const methods = options.methods ?? DELIVERY_METHODS;
    const send = <Result>(client: ClientName, method: string, request: unknown) =>
      invoke(call, client, method, [request]) as Promise<Result>;
    // Run the runtime's request checks here, before encoding. An invalid
    // request may fail to encode, and would then give a different error
    // from the one that a local runtime gives.
    this.executions = remoteClient<ExecutionClient>(call, methods, "executions", {
      async admit(request) {
        const prepared = prepareExecutionAdmission(request);
        if (!prepared.ok) {
          return { status: "rejected", code: prepared.code, message: prepared.message };
        }
        return send("executions", "admit", request);
      },
      async get(executionId) {
        return withContext(
          (await invoke(call, "executions", "get", [executionId])) as
            | ExecutionRecord
            | PrunedExecutionRecord
            | undefined
        );
      },
      async list(request) {
        prepareExecutionListRequest(request);
        const page = (await invoke(
          call,
          "executions",
          "list",
          request === undefined ? [] : [request]
        )) as ExecutionListPage;
        return { ...page, executions: page.executions.map(withContext) };
      },
      async acknowledge(request) {
        // Encode the outcome as the local runtime does, so that an outcome
        // that cannot be stored fails here with the same error.
        const outcome = decodeWorkflowRunOutcome(encodeWorkflowRunOutcome(request.outcome));
        return send("executions", "acknowledge", { ...request, outcome });
      },
      async claimDue(request) {
        const { onDeliveryLimit, ...rest } = request;
        const reply = await send<{
          leases: ExecutionLease[];
          limited: { executionId: string; deliveries: number }[];
        }>("executions", "claimDue", { ...rest, ...(onDeliveryLimit ? { onDeliveryLimit: true } : {}) });
        for (const event of reply.limited) onDeliveryLimit?.(event);
        return reply.leases;
      },
      async start(request) {
        const prepared = prepareExecutionStart(request);
        return prepared.ok ? send("executions", "start", request) : prepared.result;
      },
    });
    this.effects = remoteClient<EffectClient>(call, methods, "effects", {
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
    this.heap = remoteClient<HeapClient>(call, methods, "heap");
    this.joins = remoteClient<JoinClient>(call, methods, "joins");
    this.stores = new RemoteStoreClient(call);
  }
}
