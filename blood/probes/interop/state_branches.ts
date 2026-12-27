/**
 * The workflows and scenes of state.ts in which stores, effects and children are in branches.
 * The workflows are also in state_branches.blood.
 */
import { WorkflowCancelledError, workflow } from "../../../packages/sdk/src/index";

type Steps = AsyncGenerator<any, any, any>;

export type Tools = {
  call(name: string): number;
  Desk: any;
  /** Pays with the bank of state.ts, which follows the script. */
  payment(step: any, key: string, order: string, script: string, limit?: number): Steps;
  told(result: Steps): Steps;
  Overdrawn: new (by: number) => Error;
};

const work = (how: string) => ({ workflowId: "doWork", params: { howItGoes: how } });

/** A branch is always a generator, so that TypeScript gets to the steps in their order. */
async function* branch(steps: () => Steps): Steps {
  return yield* steps();
}

export function branchWorkflows({ call, Desk, payment, told, Overdrawn }: Tools): Record<string, any> {
  /** Undoes something with a step of its own when the execution is cancelled. */
  async function* undone(step: any, name: string, steps: () => Steps): Steps {
    try {
      return yield* steps();
    } catch (err) {
      if (err instanceof WorkflowCancelledError) yield* step.run(`undo-${name}`, () => void call(`undo ${name}`));
      throw err;
    }
  }

  return {
    /** Three waits, and a long delay that shows what still wakes the execution. */
    firstOf: workflow(async function* (step: any): Steps {
      const desk = step.store(Desk, { id: "7" });
      const first = yield* step.race("first", [
        branch(() => step.delay("give-up", 500)),
        branch(() => desk.when("approved", (state: any) => state.approved)),
        branch(() => desk.take("take", (state: any) => state.inbox[0], (draft: any) => void draft.inbox.shift())),
      ]);
      yield* step.run("tell", () => void call(`tell ${first.index}`));
      yield* step.delay("after", 5_000);
      return `${first.index} ${first.value}`;
    }),
    /** One wait that is the last branch, for deliveries of one step. */
    lastWaits: workflow(async function* (step: any, event: any): Steps {
      const { kind, script } = event.params;
      const desk = step.store(Desk, { id: "7" });
      const first = yield* step.race("first", [
        branch(() => step.delay("give-up", 500)),
        branch(async function* () {
          yield* step.run("begin", () => void call("begin"));
          if (kind === "when") return yield* desk.when("by", (state: any) => state.by);
          if (kind === "take") return yield* desk.take("item", (state: any) => state.inbox[0], (draft: any) => void draft.inbox.shift());
          if (kind === "call") return yield* told(step.call("work", work("waits")));
          return yield* payment(step, "pay", "7", script);
        }),
      ]);
      yield* step.delay("after", 5_000);
      return `${first.index} ${first.value}`;
    }),
    /** One branch writes what another one waits for, next to a child and a payment. */
    together: workflow(async function* (step: any, event: any): Steps {
      const { how, script } = event.params;
      const desk = step.store(Desk);
      const parts = yield* step.all("parts", [
        branch(async function* () {
          yield* step.delay("pause", 100);
          const { version } = yield* desk.update("approve", (draft: any) => {
            draft.approved = true;
            draft.by = "self";
          });
          return version;
        }),
        branch(() => desk.when("by", (state: any) => state.by)),
        branch(() => told(step.call("work", work(how)))),
        branch(() => payment(step, "pay", event.executionId, script)),
      ]);
      const got = yield* desk.get("last");
      return [...parts, got.version].join(", ");
    }),
    /** A branch fails while the others wait, and the workflow cleans up. */
    failsBeside: workflow(async function* (step: any, event: any): Steps {
      const desk = step.store(Desk, { id: "7" });
      yield* desk.update("open", (draft: any) => void draft.inbox.push("open"));
      try {
        yield* step.all("parts", [
          branch(async function* () {
            yield* step.delay("pause", 300);
            yield* desk.update("refuse", () => {
              throw new Overdrawn(7);
            });
          }),
          branch(() => desk.when("approved", (state: any) => state.approved)),
          branch(() => step.call("work", work("waits"))),
          branch(() => payment(step, "pay", "7", event.params.script)),
        ]);
      } catch (err) {
        if (!(err instanceof Overdrawn)) throw err;
        yield* desk.update("close", (draft: any) => void (draft.by = "nobody"));
      }
      yield* step.delay("after", 5_000);
      return "closed";
    }),
    /** Waits in nested branches, with cleanup in each of them. */
    nested: workflow(async function* (step: any, event: any): Steps {
      const desk = step.store(Desk, { id: "7" });
      try {
        const [won, paid] = yield* step.all("both", [
          branch(() =>
            step.race("inner", [
              branch(() => undone(step, "when", () => desk.when("by", (state: any) => state.by, { deadline: event.params.deadline }))),
              branch(() =>
                step.all("deep", [
                  branch(() => undone(step, "work", () => told(step.call("work", work("waits"))))),
                  branch(() => undone(step, "long", () => branch(() => step.delay("long", 1_500)))),
                ])
              ),
            ])
          ),
          branch(() => undone(step, "pay", () => payment(step, "pay", "7", event.params.script))),
        ]);
        const got = won.index === 0 ? (won.value.status === "matched" ? won.value.value : "late") : won.value[0];
        return `${won.index} ${got} ${paid}`;
      } catch (err) {
        if (err instanceof WorkflowCancelledError) {
          yield* step.all("undo", [
            branch(() => desk.update("undo-desk", (draft: any) => void draft.inbox.push("undone"))),
            branch(() => step.start("undo-child", work("ok"), { detached: true })),
          ]);
        }
        throw err;
      }
    }),
    /** A graph whose nodes start a child and take the first news about it. */
    news: workflow(async function* (step: any, event: any): Steps {
      const desk = step.store(Desk, { id: "7" });
      const first = yield* step.dag("news", (node: any) => {
        const sent = node("sent", () => step.start("send", work("waits")));
        const opened = node("opened", () => desk.update("open", (draft: any) => void draft.inbox.push("open")));
        return node("first", [sent, opened], ([{ executionId }]: any[]) =>
          step.race("ways", [
            branch(() => desk.when("approved", (state: any) => state.approved)),
            branch(() => told(step.join("done", executionId))),
            branch(() => step.delay("ten", event.params.patience)),
            branch(() => payment(step, "pay", "7", event.params.script)),
          ])
        );
      });
      yield* step.delay("after", 5_000);
      return `${first.index} ${first.value}`;
    }),
    /** Two branches wait for one child, and two for one payment. */
    pairs: workflow(async function* (step: any, event: any): Steps {
      const { executionId } = yield* step.start("start", work("waits"));
      const got = yield* step.all("pairs", [
        branch(() => told(step.join("a", executionId))),
        branch(() => told(step.join("b", executionId))),
        branch(() => payment(step, "pay-a", "7", event.params.script)),
        branch(async function* () {
          yield* step.delay("pause", 2_000);
          return yield* payment(step, "pay-b", "7", event.params.script);
        }),
      ]);
      return got.join(", ");
    }),
    /** Workers of both languages run it at the same time. */
    sharesState: workflow(async function* (step: any): Steps {
      const desk = step.store(Desk);
      const who = yield* step.run("who-1", () => "t");
      const [second, item, child, first] = yield* step.all("all", [
        branch(async function* () {
          yield* step.delay("pause", 15);
          yield* desk.update("push", (draft: any) => void draft.inbox.push("x"));
          return yield* step.run("who-2", () => "t");
        }),
        branch(() => desk.take("take", (state: any) => state.inbox[0], (draft: any) => void draft.inbox.shift())),
        branch(() => told(step.call("work", work("ok")))),
        branch(() => step.race("race", [branch(() => step.delay("short", 10)), branch(() => desk.when("never", (state: any) => state.approved))])),
      ]);
      const { state, version } = yield* desk.get("last");
      const last = yield* step.run("who-3", () => "t");
      return `${who}${second}${last} ${item} ${child} ${first.index} ${state.inbox.length} ${version}`;
    }),
  };
}

