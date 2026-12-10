import type { GameSession, GameConfig, GameState, Gamepiece } from '#chaincraft/types.js';
import type { StateChangeEvent } from '#chaincraft/api/state-change-events.js';
import { projectStateForPlayer, projectStateChanges } from '#chaincraft/state/projection.js';
import { executeMove } from '#chaincraft/effects/move.js';
import { executeShuffle } from '#chaincraft/effects/shuffle.js';
import { createSeededRng } from '#chaincraft/rng/seeded.js';
import { GameEventEmitter } from '#chaincraft/events/emitter.js';

const card = (faceUp: boolean, overrides?: Partial<Gamepiece>): Gamepiece => ({
  typeId: 'card',
  ownerId: 'game',
  properties: {},
  faceUp,
  exhausted: false,
  visibleTo: null,
  ...overrides,
});

function makeConfig(): GameConfig {
  return {
    inventories: {
      // Face-up pile: only the top is visible to anyone
      discard: { structure: 'stack', scope: 'game', visibility: 'top-revealed', countVisibility: 'always', accepts: ['card'] },
      hiddenCount: { structure: 'stack', scope: 'game', visibility: 'top-revealed', countVisibility: 'never', accepts: ['card'] },
      hand: { structure: 'none', scope: 'player', visibility: 'owner', countVisibility: 'always', accepts: ['card'] },
      row: { structure: 'line', scope: 'game', visibility: 'revealed', countVisibility: 'always', accepts: ['card'] },
      board: { structure: 'grid', scope: 'game', visibility: 'revealed', countVisibility: 'always', accepts: ['card'] },
      table: { structure: 'none', scope: 'game', visibility: 'revealed', countVisibility: 'always', accepts: ['card'] },
      faceDown: { structure: 'stack', scope: 'game', visibility: 'always', countVisibility: 'always', accepts: ['card'] },
    },
    gamepieceTypes: { card: { category: 'card', hasFaceState: true, properties: {} } },
    gameProperties: {},
    playerProperties: {},
    playerCount: { min: 2, max: 2 },
  };
}

