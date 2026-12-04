import { Logger } from "#chaincraft/logger.js";
import { EffectBus, PassiveTrigger } from "#chaincraft/effects/effect-bus.js";
// ---------------------------------------------------------------------------
// Entity reference types
// ---------------------------------------------------------------------------

/**
 * The kind of entity a ref-typed property references.
 * Matches the gamedef PropertyTypeSchema entity-ref kinds directly.
 */
export type RefType = "player-id" | "player-role-id" | "gamepiece-id";

/**
 * Branded string types for entity IDs — plain strings at runtime,
 * but TypeScript-distinguishable so resolver return types carry intent.
 */
declare const __playerIdBrand: unique symbol;
export type PlayerId = string & { readonly [__playerIdBrand]: void };

declare const __playerRoleIdBrand: unique symbol;
export type PlayerRoleId = string & { readonly [__playerRoleIdBrand]: void };

declare const __gamepieceIdBrand: unique symbol;
export type GamepieceId = string & { readonly [__gamepieceIdBrand]: void };

// ---------------------------------------------------------------------------
// Inventory data (serializable state)
// ---------------------------------------------------------------------------

export type InventoryStructure = "none" | "stack" | "line" | "grid" | "graph";

export type BagInventoryData = {
  structure: "none";
  pieceIds: string[];
};

export type StackInventoryData = {
  structure: "stack";
  pieceIds: string[];
};

export type LineInventoryData = {
  structure: "line";
  length?: number; // fixed-length line; add() throws when all slots are filled
  slots: (string | null)[];
};

export type GridInventoryData = {
  structure: "grid";
  order: "row-major" | "col-major";
  cells: Record<string, string | null>; // key: "row:col", insertion order determines fill sequence
};

export type GraphInventoryData = {
  structure: "graph";
  nodes: Record<string, string | null>; // key: nodeId
};

export type InventoryData =
  | BagInventoryData
  | StackInventoryData
  | LineInventoryData
  | GridInventoryData
  | GraphInventoryData;

// ---------------------------------------------------------------------------
// Inventory placement (for add/move-to operations)
// ---------------------------------------------------------------------------

export type InventoryPosition =
  | { kind: "stack-top" }
  | { kind: "stack-bottom" }
  | { kind: "stack-index"; index: number }
  | { kind: "line-index"; index: number }
  | { kind: "grid-cell"; row: string | number; col: string | number }
  | { kind: "graph-node"; nodeId: string };

// ---------------------------------------------------------------------------
// Selection mode (for query operations — what the Inventory interface uses)
// 'player-chooses' is handled by the flow runner / IO adapter layer, not here.
// ---------------------------------------------------------------------------

export type SelectionMode =
  | "top"
  | "bottom"
  | "random"
  | "all"
  | { id: string };

// ---------------------------------------------------------------------------
// Gamepiece
// ---------------------------------------------------------------------------

export type Gamepiece = {
  typeId: string;
  ownerId: string;
  properties: Record<string, unknown>;
  faceUp: boolean; // meaningful when type has hasFaceState: true
  faceValue?: number | string; // meaningful when type has faces; one entry of the type's face table
  orientationIndex?: number; // meaningful when type has orientationCount; range [0, orientationCount)
  exhausted: boolean; // meaningful when type has exhaustible: true
  visibleTo: string[] | "all" | null; // null = fall back to inventory default
  inventories?: Record<string, InventoryData>; // piece-scoped inventories
};

// ---------------------------------------------------------------------------
// Player state
// ---------------------------------------------------------------------------

export type PlayerState = {
  /** Role IDs currently held by this player. Managed by the engine; do not mutate directly. */
  roles: string[];
  properties: Record<string, unknown>;
  inventories: Record<string, InventoryData>;
};

// ---------------------------------------------------------------------------
// Game state (fully serializable — snapshot / on-chain commit target)
// ---------------------------------------------------------------------------

