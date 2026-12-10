import type { GameConfig, GameSession, GameState, InventoryConfig } from "#chaincraft/types.js";
import type { EngineInput, GameExecutionState } from "#chaincraft/orchestration/types.js";
import { resolveOptions } from "#chaincraft/orchestration/options.js";
import { getAnswerRejectionReason } from "#chaincraft/orchestration/input-check.js";
import { executeMove } from "#chaincraft/effects/move.js";
import { createEmptyInventoryData, getInventory } from "#chaincraft/inventory/index.js";
import { createSeededRng } from "#chaincraft/rng/seeded.js";
import { GameEventEmitter } from "#chaincraft/events/emitter.js";

const grid = (scope: "game" | "player", rows: number, columns: number, extra: Partial<InventoryConfig> = {}): InventoryConfig => ({
  structure: "grid",
  scope,
  visibility: "always",
  countVisibility: "always",
  accepts: ["unit"],
  gridDimensions: { rows, columns },
  ...extra,
});

const config: GameConfig = {
  inventories: {
    board: grid("game", 2, 3),
    colBoard: grid("game", 2, 2, { gridOrder: "col-major" }),
    bench: grid("player", 1, 2),
    reserve: { structure: "none", scope: "game", visibility: "always", countVisibility: "always", accepts: ["unit"] },
    "game:unassigned": { structure: "none", scope: "game", visibility: "never", countVisibility: "never", accepts: ["unit"] },
  },
  gamepieceTypes: { unit: { category: "token", properties: {} } },
  gameProperties: {},
  playerProperties: {},
  playerCount: { min: 2, max: 2 },
};

const unit = (ownerId: string) => ({
  typeId: "unit", ownerId, properties: {}, faceUp: true, exhausted: false, visibleTo: null,
});

function makeSession(): GameSession {
  const state: GameState = {
    gameProperties: {},
    gameInventories: {
      board: createEmptyInventoryData("grid", config.inventories.board),
      colBoard: createEmptyInventoryData("grid", config.inventories.colBoard),
      reserve: { structure: "none", pieceIds: ["r1"] },
      "game:unassigned": { structure: "none", pieceIds: [] },
    },
    players: {
      p1: { roles: [], properties: {}, inventories: { bench: createEmptyInventoryData("grid", config.inventories.bench) } },
      p2: { roles: [], properties: {}, inventories: { bench: createEmptyInventoryData("grid", config.inventories.bench) } },
    },
    gamepieces: { u1: unit("game"), u2: unit("game"), r1: unit("game") },
  };
  return {
    gameId: "g", specId: "s", config, state, players: ["p1", "p2"], outbox: [],
    rng: createSeededRng(1), events: new GameEventEmitter(), _inventoryCache: new Map(),
  };
}

const execState = (session: GameSession) => ({ session }) as GameExecutionState;

const positionInput = (inventory: string, extra: Partial<EngineInput> = {}, fromPlayer?: "actor" | { param: string }): EngineInput => ({
  id: "cell",
  type: { kind: "inventory-position", inventory, ...(fromPlayer && { fromPlayer }) },
  ...extra,
}) as EngineInput;

function place(session: GameSession, inventory: string, row: number, col: number, pieceId: string, playerId?: string): void {
  getInventory(session, inventory, playerId)!.add(pieceId, { kind: "grid-cell", row, col });
}