export function branchScenes(START: number): any[] {
  const one = (workflowId: string, params?: Record<string, unknown>) => [{ workflowId, id: "x", params }];
  const push = (arg: string) => ({ store: "push", id: "7", arg });
  const approve = { store: "approve", id: "7", arg: "ann" };
  const passes = (ms: number) => ({ passes: ms });

  const whole = (scene: any) => ({ ...scene, whole: true });

  return [
    {
      name: "a race of waits handed over after every step",
      starts: one("firstOf"),
      ends: "0 undefined",
    },
    ...[0, 1, 2, 3].flatMap((n) => [
      {
        name: `a crash in delivery ${n} while registering two store waits`,
        starts: one("firstOf"),
        before: { [n]: [{ dies: true }] },
        ends: "0 undefined",
      },
      {
        name: `approval after a crash in delivery ${n} while registering two store waits`,
        starts: one("firstOf"),
        before: { [n]: [{ dies: true }], [n + 1]: [approve] },
        ends: n === 1 ? "0 undefined" : "1 true",
      },
      {
        name: `an item after a crash in delivery ${n} while registering two store waits`,
        starts: one("firstOf"),
        before: { [n]: [{ dies: true }], [n + 1]: [push("a")] },
        ends: n === 1 || n === 2 ? "0 undefined" : "2 a",
      },
      {
        name: `approval and an item after a crash in delivery ${n} while registering two store waits`,
        starts: one("firstOf"),
        before: { [n]: [{ dies: true }], [n + 1]: [approve, push("a")] },
        ends: n === 1 ? "0 undefined" : "1 true",
      },
      {
        name: `approval and an item after 600 ms in delivery ${n} while registering two store waits`,
        starts: one("firstOf"),
        before: { [n]: [approve, push("a"), passes(600)] },
        ends: n === 1 ? "0 undefined" : "1 true",
      },
      {
        name: `consecutive crashes from delivery ${n} while registering two store waits`,
        starts: one("firstOf"),
        before: { [n]: [{ dies: true }], [n + 1]: [{ dies: true }], [n + 2]: [push("a")] },
        ends: n === 1 || n === 2 ? "0 undefined" : "2 a",
      },
    ]),
    whole({ name: "a race of waits that a delay wins", starts: one("firstOf"), ends: '\\"0 undefined\\"' }),
    whole({ name: "a race of waits that a store ends", starts: one("firstOf"), before: { 1: [approve] }, ends: '\\"1 true\\"' }),
    whole({ name: "a race of waits that an item ends", starts: one("firstOf"), before: { 1: [push("a")] }, ends: '\\"2 a\\"' }),
    whole({
      name: "a change of a store after its race",
      starts: one("firstOf"),
      before: { 2: [approve, push("a")] },
      ends: '\\"0 undefined\\"',
    }),
    whole({
      name: "a wait that is over together with a delay",
      starts: one("firstOf"),
      before: { 1: [approve, passes(600)] },
      ends: '\\"1 true\\"',
    }),
    whole({
      name: "a change that ends no wait in a race",
      starts: one("firstOf"),
      before: { 1: [{ store: "delete", id: "7" }], 2: [push("a")] },
      ends: '\\"2 a\\"',
    }),
    ...["when", "take", "call"].map((kind) => ({
      name: `a ${kind} that loses against a delay`,
      starts: one("lastWaits", { kind, script: "" }),
      ends: '\\"0 undefined\\"',
    })),
    { name: "an effect that loses against a delay", starts: one("lastWaits", { kind: "pay", script: "uuu" }), ends: '\\"0 undefined\\"' },
    { name: "an effect that wins against a delay", starts: one("lastWaits", { kind: "pay", script: "o" }), ends: "ch-7" },
    {
      name: "an effect that is settled while it loses",
      starts: one("lastWaits", { kind: "pay", script: "uuu" }),
      before: { 3: [{ settles: "7", paid: "7" }, passes(600)] },
      ends: "completed",
    },
    {
      name: "a when that is over together with a delay",
      starts: one("lastWaits", { kind: "when", script: "" }),
      before: { 3: [approve, passes(600)] },
      ends: '\\"1 ann\\"',
    },
    ...[0, 1, 2, 3].flatMap((n) =>
      ["when", "take", "call", "pay"].flatMap((kind) => [
        {
          name: `a worker dies in delivery ${n} of a race with a ${kind}`,
          starts: one("lastWaits", { kind, script: "uuno" }),
          before: { [n]: [{ dies: true }] },
          ends: "completed",
        },
        {
          name: `a cancellation before delivery ${n} of a race with a ${kind}`,
          starts: one("lastWaits", { kind, script: "uus" }),
          before: { [n]: [{ cancel: "x" }] },
          ends: "cancelled",
        },
      ])
    ),
    ...[0, 1, 2, 3].flatMap((n) =>
      ["when", "take"].map((kind) => ({
        name: `a ready ${kind} after a worker dies in delivery ${n} of a race`,
        starts: one("lastWaits", { kind, script: "" }),
        before: { [n]: [{ dies: true }], [n + 1]: [kind === "when" ? approve : push("a")] },
        ends: n === 1 || n === 2 ? "0 undefined" : kind === "when" ? "1 ann" : "1 a",
      }))
    ),
    ...["ok", "waits", "fails"].flatMap((how) =>
      ["o", "uuno", "d", "us"].flatMap((script) =>
        whole({ name: `a store, a child that ${how} and a payment ${script} together`, starts: one("together", { how, script }), ends: "completed" })
      )
    ),
    ...[1, 2, 3].flatMap((n) =>
      whole({
        name: `a worker dies in delivery ${n} of four branches`,
        starts: one("together", { how: "waits", script: "uuno" }),
        before: { [n]: [{ dies: true }] },
        ends: "completed",
      })
    ),
    ...["o", "uuu", "d"].flatMap((script) =>
      whole({ name: `a failure next to three waits and a payment ${script}`, starts: one("failsBeside", { script }), ends: "completed" })
    ),
    whole({
      name: "waits that are over after a failure",
      starts: one("failsBeside", { script: "uuu" }),
      before: { 4: [approve, { settles: "7", paid: "7" }] },
      ends: "closed",
    }),
    ...[START + 400, START + 9_000].flatMap((deadline) =>
      ["o", "uus"].flatMap((script) =>
        whole({ name: `nested waits until ${deadline - START} with a payment ${script}`, starts: one("nested", { deadline, script }), ends: "completed" })
      )
    ),
    whole({
      name: "a nested wait that a store ends",
      starts: one("nested", { deadline: START + 9_000, script: "uus" }),
      before: { 1: [approve] },
      ends: "0 ann ch-7",
    }),
    ...[0, 1, 2, 3, 4, 5, 6].flatMap((n) =>
      whole({
        name: `a cancellation before delivery ${n} of nested waits`,
        starts: one("nested", { deadline: START + 4_000, script: "uuuus" }),
        before: { [n]: [{ cancel: "x" }] },
        ends: "cancelled",
      })
    ),
    whole({
      name: "a cancellation when a nested wait is over",
      starts: one("nested", { deadline: START + 9_000, script: "uuuus" }),
      before: { 1: [approve, { cancel: "x" }] },
      ends: "cancelled",
    }),
    whole({
      name: "a cancellation when all nested waits are over",
      starts: one("nested", { deadline: START + 9_000, script: "uuuus" }),
      before: { 2: [approve, { settles: "7", paid: "7" }, passes(5_000), { cancel: "x" }] },
      ends: "cancelled",
    }),
    whole({ name: "a graph in which a child ends first", starts: one("news", { script: "uuuuuu", patience: 3_000 }), ends: "1 waits 951" }),
    whole({ name: "a graph in which a delay ends first", starts: one("news", { script: "uuuuuu", patience: 200 }), ends: "2 undefined" }),
    whole({ name: "a graph in which a payment ends first", starts: one("news", { script: "o", patience: 200 }), ends: "3 ch-7" }),
    whole({
      name: "a graph in which a store ends first",
      starts: one("news", { script: "uuuuuu", patience: 3_000 }),
      before: { 1: [approve] },
      ends: "0 true",
    }),
    ...["o", "uus", "d"].flatMap((script) =>
      whole({ name: `two joins of one child and two payments ${script} with one ID`, starts: one("pairs", { script }), ends: "completed" })
    ),
  ];
}
