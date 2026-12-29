import type { Logger } from "pino";
import type {
  Durable,
  DurableValue,
  WorkflowEvent,
  WorkflowGenerator,
  EventParams,
  EventContext,
  IfDurable,
} from "@durable/core";
import type { StepRunner } from "../internal/step-runner";
import { isIterable } from "../internal/utils";
import { MadeSteps, listLabels } from "../internal/made-steps";
import {
  StepCancelled,
  StepUnfinished,
  StepDelayPassed,
  StepRetrying,
  UnfinishedCacheCheck,
  decodeStepRecord,
  encodeStepRecord,
} from "../internal/step-record";
import { createStepRunner } from "../internal/step-runner";
import {
  StepRuntimeCall,
  StepStoreWaitRequest,
  executeRuntimeCall,
  type RuntimeClients,
  infrastructure,
} from "../internal/runtime-call";
import { EFFECT_NOT_DUE, StepEffectCall, executeEffectCall } from "../internal/effect-call";
import {
  BranchesStepKey,
  CancellationBarrier,
  Combinator,
  DrivenBranch,
  PatchStepKey,
  STOPPED,
  StepBranches,
  StepBranchesDecision,
  StepSchemaChanged,
  type BranchesDecision,
} from "../internal/branches";
import {
  StepResponse,
  StepKey,
  StepError,
  StepResult,
  StepDelay,
  StepCacheCheck,
  StepEffectWait,
  StepInvalid,
  StepJoinWait,
  StepStoreWait,
  WorkflowResult,
  InfrastructureError,
  LeaseLostError,
  ReplayDivergenceError,
  StepConflictError,
  WorkflowCancelledError,
  WorkflowRaceError,
  WorkflowReplayError,
  isLeaseLost,
  WORKFLOW_RESULT_STEP_KEY,
  type ExecutionCancellation,
  type HeapRecord,
  type WorkflowGeneratorParams,
} from "@durable/core";

export type WorkflowFn<
  Params extends EventParams,
  Result,
  Context extends EventContext
> = (
  step: StepRunner,
  event: WorkflowEvent<Params, Context>,
  logger: Logger
) => AsyncGenerator<any, Result>;

/**
 * A workflow function whose params and result are durable values. Params are
 * an input, so a function type cannot check them; a missing property named
 * for the problem does instead.
 */
export type DurableWorkflowFn<Params, Result> = IfDurable<
  Params,
  { "Workflow params must be durable values": Durable<Params> }
> &
  IfDurable<
    Result,
    (step: any, event: any, logger: any) => AsyncGenerator<any, Durable<Result>>
  >;

export type WorkflowOptions = {
  /**
   * A non-negative integer. The first step write of each execution records
   * it, and every later delivery exposes the recorded version as
   * `event.workflowVersion`, whatever the code declares by then. A
   * workflow defined without options has version 1.
   */
  version: number;
};

/**
 * Wraps a workflow function in a generator that advances its steps and yields
 * control to the executor whenever a step needs async work.
 */
export function workflow<
  Params extends EventParams = EventParams,
  Result = DurableValue | void,
  Context extends EventContext = EventContext
>(
  workflowFn: WorkflowFn<Params, Result, Context> &
    DurableWorkflowFn<Params, Result>
): WorkflowGenerator<Params, Result, Context>;
export function workflow<
  Params extends EventParams,
  Result,
  Context extends EventContext
>(
  options: WorkflowOptions,
  workflowFn: WorkflowFn<Params, Result, Context> &
    DurableWorkflowFn<Params, Result>
): WorkflowGenerator<Params, Result, Context>;
export function workflow(
  arg1: WorkflowOptions | WorkflowFn<any, any, any>,
  arg2?: WorkflowFn<any, any, any>
): WorkflowGenerator<any, any, any> {
  const workflowFn = typeof arg1 === "function" ? arg1 : arg2;
  if (typeof workflowFn !== "function") {
    throw new TypeError("workflow requires a workflow function");
  }
  const version = typeof arg1 === "function" ? 1 : arg1?.version;
  if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 0) {
    throw new TypeError("workflow version must be a non-negative integer");
  }
  return createWorkflowGenerator(workflowFn, version);
}

function createWorkflowGenerator<
  Params extends EventParams,
  Result,
  Context extends EventContext
