// ---------------------------------------------------------------------------
// @internal
// game-step — the game-level drain loop.
//
// Processes queues of input and effect items. There are two distinct queue
// scopes; this module owns both:
//
//   Game-level queue (state.queue):
//     Hook effects (onEnter, onComplete), join-phase effects, and any future
//     game-wide bookkeeping. Always active. Input items here must be
//     auto-resolvable (effect-originator, trigger-input) — game-level hooks
//     must never prompt a player directly.
//
//   Player queues (state.playerTurns[id].queue):
//     Active only during a turn node's acting phase (fork mode). Each player
//     gets their own isolated queue; items are produced by the player-effects-
//     resolver and drained independently. Player queue items NEVER flow into
//     the game-level queue — the two scopes are entirely separate. When a
//     player queue empties, the player-effects-resolver is consulted for the
//     next unit of work (another action's items, or an action-select prompt).
//     When all player queues are exhausted and all cursors are done, the join
//     fires: playerTurns is cleared and the game-level drain resumes
//     (advanceFlow is called to advance the flow tree).
//
// Fork invariant: after any drain pass (drainAllPlayerTurns), every player
// turn is settled — either done or holding a pending suspension. The resume
// path relies on this: once the resumed player settles, either the join fires
// or another player's pending prompt is surfaced.
//
// Suspensions are always surfaced by the step function, never by the
// player-effects-resolver directly. The resolver returns a PlayerTurnSignal
// describing WHAT the suspension should be; the step stores it on the
// player turn's pending slot and propagates the suspension up to the host via
// the DrainContext signal chain. This means all state mutation and prompt
// delivery live here.
//
// The unified drainQueue() function processes one queue's input and effect
// items, delegating to a DrainContext at two branch points:
//   onEmpty()              — game-level calls advanceFlow; player calls nextPlayerTurnWork
//   onPlayerInputNeeded()  — game-level throws; player stores on runner.pending
// ---------------------------------------------------------------------------

import type {
  EffectContext,
  EffectRef,
  CompiledGameModule,
} from '#chaincraft/types.js';
import type {
  GameExecutionState,
  StepResult,
  InputQueueItem,
  EffectQueueItem,
  PlayerInput,
  SystemResponse,
  Suspension,
  PlayerInputSuspension,
  PlayerTurnState,
  PlayerTurnInit,
  QueueItem,
  QueueGroup,
  GameExecutionDeps,
  OptionsResolver,
  CollectedInputs,
} from '#chaincraft/orchestration/types.js';
import {
  nextPlayerTurnWork as nextPlayerTurnSignal,
  explodeAction,
} from '#chaincraft/orchestration/player-effects-resolver.js';
import {
  advanceGrammarCursor,
} from '#chaincraft/orchestration/grammar.js';
import {
  NO_AUTO_VALUE,
  autoInputValue,
  inputOptions,
  getAnswerRejectionReason,
} from "#chaincraft/orchestration/input-check.js";
import { hasCompletion } from "#chaincraft/orchestration/input-completion.js";
import { inputOwner } from "#chaincraft/orchestration/options.js";
import { buildHookItems } from "#chaincraft/orchestration/flow-runner.js";
import { StepBudgetExceededError } from "#chaincraft/orchestration/errors.js";
import { GameRuntimeError, isGameRuntimeError } from "#chaincraft/errors.js";
import type { FaultSite } from "#chaincraft/errors.js";

const DEFAULT_MAX_STEP_WORK = 10_000;

/** Work remaining for one step() call; shared by every drain it triggers. */
interface WorkBudget {
  limit: number;
  remaining: number;
}

function createBudget(deps: GameExecutionDeps): WorkBudget {
  const limit = deps.maxStepWork ?? DEFAULT_MAX_STEP_WORK;
  return { limit, remaining: limit };
}

function spendWork(state: GameExecutionState, budget: WorkBudget): void {
  if (--budget.remaining < 0) {
    throw new StepBudgetExceededError(budget.limit, state.flowStack.at(-1)?.nodeId);
  }
}

