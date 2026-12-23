import type { CallSite } from "./utils";

type UnusedStep = {
  label: string;
  /** Whether code awaited the step, which does not run it. */
  awaited: boolean;
  /** Whether an error or a stopped branch may have skipped the code that runs the step. */
  maybeSkipped: boolean;
};

const MAX_LABELS = 3;

/**
 * The steps and store operations that workflow code made in one delivery.
 * A step runs only when code drives it with `yield*`, so this finds the steps
 * that were made by mistake without it, and names steps in error messages.
 */
export class MadeSteps {
  private readonly labels = new WeakMap<object, string>();
  /** The labels of steps without a key, by the key derived from their call site. */
  private readonly keylessLabels = new Map<string, string>();
  private readonly unused = new Map<object, UnusedStep>();

  /** Returns `step`, recorded as made and not yet run. */
  add<S extends AsyncGenerator<any, any, any>>(method: string, key: string | CallSite, step: S): S {
    const label =
      typeof key === "string" ? `${method} "${key}"` : `${method} without a key, at ${key.location},`;
    if (typeof key !== "string") this.keylessLabels.set(key.hash, label);
    this.labels.set(step, label);

    const made: UnusedStep = { label, awaited: false, maybeSkipped: false };
    this.unused.set(step, made);
    const { next, return: close, throw: raise } = step;
    step.next = (...args) => (this.markUsed(step), next.apply(step, args));
    step.return = (value) => (this.markUsed(step), close.call(step, value));
    step.throw = (err) => (this.markUsed(step), raise.call(step, err));
    // `await` reads `then`. The step stays an object that is not a promise.
    Object.defineProperty(step, "then", {
      configurable: true,
      get() {
        made.awaited = true;
        return undefined;
      },
    });
    return step;
  }

  /** Records that the step was run, closed, or passed to a combinator. */
  markUsed(step: object) {
    this.unused.delete(step);
  }

  /**
   * Records that workflow code was cut short: an error was thrown into it, or
   * a branch ended without returning. That code may have been the code that
   * runs the steps made so far.
   */
  codeWasSkipped() {
    for (const step of this.unused.values()) step.maybeSkipped = true;
  }

  /**
   * Returns the steps that never ran, for a workflow that returned. A
   * `mistake` was awaited, or no skipped code explains why it did not run.
   */
  neverRan(): { mistakes: string[]; maybeSkipped: string[] } {
    const mistakes: string[] = [];
    const maybeSkipped: string[] = [];
    for (const step of this.unused.values()) {
      (step.maybeSkipped && !step.awaited ? maybeSkipped : mistakes).push(step.label);
    }
    return { mistakes, maybeSkipped };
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

/** Joins labels for a message, and counts those after the first few. */
export function listLabels(labels: readonly string[]): string {
  const shown = labels.slice(0, MAX_LABELS).join(", ");
  const more = labels.length - MAX_LABELS;
  return more > 0 ? `${shown} and ${more} more` : shown;
}