export type GameState = {
  gameProperties: Record<string, unknown>;
  gameInventories: Record<string, InventoryData>;
  players: Record<string, PlayerState>;
  gamepieces: Record<string, Gamepiece>;
};

// ---------------------------------------------------------------------------
// Branded base interfaces for generated typed state projections
//
// The compiler emits per-game interfaces extending these bases so that
// getGameState<T>, getPlayerState<T>, getPieceState<T> reject accidental
// misuse with unrelated types. The brand field is never set at runtime —
// it exists only to make the structural type system treat these as nominal.
// ---------------------------------------------------------------------------

declare const __brand: unique symbol;

/** Base for generated game-scoped state interfaces (e.g., RPSGameState). */
export interface GameStateBase {
  readonly [__brand]?: "GameState";
}

/** Base for generated player-scoped state interfaces (e.g., RPSPlayerState). */
export interface PlayerStateBase {
  readonly [__brand]?: "PlayerState";
}

/** Base for generated piece-scoped state interfaces (e.g., WeaponProperties). */
export interface GamepieceStateBase {
  readonly [__brand]?: "GamepieceState";
}

// ---------------------------------------------------------------------------
// RNG provider — pluggable entropy source for verifiable fairness
//
// The runtime never calls Math.random() directly. All randomness flows
// through an RngProvider injected into the GameSession at creation.
//
// Environments:
//   - Dev/test:   seeded PRNG (deterministic replays, reproducible tests)
//   - Production: commit-reveal or hash-chain backed provider
//   - On-chain:   replay with revealed seed — same PRNG, same outputs
//
// Effect executors (shuffle, roll, distribute with random select) and
// { random } property values call nextFloat() and apply their distribution logic on top.
// ---------------------------------------------------------------------------

export interface RngProvider {
  /** Returns a uniformly distributed float in [0, 1). */
  nextFloat(): number;
}

// ---------------------------------------------------------------------------
// GameSession — the live state container for one running game
//
// Holds all mutable state for a single game instance. Effect executors,
// the flow runner, and mechanic resolvers receive this as their handle.
// The typed state accessors below operate on the untyped Records inside
// this container, projecting them through the generated interfaces.
// ---------------------------------------------------------------------------

/**
 * Predicate function compiled from an infix condition expression.
 * Replaces JsonLogic for all flow conditions and player/piece filters.
 */
export type Predicate = (session: GameSession, actorId?: string) => boolean;

import type { GameEventEmitter } from "#chaincraft/events/emitter.js";

export type GameSession = {
  readonly gameId: string;
  readonly specId: string;
  readonly config: GameConfig;
  readonly state: GameState;
  readonly players: string[];
  readonly outbox: Message[];
  readonly rng: RngProvider;
  readonly events: GameEventEmitter;
  /**
   * Effect bus for named-effect intercept (passives/reactives).
   * Writable for testing only; production code should use the bus on the GameSession.
   */
  bus?: EffectBus;
  readonly logger?: Logger;
  /** Internal cache — do not access directly. Use getInventory(). */
  readonly _inventoryCache: Map<
    string,
    import("./inventory/Inventory.js").Inventory
  >;
};

export type Message = {
  /**
   * Player IDs who receive this message, resolved by the runtime at effect
   * execution time. Hosts deliver to exactly this list.
   */
  recipients: string[];
  content: string;
};

// ---------------------------------------------------------------------------
// Typed state accessors — see state/accessors.ts for implementations.
//
// Generated code uses these to read/write state with compile-time safety.
// At runtime the implementations validate mutability, min/max, enum
// membership, and throw StateAccessError for the LLM repair loop.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Game config (immutable, derived from spec at init time)
// ---------------------------------------------------------------------------

