import {
  InfrastructureError,
  WORKFLOW_RESULT_STEP_KEY,
  decodeThrownValue,
  diffStorePaths,
  durableValueCodec,
  encodeExecutionEvent,
  encodeThrownValue,
  isLeaseLost,
  type EffectOutcome,
  type ExecutionLease,
  type HeapRecord,
  type StoreClient,
  type StoreDeletion,
  type StoreMutation,
  type StoreMutationCommitResult,
  type StoreSnapshot,
  type StoreStepId,
  type WorkflowGeneratorParams,
} from "@notation/durable/runtime";
import type { HostFunction } from "./index";
import { Instance, LEASE_LOST, broken, ok, threw, type TaskHost } from "./instance";

// The JavaScript half of `runtime.blood`. The types here are the structs there.

type StepRecord = {
  key: string;
  kind: string | null;
  attempt: number;
  done: boolean;
  response: string;
};
type StoreKey = { name: string; id: string };
type StoredState = { state: string; instance: string; version: number; is_missing: boolean };
type StoredRequest = { effect_id: string; operation: string; input: string };
type Outcome = { status: string; result?: string; error?: string };
type Errand = { number: number };

/** The operations that `CasStoreClient` has for its subclasses. */
type StoreOperations = {
  createInstanceId(): string;
  readStore(params: { definition: { name: string }; id: string }): Promise<StoreSnapshot<unknown> | undefined>;
  insertStore(params: {
    definition: { name: string };
    id: string;
    snapshot: StoreSnapshot<unknown>;
    lease: ExecutionLease;
  }): Promise<StoreSnapshot<unknown>>;
  getAppliedStoreStep(params: {
    definition: { name: string };
    id: string;
    stepId: StoreStepId;
  }): Promise<{ result: unknown } | undefined>;
  commitStoreMutation(
    mutation: Omit<StoreMutation, "definition"> & { definition: { name: string } }
  ): Promise<StoreMutationCommitResult>;
  commitStoreDeletion(
    deletion: Omit<StoreDeletion, "definition"> & { definition: { name: string } }
  ): Promise<StoreMutationCommitResult>;
} & Pick<StoreClient, "registerWaiter">;

const LOST = Symbol("the lease is lost");

export function encode(value: unknown): string {
  const encoding = durableValueCodec.encode(value);
  if (encoding.status === "invalid") throw new Error(encoding.message);
  return encoding.canonical;
}

export function decode(text: string): any {
  const decoding = durableValueCodec.decode(text);
  if (decoding.status === "invalid") throw new Error(decoding.message);
  return decoding.value;
}

export const encodeEvent = (event: WorkflowGeneratorParams<any, any>["event"]) =>
  encodeExecutionEvent({ params: event.params, context: event.context });

/** Makes one delivery, and does what the module asks for in the meantime. */
export class Runtime {
  /** Why the runtime failed, if it did. */
  failure: Error | undefined;

  #module: WebAssembly.Module;
  #task: string;
  #params: WorkflowGeneratorParams<any, any>;
  #functions: Record<string, HostFunction>;
  #branchConcurrency: number;
  #stores: StoreOperations;
  #records = new Map<string, StepRecord>();
  #version: number | undefined;
  /** Instances that have made a call and can make another one. */
  #idle: Instance[] = [];
  #landings: string[] = [];
  #wakeLanding: (() => void) | undefined;
  #hasCrashed = false;

  constructor(
    module: WebAssembly.Module,
    task: string,
    params: WorkflowGeneratorParams<any, any>,
    options: { functions: Record<string, HostFunction>; branchConcurrency: number }
  ) {
    this.#module = module;
    this.#task = task;
    this.#params = params;
    this.#functions = options.functions;
    this.#branchConcurrency = options.branchConcurrency;
    this.#stores = params.storeClient as unknown as StoreOperations;
  }

