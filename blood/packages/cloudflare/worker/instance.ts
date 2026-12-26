// The JavaScript half of `host.blood`.

type Exports = {
  memory: WebAssembly.Memory;
  blood_alloc(size: number, align: number): number;
  blood_free(pointer: number, size: number): void;
  __wasm_call_ctors?(): void;
  durable_deliver(): void;
};

/** What one task of an instance needs from outside. */
export interface TaskHost {
  /** Resolves with a reply, see `ok`. It never rejects. */
  ask(what: string, input: string): Promise<string>;
  isStopped(): boolean;
  isHandingOver(): boolean;
  now(): number;
  log(level: number, message: string, fields: Record<string, unknown>): void;
}

// The parts of JavaScript Promise Integration that TypeScript has no types for.
const jspi = WebAssembly as unknown as {
  Suspending?: new (fn: (...args: number[]) => Promise<number>) => WebAssembly.ImportValue;
  promising(fn: () => void): () => Promise<void>;
};

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** A reply that has the value that Blood asked for, as JSON. */
export const ok = (json: string) => `o${json}`;
/** The delivery has lost its lease. */
export const LEASE_LOST = "l";
/** The runtime failed. */
export const broken = (message: string) => `e${message}`;
/** A function of the author threw this error, which is encoded like a recorded one. */
export const threw = (error: string) => `t${error}`;

/**
 * An instance of the module. It has one stack in its memory, so it does one
 * task at a time, also while that task waits for JavaScript.
 */
export class Instance {
  #exports: Exports;
  #host: TaskHost | undefined;
  #task = "";
  #answer: string | undefined;
  #reply: Uint8Array = new Uint8Array();

  constructor(module: WebAssembly.Module) {
    const reply = (text: string) => {
      this.#reply = encoder.encode(text);
      return this.#reply.length;
    };
    const ask = async (what: number, whatSize: number, input: number, inputSize: number) =>
      reply(await this.#host!.ask(this.#text(what, whatSize), this.#text(input, inputSize)));
    const { exports } = new WebAssembly.Instance(module, {
      env: {
        durable_task: () => reply(this.#task),
        durable_ask: jspi.Suspending ? new jspi.Suspending(ask) : ask,
        durable_take: (pointer: number, size: number) => {
          new Uint8Array(this.#exports.memory.buffer, pointer >>> 0, size >>> 0).set(this.#reply);
        },
        durable_answer: (pointer: number, size: number) => {
          this.#answer = this.#text(pointer, size);
        },
        durable_is_stopped: () => Number(this.#host!.isStopped()),
        durable_is_handing_over: () => Number(this.#host!.isHandingOver()),
        durable_now: () => BigInt(Math.floor(this.#host!.now())),
        durable_log: (level: number, pointer: number, size: number, fields: number, length: number) => {
          this.#host!.log(level, this.#text(pointer, size), JSON.parse(this.#text(fields, length)));
        },
      } as WebAssembly.ModuleImports,
    });
    this.#exports = exports as unknown as Exports;
    this.#exports.__wasm_call_ctors?.();
  }

  /** Returns the IDs of the workflows in the module, as a JSON array. */
  static list(module: WebAssembly.Module): string {
    const instance = new Instance(module);
    instance.#task = JSON.stringify({ delivery: null });
    instance.#exports.durable_deliver();
    return instance.#answer!;
  }

  /** Runs a task and resolves with its answer. Don't use an instance again after it rejects. */
  async run(task: string, host: TaskHost): Promise<string> {
    if (!jspi.Suspending) {
      throw new TypeError(
        "This runtime has no JavaScript Promise Integration, which workflows in WebAssembly need"
      );
    }
    this.#task = task;
    this.#host = host;
    this.#answer = undefined;
    await jspi.promising(this.#exports.durable_deliver)();
    if (this.#answer === undefined) throw new Error("The module ended without an answer");
    return this.#answer;
  }

  #text(pointer: number, size: number): string {
    return decoder.decode(
      new Uint8Array(this.#exports.memory.buffer, pointer >>> 0, size >>> 0)
    );
  }
}
