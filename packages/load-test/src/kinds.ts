/** How long the `delay` kind waits between its two steps, in milliseconds. */
export const LOAD_DELAY_MS = 1000;

export type LoadWorkflowId =
  | "load-single"
  | "load-ten"
  | "load-delay"
  | "load-parent"
  | "load-child"
  | "load-fail";

export type LoadKind = "single" | "ten" | "delay" | "parent" | "fail" | "child";

/**
 * For each kind: the workflow to trigger, the status the execution must end
 * in, and the total time of its delays. `runLoad` takes `delayMs` off the lag.
 * `runLoad` does not trigger `child`. Each `parent` execution starts two
 * `child` executions.
 */
export const loadKinds: Record<
  LoadKind,
  { workflowId: LoadWorkflowId; expected: "completed" | "failed"; delayMs: number }
> = {
  single: { workflowId: "load-single", expected: "completed", delayMs: 0 },
  ten: { workflowId: "load-ten", expected: "completed", delayMs: 0 },
  delay: { workflowId: "load-delay", expected: "completed", delayMs: LOAD_DELAY_MS },
  parent: { workflowId: "load-parent", expected: "completed", delayMs: 0 },
  fail: { workflowId: "load-fail", expected: "failed", delayMs: 0 },
  child: { workflowId: "load-child", expected: "completed", delayMs: 0 },
};