export type InventoryConfig = {
  structure: InventoryStructure;
  scope: "game" | "player" | "team" | "piece";
  visibility: "always" | "revealed" | "owner" | "never" | "top-revealed";
  /** Controls count visibility independently from piece visibility. */
  countVisibility: "always" | "owner" | "never";
  accepts: string[];
  capacity?: { min?: number; max?: number };
  gridDimensions?: { rows: number; columns: number };
  gridOrder?: "row-major" | "col-major";
  lineLength?: number;
  role?: string;
};

/**
 * Visibility for gamepiece properties. Mirrors PropertyVisibilitySchema in gamedef.
 *   always   — visible to all players regardless of face state (e.g. card-back set symbol)
 *   revealed — visible to all when the piece is face-up; hidden when face-down (e.g. card rank)
 *   owner    — visible only to the player who owns the piece
 *   never    — engine-tracked only; never shown to any player (e.g. internal flags)
 */
export type GamepiecePropertyVisibility =
  | "always"
  | "revealed"
  | "owner"
  | "never";

/**
 * Visibility for player- and game-scoped state properties.
 *   public    — visible to all players (e.g. score, health)
 *   private   — visible only to the owning player (e.g. secret bid, hidden hand value)
 *   same-role — visible to players who share a role (e.g. team-scoped collaboration state)
 *   never     — engine-tracked only; never shown to any player
 */
export type StatePropertyVisibility =
  | "public"
  | "private"
  | "same-role"
  | "never";

export type PropertyConfig = {
  mutable: boolean;
  min?: number;
  max?: number;
  enumValues?: string[];
  computed?: ComputedPropertyConfig;
  /** When set, set-state validates that written values are valid entity IDs of this kind. */
  refType?: RefType;
  /** For player/game properties. Defaults to 'public' if omitted. */
  visibility?: StatePropertyVisibility;
};

export type GamepiecePropertyConfig = {
  mutable: boolean;
  min?: number;
  max?: number;
  enumValues?: string[];
  /** Defaults to 'always' if omitted. */
  visibility?: GamepiecePropertyVisibility;
};

/**
 * Configuration for a computed (derived) property. When present on a
 * PropertyConfig, the property is read-only and its value is evaluated
 * lazily from inventory/piece state on every read.
 */
export type ComputedPropertyConfig = {
  inventory: string;
  ofType?: string;
  property?: string;
  aggregate: "count" | "exists" | "sum" | "min" | "max";
};

export type GamepieceTypeConfig = {
  category: "card" | "token" | "dice" | "tile" | "board";
  properties: Record<string, GamepiecePropertyConfig>;
  hasFaceState?: boolean;
  exhaustible?: boolean;
  /** Face table; a roll picks one entry uniformly (repeats weight a face). Compiler expands faceCount into this. */
  faces?: (number | string)[];
  /** Shorthand for faces [1..faceCount]; kept for hand-built configs. */
  faceCount?: number;
  orientationCount?: number;
  inventorySlots?: string[];
};

export type RoleVisibility = "public" | "hidden";

export type GameConfig = {
  inventories: Record<string, InventoryConfig>;
  gamepieceTypes: Record<string, GamepieceTypeConfig>;
  gameProperties: Record<string, PropertyConfig>;
  playerProperties: Record<string, PropertyConfig>;
  playerCount: { min: number; max: number };
  /** Valid role IDs from the players module. Used to validate player-role-id ref writes. */
  roles?: string[];
  /** Visibility per role ID. Roles not listed default to 'public'. */
  roleVisibility?: Record<string, RoleVisibility>;
};

