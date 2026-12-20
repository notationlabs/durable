import type { CallSite } from "./utils";

/**
 * The steps and store operations that workflow code made in one delivery,
 * which names them in error messages.
 */
export class MadeSteps {
  private readonly labels = new WeakMap<object, string>();
  /** The labels of steps without a key, by the key derived from their call site. */
  private readonly keylessLabels = new Map<string, string>();

  /** Returns `step`, recorded as made. */
  add<S extends AsyncGenerator<any, any, any>>(method: string, key: string | CallSite, step: S): S {
    const label =
      typeof key === "string" ? `${method} "${key}"` : `${method} without a key, at ${key.location},`;
    if (typeof key !== "string") this.keylessLabels.set(key.hash, label);
    this.labels.set(step, label);
    return step;
  }

  /** The label of a value that workflow code yielded, if it is a step. */
  labelOf(value: unknown): string | undefined {
    return typeof value === "object" && value !== null ? this.labels.get(value) : undefined;
  }

  /** The label of the step without a key whose derived key is `stepKey`. */
  keylessLabel(stepKey: string): string | undefined {
    return this.keylessLabels.get(stepKey);
  }
}
