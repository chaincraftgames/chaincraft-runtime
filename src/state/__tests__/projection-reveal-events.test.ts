import type { GameSession, GameState, GameConfig, EffectContext } from '#chaincraft/types.js';
import type { StateChangeEvent } from '#chaincraft/api/state-change-events.js';
import { projectStateForPlayer, projectStateChanges } from '#chaincraft/state/projection.js';
import { executeMove } from '#chaincraft/effects/move.js';
import { executeDistribute } from '#chaincraft/effects/distribute.js';
import { executeReveal, executeHide } from '#chaincraft/effects/reveal-hide.js';
import { createSeededRng } from '#chaincraft/rng/seeded.js';
import { GameEventEmitter } from '#chaincraft/events/emitter.js';

function makeConfig(): GameConfig {
  return {
    inventories: {
      deck: { structure: 'stack', scope: 'game', visibility: 'never', countVisibility: 'always', accepts: ['card'] },
      hand: { structure: 'none', scope: 'player', visibility: 'owner', countVisibility: 'always', accepts: ['card'] },
    },
    gamepieceTypes: { card: { category: 'card', properties: {} } },
    gameProperties: {},
    playerProperties: {},
    playerCount: { min: 2, max: 2 },
  };
}

function makeState(): GameState {
  return {
    gameProperties: {},
    gameInventories: { deck: { structure: 'stack', pieceIds: ['c1', 'c2'] } },
    players: {
      alice: { roles: [], properties: {}, inventories: { hand: { structure: 'none', pieceIds: [] } } },
      bob: { roles: [], properties: {}, inventories: { hand: { structure: 'none', pieceIds: [] } } },
    },
    gamepieces: {
      c1: { typeId: 'card', ownerId: 'game', properties: {}, faceUp: false, exhausted: false, visibleTo: null },
      c2: { typeId: 'card', ownerId: 'game', properties: {}, faceUp: false, exhausted: false, visibleTo: null },
    },
  };
}

function makeSession(): GameSession {
  return {
    gameId: 'test-game',
    specId: 'test-spec',
    config: makeConfig(),
    state: makeState(),
    players: ['alice', 'bob'],
    outbox: [],
    rng: createSeededRng(42),
    events: new GameEventEmitter(),
    _inventoryCache: new Map(),
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function ctx(effectDef: unknown, actorId = 'alice'): EffectContext<any> {
  return { actorId, actionInputs: {}, effectDef };
}

function capture(session: GameSession): StateChangeEvent[] {
  const changes: StateChangeEvent[] = [];
  session.events.on('state:change', (e) => {
    if (e.kind === 'state:change') changes.push(e.change);
  });
  return changes;
}

const revealC1 = (to: unknown) => ctx({ pieces: { inventory: 'deck', select: { id: 'c1' } }, to });
describe('reveal override survives relocation', () => {
  it('clears the override and hides the piece from the old audience after a move', async () => {
    const session = makeSession();
    const changes = capture(session);
    await executeReveal(session, revealC1('all'));
    await executeMove(session, ctx({
      from: { inventory: 'deck', select: { id: 'c1' } },
      to: { inventory: 'hand' },
    }));

    expect(session.state.gamepieces['c1'].visibleTo).toBeNull();
    expect(projectStateForPlayer(session, 'bob').gamepieces['c1']).toBeUndefined();
    expect(projectStateForPlayer(session, 'alice').gamepieces['c1']).toBeDefined();

    const moved = changes.find((c) => c.kind === 'piece:moved');
    const bobMoved = projectStateChanges(session, [moved!], 'bob')[0];
    expect(bobMoved).toMatchObject({ kind: 'piece:moved', pieceId: '__redacted__' });

    const bobSees = projectStateChanges(session, changes, 'bob').map((c) => c.kind);
    expect(bobSees).toContain('piece:hidden');
    const aliceSees = projectStateChanges(session, changes, 'alice').map((c) => c.kind);
    expect(aliceSees).not.toContain('piece:hidden');
  });

  it('clears the override after distribute', async () => {
    const session = makeSession();
    const changes = capture(session);
    await executeReveal(session, revealC1('all'));
    await executeDistribute(session, ctx({
      from: { inventory: 'deck', select: 'top' },
      to: { inventory: 'hand' },
      count: 1,
    }));

    expect(session.state.gamepieces['c1'].visibleTo).toBeNull();
    const kinds = changes.map((c) => c.kind);
    expect(kinds.indexOf('piece:hidden')).toBeGreaterThan(kinds.indexOf('pieces:distributed'));
    expect(projectStateForPlayer(session, 'bob').gamepieces['c1']).toBeUndefined();
  });

  it('clears the override on a reposition within the same inventory', async () => {
    const session = makeSession();
    await executeReveal(session, revealC1('all'));
    await executeMove(session, ctx({
      from: { inventory: 'deck', select: { id: 'c1' } },
      to: { inventory: 'deck' },
    }));
    expect(session.state.gamepieces['c1'].visibleTo).toBeNull();
  });

  it('does not emit piece:hidden when the moved piece had no override', async () => {
    const session = makeSession();
    const changes = capture(session);
    await executeMove(session, ctx({
      from: { inventory: 'deck', select: { id: 'c1' } },
      to: { inventory: 'hand' },
    }));
    expect(changes.map((c) => c.kind)).toEqual(['piece:moved']);
  });
});

describe('reveal / hide event delivery', () => {
  it('delivers a peek-to-actor reveal only to the actor', async () => {
    const session = makeSession();
    const changes = capture(session);
    await executeReveal(session, revealC1('actor'));
    expect(projectStateChanges(session, changes, 'alice')).toHaveLength(1);
    expect(projectStateChanges(session, changes, 'bob')).toEqual([]);
  });

  it('delivers a reveal-to-all to every viewer', async () => {
    const session = makeSession();
    const changes = capture(session);
    await executeReveal(session, revealC1('all'));
    expect(projectStateChanges(session, changes, 'alice')).toHaveLength(1);
    expect(projectStateChanges(session, changes, 'bob')).toHaveLength(1);
  });

  it('delivers hide only to the former audience, without previousVisibleTo', async () => {
    const session = makeSession();
    await executeReveal(session, revealC1('actor'));
    const changes = capture(session);
    await executeHide(session, ctx({ pieces: { inventory: 'deck', select: { id: 'c1' } } }));

    expect(projectStateChanges(session, changes, 'alice')).toEqual([{ kind: 'piece:hidden', pieceId: 'c1' }]);
    expect(projectStateChanges(session, changes, 'bob')).toEqual([]);
  });

  it('emits nothing when hiding a piece with no override', async () => {
    const session = makeSession();
    const changes = capture(session);
    await executeHide(session, ctx({ pieces: { inventory: 'deck', select: { id: 'c1' } } }));
    expect(changes).toEqual([]);
  });
});