// ---------------------------------------------------------------------------
// Effect context (execution-time, not persisted)
// ---------------------------------------------------------------------------

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type EffectContext<T = any> = {
  /** The player whose turn/action triggered this effect chain (null for game-level effects). */
  actorId: string | null;
  /** The player this effect iteration is currently targeting (set by executors that resolve PlayerTarget). */
  targetPlayerId?: string;
  /** The piece that triggered this effect (e.g. attacking creature); used for source.property.<id> refs. */
  sourcePieceId?: string;
  /** The piece currently being targeted in an update/iterate loop; used for target.property.<id> refs. */
  targetPieceId?: string;
  /** The state-write that fired this passive; used for trigger.<field> refs. Absent outside passives. */
  trigger?: TriggerContext;
  /** Action inputs from player submission, keyed by input id. */
  actionInputs: Record<string, unknown>;
  /** Resolved effect definition from the spec (the YAML node). */
  effectDef: T;
};

/** Facts about the triggering state-write, exposed to passive effects as `trigger.*` var paths. */
export type TriggerContext = {
  /** State path written, e.g. 'player.property.life'. */
  path: string;
  /** Value before the write. */
  previousValue: number;
  /** Value after the write (post-adjust/clamp). */
  newValue: number;
  /** newValue - previousValue (signed; negative for damage). */
  delta: number;
  direction: "increase" | "decrease";
  /** Player/piece whose property was written. */
  targetId: string;
};

/**
 * A simple (non-suspending) effect registration. Registered in
 * CompiledGameModule.effects for all deterministic effect kinds.
 */
export type EffectExecutor = {
  readonly kind: "effect-executor";
  execute: (session: GameSession, ctx: EffectContext) => Promise<void>;
};

/**
 * Outbound payload for the first phase of a suspending effect.
 * The engine assigns the requestId; buildRequest provides only
 * the kind-specific content. The result is delivered back via
 * group.collected[requestId] before consume() is called.
 */
export type SuspensionRequest =
  | { kind: "llm" }
  | { kind: "external-data"; source: string; query: Record<string, unknown> };

/**
 * A two-phase effect registration for effects that require a system
 * round-trip (llm-effect, external-data).
 *
 * Phase 1 — buildRequest: assembles and emits the outbound request from
 * current state and inputs. The engine suspends and assigns a requestId.
 *
 * Phase 2 — consume: called once the system response arrives, with the
 * result delivered via EffectContext.actionInputs[requestId]. Applies
 * the result to session state deterministically.
 */
export type SuspendingEffectExecutor = {
  readonly kind: "suspending-effect-executor";
  buildRequest(session: GameSession, ctx: EffectContext): SuspensionRequest;
  consume(
    session: GameSession,
    ctx: EffectContext,
    result: unknown,
  ): Promise<void>;
};

/**
 * Discriminated union of all effect registrations, keyed by effect kind
 * in CompiledGameModule.effects. Discriminant is the `kind` field.
 */
export type EffectRegistration = EffectExecutor | SuspendingEffectExecutor;

// ---------------------------------------------------------------------------
// Flow tree (mirrors gamedef flow module — compiled from YAML)
// ---------------------------------------------------------------------------

export type FlowNode = GameFlowNode | TurnFlowNode | LoopFlowNode;

export type GameFlowNode = {
  kind: "game";
  id: string;
  hooks?: FlowHooks;
  winConditions?: WinConditionDef[];
  children: FlowNode[];
};

/** Selects one player. Remaining kinds are on the turn-order roadmap. */
export type PlayerSelector = { kind: "state-ref"; path: string };

/**
 * How players are ordered and scheduled within a turn node.
 *
 * - round-robin: players act one at a time in seat/ranked/start order.
 *   `reversedPath` is a game state boolean path (default: 'game.property.turnOrderReversed')
 *   that flips direction when true — update it with the built-in `reverseTurnOrder` effect.
 * - simultaneous: all eligible players act at once (fork-join); outcomes hidden until join
 *   when `revealAtJoin` is true on the parent TurnFlowNode.
 * - single: exactly one player acts, chosen by a player selector.
 * - custom: escape hatch for game-specific resolver logic registered at startup.
 */