/** The complete set of suspensions the execution is currently waiting on. */
function collectWaiting(state: GameExecutionState): Suspension[] {
  const waiting: Suspension[] = [];
  if (state.pending?.suspension) {
    waiting.push(state.pending.suspension);
  }
  if (state.playerTurns) {
    for (const playerTurn of Object.values(state.playerTurns)) {
      if (!playerTurn.done && playerTurn.pending?.suspension) {
        waiting.push(playerTurn.pending.suspension);
      }
    }
  }
  return waiting;
}

// ---------------------------------------------------------------------------
// DrainContext — the two callbacks that differ between game-level and
// fork-mode drain. The shared drainQueue loop calls these at branch points.
// ---------------------------------------------------------------------------

/**
 * Signal returned by a DrainContext callback to tell the drain loop what to do next.
 * - continue: more items were pushed onto the queue; keep draining.
 * - prompt:   suspend and return this to the host.
 * - complete: game over.
 * - fork:     player turns were initialized; caller must drain them (game-level only).
 * - turn-complete: the player turn is completed; trigger join check (fork mode only).
 */
type DrainSignal =
  | { kind: 'continue' }
  | { kind: 'prompt'; suspension: Suspension }
  | { kind: 'complete'; outcome: { reason: string; winnerIds?: string[] } }
  | { kind: 'fork' }
  | { kind: 'turn-complete' };

/**
 * Context for draining a queue. The drain loop calls these callbacks at branch points:
 */
interface DrainContext {
  /**
   * Called when the queue empties. Should push new items or return a terminal
   * signal. Game-level: calls advanceFlow. Fork-mode (per-player): calls nextRunnerWork.
   */
  onEmpty(): DrainSignal;
  /**
   * Called when a queue input item needs a real player response.
   * Game-level: throws (hook effects must be auto-resolvable).
   * Fork-mode (per-player): stores the suspension on the player's pending slot and
   * returns a prompt signal.
   */
  onPlayerInputNeeded(
    suspension: PlayerInputSuspension,
    group: QueueGroup,
    inputId: string,
    segment?: number,
  ): DrainSignal;
}

/** Advances the game by one step, processing inputs and effects. */
export async function step(
  state: GameExecutionState,
  input: PlayerInput | SystemResponse | undefined,
  deps: GameExecutionDeps,
): Promise<StepResult> {
  const budget = createBudget(deps);

  // Fork mode: route player input to the right resume handler.
  if (input && state.playerTurns) {
    const playerInput = input as PlayerInput;
    const playerTurn = state.playerTurns[playerInput.playerId];
    if (!playerTurn) {
      throw new GameRuntimeError("fork-state-invalid", `Player "${playerInput.playerId}" has no active playerTurn in fork mode`);
    }
    return resumePlayerTurn(state, playerInput, playerTurn, deps, budget);
  }

  // Game-level resume.  Expect SystemResponse (e.g. LLM, external data) only.
  if (input && state.pending) {
    applyGameLevelResume(state, input);
  }

  return drainGameLevel(state, deps, budget);
}