describe("resolveOptions — inventory-position", () => {
  it("lists every cell of an empty game-scoped grid in row-major order", () => {
    expect(resolveOptions(execState(makeSession()), positionInput("board"), "p1", {})).toEqual([
      "0:0", "0:1", "0:2", "1:0", "1:1", "1:2",
    ]);
  });

  it("follows the grid's configured order", () => {
    expect(resolveOptions(execState(makeSession()), positionInput("colBoard"), "p1", {})).toEqual([
      "0:0", "1:0", "0:1", "1:1",
    ]);
  });

  it("includes occupied cells; filtering them is the compiled validate's job", () => {
    const session = makeSession();
    place(session, "board", 0, 1, "u1");
    expect(resolveOptions(execState(session), positionInput("board"), "p1", {})).toHaveLength(6);
  });

  it("applies validate per cell with the candidate in inputs", () => {
    const session = makeSession();
    place(session, "board", 0, 1, "u1");
    const seen: unknown[] = [];
    const input = positionInput("board", {
      validate: (s, _actor, inputs) => {
        seen.push(inputs.cell);
        return (getInventory(s, "board") as any).toJSON().cells[inputs.cell as string] === null;
      },
    });
    const options = resolveOptions(execState(session), input, "p1", {});
    expect(options).toEqual(["0:0", "0:2", "1:0", "1:1", "1:2"]);
    expect(seen).toHaveLength(6);
  });

  it("resolves a player-scoped grid against the actor", () => {
    const session = makeSession();
    place(session, "bench", 0, 0, "u1", "p1");
    const options = resolveOptions(execState(session), positionInput("bench"), "p2", {});
    expect(options).toEqual(["0:0", "0:1"]);
  });

  it("resolves a player-scoped grid against fromPlayer { param }", () => {
    const input = positionInput("bench", {}, { param: "owner" });
    expect(resolveOptions(execState(makeSession()), input, "p1", { owner: "p2" })).toEqual(["0:0", "0:1"]);
    expect(() => resolveOptions(execState(makeSession()), input, "p1", {})).toThrow(/owner/);
  });

  it("has no list for a player-scoped grid with no actor", () => {
    expect(resolveOptions(execState(makeSession()), positionInput("bench"), undefined, {})).toBeUndefined();
  });

  it("has no list for a non-grid inventory", () => {
    expect(resolveOptions(execState(makeSession()), positionInput("reserve"), "p1", {})).toBeUndefined();
  });
});

describe("answer check — inventory-position", () => {
  const session = makeSession();
  const input = positionInput("board");
  const options = resolveOptions(execState(session), input, "p1", {});
  const check = (value: unknown) =>
    getAnswerRejectionReason(input, options, value, { session, actorId: "p1", collected: {} })?.reason;

  it("accepts an offered cell", () => {
    expect(check("1:2")).toBeUndefined();
  });

  it("rejects cells outside the grid, malformed keys and non-strings", () => {
    for (const value of ["2:0", "0:3", "a:b", "01:0", { kind: "grid-cell", row: 0, col: 0 }, 0, undefined]) {
      expect(check(value)).toBe("not in allowed options");
    }
  });

  it("rejects a cell the filter excluded", () => {
    const filtered = positionInput("board", { validate: (_s, _a, inputs) => inputs.cell !== "0:0" });
    const offered = resolveOptions(execState(session), filtered, "p1", {});
    expect(
      getAnswerRejectionReason(filtered, offered, "0:0", { session, actorId: "p1", collected: {} })?.reason,
    ).toBe("not in allowed options");
  });
});

