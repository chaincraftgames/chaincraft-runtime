// ---------------------------------------------------------------------------
// Per-player turn hooks: onTurnStart / onTurnEnd run in each acting player's
// own turn queue with that player as the actor, whatever the grammar is.
// ---------------------------------------------------------------------------

import type { ActionDef, CompiledGameModule, FlowNode, Grammar, TurnHooks } from "#chaincraft/types.js";
import { GameController } from "#chaincraft/api/game-controller.js";
import { createHighCardModule } from "../../host/fixtures/high-card.js";

const PLAYERS = ["alice", "bob"];

type LoopFields = { count: number } | { endCondition: (session: unknown, actorId?: string) => boolean; checkAfter: "turn" };

/** One confirm input; the effect logs `act:<actor>`. */
const act: ActionDef = {
  id: "act",
  label: "Act",
  description: "Confirm once.",
  segments: [
    {
      inputs: [{ id: "confirm", type: { kind: "boolean" } }],
      effects: [{ kind: "record", tag: "act" }],
    },
  ],
};

const rec = (tag: string) => [{ kind: "record", tag }];

const HOOKS: TurnHooks = { onTurnStart: rec("start"), onTurnEnd: rec("end") };

/** Logs `<tag>:<actorId>` (actorId is null for effects with no actor). */
function buildModule(log: string[], grammar: Grammar, hooks: TurnHooks | null, loop: LoopFields): CompiledGameModule {
  const base = createHighCardModule();
  const flow: FlowNode = {
    kind: "game",
    id: "root",
    children: [
      {
        kind: "loop",
        id: "rounds",
        label: "Rounds",
        ...(loop as object),
        children: [
          {
            kind: "turn",
            id: "acting",
            label: "Acting",
            ordering: { kind: "round-robin" },
            grammar,
            ...(hooks && { hooks }),
          },
        ],
      },
    ],
  } as FlowNode;
  return {
    ...base,
    actions: { act },
    effects: {
      ...base.effects,
      record: {
        kind: "effect-executor",
        execute: async (_session, ctx) => {
          log.push(`${ctx.effectDef.tag}:${ctx.actorId}`);
        },
      },
    },
    flow,
  };
}

async function started(grammar: Grammar, hooks: TurnHooks | null = HOOKS, loop: LoopFields = { count: 1 }) {
  const log: string[] = [];
  const controller = new GameController(buildModule(log, grammar, hooks, loop));
  await controller.init("turn-hooks", PLAYERS);
  return { controller, log };
}

const confirm = (c: GameController, playerId: string) => c.processAction({ playerId, value: true });
const choose = (c: GameController, playerId: string) =>
  c.processAction({ playerId, value: { kind: "act", actionId: "act" } });
const pass = (c: GameController, playerId: string) => c.processAction({ playerId, value: { kind: "pass" } });

describe("turn hooks — onTurnStart / onTurnEnd", () => {
  it("runs onTurnStart before the player's first prompt and onTurnEnd after their last action, once per seat", async () => {
    const { controller, log } = await started({ kind: "action", ref: "act" });

    expect(log).toEqual(["start:alice"]);
    expect(controller.promptFor("alice")).toBeDefined();
    expect(controller.promptFor("bob")).toBeUndefined();

    await confirm(controller, "alice");
    expect(log).toEqual(["start:alice", "act:alice", "end:alice", "start:bob"]);
    expect(controller.promptFor("bob")).toBeDefined();

    await confirm(controller, "bob");
    expect(log).toEqual(["start:alice", "act:alice", "end:alice", "start:bob", "act:bob", "end:bob"]);
    expect(controller.isComplete).toBe(true);
  });

  it("runs onTurnEnd when the player passes a passable choice", async () => {
    const { controller, log } = await started({ kind: "choice", actions: ["act"], passable: true });

    await pass(controller, "alice");

    expect(log).toEqual(["start:alice", "end:alice", "start:bob"]);
  });

  it("runs onTurnEnd once, after the pass, under repeat until-pass with several actions", async () => {
    const { controller, log } = await started({
      kind: "repeat",
      body: { kind: "choice", actions: ["act"] },
      count: "until-pass",
    });

    for (let i = 0; i < 2; i++) {
      await choose(controller, "alice");
      await confirm(controller, "alice");
    }
    expect(log).toEqual(["start:alice", "act:alice", "act:alice"]);

    await pass(controller, "alice");
    expect(log).toEqual(["start:alice", "act:alice", "act:alice", "end:alice", "start:bob"]);
  });

  it("runs onTurnEnd after the last step of a sequence", async () => {
    const { controller, log } = await started({ kind: "sequence", actions: ["act", "act"] });

    await confirm(controller, "alice");
    expect(log).toEqual(["start:alice", "act:alice"]);

    await confirm(controller, "alice");
    expect(log).toEqual(["start:alice", "act:alice", "act:alice", "end:alice", "start:bob"]);
  });

  it("runs onTurnEnd before a checkAfter: turn end condition is evaluated", async () => {
    const log: string[] = [];
    const loop: LoopFields = {
      endCondition: (_session, actorId) => log.includes(`end:${actorId}`),
      checkAfter: "turn",
    };
    const controller = new GameController(buildModule(log, { kind: "action", ref: "act" }, HOOKS, loop));
    await controller.init("turn-hooks", PLAYERS);

    await confirm(controller, "alice");

    expect(log).toEqual(["start:alice", "act:alice", "end:alice"]);
    expect(controller.isComplete).toBe(true);
  });

  it("does not re-run onTurnStart when the player undoes back to the action choice", async () => {
    const { controller, log } = await started({ kind: "choice", actions: ["act"], passable: true });

    await choose(controller, "alice");
    expect(controller.canUndo("alice")).toBe(true);
    await controller.undo("alice");
    expect(log).toEqual(["start:alice"]);

    await pass(controller, "alice");
    expect(log).toEqual(["start:alice", "end:alice", "start:bob"]);
  });

  it("leaves onEnter and onComplete unchanged: once per node, no actor", async () => {
    const { controller, log } = await started(
      { kind: "action", ref: "act" },
      { ...HOOKS, onEnter: rec("enter"), onComplete: rec("complete") },
    );

    await confirm(controller, "alice");
    await confirm(controller, "bob");

    expect(log).toEqual([
      "enter:null",
      "start:alice",
      "act:alice",
      "end:alice",
      "start:bob",
      "act:bob",
      "end:bob",
      "complete:null",
    ]);
  });

  it("runs only the actions when the node declares no turn hooks", async () => {
    const { controller, log } = await started({ kind: "action", ref: "act" }, null);

    await confirm(controller, "alice");
    await confirm(controller, "bob");

    expect(log).toEqual(["act:alice", "act:bob"]);
  });
});