export type TurnOrdering =
  | {
      kind: "round-robin";
      /** First actor; defaults to seat 1. */
      start?: PlayerSelector;
      reversedPath?: string;
      roleIds?: string[];
      /** Sort eligible players by a property or inventory value before applying direction. */
      sort?: {
        by: { playerProperty: string } | { playerInventory: string };
        order: "ascending" | "descending";
      };
    }
  | { kind: "simultaneous"; roleIds?: string[] }
  | {
      kind: "single";
      actor: PlayerSelector;
    }
  | { kind: "custom"; resolverId: string };

export type TurnFlowNode = {
  kind: "turn";
  id: string;
  label: string;
  ordering: TurnOrdering;
  grammar: Grammar;
  /**
   * When true, effect outcomes are withheld from all players until every eligible
   * actor has completed their grammar (simultaneous reveal).
   * Only meaningful when ordering.kind is 'simultaneous'.
   */
  revealAtJoin?: boolean;
  hooks?: TurnHooks;
};

export type LoopFlowNode = {
  kind: "loop";
  id: string;
  label: string;
  /**
   * Exit when this predicate returns true. Checked when `checkAfter` says:
   * after each full iteration (no actor), or after each player's turn in any
   * descendant turn node (that player bound as actorId).
   */
  endCondition?: Predicate;
  /** When endCondition is evaluated. Defaults to 'iteration'. */
  checkAfter?: "iteration" | "turn";
  /**
   * Run exactly this many iterations then exit. Mutually exclusive with
   * endCondition; use count: 1 for a one-shot sequence of phases.
   */
  count?: number;
  /**
   * With checkAfter: 'turn', when endCondition fires the loop records the
   * triggering player and exits when that player is about to act again, so
   * every other player gets one more turn.
   */
  finalRound?: boolean;
  /** Write the current iteration count to this game state path after each onEnter. */
  writeIterationTo?: string;
  hooks?: FlowHooks;
  children: FlowNode[];
};

export type FlowHooks = {
  onEnter?: EffectRef[];
  onComplete?: EffectRef[];
};

/**
 * Turn nodes also run effects once per acting player, with that player as the actor:
 * `onTurnStart` before their first prompt, `onTurnEnd` after their grammar completes
 * and before any `checkAfter: 'turn'` loop exit is evaluated.
 */
export type TurnHooks = FlowHooks & {
  onTurnStart?: EffectRef[];
  onTurnEnd?: EffectRef[];
};

export type EffectRef = { ref: string } | Record<string, unknown>; // named ref or inline effect

// ---------------------------------------------------------------------------
// Win conditions (evaluated when the game-root flow node completes)
// ---------------------------------------------------------------------------

/** A win condition definition. */
export type WinConditionDef = RankingWinConditionDef | ConditionWinConditionDef;

/** A ranking-based win condition definition. */
export type RankingWinConditionDef = {
  rule: "ranking";
  /** Reads the rankable value for a given player. */
  value: (session: GameSession, playerId: string) => number;
  order: "highest" | "lowest";
  tiebreak: "all-win" | "no-winner";
  onVictory?: EffectRef[];
};

/** A condition-based win condition definition. */
export type ConditionWinConditionDef = {
  rule: "condition";
  /** Per-player predicate; actorId is bound to the player being tested. */
  condition: Predicate;
  onVictory?: EffectRef[];
};

// ---------------------------------------------------------------------------
// Grammar (player action patterns within a turn or simultaneous node)
// ---------------------------------------------------------------------------

export type Grammar =
  | ActionGrammar
  | ChoiceGrammar
  | SequenceGrammar
  | RepeatGrammar;

/** Player must take exactly this one action (no choice). */
export type ActionGrammar = {
  kind: "action";
  ref: string; // action id
};

/**
 * Player picks one action from the listed set.
 * If passable is true, passing (taking no action) is also legal.
 */
export type ChoiceGrammar = {
  kind: "choice";
  actions: string[]; // available action IDs
  passable?: boolean;
};