>(workflowFn: WorkflowFn<Params, Result, Context>, declaredVersion: number) {
  return async function* workflowGenerator({
    event: deliveryEvent,
    lease,
    signal,
    cancellation,
    requireStepKeys = false,
    storesResultWithOutcome = false,
    deadline,
    heapClient,
    storeClient,
    executionClient,
    effectClient,
    joinClient,
    clock,
    logger,
  }: WorkflowGeneratorParams<Params, Context>): AsyncGenerator<
    StepResponse,
    WorkflowResult<Result>,
    StepResponse
  > {
    const { executionId } = deliveryEvent;
    // The steps the history recorded before this delivery that replay has
    // not requested yet. A key is deleted once it is requested.
    const history = await infrastructure(() => heapClient.readHistory({ executionId, lease }));
    const unconsumedSteps = new Set(history.stepKeys);
    const recordedVersion = history.workflowVersion;
    // The first record of an execution stores its workflow version.
    let versionStored = recordedVersion !== undefined;
    // An execution with history but no recorded version was first delivered
    // before versions were recorded, by code that declared none.
    const workflowVersion = recordedVersion ?? (unconsumedSteps.size > 0 ? 1 : declaredVersion);
    const event: WorkflowEvent<Params, Context> = { ...deliveryEvent, workflowVersion };
    const madeSteps = new MadeSteps();
    const stepRunner = createStepRunner({ event, clock, madeSteps });
    const workflowIterator = workflowFn(stepRunner, event, logger);
    const clients: RuntimeClients = {
      lease,
      stores: storeClient,
      executions: executionClient,
      joins: joinClient,
    };
    // The keys this delivery requested, shared by every branch so a key
    // repeated across branches is rejected, with the kind each was requested
    // as, which is stored with its records. Every key written is requested.
    const stepKinds = new Map<string, string>();
    // The answer each patch ID gave in this delivery, so a second call with
    // the same ID gives the same answer.
    const patches = new Map<string, boolean>();
    // Set once replay diverges. No branch starts new work after it, but a
    // step in flight is still recorded, so that it does not run again after
    // the divergence is cleared.
    let divergence: ReplayDivergenceError | undefined;
    // Whether this delivery has started a step that had no finished record.
    // The delivery does not hand over before then, so that every delivery
    // makes progress.
    let startedLiveStep = false;
    const handsOver = () =>
      deadline !== undefined && startedLiveStep && clock() >= deadline;

    function diverge(
      code: ReplayDivergenceError["code"],
      message: string,
      stepKey?: string,
      cause?: unknown
    ) {
      divergence ??= new ReplayDivergenceError(code, message, stepKey, cause);
      return divergence;
    }

    /** The divergence of a recorded step whose outcome replay no longer reaches. */
    function unreachable(stepKey: string) {
      return diverge(
        "NONDETERMINISTIC_REPLAY",
        `Step "${stepKey}" no longer reaches its recorded outcome on replay`,
        stepKey
      );
    }

    /** Whether a branch must stop: a combinator above it stopped it, or replay has diverged. */
    function stopped(branch: DrivenBranch) {
      return branch.stopped || divergence !== undefined;
    }

    /**
     * Whether a branch must start no new work: it is stopped, or it is under
     * a combinator whose decision was recorded before this delivery, so its
     * replay reaches only recorded steps.
     */
    function startsNoWork(branch: DrivenBranch) {
      return stopped(branch) || branch.settled;
    }

    /**
     * Ends the delivery as diverged when a recorded step has not been
     * consumed. `stepKey` names the step that would have run, if any.
     */
    function assertConsumed(stepKey?: string) {
      const [unconsumed] = unconsumedSteps;
      if (unconsumed === undefined) return;
      throw diverge(
        "NONDETERMINISTIC_REPLAY",
        stepKey === undefined
          ? `Replay did not reach recorded step "${unconsumed}"`
          : `Step "${stepKey}" would run, but replay did not reach recorded step "${unconsumed}"`,
        stepKey
      );
    }

    /** Writes one attempt of a step. A lost lease or a conflicting record ends the delivery. */
    async function writeStep(params: {
      stepKey: string;
      stepAttempt: number;
      done: boolean;
      stepResponseJson: string;
      deleteWaitersOf?: readonly string[];
    }) {
      stopIfAborted(signal);
      const written = await infrastructure(() =>
        heapClient.writeStep({
          lease,
          ...params,
          stepKind: stepKinds.get(params.stepKey)!,
          workflowVersion,
        })
      );
      if (isLeaseLost(written)) {
        throw new InfrastructureError(new LeaseLostError(executionId));
      }
      // The existing record stands. Ending the delivery as a retry makes the
      // next delivery replay it.
      if (
        written.stepResponseJson !== params.stepResponseJson ||
        written.meta.done !== params.done
      ) {
        throw new InfrastructureError(
          new StepConflictError(executionId, params.stepKey)
        );
      }
      versionStored = true;
    }

    /**
     * Records the cancellation at every parked step, and at each unsettled
     * combinator above one, in one write. Returns the error to throw into
     * workflow code at every parked step. A lost lease or a conflicting record ends
     * the delivery.
     */
    async function deliverCancellation(
      request: ExecutionCancellation,
      parked: readonly { branch: DrivenBranch; stepKey: string; stepAttempt: number }[]
    ) {
      const err = new WorkflowCancelledError({ reason: request.reason, source: request.source });
      const thrown = encodeStepRecord(new StepCancelled(err), parked[0]!.stepKey).json;
      const combinators: Combinator[] = [];
      for (const { branch } of parked) {
        for (let combinator = branch.parent; combinator; combinator = combinator.owner.parent) {
          if (!combinator.decision && !combinators.includes(combinator)) {
            combinators.push(combinator);
          }
        }
      }
      const cancelled = encodeStepRecord(
        new StepBranchesDecision({ decision: "cancelled", err }),
        ""
      );
      const steps = [
        ...parked.map(({ stepKey, stepAttempt }) => ({
          stepKey,
          stepAttempt,
          stepResponseJson: thrown,
        })),
        ...combinators.map(({ stepKey, stepAttempt }) => ({
          stepKey,
          stepAttempt,
          stepResponseJson: cancelled.json,
        })),
      ].map((step) => ({ ...step, stepKind: stepKinds.get(step.stepKey)! }));
      // Set before the write, so no combinator settles another way meanwhile.
      // A failed write ends the delivery.
      for (const combinator of combinators) {
        combinator.decision = (cancelled.response as StepBranchesDecision).decision;
      }
      if (divergence) throw divergence;
      stopIfAborted(signal);
      const written = await infrastructure(() =>
        heapClient.recordCancellation({ lease, steps, workflowVersion })
      );
      if (isLeaseLost(written)) {
        throw new InfrastructureError(new LeaseLostError(executionId));
      }
      steps.forEach((step, i) => {
        const stored = written[i];
        if (stored?.stepResponseJson !== step.stepResponseJson || stored.meta.done !== true) {
          throw new InfrastructureError(new StepConflictError(executionId, step.stepKey));
        }
      });
      versionStored = true;
      return (decodeStepRecord(thrown) as StepCancelled).err;
    }

    // A request is delivered once. Replay of a delivered request reads the
    // recorded throw instead of the request.
    const barrier = new CancellationBarrier(
      cancellation && cancellation.deliveredAt === undefined ? cancellation : undefined,
      deliverCancellation
    );

    /**
     * Advances one generator, the workflow's or a branch's, until it returns,
     * suspends or stops. An error that workflow code throws rejects
     * with a `WorkflowThrew`. Any other rejection ends the delivery.
     */
    async function drive(
      iterator: AsyncGenerator<any, any, any>,
      branch: DrivenBranch
    ): Promise<DriveOutcome> {
      const next = async (value?: unknown) => {
        stopIfAborted(signal);
        try {
          return await iterator.next(value);
        } catch (err) {
          throw new WorkflowThrew(err);
        }
      };
      const throwInto = async (err: unknown) => {
        stopIfAborted(signal);
        madeSteps.codeWasSkipped();
        try {
          return await iterator.throw(err);
        } catch (thrown) {
          throw new WorkflowThrew(thrown);
        }
      };

      let iteratorResult: IteratorResult<any>;
      let nextIteratorResult: IteratorResult<any> | null = null;
      // A step that produced a result resumes with its decoded record, which
      // is what it returns to workflow code.
      let resumeWith: StepResult | undefined;
      let afterDelay = false;

      while (true) {
        let stepAttempt = 0;

        // Throwing a step error into the workflow already advanced it.
        if (nextIteratorResult) {
          iteratorResult = nextIteratorResult;
          nextIteratorResult = null;
        } else {
          branch.at = undefined;
          iteratorResult = await next(resumeWith);
        }
        resumeWith = undefined;

        if (iteratorResult.done) {
          return { status: "returned", value: iteratorResult.value, afterDelay };
        }
        if (iteratorResult.value instanceof StepSchemaChanged) {
          throw diverge(
            "STEP_SCHEMA_CHANGED",
            iteratorResult.value.message,
            iteratorResult.value.stepKey
          );
        }
        if (!(iteratorResult.value instanceof StepKey)) {
          const label = madeSteps.labelOf(iteratorResult.value);
          throw new Error(
            `${label ? `${label} was called with yield` : "The workflow yielded a value that is not a step"}. Use yield* to run a step.`
          );
        }
        // A stopped branch reaches no key after its combinator decided, so
        // the keys recorded with the decision are all the keys it reached.
        if (stopped(branch)) return { status: "stopped" };
        const requested = iteratorResult.value;
        const stepKey = requested.key;
        const isCombinator = requested instanceof BranchesStepKey;
        // On replay, a branch that a recorded decision stopped stops where
        // the first run stopped it: at a key it did not reach, or after
        // reaching a key it was waiting at.
        if (!branch.allows(stepKey)) return { status: "stopped" };
        if (requested instanceof PatchStepKey && branch.parent) {
          // Whether a branch passed the patch point depends on how branches
          // interleave, so a patch is rejected inside any branch. The error
          // is not recorded: replay reaches the same call in a branch and
          // throws it again. The key is reached, so that a recorded decision
          // lets replay of a stopped branch reach it too.
          branch.reach(stepKey);
          branch.at = undefined;
          afterDelay = false;
          nextIteratorResult = await throwInto(
            new WorkflowReplayError(
              "PATCH_IN_COMBINATOR",
              `step.patched("${requested.patchId}") cannot be called inside a step.all or step.race branch`,
              stepKey
            )
          );
          continue;
        }
        if (requested instanceof PatchStepKey && patches.has(stepKey)) {
          resumeWith = new StepResult(patches.get(stepKey));
          continue;
        }
        if (stepKinds.has(stepKey)) {
          const keyless = madeSteps.keylessLabel(stepKey);
          throw new Error(
            keyless
              ? `${keyless} ran more than once. Give it a step key that is different each time.`
              : `Step key "${stepKey}" is already used in this execution. Give each step its own key.`
          );
        }
        stepKinds.set(stepKey, requested.kind);
        const inHistory = unconsumedSteps.delete(stepKey);
        branch.reach(stepKey);
        if (!isCombinator && branch.holds(stepKey)) return { status: "stopped" };
        // The first run resumed the branch past this step before the decision.
        const passed = !isCombinator && branch.limited;

        let cached = await infrastructure(() => heapClient.readStep({ executionId, stepKey }));
        // Pruning can remove a step between reading its key and reading its response.
        if (inHistory && !cached) {
          throw new InfrastructureError(new Error(`Recorded step "${stepKey}" disappeared during replay`));
        }

        const recordedKind = cached?.meta.kind;
        if (recordedKind !== undefined && recordedKind !== requested.kind) {
          throw diverge(
            "NONDETERMINISTIC_REPLAY",
            `Step "${stepKey}" is recorded as a ${recordedKind} step, but replay requested it as a ${requested.kind} step`,
            stepKey
          );
        }

        if (requested instanceof PatchStepKey) {
          // A marker is recorded only at the edge of the history, so the
          // check below is all a patch needs.
          let applies = cached !== null;
          if (!cached && unconsumedSteps.size === 0) {
            await writeStep({
              stepKey,
              stepAttempt: 0,
              done: true,
              stepResponseJson: encodeStepRecord(new StepResult(true), stepKey).json,
            });
            applies = true;
          }
          patches.set(stepKey, applies);
          resumeWith = new StepResult(applies);
          continue;
        }

        if (cached?.meta) {
          stepAttempt = cached.meta.attempt + 1;
        }

        const recorded = cached ? decodeStepRecord(cached.stepResponseJson) : null;
        // A recorded step after a delay means the delay was passed in an
        // earlier delivery.
        if (cached) afterDelay = false;
        if (
          passed &&
          (!cached?.meta.done || (recorded instanceof StepDelay && !(recorded instanceof StepDelayPassed)))
        ) {
          throw unreachable(stepKey);
        }

        const unfinishedStep = isUnfinishedStep(cached, recorded, clock());
        // Outside every combinator, steps run one at a time, so a step about
        // to do new work must find the whole history consumed. Inside a
        // combinator, branches interleave differently on each delivery, and
        // the check waits for the end of the delivery.
        if (!branch.parent && !isCombinator && unfinishedStep) {
          assertConsumed(stepKey);
        }

        let thrown: { err: unknown } | undefined;
        if (cached?.meta.done && recorded instanceof StepCancelled) {
          thrown = { err: recorded.err };
          branch.markCancelled();
        } else if (!isCombinator && unfinishedStep) {
          // A combinator is not a cancellation point. A store or join wait
          // checks its condition before it counts as caught up, so a wait
          // satisfied before this delivery wins against a delay that elapsed.
          const checksFirst =
            !barrier.pending && (recorded instanceof StepStoreWait || recorded instanceof StepJoinWait);
          if (!checksFirst) branch.markLive();
          if (startsNoWork(branch)) return { status: "stopped" };
          if (barrier.pending) {
            // A delay is recorded done when it starts, so its cancellation
            // is written as the step's next attempt, which replay reads.
            const err = await barrier.park(branch, stepKey, stepAttempt);
            if (err === STOPPED) return { status: "stopped" };
            thrown = { err };
            branch.markCancelled();
          } else if (branch.halted) {
            // The step stays the one the branch is at, so the decision lists
            // it as held and replay stops the branch here too.
            return { status: "stopped" };
          }
        }
        // A stopped branch still starts the branches of a combinator it
        // reached, so that replay, which starts them, runs the same code.
        if (stopped(branch) && !isCombinator) return { status: "stopped" };
        // Inside a combinator, another branch's waiter can wake the execution
        // before a retry is due. The step is not run early. Outside one, only a
        // redelivery after a crash comes early, and the step runs again at once.
        if (
          !thrown &&
          branch.parent !== undefined &&
          cached?.meta.done === false &&
          recorded instanceof StepRetrying &&
          recorded.wakeAt > clock()
        ) {
          return { status: "suspended", response: new StepDelay(recorded.wakeAt) };
        }
        if (!thrown && !cached && requested.keyless) {
          // Nothing is recorded, so once the step is given a key, clearing
          // the divergence replays it under that key.
          if (requireStepKeys) {
            throw diverge(
              "STEP_KEY_REQUIRED",
              `A step without a key has no record, and the runtime requires step keys. Pass an explicit key to the step at this call site.`,
              stepKey
            );
          } else {
            logger.warn(
              { executionId, stepKey },
              "Deprecated: a step without a key takes its key from its call site, so editing the workflow file can make replay run it again. Pass an explicit key."
            );
          }
        }
        if (thrown) {
          // The step is suspended at its StepKey, so the throw reaches
          // workflow code without running the step.
          branch.at = undefined;
          afterDelay = false;
          nextIteratorResult = await throwInto(thrown.err);
          continue;
        }

        // A step with an unfinished record runs again. A step that yields an
        // UnfinishedCacheCheck receives the record.
        let unfinished: typeof cached = null;
        if (cached?.meta.done === false) {
          unfinished = cached;
          cached = null;
        }

        iteratorResult = await next();
        const cacheCheck = iteratorResult.value;
        if (iteratorResult.done || !(cacheCheck instanceof StepCacheCheck)) {
          throw new Error("Step runners must yield a CacheCheck object");
        }

        const live = !cached && !isCombinator;
        if (live) {
          await branch.acquireSlot();
          if (branch.halted || startsNoWork(branch)) {
            branch.releaseSlot();
            return { status: "stopped" };
          }
          // Hand over to a new delivery. This step has not started, so the new
          // delivery runs it from the start. The delay is not recorded.
          if (handsOver()) {
            branch.releaseSlot();
            return { status: "suspended", response: new StepDelay(clock()) };
          }
          // A delivery that always starts past its deadline must still reach
          // the next branch, even if the first wait is still pending.
          const checkingWait =
            branch.parent !== undefined &&
            (recorded instanceof StepStoreWait ||
              recorded instanceof StepJoinWait ||
              (recorded instanceof StepEffectWait && recorded.wakeAt > clock()));
          if (!checkingWait) {
            startedLiveStep = true;
          }
        }
        let action: StepAction;
        try {
          action = await settleStep({
            branch,
            next,
            stepKey,
            stepAttempt,
            cached,
            recorded,
            cachedResponse: cached
              ? recorded
              : unfinished && cacheCheck instanceof UnfinishedCacheCheck
                ? new StepUnfinished(recorded!)
                : null,
          });
        } finally {
          if (live) branch.releaseSlot();
        }

        // A stopped branch's step that was in flight is recorded, but the
        // branch's generator is not resumed.
        if (stopped(branch) || branch.holds(stepKey)) return { status: "stopped" };
        if ("throw" in action) {
          branch.at = undefined;
          afterDelay = false;
          nextIteratorResult = await throwInto(action.throw);
          continue;
        }
        if ("resume" in action) {
          resumeWith = action.resume;
          if (action.delay) afterDelay = true;
          continue;
        }
        return action;
      }
    }

    /**
     * Runs one step past its cache check: makes its runtime calls, records
     * its response, and says how its generator continues.
     */
    async function settleStep(params: {
      branch: DrivenBranch;
      next: (value?: unknown) => Promise<IteratorResult<any>>;
      stepKey: string;
      stepAttempt: number;
      cached: HeapRecord | null;
      recorded: StepResponse | null;
      cachedResponse: StepResponse | null;
    }): Promise<StepAction> {
      const { branch, next, stepKey, cached, recorded } = params;
      let { stepAttempt } = params;
      let suspendedOnStore = false;

      // Resuming the step runs the step function unless it is cached.
      let iteratorResult = await next(params.cachedResponse);
      let stepResponse = iteratorResult.value;

      // A step that needs a runtime client yields a request, and the call is
      // made here, outside workflow code. An infrastructure error rejects the
      // delivery without resuming the step. A halted branch makes no new
      // call, and a call in flight finishes before a combinator records its
      // decision (see DecisionLock).
      while (
        stepResponse instanceof StepRuntimeCall ||
        stepResponse instanceof StepEffectCall ||
        stepResponse instanceof StepStoreWaitRequest
      ) {
        stopIfAborted(signal);
        if (branch.halted || startsNoWork(branch)) return { status: "stopped" };
        if (stepResponse instanceof StepStoreWaitRequest) {
          const { waiter } = stepResponse;
          // 1. Record the unfinished step. A timed wait's deadline must be
          //    durable before the waiter can wake a redelivery.
          const record = encodeStepRecord(stepResponse, stepKey);
          await writeStep({
            stepKey,
            stepAttempt,
            done: false,
            stepResponseJson: record.json,
          });
          // 2. Register the waiter.
          const registered = await branch.shared(async () =>
            branch.halted || startsNoWork(branch)
              ? STOPPED
              : executeRuntimeCall(
                  new StepRuntimeCall(({ stores, lease }) => stores.registerWaiter({ ...waiter, lease })),
                  clients
                )
          );
          if (registered === STOPPED) return { status: "stopped" };
          // 3. Suspend.
          if (registered.ok) {
            stepResponse = record.response;
            suspendedOnStore = true;
            break;
          }
          // The failure is recorded as the next attempt.
          stepAttempt++;
          iteratorResult = await next(registered);
          stepResponse = iteratorResult.value;
          continue;
        }
        const call = stepResponse;
        const callResult = await branch.shared(async () => {
          if (branch.halted || startsNoWork(branch)) return STOPPED;
          return call instanceof StepEffectCall
            ? executeEffectCall(call.request, {
                effects: effectClient,
                executionId,
                // Each earlier attempt of an effect step that ended
                // uncertain wrote one unfinished record.
                attempt: stepAttempt,
                due:
                  branch.parent !== undefined && recorded instanceof StepEffectWait
                    ? recorded.wakeAt
                    : undefined,
                clock,
                assertLease: () => stopIfAborted(signal),
                logger,
              })
            : executeRuntimeCall(call, clients);
        });
        if (callResult === STOPPED) return { status: "stopped" };
        // The effect is still pending and its next attempt is not yet due.
        // The step suspends again without recording an attempt.
        if (callResult === EFFECT_NOT_DUE) {
          return { status: "suspended", response: recorded! };
        }
        iteratorResult = await next(callResult);
        stepResponse = iteratorResult.value;
      }

      if (stepResponse instanceof StepBranches) {
        if (cached && !(recorded instanceof StepBranchesDecision)) {
          throw new Error(`Step "${stepKey}" has a record that is not a combinator decision`);
        }
        return runBranches(
          stepResponse,
          branch,
          stepKey,
          stepAttempt,
          cached ? (recorded as StepBranchesDecision) : undefined
        );
      }

      // TODO: the iterable check should come before the StepKey check.
      // TODO: not throwing here causes a critical error; should the workflow break?
      if (isIterable(stepResponse)) {
        console.log("[ERR] Steps must be yielded using yield*\n");
        stepResponse = new StepInvalid();
      } else if (!(stepResponse instanceof StepResponse)) {
        console.log(
          `[ERR] Iterators should yield a StepResponse. Got ${JSON.stringify(
            stepResponse
          )}`
        );
        stepResponse = new StepInvalid();
      }

      // A delay that elapsed is recorded as passed before the workflow
      // resumes past it, so replay does not read the clock for it again.
      const passesNow =
        stepResponse instanceof StepDelay &&
        !(recorded instanceof StepDelayPassed) &&
        stepResponse.wakeAt <= clock();
      if (passesNow && !cached) stepResponse = new StepDelayPassed(stepResponse.wakeAt);
      if (
        !cached &&
        stepResponse instanceof StepError &&
        // 1-indexed vs 0-indexed
        stepResponse.maxAttempts > stepAttempt + 1
      ) {
        stepResponse = new StepRetrying(stepResponse, clock() + stepResponse.retryInterval);
      }

      let stepResponseJson: string | undefined;
      if (!cached) {
        const record = encodeStepRecord(stepResponse, stepKey);
        stepResponseJson = record.json;
        stepResponse = record.response;
      }

      const needsRetry = !cached && stepResponse instanceof StepRetrying;
      // A watched effect stays unfinished, so the next delivery begins it
      // again; its waiter is deleted when the step's result is recorded.
      const needsWake =
        !cached?.meta.done &&
        (stepResponse instanceof StepStoreWait ||
          stepResponse instanceof StepJoinWait ||
          stepResponse instanceof StepEffectWait);

      if (!cached && stepResponseJson !== undefined && !suspendedOnStore) {
        await writeStep({
          stepKey,
          stepAttempt,
          done: !needsRetry && !needsWake,
          stepResponseJson,
        });
      }

      if (stepResponse instanceof StepInvalid) {
        throw new Error(
          "Workflow yielded an invalid step. Steps must be yielded with yield* from a step runner."
        );
      }
      if (stepResponse instanceof StepError) {
        if (stepResponse instanceof StepRetrying) {
          return { status: "suspended", response: new StepDelay(stepResponse.wakeAt) };
        }
        return { throw: stepResponse.err };
      }
      if (stepResponse instanceof StepDelay) {
        if (recorded instanceof StepDelayPassed) return { resume: undefined };
        if (passesNow) {
          if (cached) {
            if (stopped(branch)) return { status: "stopped" };
            await writeStep({
              stepKey,
              stepAttempt,
              done: true,
              stepResponseJson: encodeStepRecord(new StepDelayPassed(stepResponse.wakeAt), stepKey).json,
            });
          }
          return { resume: undefined, delay: true };
        }
      }
      if (stepResponse instanceof StepResult) {
        return { resume: stepResponse };
      }
      return { status: "suspended", response: stepResponse };
    }

    /**
     * Drives the branches of `step.all`, `step.race` or `step.dag`
     * concurrently, records the decision under `stepKey` once the combinator
     * settles, and resolves once no branch is running. A `recorded` decision
     * is applied to the branches' replay instead; under `rejected` or `won`,
     * the other branches stop where the record says. Rejects with an error
     * that ends the delivery.
     */
    function runBranches(
      request: StepBranches,
      owner: DrivenBranch,
      stepKey: string,
      stepAttempt: number,
      recorded: StepBranchesDecision | undefined
    ): Promise<StepAction> {
      const { combinator: kind, mode, concurrency, branches, after } = request.request;
      const combinator = new Combinator(owner, stepKey, stepAttempt, concurrency);
      combinator.decision = recorded?.decision;
      combinator.recorded = recorded !== undefined;
      const children = branches.map(
        (_, i) => new DrivenBranch(combinator, i, (after?.[i]?.length ?? 0) > 0)
      );
      for (const child of children) {
        combinator.branches.push(child);
        combinator.keys.push([]);
      }
      owner.enter(combinator);
      if (recorded) {
        const { decision } = recorded;
        if (
          (decision.decision === "rejected" || decision.decision === "won") &&
          decision.index >= branches.length
        ) {
          throw unreachable(stepKey);
        }
        combinator.replayKeys = new Set(recorded.keys);
        combinator.replayHeld = new Set(recorded.held);
      }
      const states: BranchState[] = children.map(() => ({ status: "running" }));
      const tally: Tally = { total: children.length, running: children.length, returned: 0, threw: 0 };
      // Under `step.dag`, the indexes of the branches that depend on each
      // branch, and how many distinct dependencies of each branch have not
      // returned yet.
      const dependents: number[][] = children.map(() => []);
      const unreturned: number[] = children.map(() => 0);
      after?.forEach((deps, j) => {
        const distinct = new Set(deps);
        unreturned[j] = distinct.size;
        for (const d of distinct) dependents[d]!.push(j);
      });
      let writing = false;
      let done = false;

      return new Promise<StepAction>((resolve, reject) => {
        const settle = (fn: () => StepAction) => {
          done = true;
          barrier.enter();
          try {
            resolve(fn());
          } catch (err) {
            reject(err);
          }
        };

        const evaluate = () => {
          if (done || writing) return;
          const running = tally.running > 0;
          const fatal = combinator.fatal;
          if (fatal) {
            if (!running) {
              settle(() => {
                throw fatal.err;
              });
            }
            return;
          }
          // The combinator decides only once every branch has caught up with
          // its records, so the decision deletes the waiters of every step a
          // branch will reach. While a cancellation is pending, it waits for
          // every branch: the delivery may land in one still running.
          if (
            !combinator.decision &&
            !owner.halted &&
            !owner.limited &&
            combinator.replayingCount === 0 &&
            !(barrier.pending && running)
          ) {
            const decision = decide(kind, mode, tally);
            if (decision) {
              recordDecision(decision);
              return;
            }
          }
          if (running) return;
          const { decision } = combinator;
          if (
            decision &&
            (decision.decision !== "cancelled" ||
              states.every(
                (state) =>
                  state.status === "returned" || state.status === "threw" || state.status === "blocked"
              ))
          ) {
            settle(() =>
              applyDecision(stepKey, decision, states, unreachable)
            );
            return;
          }
          if (owner.halted || owner.limited) {
            settle(() => ({ status: "stopped" }));
            return;
          }
          settle(() => ({ status: "suspended", response: earliestWake(states) }));
        };

        const recordDecision = (decision: BranchesDecision) => {
          // Set first, so no branch starts new work from here on.
          combinator.decision = decision;
          writing = true;
          barrier.enter();
          // Only these decisions stop branches. Under the others every branch
          // has finished, so its waiters are already deleted. A key that is
          // not held has a done record, which deleted its waiters, so only
          // held keys can still have waiters.
          const stops = decision.decision === "rejected" || decision.decision === "won";
          const keys = stops ? combinator.keysOutside(decision.index) : [];
          const held = stops ? combinator.heldOutside(decision.index) : [];
          combinator.lock
            .exclusive(() =>
              writeStep({
                stepKey,
                stepAttempt,
                done: true,
                stepResponseJson: encodeStepRecord(
                  new StepBranchesDecision(decision, keys, held),
                  stepKey
                ).json,
                ...(held.length > 0 ? { deleteWaitersOf: held } : {}),
              })
            )
            .catch((err) => {
              combinator.endDelivery(err);
              barrier.releaseStopped();
            })
            .finally(() => {
              writing = false;
              evaluate();
              barrier.leave();
            });
        };

        // The state is set in the same task as markDone, so no evaluation
        // sees a branch that has an outcome but is still replaying.
        const finish = (child: DrivenBranch, state: BranchState) => {
          const i = child.index;
          states[i] = state;
          tally.running--;
          if (state.status !== "returned") madeSteps.codeWasSkipped();
          if (state.status === "returned") {
            tally.returned++;
            tally.firstReturned ??= i;
            if (!state.afterDelay) tally.firstReturnedInTime ??= i;
          } else if (state.status === "threw") {
            tally.threw++;
            tally.firstThrew ??= i;
            // While a cancellation is pending, the other branches keep going
            // until it reaches them. The combinator then decides `cancelled`,
            // and their cleanup runs new steps.
            if (kind === "all" && mode === "fail-fast" && !combinator.decision && !barrier.pending) {
              combinator.failing = true;
            }
          }
          // Dependents start before this branch is marked done, so no
          // evaluation sees the combinator caught up while a dependent still
          // has recorded steps to replay.
          for (const j of dependents[i]!) {
            if (!notStarted(j)) continue;
            if (state.status !== "returned" || child.cancelled) {
              // A dependent does not start in this delivery if a dependency
              // did not return. It also does not start if a dependency caught
              // the cancellation and returned, because the execution is
              // cancelled and the dependent would run its steps live.
              // This checks the dependency rather than the `cancelled`
              // decision, because replay sets that decision before a
              // dependency that returned before the cancellation replays to
              // its return. A `rejected` decision does not block a
              // dependent. The dependent starts and stops at its first step,
              // so the first run and replay, which also starts it, run the
              // same code.
              markBlocked(j);
            } else if (--unreturned[j]! === 0) {
              start(children[j]!, after![j]!.map((d) => (states[d] as { value: unknown }).value));
            }
          }
          child.markDone();
          barrier.leave();
        };
        // Whether branch `j` is a `step.dag` branch that is still waiting
        // for its dependencies to return, and is not blocked.
        const notStarted = (j: number) => states[j]!.status === "running" && children[j]!.pending;
        // A blocked branch never starts, so it stays pending and is never
        // marked done. Marking it done would evaluate the combinator while
        // the dependency that blocked it may still be replaying.
        // The loop, whose list grows as it runs, replaces recursion, which
        // overflows the call stack on a long chain of nodes.
        const markBlocked = (j: number) => {
          const toBlock = [j];
          for (const next of toBlock) {
            if (!notStarted(next)) continue;
            states[next] = { status: "blocked" };
            tally.running--;
            for (const k of dependents[next]!) toBlock.push(k);
          }
        };
        const start = (child: DrivenBranch, values: unknown[]) => {
          child.markStarted();
          barrier.enter();
          drive(branches[child.index]!(values), child).then(
            (outcome) => finish(child, outcome),
            (err) => {
              if (err instanceof WorkflowThrew && !InfrastructureError.is(err.err)) {
                finish(child, { status: "threw", err: err.err });
                return;
              }
              combinator.endDelivery(err instanceof WorkflowThrew ? err.err : err);
              barrier.releaseStopped();
              finish(child, { status: "stopped" });
            }
          );
        };

        combinator.evaluate = evaluate;
        for (const child of children) if (!child.pending) start(child, []);
        evaluate();
        // The owner does not count as running while it waits for its branches.
        barrier.leave();
      });
    }

    /**
     * Fails a workflow that returned although a step never ran because it was
     * called without `yield*`.
     */
    function checkEveryStepRan() {
      const { mistakes, maybeSkipped } = madeSteps.neverRan();
      if (mistakes.length > 0) {
        throw new Error(
          `The workflow finished, but ${listLabels(mistakes)} never ran. Use yield* to run a step.`
        );
      }
      if (maybeSkipped.length > 0) {
        logger.warn(
          { workflowId: event.workflowId, executionId, steps: maybeSkipped.slice(0, 10) },
          "The workflow finished, but some of its steps never ran. If they should have run, use yield* to run them."
        );
      }
    }

    async function recordWorkflowResult(value: unknown) {
      const stepKey = WORKFLOW_RESULT_STEP_KEY;
      stepKinds.set(stepKey, "result");
      unconsumedSteps.delete(stepKey);
      assertConsumed();
      const cached = await infrastructure(() =>
        heapClient.readStep({ executionId, stepKey })
      );
      // An execution whose result is recorded has finished, so it keeps it.
      if (!cached) checkEveryStepRan();
      // The workflow result is encoded on every delivery, so that an invalid
      // result fails the same way whether or not it is already recorded.
      const record = encodeStepRecord(new WorkflowResult(value), stepKey);
      // An acknowledgement does not store the workflow version, so a workflow
      // without any step still writes a record for its result.
      if (!cached && !(storesResultWithOutcome && versionStored)) {
        await writeStep({ stepKey, stepAttempt: 0, done: true, stepResponseJson: record.json });
      }
      // Only an invalid workflow result is recorded as a step error under
      // the workflow result's key. The workflow has finished, so it fails.
      if (record.response instanceof StepError) throw record.response.err;
      return record.response as WorkflowResult<Result>;
    }

    let outcome: DriveOutcome;
    try {
      outcome = await drive(workflowIterator, new DrivenBranch());
    } catch (err) {
      const thrown = err instanceof WorkflowThrew ? err.err : err;
      // A failed or cancelled outcome is terminal, so the whole history must
      // be consumed before it is recorded.
      if (!InfrastructureError.is(thrown) && !ReplayDivergenceError.is(thrown)) {
        // The divergence names the error, which is not recorded anywhere
        // else and is often the real cause, such as a crash in new code.
        const [unconsumed] = unconsumedSteps;
        if (unconsumed !== undefined) {
          throw diverge(
            "NONDETERMINISTIC_REPLAY",
            `Replay did not reach recorded step "${unconsumed}", because the workflow threw: ${describeError(thrown)}`,
            undefined,
            thrown
          );
        }
      }
      throw thrown;
    }
    switch (outcome.status) {
      case "returned":
        return await recordWorkflowResult(outcome.value);
      case "suspended":
        assertConsumed();
        yield outcome.response;
        throw new Error("A suspended delivery cannot be resumed");
      case "stopped":
        throw new Error("The workflow stopped without an outcome");
    }
  };
}