  async run(): Promise<string> {
    try {
      return await new Instance(this.#module).run(this.#task, this.#host({
        errand: () => null,
        "read-steps": () => this.#readSteps(),
      }));
    } catch (err) {
      throw this.failure ?? this.#crashed(err);
    }
  }

  // A trap ends a native program, and the execution is delivered again later. So is this
  // one, because a deploy or more memory can help.
  #crashed(err: unknown): Error {
    this.#hasCrashed = true;
    this.failure = InfrastructureError.is(err) ? err : new InfrastructureError(err);
    this.#params.logger.error(
      { executionId: this.#params.lease.executionId, err },
      "The WebAssembly module of the workflow crashed"
    );
    return this.failure;
  }

  #host(own: Record<string, (input: any) => unknown>): TaskHost {
    const { signal, deadline, clock, logger, lease } = this.#params;
    const operations: Record<string, (input: any) => unknown> = { ...this.#operations, ...own };
    return {
      ask: async (what, text) => {
        if (what === "call-function") return this.#callFunction(JSON.parse(text));
        try {
          const operation = operations[what];
          if (!operation) throw new Error(`The module asked for "${what}", which this version of the Worker doesn't have`);
          return ok(JSON.stringify((await operation(JSON.parse(text))) ?? null));
        } catch (err) {
          if (err === LOST || (err instanceof Error && err.name === "LeaseLostError")) {
            return LEASE_LOST;
          }
          this.failure ??= InfrastructureError.is(err) ? err : new InfrastructureError(err);
          return broken(this.failure.message);
        }
      },
      isStopped: () => signal.aborted || this.#hasCrashed,
      isHandingOver: () => deadline !== undefined && clock() >= deadline,
      now: clock,
      log: (level, message, fields) => {
        const write = [logger.debug, logger.info, logger.warn, logger.error][level]!;
        write.call(logger, { ...fields, executionId: lease.executionId }, message);
      },
    };
  }

  async #callFunction({ name, input }: { name: string; input: string }): Promise<string> {
    const { event, signal } = this.#params;
    try {
      const fn = Object.hasOwn(this.#functions, name)
        ? this.#functions[name]!
        : name === "fetch" ? fetchText : undefined;
      if (!fn) throw new TypeError(`bloodWorkflows has no function "${name}"`);
      const output = await fn(JSON.parse(input), {
        workflowId: event.workflowId,
        executionId: event.executionId,
        signal,
      });
      return ok(JSON.stringify(output) ?? "null");
    } catch (err) {
      return threw(encodeThrownValue(err));
    }
  }

  // Steps

  async #readSteps() {
    const { heapClient, lease: { executionId } } = this.#params;
    const history = await heapClient.readHistory({ executionId, lease: this.#params.lease });
    this.#version = history.workflowVersion;
    const records = await Promise.all(
      history.stepKeys.map((stepKey) => heapClient.readStep({ executionId, stepKey }))
    );
    history.stepKeys.forEach((key, i) => {
      const record = records[i];
      if (!record) throw new Error(`Recorded step "${key}" disappeared during replay`);
      this.#records.set(key, fromHeap(key, record));
    });
    return this.#steps();
  }

  #steps() {
    return { steps: [...this.#records.values()], workflow_version: this.#version ?? null };
  }

  #assertRunning() {
    if (this.#params.signal.aborted || this.#hasCrashed) throw LOST;
  }

  #wrote(record: StepRecord, version: number): StepRecord {
    this.#version ??= version;
    this.#records.set(record.key, record);
    return record;
  }

  async #writeStep(record: StepRecord, version: number, held: string[] = []) {
    this.#assertRunning();
    // As in TypeScript, the outcome is the only copy of the result if the runtime allows it
    // and an earlier record has stored the workflow version.
    if (
      record.key === WORKFLOW_RESULT_STEP_KEY &&
      this.#params.storesResultWithOutcome &&
      this.#version !== undefined
    ) {
      return this.#wrote(record, version);
    }
    const written = await this.#params.heapClient.writeStep({
      lease: this.#params.lease,
      stepKey: record.key,
      stepAttempt: record.attempt,
      done: record.done,
      stepResponseJson: record.response,
      ...(record.kind === null ? {} : { stepKind: record.kind }),
      workflowVersion: version,
      ...(held.length > 0 ? { deleteWaitersOf: held } : {}),
    });
    if (isLeaseLost(written)) throw LOST;
    return this.#wrote(fromHeap(record.key, written), version);
  }

  async #writeCancellation(records: StepRecord[], version: number) {
    this.#assertRunning();
    const written = await this.#params.heapClient.recordCancellation({
      lease: this.#params.lease,
      steps: records.map((record) => ({
        stepKey: record.key,
        stepAttempt: record.attempt,
        stepResponseJson: record.response,
        ...(record.kind === null ? {} : { stepKind: record.kind }),
      })),
      workflowVersion: version,
    });
    if (isLeaseLost(written)) throw LOST;
    // A record is `null` if another one of them conflicts, and Blood finds that one.
    return records.map((record, i) =>
      written[i] ? this.#wrote(fromHeap(record.key, written[i]), version) : record
    );
  }

  // Stores

  async #writeStore(write: {
    record: StepRecord;
    workflow_version: number;
    workflow_id: string;
    key: StoreKey;
    seen: StoredState;
    change: "keep" | "replace" | "delete" | "watch";
    state: string | null;
    receipt: string | null;
  }): Promise<boolean> {
    const { key, seen, record } = write;
    const { executionId } = this.#params.lease;
    const target = {
      definition: { name: key.name },
      id: key.id,
      stepId: { executionId, stepKey: record.key },
      lease: this.#params.lease,
    };
    const previous = decode(seen.state);
    this.#assertRunning();
    if (write.change === "replace") {
      const nextState = decode(write.state!);
      const { status } = await this.#stores.commitStoreMutation({
        ...target,
        expected: { ...toSnapshot(seen), created: seen.is_missing },
        nextState,
        changedPaths: diffStorePaths(previous, nextState),
        result: decode(write.receipt!),
      });
      // Blood tries again after `false`, and finds the receipt if the change was made before.
      if (status !== "committed") return false;
    } else if (seen.is_missing) {
      const stored = await this.#stores.insertStore({ ...target, snapshot: toSnapshot(seen) });
      if (stored.instanceId !== seen.instance) return false;
    }
    if (write.change === "delete") {
      const { status } = await this.#stores.commitStoreDeletion({
        ...target,
        expected: toSnapshot(seen),
        result: decode(write.receipt!),
      });
      if (status !== "committed") return false;
    }
    await this.#writeStep(record, write.workflow_version);
    if (write.change === "watch") {
      // As in TypeScript, the record comes first, so that a deadline is stored before the
      // store can wake the execution. A change since `seen` wakes it at once.
      await this.#stores.registerWaiter({
        workflowId: write.workflow_id,
        lease: this.#params.lease,
        executionId,
        stepKey: record.key,
        storeName: key.name,
        storeId: key.id,
        instanceId: seen.instance,
        sinceVersion: seen.version,
        readPaths: [[]],
      });
    }
    return true;
  }

  // Branches

  #send(errand: Errand) {
    // The call starts with the records of this moment. `progress` in the errand fits them.
    const steps = this.#steps();
    let instance: Instance;
    try {
      instance = this.#idle.pop() ?? new Instance(this.#module);
    } catch (err) {
      // There may be no memory for it. Without this, the main run would wait for its landing.
      this.#crashed(err);
      return false;
    }
    let landing: string | undefined;
    const host = this.#host({
      errand: () => errand,
      "read-steps": () => steps,
      land: (done) => {
        landing = JSON.stringify(done);
        return true;
      },
    });
    void instance.run(this.#task, host).then(
      () => {
        this.#idle.push(instance);
        if (landing === undefined) this.#crashed(new Error("A step in a branch ended without a landing"));
        else this.#landings.push(landing);
        this.#wakeLanding?.();
      },
      (err) => {
        this.#crashed(err);
        this.#wakeLanding?.();
      }
    );
    return true;
  }

  async #nextLanding() {
    while (this.#landings.length === 0) {
      if (this.#hasCrashed) throw this.failure;
      await new Promise<void>((resolve) => (this.#wakeLanding = resolve));
    }
    return JSON.parse(this.#landings.shift()!);
  }

  #operations: Record<string, (input: any) => unknown> = {
    "write-step": ({ record, workflow_version, held }) =>
      this.#writeStep(record, workflow_version, held),
    "write-cancellation": ({ records, workflow_version }) =>
      this.#writeCancellation(records, workflow_version),

    "new-instance": () => this.#stores.createInstanceId(),
    "read-store": async (key: StoreKey) => {
      const found = await this.#stores.readStore({ definition: { name: key.name }, id: key.id });
      return found && fromSnapshot(found);
    },
    "create-store": async ({ key, first }: { key: StoreKey; first: StoredState }) =>
      fromSnapshot(
        await this.#stores.insertStore({
          definition: { name: key.name },
          id: key.id,
          snapshot: toSnapshot(first),
          lease: this.#params.lease,
        })
      ),
    "read-receipt": async ({ key, step_key }: { key: StoreKey; step_key: string }) => {
      const applied = await this.#stores.getAppliedStoreStep({
        definition: { name: key.name },
        id: key.id,
        stepId: { executionId: this.#params.lease.executionId, stepKey: step_key },
      });
      return applied && encode(applied.result);
    },
    "write-store": (write) => this.#writeStore(write),

    "begin-effect": async ({ request, step_key }: { request: StoredRequest; step_key: string }) => {
      const begun = await this.#params.effectClient.begin({
        effectId: request.effect_id,
        operation: request.operation,
        input: decode(request.input),
        executionId: this.#params.lease.executionId,
        stepKey: step_key,
      });
      return begun.status === "settled" || begun.status === "failed"
        ? fromOutcome(begun)
        : { status: begun.status };
    },
    "settle-effect": async ({ request, outcome }: { request: StoredRequest; outcome: Outcome }) => {
      const settled = await this.#params.effectClient.settle({
        effectId: request.effect_id,
        operation: request.operation,
        ...(outcome.status === "failed"
          ? { status: "failed", error: decodeThrownValue(outcome.error!) }
          : { status: "settled", result: decode(outcome.result!) }),
      });
      if (settled.status !== "conflict") return fromOutcome(settled);
      this.#params.logger.warn(
        { effectId: request.effect_id, outcome: settled.outcome, conflictingOutcome: settled.conflictingOutcome },
        `Effect "${request.effect_id}" settled with a different outcome; the first outcome stands`
      );
      return fromOutcome(settled.outcome);
    },
    "watch-effect": async ({ effect_id, step_key }: { effect_id: string; step_key: string }) => {
      await this.#params.effectClient.watch({
        effectId: effect_id,
        executionId: this.#params.lease.executionId,
        stepKey: step_key,
      });
      return true;
    },

    "start-child": async (child: { step_key: string; workflow_id: string; params: string; is_detached: boolean }) => {
      this.#assertRunning();
      const params = decode(child.params);
      const started = await this.#params.executionClient.start({
        lease: this.#params.lease,
        requestId: { executionId: this.#params.lease.executionId, stepKey: child.step_key },
        workflowId: child.workflow_id,
        ...(params === undefined ? {} : { params }),
        ...(child.is_detached ? { detached: true } : {}),
      });
      if (started.status === "accepted") return { execution_id: started.executionId };
      // The message is the only place that names the other workflow.
      const earlier = started.code === "START_REQUEST_MISMATCH"
        ? /already started workflow "(.*)" with different/.exec(started.message)?.[1]
        : undefined;
      return { earlier_workflow_id: earlier, message: started.message };
    },
    join: async ({ target, step_key }: { target: string; step_key: string }) => {
      const joined = await this.#params.joinClient.join({
        targetExecutionId: target,
        executionId: this.#params.lease.executionId,
        stepKey: step_key,
      });
      if (joined.status !== "terminal") return { status: joined.status };
      const { outcome } = joined;
      switch (outcome.status) {
        case "completed":
          return { status: "completed", result: encode(outcome.result) };
        case "failed":
          return { status: "failed", error: encodeThrownValue(outcome.error) };
        case "cancelled":
          return { status: "cancelled", reason: outcome.reason, source: outcome.source };
      }
    },

    "branch-limit": () => this.#branchConcurrency,
    "send-errand": (errand: Errand) => this.#send(errand),
    "next-landing": () => this.#nextLanding(),
  };
}