/** Drain the game-level queue. */
async function drainGameLevel(
  state: GameExecutionState, 
  deps: GameExecutionDeps,
  budget: WorkBudget,
): Promise<StepResult> {
  const ctx: DrainContext = {
    onEmpty(): DrainSignal {
      const result = deps.advanceFlow(state);
      if (result.kind === 'complete') {
        return { kind: 'complete', outcome: result.outcome };
      }
      if (result.kind === 'suspend') {
        // NOTE: advanceFlow returning 'suspend' at the game level is not
        // expected in current usage — action-select prompts now come from
        // player runners, not the flow tree. This path could become reachable
        // if the flow runner gains game-level "wait for external event" nodes
        // (e.g. a pre-game setup phase driven by an LLM or external data
        // source). Logging here so it's visible if it fires unexpectedly.
        console.warn(
          '[game-step] advanceFlow returned suspend at game level — ' +
          'this is unexpected with the current fork model. Suspension kind:',
          result.suspension.kind,
        );
        state.pending = { suspension: result.suspension };
        return { kind: 'prompt', suspension: result.suspension };
      }
      if (result.kind === 'fork') {
        initPlayerTurns(state, result.nodeId, result.label, result.runners);
        return { kind: 'fork' };
      }
      // 'enqueue': items were added to state.queue.
      state.queue.push(...result.items);
      return { kind: 'continue' };
    },
    onPlayerInputNeeded(): DrainSignal {
      throw new GameRuntimeError(
        "hook-needs-input",
        'Game-level hook effects must not require player input. ' +
        'Use an auto-resolvable input kind (effect-originator, trigger-input) instead.',
      );
    },
  };

  while (true) {
    const signal = await drainQueue(state, state.queue, ctx, deps.module, deps.resolveOptions, budget);
    if (signal.kind === 'prompt') return {
      kind: 'suspended',
      state,
      waiting: collectWaiting(state),
    };
    if (signal.kind === 'complete') return {
      kind: 'complete', 
      state, 
      outcome: signal.outcome 
    };
    if (signal.kind === 'turn-complete') {
      throw new GameRuntimeError("fork-state-invalid", 'Unexpected turn-complete signal from the game-level drain');
    }
    if (signal.kind === 'fork') {
      const forkResult = await drainAllPlayerTurns(state, deps, budget);
      if (forkResult) return forkResult;
      // All player turns joined: state.playerTurns is undefined again; loop so
      // advanceFlow gets called on the next empty-queue cycle.
    }
    // 'continue' — queue got new items; loop again.
  }
}

/**
 * Initializes player turns based on the provided PlayerTurnInit instances.
 */
function initPlayerTurns(
  state: GameExecutionState,
  nodeId: string,
  label: string,
  playerTurns: Record<string, PlayerTurnInit>,
): void {
  state.playerTurns = {};
  for (const [playerId, init] of Object.entries(playerTurns)) {
    state.playerTurns[playerId] = {
      queue: buildHookItems(init.onTurnStart, playerId),
      pending: undefined,
      done: false,
      cursor: init.cursor,
      grammar: init.grammar,
      nodeLabel: init.nodeLabel,
      ...(init.onTurnEnd && { onTurnEnd: init.onTurnEnd }),
      turnEndQueued: false,
    };
  }
  state.turn = { nodeId, label, actors: Object.keys(playerTurns) };
  state.session.events.emit({ kind: 'turn:start', ...state.turn });
}

/** Join: all player turns are done. Leaves fork mode and ends the turn. */
function joinPlayerTurns(state: GameExecutionState): void {
  const turn = state.turn;
  state.playerTurns = undefined;
  state.turn = undefined;
  if (turn) state.session.events.emit({ kind: 'turn:end', ...turn });
}

/**
 * Drains every active player turn to a settled state (done or pending).
 *
 * Returns undefined when all players are done — the join fired and playerTurns was
 * cleared. Otherwise returns a prompt for the first pending player. Draining
 * every player before surfacing a prompt establishes the fork invariant:
 * every non-done player turn holds a pending suspension.
 */
async function drainAllPlayerTurns(
  state: GameExecutionState,
  deps: GameExecutionDeps,
  budget: WorkBudget,
): Promise<StepResult | undefined> {
  const playerTurns = state.playerTurns!;

  for (const [playerId, playerTurn] of Object.entries(playerTurns)) {
    if (playerTurn.done || playerTurn.pending) continue;
    // Any suspension is stored on playerTurn.pending; surfaced below.
    await drainPlayerTurn(state, playerId, playerTurn, deps, budget);
  }

  // Join condition: all players done.
  if (Object.values(playerTurns).every(t => t.done)) {
    joinPlayerTurns(state);
    return;
  }

  // Every non-done turn must now be pending (fork invariant).
  if (Object.values(playerTurns).some(t => !t.done && !t.pending)) {
    throw new GameRuntimeError("fork-state-invalid", 'Fork mode: a player turn is neither done nor pending after draining');
  }
  return { kind: 'suspended', state, waiting: collectWaiting(state) };
}

/**
 * Drains one player turn until it suspends, completes, or needs work.
 * Calls nextPlayerTurnSignal when the player's queue empties.
 */