function describeError(err: unknown) {
  return err instanceof Error ? `${err.name}: ${err.message}` : String(err);
}

/** An error that workflow code threw, as opposed to one the driver raised. */
class WorkflowThrew {
  constructor(readonly err: unknown) {}
}

type DriveOutcome =
  /** `afterDelay`: the branch passed a delay in this delivery and reached no recorded step after it. */
  | { status: "returned"; value: unknown; afterDelay?: boolean }
  | { status: "suspended"; response: StepResponse }
  | { status: "stopped" };

type StepAction =
  | { resume: StepResult | undefined; delay?: true }
  | { throw: unknown }
  | Exclude<DriveOutcome, { status: "returned" }>;

type BranchState =
  /** A branch without an outcome yet, including a `step.dag` branch that has not started. */
  | { status: "running" }
  | { status: "threw"; err: unknown }
  /**
   * A `step.dag` branch that cannot start in this delivery. It stays
   * pending and is never marked done.
   */
  | { status: "blocked" }
  | DriveOutcome;

/** What the branches of a combinator have done so far in this delivery. */
type Tally = {
  readonly total: number;
  /** Branches whose state is `running`. */
  running: number;
  returned: number;
  threw: number;
  /** The index of the first branch to throw. */
  firstThrew?: number;
  /** The index of the first branch to return. */
  firstReturned?: number;
  /** The index of the first branch to return without `afterDelay`. */
  firstReturnedInTime?: number;
};