function makeState(overrides?: Partial<GameState>): GameState {
  return {
    gameProperties: {},
    gameInventories: {
      discard: { structure: 'stack', pieceIds: ['d1', 'd2', 'd3'] },
      hiddenCount: { structure: 'stack', pieceIds: ['h1', 'h2'] },
      row: { structure: 'line', slots: ['r1', null, 'r2', 'r3'] },
      board: { structure: 'grid', order: 'row-major', cells: { '0:0': 'g1', '0:1': 'g2', '1:0': null } },
      table: { structure: 'none', pieceIds: ['t1', 't2', 't3'] },
      faceDown: { structure: 'stack', pieceIds: [] },
    },
    players: {
      alice: { roles: [], properties: {}, inventories: { hand: { structure: 'none', pieceIds: ['a1', 'a2'] } } },
      bob: { roles: [], properties: {}, inventories: { hand: { structure: 'none', pieceIds: ['b1', 'b2'] } } },
    },
    gamepieces: {
      d1: card(true),
      d2: card(true),
      d3: card(true),
      h1: card(true),
      h2: card(true),
      r1: card(true),
      r2: card(false),
      r3: card(true),
      g1: card(false),
      g2: card(true),
      t1: card(true),
      t2: card(false),
      t3: card(true),
      a1: card(false, { ownerId: 'alice' }),
      a2: card(false, { ownerId: 'alice' }),
      b1: card(false, { ownerId: 'bob' }),
      b2: card(false, { ownerId: 'bob' }),
    },
    ...overrides,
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
    rng: createSeededRng(7),
    events: new GameEventEmitter(),
    _inventoryCache: new Map(),
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const ctx = (effectDef: unknown, actorId = 'alice'): any => ({ actorId, actionInputs: {}, effectDef });

function capture(session: GameSession): StateChangeEvent[] {
  const changes: StateChangeEvent[] = [];
  session.events.on('state:change', (e) => {
    if (e.kind === 'state:change') changes.push(e.change);
  });
  return changes;
}

describe('top-revealed inventories', () => {
  it('shows only the top piece even when buried pieces are face-up', () => {
    const view = projectStateForPlayer(makeSession(), 'bob');
    expect(view.gameInventories['discard']).toEqual({
      redacted: 'partial',
      structure: 'stack',
      count: 3,
      visible: [{ at: 0, pieceId: 'd1' }],
    });
    expect(view.gamepieces['d1']).toBeDefined();
    expect(view.gamepieces['d2']).toBeUndefined();
    expect(view.gamepieces['d3']).toBeUndefined();
  });

  it('is count-only when empty', () => {
    const session = makeSession();
    session.state.gameInventories['discard'] = { structure: 'stack', pieceIds: [] };
    expect(projectStateForPlayer(session, 'bob').gameInventories['discard']).toEqual({
      redacted: 'count-only',
      count: 0,
    });
  });

  it('omits the count when countVisibility is never', () => {
    const view = projectStateForPlayer(makeSession(), 'bob');
    expect(view.gameInventories['hiddenCount']).toEqual({
      redacted: 'partial',
      structure: 'stack',
      visible: [{ at: 0, pieceId: 'h1' }],
    });
  });

  it('exposes a new top after the top moves away', async () => {
    const session = makeSession();
    await executeMove(session, ctx({
      from: { inventory: 'discard', select: 'top' },
      to: { inventory: 'hand' },
    }));
    const view = projectStateForPlayer(session, 'bob');
    expect(view.gameInventories['discard']).toMatchObject({ visible: [{ at: 0, pieceId: 'd2' }], count: 2 });
    expect(view.gamepieces['d2']).toBeDefined();
    expect(view.gamepieces['d1']).toBeUndefined();
  });

  it('shows a buried piece with a visibleTo override at its index', () => {
    const session = makeSession();
    session.state.gamepieces['d3'].visibleTo = ['bob'];
    expect(projectStateForPlayer(session, 'bob').gameInventories['discard']).toMatchObject({
      redacted: 'partial',
      visible: [
        { at: 0, pieceId: 'd1' },
        { at: 2, pieceId: 'd3' },
      ],
    });
    expect(projectStateForPlayer(session, 'alice').gameInventories['discard']).toMatchObject({
      visible: [{ at: 0, pieceId: 'd1' }],
    });
  });
});

describe('revealed inventories', () => {
  it('does not leak face-down piece ids in a line, and lists hidden slots', () => {
    const view = projectStateForPlayer(makeSession(), 'alice');
    expect(view.gameInventories['row']).toEqual({
      redacted: 'partial',
      structure: 'line',
      count: 3,
      visible: [
        { at: 0, pieceId: 'r1' },
        { at: 3, pieceId: 'r3' },
      ],
      hidden: [2],
    });
  });

  it('keys grid positions as row:col', () => {
    const view = projectStateForPlayer(makeSession(), 'alice');
    expect(view.gameInventories['board']).toEqual({
      redacted: 'partial',
      structure: 'grid',
      count: 2,
      visible: [{ at: '0:1', pieceId: 'g2' }],
      hidden: ['0:0'],
    });
  });

  it('omits hidden positions for unordered inventories', () => {
    const view = projectStateForPlayer(makeSession(), 'alice');
    expect(view.gameInventories['table']).toEqual({
      redacted: 'partial',
      structure: 'none',
      count: 3,
      visible: [
        { at: 0, pieceId: 't1' },
        { at: 2, pieceId: 't3' },
      ],
    });
  });

  it('falls back to count-only when no piece is face-up', () => {
    const session = makeSession();
    session.state.gamepieces['t1'].faceUp = false;
    session.state.gamepieces['t3'].faceUp = false;
    expect(projectStateForPlayer(session, 'alice').gameInventories['table']).toEqual({
      redacted: 'count-only',
      count: 3,
    });
  });
});

describe('owner inventories with a peek', () => {
  it('shows only the revealed piece of an opponent hand', () => {
    const session = makeSession();
    session.state.gamepieces['b2'].visibleTo = ['alice'];
    expect(projectStateForPlayer(session, 'alice').players['bob'].inventories['hand']).toEqual({
      redacted: 'partial',
      structure: 'none',
      count: 2,
      visible: [{ at: 1, pieceId: 'b2' }],
    });
    expect(projectStateForPlayer(session, 'alice').gamepieces['b1']).toBeUndefined();
  });

  it('leaves the owner view unchanged', () => {
    const session = makeSession();
    session.state.gamepieces['b2'].visibleTo = ['alice'];
    expect(projectStateForPlayer(session, 'bob').players['bob'].inventories['hand']).toEqual({
      structure: 'none',
      pieceIds: ['b1', 'b2'],
    });
  });
});

describe('inventory:top-changed', () => {
  it('announces the newly exposed top after drawing from a top-revealed pile', async () => {
    const session = makeSession();
    const changes = capture(session);
    await executeMove(session, ctx({
      from: { inventory: 'discard', select: 'top' },
      to: { inventory: 'hand' },
    }));
    const bob = projectStateChanges(session, changes, 'bob');
    expect(bob[bob.length - 1]).toEqual({
      kind: 'inventory:top-changed',
      inventory: { inventoryId: 'discard', ownerId: undefined },
      pieceId: 'd2',
      // The newly exposed card, as bob may see it.
      piece: expect.objectContaining({ typeId: 'card', faceUp: true }),
    });
    expect(bob.filter((c) => c.kind === 'inventory:top-changed')).toHaveLength(1);
  });

  it('is emitted once per inventory when the batch touches it repeatedly', async () => {
    const session = makeSession();
    const changes = capture(session);
    const draw = { from: { inventory: 'discard', select: 'top' }, to: { inventory: 'hand' } };
    await executeMove(session, ctx(draw));
    await executeMove(session, ctx(draw));
    const events = projectStateChanges(session, changes, 'bob').filter((c) => c.kind === 'inventory:top-changed');
    expect(events).toEqual([
      {
        kind: 'inventory:top-changed',
        inventory: { inventoryId: 'discard', ownerId: undefined },
        pieceId: 'd3',
        piece: expect.objectContaining({ typeId: 'card' }),
      },
    ]);
  });

  it('reports the top of a pile that was moved onto', async () => {
    const session = makeSession();
    const changes = capture(session);
    await executeMove(session, ctx({
      from: { inventory: 'hand', select: { id: 'a1' } },
      to: { inventory: 'discard' },
    }));
    const events = projectStateChanges(session, changes, 'bob').filter((c) => c.kind === 'inventory:top-changed');
    expect(events).toMatchObject([{ pieceId: 'a1' }]);
  });

  it('reports null for an emptied pile', async () => {
    const session = makeSession();
    session.state.gameInventories['discard'] = { structure: 'stack', pieceIds: ['d1'] };
    const changes = capture(session);
    await executeMove(session, ctx({
      from: { inventory: 'discard', select: 'top' },
      to: { inventory: 'hand' },
    }));
    const events = projectStateChanges(session, changes, 'bob').filter((c) => c.kind === 'inventory:top-changed');
    expect(events).toMatchObject([{ pieceId: null }]);
  });

  it('is emitted after a shuffle', async () => {
    const session = makeSession();
    const changes = capture(session);
    await executeShuffle(session, ctx({ inventory: 'discard' }));
    const top = session.state.gameInventories['discard'];
    const events = projectStateChanges(session, changes, 'bob').filter((c) => c.kind === 'inventory:top-changed');
    expect(events).toMatchObject([{ pieceId: top.structure === 'stack' ? top.pieceIds[0] : undefined }]);
  });

  it('is not emitted for inventories that are not top-revealed', async () => {
    const session = makeSession();
    const changes = capture(session);
    await executeMove(session, ctx({
      from: { inventory: 'hand', select: { id: 'a1' } },
      to: { inventory: 'faceDown' },
    }));
    expect(projectStateChanges(session, changes, 'bob').map((c) => c.kind)).toEqual(['piece:moved']);
  });
});

describe('always inventories', () => {
  it('still project as full inventory data', () => {
    expect(projectStateForPlayer(makeSession(), 'bob').gameInventories['faceDown']).toEqual({
      structure: 'stack',
      pieceIds: [],
    });
  });
});