export async function drainPlayerTurn(
  state: GameExecutionState,
  playerId: string,
  playerTurn: PlayerTurnState,
  deps: GameExecutionDeps,
  budget: WorkBudget = createBudget(deps),
): Promise<StepResult | undefined> {
  const ctx: DrainContext = {
    onEmpty(): DrainSignal {
      const signal = nextPlayerTurnSignal(
        playerId,
        playerTurn.cursor,
        playerTurn.grammar,
        state,
        deps.module,
        playerTurn.nodeLabel,
        deps.resolveOptions,
      );
      if (signal.kind === 'done') {
        if (playerTurn.onTurnEnd?.length && !playerTurn.turnEndQueued) {
          playerTurn.turnEndQueued = true;
          playerTurn.queue.push(...buildHookItems(playerTurn.onTurnEnd, playerId));
          return { kind: 'continue' };
        }
        playerTurn.done = true;
        return { kind: 'turn-complete' };
      }
      if (signal.kind === 'enqueue') {
        playerTurn.queue.push(...signal.items);
        return { kind: 'continue' };
      }
      // 'suspend': action-select prompt.
      playerTurn.pending = { suspension: signal.suspension };
      return { kind: 'prompt', suspension: signal.suspension };
    },
    onPlayerInputNeeded(suspension, group, inputId, segment?: number): DrainSignal {
      // Action-input collection for this player's in-progress action.
      playerTurn.pending = { suspension, group, inputId, segment };
      return { kind: 'prompt', suspension };
    },
  };

  while (true) {
    const signal = await drainQueue(state, playerTurn.queue, ctx, deps.module, deps.resolveOptions, budget);
    if (signal.kind === 'turn-complete') return;
    if (signal.kind === 'prompt') {
      return { kind: 'suspended', state, waiting: collectWaiting(state) };
    }
    // 'continue': loop.
  }
}

/**
 * Resumes a suspended player turn with the given input.
 */
async function resumePlayerTurn(
  state: GameExecutionState,
  input: PlayerInput,
  playerTurn: PlayerTurnState,
  deps: GameExecutionDeps,
  budget: WorkBudget,
): Promise<StepResult> {
  const pending = playerTurn.pending;
  if (!pending) {
    throw new GameRuntimeError("fork-state-invalid", `Player "${input.playerId}" submitted input but has no pending suspension`);
  }

  const { suspension } = pending;
  if (suspension.kind !== 'player-input') {
    throw new GameRuntimeError("fork-state-invalid", `Player turn suspension for "${input.playerId}" is not a player-input`);
  }

  validatePlayerInput(state, input, suspension, pending.group?.collected ?? {});

  if (suspension.input.type.kind === 'action-select') {
    // The player chose an action (or passed). Advance the cursor and get next signal.
    playerTurn.pending = undefined;
    const val = input.value as { kind: 'act'; actionId: string } | { kind: 'pass' };
    const passed = val.kind === 'pass';
    const actionId = passed ? undefined : val.actionId;
    const cursorBeforeChoice = { ...playerTurn.cursor };
    advanceGrammarCursor(playerTurn.cursor, playerTurn.grammar, passed, actionId);

    if (!passed && actionId) {
      const items = explodeAction(actionId, input.playerId, deps.module);
      if (items.length > 0) items[0].group.selection = { cursor: cursorBeforeChoice };
      playerTurn.queue.push(...items);
      state.session.events.emit({
        kind: 'action:start',
        playerId: input.playerId,
        actionId,
        auto: false,
      });
    }
    // Fall through to drain the player turn.
  } else {
    // Queue-level input (data collection for an in-progress action).
    if (!pending.group || !pending.inputId) {
      throw new GameRuntimeError("fork-state-invalid", `Player "${input.playerId}" pending has no group/inputId for queue-level input`);
    }
    pending.group.collected[pending.inputId] = input.value;
    (pending.group.answered ??= []).push({
      kind: 'input',
      input: suspension.input,
      group: pending.group,
      segment: pending.segment,
    });
    state.session.events.emit({
      kind: 'input:resolve',
      playerId: input.playerId,
      value: input.value,
    });
    playerTurn.pending = undefined;
    // Fall through to drain the player turn.
  }

  const result = await drainPlayerTurn(state, input.playerId, playerTurn, deps, budget);
  if (result) return result;

  // This player's turn finished. Every other player turn is already settled
  // (done or pending — the fork invariant), so either the join fires or
  // another player's pending prompt is surfaced.
  if (Object.values(state.playerTurns!).every(t => t.done)) {
    joinPlayerTurns(state);
    return drainGameLevel(state, deps, budget);
  }

  // Every non-done turn must now be pending (fork invariant).
  if (Object.values(state.playerTurns!).some(t => !t.done && !t.pending)) {
    throw new GameRuntimeError("fork-state-invalid", 'Fork mode: a player turn is neither done nor pending after resume');
  }
  return { kind: 'suspended', state, waiting: collectWaiting(state) };
}