/** The combinator's decision, if its branches have done enough for one. */
function decide(
  kind: "all" | "race",
  mode: "fail-fast" | "settle",
  tally: Tally
): BranchesDecision | undefined {
  if (kind === "race") {
    // A branch that passed an elapsed delay in this delivery loses to one
    // that returned without, as a timed `when` or `join` checks its
    // condition before its deadline.
    const winner = tally.firstReturnedInTime ?? tally.firstReturned;
    if (winner !== undefined) return { decision: "won", index: winner };
    return tally.threw === tally.total ? { decision: "failed" } : undefined;
  }
  if (mode === "fail-fast") {
    if (tally.firstThrew !== undefined) return { decision: "rejected", index: tally.firstThrew };
    return tally.returned === tally.total ? { decision: "fulfilled" } : undefined;
  }
  return tally.returned + tally.threw === tally.total ? { decision: "settled" } : undefined;
}

/**
 * The combinator's value or error under `decision`, read from what its
 * branches returned or threw. Throws `diverged(stepKey)` if the branches no
 * longer reach the recorded outcome, as when workflow code changed.
 */
function applyDecision(
  stepKey: string,
  decision: BranchesDecision,
  states: readonly BranchState[],
  diverged: (stepKey: string) => Error
): StepAction {
  const value = (i: number) => {
    const state = states[i];
    if (state?.status !== "returned") throw diverged(stepKey);
    return state.value;
  };
  const error = (i: number) => {
    const state = states[i];
    if (state?.status !== "threw") throw diverged(stepKey);
    return state.err;
  };
  switch (decision.decision) {
    case "fulfilled":
      return { resume: new StepResult(states.map((_, i) => value(i))) };
    case "rejected":
      return { throw: error(decision.index) };
    case "settled":
      return {
        resume: new StepResult(
          states.map((state, i) =>
            state.status === "returned"
              ? { status: "fulfilled", value: state.value }
              : { status: "rejected", error: error(i) }
          )
        ),
      };
    case "won":
      return {
        resume: new StepResult({ index: decision.index, value: value(decision.index) }),
      };
    case "failed":
      return { throw: new WorkflowRaceError(stepKey, states.map((_, i) => error(i))) };
    case "cancelled":
      return { throw: decision.err };
  }
}