const fromHeap = (key: string, { stepResponseJson, meta }: HeapRecord): StepRecord => ({
  key,
  kind: meta.kind ?? null,
  attempt: meta.attempt,
  done: meta.done,
  response: stepResponseJson,
});

const fromSnapshot = (snapshot: StoreSnapshot<unknown>): StoredState => ({
  state: encode(snapshot.state),
  instance: snapshot.instanceId,
  version: snapshot.version,
  is_missing: false,
});

const toSnapshot = (stored: StoredState): StoreSnapshot<unknown> => ({
  state: decode(stored.state),
  instanceId: stored.instance,
  version: stored.version,
});

const fromOutcome = (outcome: EffectOutcome): Outcome =>
  outcome.status === "failed"
    ? { status: "failed", error: encodeThrownValue(outcome.error) }
    : { status: "settled", result: encode(outcome.result) };

/** Serves `durable_cloudflare.fetch`. */
const fetchText: HostFunction = async (
  request: {
    url: string;
    method: string;
    headers: { name: string; value: string }[];
    body: string | null;
  },
  { signal }
) => {
  const response = await fetch(request.url, {
    method: request.method,
    headers: request.headers.map(({ name, value }) => [name, value] as [string, string]),
    body: request.body,
    signal,
  });
  return {
    status: response.status,
    headers: [...response.headers].map(([name, value]) => ({ name, value })),
    body: await response.text(),
  };
};