/** 
 * Drains a queue of input and effect items, invoking the appropriate callbacks 
 * on the DrainContext. 
 */
async function drainQueue(
  state: GameExecutionState,
  queue: QueueItem[],
  ctx: DrainContext,
  module: CompiledGameModule,
  resolveOptions: OptionsResolver,
  budget: WorkBudget,
): Promise<DrainSignal> {
  while (true) {
    spendWork(state, budget);
    if (queue.length === 0) {
      const signal = ctx.onEmpty();
      if (signal.kind !== 'continue') return signal;
      if (queue.length === 0) return signal; // onEmpty pushed nothing, stop
      continue;
    }

    const item = queue[0];

    if (item.kind === 'input') {
      const auto = autoInputValue(item.input, item.group);
      if (auto !== NO_AUTO_VALUE) {
        item.group.collected[item.input.id] = auto;
        (item.group.answered ??= []).push(item);
        queue.shift();
        continue;
      }

      if (!item.group.actorId) {
        throw new GameRuntimeError("input-no-actor", `Queue input "${item.input.id}" has no actor`);
      }

      const { actorId, collected } = item.group;
      const later = queue
        .slice(1)
        .filter((q): q is InputQueueItem => 
          q.kind === 'input' && 
          q.group === item.group &&
          (q.segment ?? 0) === (item.segment ?? 0)
        )
        .map((q) => q.input);
      // Past segment 0 the action's effects already ran, so a dead end forfeits the rest.
      if (
        (item.segment ?? 0) > 0 &&
        !hasCompletion(state, [item.input, ...later], actorId, collected, resolveOptions)
      ) {
        for (let i = queue.length - 1; i >= 0; i--) {
          if (queue[i].group === item.group) queue.splice(i, 1);
        }
        state.session.events.emit({
          kind: 'action:forfeit',
          playerId: actorId,
          actionId: item.group.actionId,
          inputId: item.input.id,
        });
        continue;
      }
      const options = inputOptions(state, item.input, actorId, collected, later, resolveOptions);
      if (options !== undefined && options.length === 0) {
        throw new GameRuntimeError(
          "input-no-options",
          `Input "${item.input.id}" has no valid options for player "${actorId}"; ` +
            'the action should not have been offered',
        );
      }
      const ownerId = inputOwner(state, item.input, actorId, collected);
      const suspension: PlayerInputSuspension = {
        kind: 'player-input',
        awaiting: item.group.actorId,
        response: undefined,
        input: item.input,
        ...(options !== undefined && { options }),
        ...(ownerId !== undefined && { ownerId }),
      };
      state.session.events.emit({
        kind: 'input:prompt',
        playerId: item.group.actorId,
        suspension,
      });
      queue.shift();
      return ctx.onPlayerInputNeeded(
        suspension, 
        item.group, 
        item.input.id, 
        item.segment ?? 0
      );
    }

    // Effect item.
    queue.shift();
    try {
      await executeEffectItem(state, item, module);
    } catch (error) {
      if (isGameRuntimeError(error) && error.site === undefined) {
        error.site = faultSite(state, item);
      }
      throw error;
    }
    // TODO: once EffectExecutor can return a Suspension (reactive-choice,
    // llm, external-data), check for one here and return a prompt signal.
  }
}

/** 
 * Resume game level execution. Only system responses (llm / external-data) are 
 * expected here; player input is always routed through fork mode (resumePlayerTurn) 
 * before this is reached. 
 */