describe("executeMove — grid positions from { param }", () => {
  const moveDef = (from: object, at: object, toInventory = "board") => ({
    kind: "move",
    from,
    to: { inventory: toInventory, at },
  });
  const cells = (session: GameSession, inventory = "board", playerId?: string) =>
    (getInventory(session, inventory, playerId) as any).toJSON().cells as Record<string, string | null>;

  it("places a piece from a non-grid inventory into the answered cell", async () => {
    const session = makeSession();
    await executeMove(session, {
      actorId: "p1",
      actionInputs: { cell: "1:2" },
      effectDef: moveDef({ inventory: "reserve", select: "all" }, { param: "cell" }),
    } as any);
    expect(cells(session)["1:2"]).toBe("r1");
  });

  it("moves a piece between cells of the same grid", async () => {
    const session = makeSession();
    place(session, "board", 0, 0, "u1");
    await executeMove(session, {
      actorId: "p1",
      actionInputs: { cell: "1:1" },
      effectDef: moveDef({ inventory: "board", select: { id: "u1" } }, { param: "cell" }),
    } as any);
    expect(cells(session)["0:0"]).toBeNull();
    expect(cells(session)["1:1"]).toBe("u1");
  });

  it("emits piece:moved with numeric from and to positions of the same type", async () => {
    const session = makeSession();
    place(session, "board", 0, 0, "u1");
    const changes: any[] = [];
    session.events.on("state:change", (e: any) => changes.push(e.change));
    await executeMove(session, {
      actorId: "p1",
      actionInputs: { cell: "1:1" },
      effectDef: moveDef({ inventory: "board", select: { id: "u1" } }, { param: "cell" }),
    } as any);
    const moved = changes.find((c) => c.kind === "piece:moved");
    expect(moved.from.position).toEqual({ kind: "grid-cell", row: 0, col: 0 });
    expect(moved.to.position).toEqual({ kind: "grid-cell", row: 1, col: 1 });
  });

  it("places into a player-scoped grid", async () => {
    const session = makeSession();
    await executeMove(session, {
      actorId: "p2",
      actionInputs: { cell: "0:1" },
      effectDef: moveDef({ inventory: "reserve", select: "all" }, { param: "cell" }, "bench"),
    } as any);
    expect(cells(session, "bench", "p2")["0:1"]).toBe("r1");
  });

  it("throws on a malformed cell key", async () => {
    const session = makeSession();
    await expect(
      executeMove(session, {
        actorId: "p1",
        actionInputs: { cell: "top-left" },
        effectDef: moveDef({ inventory: "reserve", select: "all" }, { param: "cell" }),
      } as any),
    ).rejects.toThrow(/row:col/);
  });

  it("moves a piece from a player-scoped grid to a game-scoped grid", async () => {
    const session = makeSession();
    place(session, "bench", 0, 0, "u1", "p1");
    const changes: any[] = [];
    session.events.on("state:change", (e: any) => changes.push(e.change));
    await executeMove(session, {
      actorId: "p1",
      actionInputs: { cell: "1:2" },
      effectDef: moveDef({ inventory: "bench", select: { id: "u1" } }, { param: "cell" }),
    } as any);
    expect(cells(session, "bench", "p1")["0:0"]).toBeNull();
    expect(cells(session)["1:2"]).toBe("u1");
    const moved = changes.find((c) => c.kind === "piece:moved");
    expect(moved.from).toEqual({
      inventory: { inventoryId: "bench", ownerId: "p1" },
      position: { kind: "grid-cell", row: 0, col: 0 },
    });
    expect(moved.to.position).toEqual({ kind: "grid-cell", row: 1, col: 2 });
  });

  it("moves a piece from one player's grid to another player's grid and changes its owner", async () => {
    const session = makeSession();
    place(session, "bench", 0, 0, "u1", "p1");
    const changes: any[] = [];
    session.events.on("state:change", (e: any) => changes.push(e.change));
    await executeMove(session, {
      actorId: "p1",
      actionInputs: { cell: "0:1", other: "p2" },
      effectDef: {
        kind: "move",
        from: { inventory: "bench", select: { id: "u1" } },
        to: { inventory: "bench", player: { param: "other" }, at: { param: "cell" } },
      },
    } as any);
    expect(cells(session, "bench", "p1")["0:0"]).toBeNull();
    expect(cells(session, "bench", "p2")["0:1"]).toBe("u1");
    expect(session.state.gamepieces.u1.ownerId).toBe("p2");
    const moved = changes.find((c) => c.kind === "piece:moved");
    expect(moved.from.inventory).toEqual({ inventoryId: "bench", ownerId: "p1" });
    expect(moved.to.inventory).toEqual({ inventoryId: "bench", ownerId: "p2" });
  });

  it("throws when the cell is occupied", async () => {
    const session = makeSession();
    place(session, "board", 0, 0, "u1");
    await expect(
      executeMove(session, {
        actorId: "p1",
        actionInputs: { cell: "0:0" },
        effectDef: moveDef({ inventory: "reserve", select: "all" }, { param: "cell" }),
      } as any),
    ).rejects.toThrow(/occupied/);
  });
});

describe("GridInventory.positionOf", () => {
  it("returns numeric row and col", () => {
    const session = makeSession();
    place(session, "board", 1, 2, "u1");
    expect(getInventory(session, "board")!.positionOf("u1")).toEqual({ kind: "grid-cell", row: 1, col: 2 });
  });

  it("returns undefined for a piece not on the grid", () => {
    expect(getInventory(makeSession(), "board")!.positionOf("u1")).toBeUndefined();
  });
});