/**
 * Player executes these actions in order (each is mandatory, no choice).
 * A step flagged in `optional` is skipped, without a prompt, when its action is unavailable.
 */
export type SequenceGrammar = {
  kind: "sequence";
  actions: string[];
  /** Parallel to `actions`; omitted when no step is optional. */
  optional?: boolean[];
};

/**
 * Player executes the body grammar repeatedly.
 * - Fixed count: repeat exactly N times.
 * - Range: repeat between min and max times. Pass becomes legal once repeatCount
 *   >= min; the body does not need to be passable — passing is a property of
 *   the count boundary, not the body.
 * - 'until-pass': repeat until the player elects to pass. Pass is always legal;
 *   again the body does not need to be passable.
 *   In a simultaneous node, the phase exits when ALL actors have passed.
 * - { endCondition, max? }: repeat until endCondition returns true (checked after each iteration's
 *   effects, actor bound) or max iterations are done. The body always runs once; pass is
 *   never legal. Only evaluated on the top-level grammar of a turn.
 *
 * With a sequence body, one iteration is the whole sequence; counts, pass and endCondition apply at
 * iteration boundaries only.
 */
export type RepeatGrammar = {
  kind: "repeat";
  /** Inner grammar to repeat each iteration. */
  body: Grammar;
  /** Repeat exactly N times, up to a range, until a rule holds, or until player passes. */
  count:
    | number
    | { min?: number; max?: number }
    | { endCondition: Predicate; max?: number }
    | "until-pass";
};

// ---------------------------------------------------------------------------
// Action definitions (compiled from spec actions module)
// ---------------------------------------------------------------------------

// --- Action input type variants (discriminated on `kind`) ---
/** An action input that is a number. */
export type NumberInputType = {
  readonly kind: "number";
  readonly min?: number;
  readonly max?: number;
  /** If true, only whole numbers accepted. Defaults to true. */
  readonly integer?: boolean;
};

/** An action input that is a string. */
export type StringInputType = { readonly kind: "string" };

/** An action input that is a boolean. */
export type BooleanInputType = { readonly kind: "boolean" };

/** An action input that is an enum (select one from a list of string values). */
export type EnumInputType = {
  readonly kind: "enum";
  readonly values: string[];
};

/** An action auto input that references the originator of the effect. */
export type EffectOriginatorInputType = { readonly kind: "effect-originator" };

/** An action auto input that references a trigger input by ID. */
export type TriggerInputType = {
  readonly kind: "trigger-input";
  readonly inputId: string;
};

/** An action input that selects gamepieces from an inventory. */
export type GamepieceSelectInputType = {
  readonly kind: "gamepiece-select";
  readonly inventory: string;
  readonly ofType?: string;
  readonly count?: number;
  readonly fromPlayer?: "actor" | { param: string };
};

/** An action input that selects a player. */
export type PlayerSelectInputType = {
  readonly kind: "player-select";
  readonly excludeSelf?: boolean;
};

/** An action input that selects a position within an inventory. */
export type InventoryPositionInputType = {
  readonly kind: "inventory-position";
  readonly inventory: string;
  readonly fromPlayer?: "actor" | { param: string };
};

export type ActionInputType =
  | NumberInputType
  | StringInputType
  | BooleanInputType
  | EnumInputType
  | EffectOriginatorInputType
  | TriggerInputType
  | GamepieceSelectInputType
  | PlayerSelectInputType
  | InventoryPositionInputType;

/** Definition of a single action input within an action. */
export type ActionInputDef = {
  readonly id: string;
  readonly label?: string;
  readonly type: ActionInputType;
  /**
   * True when the answers so far (candidate in `inputs[id]`) are legal. Narrows
   * option lists and rejects submitted answers; for selections it is the compiled 
   * `filter`.
   */
  readonly validate?: (
    session: GameSession,
    actorId: string,
    inputs: Readonly<Record<string, unknown>>,
  ) => boolean;
  /** Player-facing text for a failed `validate`. */
  readonly validationMessage?: string;
  /** Earlier input ids of the same action whose answers this input's options depend on. */
  readonly dependsOn?: readonly string[];
};