function applyGameLevelResume(
  state: GameExecutionState,
  input: PlayerInput | SystemResponse,
): void {
  const pending = state.pending!;
  const { suspension } = pending;

  if (suspension.kind === 'player-input') {
    // This path is unreachable in the current fork model: player-input suspensions
    // only arise during fork mode and are handled by resumePlayerTurn before step()
    // reaches this function. Log a warning and skip — do not attempt to apply it.
    console.warn(
      '[game-step] applyGameLevelResume received player input at game level — ' +
      'this is unexpected in the current fork model and will be ignored.',
    );
    return;
  }

  // System response (llm / external-data).
  const response = input as SystemResponse;
  if (response.requestId !== (suspension as { requestId?: string }).requestId) {
    throw new GameRuntimeError("resume-mismatch", `Resume requestId "${response.requestId}" does not match pending suspension`);
  }
  // TODO: deliver response.result to awaiting effect via pending.group.collected.
  state.pending = undefined;
}

/**
 * Re-checks a response the controller already accepted via walkResponses. A failure here
 * means the walk and execution disagree — an engine bug, not an illegal move.
 */
function validatePlayerInput(
  state: GameExecutionState,
  input: PlayerInput,
  suspension: PlayerInputSuspension,
  collected: CollectedInputs,
): void {
  const rejection = getAnswerRejectionReason(suspension.input, suspension.options, input.value, {
    session: state.session,
    actorId: input.playerId,
    collected,
  });
  if (rejection === undefined) return;
  throw new GameRuntimeError(
    "walk-mismatch",
    `Response from "${input.playerId}" to "${suspension.input.id}" passed walkResponses ` +
      `but was rejected at execution: ${rejection.reason}`,
  );
}

/** Resolves an effect definition, either by reference or inline. */
function resolveEffectDef(module: CompiledGameModule, ref: EffectRef): Record<string, unknown> {
  // Heuristic: a bare `{ ref: "id" }` object (single key, string value) is a
  // named ref; anything else is an inline effect def. Inline defs must not
  // use a top-level `ref` field of their own.
  if (
    'ref' in ref && 
    typeof (ref as { ref?: unknown }).ref === 'string' && 
    Object.keys(ref).length === 1
  ) {
    const id = (ref as { ref: string }).ref;
    const def = module.effectDefs[id];
    if (!def) throw new GameRuntimeError("effect-ref-unknown", `Unknown effect ref "${id}"`);
    return def;
  }
  return ref as Record<string, unknown>;
}

/** Where an effect item runs: its action, named ref (bare `{ ref }` only) and innermost flow node. */
function faultSite(state: GameExecutionState, item: EffectQueueItem): FaultSite {
  const site: FaultSite = {};
  const actionId = item.group.actionId;
  if (actionId !== undefined) site.actionId = actionId;
  const effect = item.effect as Record<string, unknown>;
  if (typeof effect.ref === "string" && Object.keys(effect).length === 1) site.effectRef = effect.ref;
  const nodeId = state.flowStack.at(-1)?.nodeId;
  if (nodeId !== undefined) site.nodeId = nodeId;
  return site;
}

/** Executes an effect item. */
async function executeEffectItem(
  state: GameExecutionState,
  item: EffectQueueItem,
  module: CompiledGameModule,
): Promise<void> {
  const effectDef = resolveEffectDef(module, item.effect);
  const kind = effectDef.kind as string;
  const registration = module.effects[kind];
  if (!registration) throw new GameRuntimeError("executor-missing", `No effect executor registered for kind "${kind}"`);
  const ctx: EffectContext = {
    actorId: item.group.actorId ?? null,
    actionInputs: item.group.collected,
    effectDef,
  };
  if (registration.kind === 'effect-executor') {
    await registration.execute(state.session, ctx);
    state.session.events.emit({
      kind: 'effect:execute',
      effectId: typeof item.effect === 'string'
        ? item.effect
        : (typeof item.effect === 'object' && item.effect !== null && 'ref' in item.effect && typeof item.effect.ref === 'string'
          ? item.effect.ref
          : kind),
      effectKind: kind,
      context: ctx,
    });
  } else {
    throw new GameRuntimeError("suspending-effect-unsupported", `Suspending effect "${kind}" is not yet handled.`);
  }
}