/**
 * The suspension of a combinator whose branches suspended. The runner reads
 * only `wakeAt`, so this is a delay at the earliest wake time, or the first
 * suspension if none has a wake time.
 */
function earliestWake(states: readonly BranchState[]): StepResponse {
  const suspended = states.flatMap((state) =>
    state.status === "suspended" ? [state.response as StepResponse & { wakeAt?: number }] : []
  );
  if (suspended.length === 0) throw new Error("A combinator suspended without a suspended branch");
  const wakeTimes = suspended.flatMap(({ wakeAt }) => (wakeAt === undefined ? [] : [wakeAt]));
  return wakeTimes.length > 0 ? new StepDelay(Math.min(...wakeTimes)) : suspended[0]!;
}

export const createWorkflow = workflow;

/**
 * Whether a cancellation is delivered at this step: it has no record, an
 * unfinished record (a store, join or effect wait, or a retry backoff), or a
 * delay that has neither elapsed nor been passed.
 */
function isUnfinishedStep(
  cached: { meta: { done: boolean } } | null,
  recorded: StepResponse | null,
  now: number
) {
  if (!cached || !cached.meta.done) return true;
  return recorded instanceof StepDelay && !(recorded instanceof StepDelayPassed) && recorded.wakeAt > now;
}

/**
 * Ends the delivery once its signal has aborted, before it runs more workflow
 * code or makes another fenced write. Like a lost lease found by a fenced
 * write, it rejects with an infrastructure error, which is not acknowledged.
 */
function stopIfAborted(signal: AbortSignal) {
  if (signal.aborted) throw new InfrastructureError(signal.reason);
}