/**
 * An ActionSegment is a contiguous sequence of inputs and effects within an action.
 * Undos are supported within a single action segment regardless of the turn undo policy.
 */
export type ActionSegmentDef = {
  readonly inputs: ActionInputDef[];
  readonly effects: EffectRef[];
};

/** The definition of an action within the game. */
export type ActionDef = {
  readonly id: string;
  readonly label: string;
  readonly description: string;
  readonly segments: ActionSegmentDef[];
  readonly precondition?: (session: GameSession, actorId: string) => boolean;
};

// ---------------------------------------------------------------------------
// Compiled game module — what the deterministic compiler produces
//
// One per game spec. The server loads this to run game sessions.
// Mechanic types are imported from their own modules (e.g. mechanics/trump).
// ---------------------------------------------------------------------------

/** Information about the number of players a game supports. */
export interface PlayerCount {
  min: number;
  max: number;
}

// ---------------------------------------------------------------------------
// PassiveBinding / PassiveActivation
// ---------------------------------------------------------------------------

/** Identifies what a passive is bound to: a specific piece instance or a player role. */
export type PassiveBinding =
  | { readonly kind: "piece"; readonly pieceId: string }
  | { readonly kind: "role";  readonly roleId: string };

/** Flattened compile-time record produced by the compiler, one per passive binding. */
export interface PassiveActivation {
  /** What this passive is bound to — a piece instance or a role. */
  readonly binding: PassiveBinding;
  readonly passiveId: string;
  /** Absent for role passives (no slot). */
  readonly slotId?: string;
  /** The passive trigger that activates this passive. */
  readonly trigger: PassiveTrigger;
  /** 'before' — intercepts the effect (cancel/adjust); 'after' — reacts after it resolves. */
  readonly timing: "before" | "after";
  /** The compiled effect bodies for this passive. */
  readonly compiledEffects: Record<string, unknown>[];
}

/** Passive activation for a piece — includes additional constraints and condition. */
export interface PassivePieceActivation extends PassiveActivation {
  /** Only applies when the passive is bound to a piece. */
  readonly enabledIn?: string[];
  readonly faceFilter?: "any" | "face-up-only" | "face-down-only";
  readonly exhaustedFilter?: "any" | "ready-only" | "exhausted-only";
  /** Compiled from slot.condition; uses piece.property.* paths. */
  readonly condition?: (
    session: GameSession,
    pieceId: string,
    actorId?: string,
  ) => boolean;
}

export interface CreateSessionOptions {
  readonly seed?: number;
}

export interface CompiledGameModule {
  readonly specId: string;
  readonly metadata: { name: string; playerCount: PlayerCount };

  /** Create a new GameSession for this spec with the given players. `options.seed` overrides the spec's seed source. */
  createSession(gameId: string, players: string[], options?: CreateSessionOptions): GameSession;

  /** The flow tree to execute. */
  readonly flow: FlowNode;

  /** Effect executors — built-in + custom effects merged, keyed by effect kind. */
  readonly effects: Record<string, EffectRegistration>;

  /** Named effect definitions from the spec (for ref resolution), keyed by id. */
  readonly effectDefs: Record<string, Record<string, unknown>>;

  /** Action definitions, keyed by action id. */
  readonly actions: Record<string, ActionDef>;

  /** Passive bindings compiled from catalog — registered on the EffectBus at session init. */
  readonly passiveActivations?: PassiveActivation[];

  /**
   * Ids of effectDefs that cannot be undone (RNG, information crossing a visibility
   * boundary, custom, passive-triggering). Absent means unclassified — treat all as irreversible.
   */
  readonly irreversibleEffects?: readonly string[];
}
