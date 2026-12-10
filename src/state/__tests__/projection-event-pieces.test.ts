import type { GameSession, GameState, GameConfig, EffectContext } from '#chaincraft/types.js';
import type { StateChangeEvent } from '#chaincraft/api/state-change-events.js';
import { projectStateChanges } from '#chaincraft/state/projection.js';
import { executeMove } from '#chaincraft/effects/move.js';
import { executeDistribute } from '#chaincraft/effects/distribute.js';
import { executeReveal } from '#chaincraft/effects/reveal-hide.js';
import { executeFlip } from '#chaincraft/effects/flip.js';
import { createSeededRng } from '#chaincraft/rng/seeded.js';
import { GameEventEmitter } from '#chaincraft/events/emitter.js';

// Events name pieces by id. When the viewer can see a piece an event names, projection attaches
// the piece as that viewer may see it, so a client can show a piece that became visible during
// the batch (dealt to them, moved to the table, revealed, flipped face up) without a resync.

function makeConfig(): GameConfig {
  return {
    inventories: {
      deck: { structure: 'stack', scope: 'game', visibility: 'never', countVisibility: 'always', accepts: ['card'] },
      hand: { structure: 'none', scope: 'player', visibility: 'owner', countVisibility: 'always', accepts: ['card'] },
      table: { structure: 'none', scope: 'game', visibility: 'always', countVisibility: 'always', accepts: ['card'] },
      row: { structure: 'none', scope: 'game', visibility: 'revealed', countVisibility: 'always', accepts: ['card'] },
      discard: { structure: 'stack', scope: 'game', visibility: 'top-revealed', countVisibility: 'always', accepts: ['card'] },
    },
    gamepieceTypes: {
      card: {
        category: 'card',
        hasFaceState: true,
        properties: {
          rank: { mutable: false, visibility: 'always' },
          secret: { mutable: false, visibility: 'never' },
        },
      },
    },
    gameProperties: {},
    playerProperties: {},
    playerCount: { min: 2, max: 2 },
  } as GameConfig;
}

function card(rank: string, faceUp = false) {
  return { typeId: 'card', ownerId: 'game', properties: { rank, secret: 'x' }, faceUp, exhausted: false, visibleTo: null };
}

function makeState(): GameState {
  return {
    gameProperties: {},
    gameInventories: {
      deck: { structure: 'stack', pieceIds: ['c1', 'c2', 'c3'] },
      table: { structure: 'none', pieceIds: ['t1'] },
      row: { structure: 'none', pieceIds: ['r1'] },
      discard: { structure: 'stack', pieceIds: [] },
    },
    players: {
      alice: { roles: [], properties: {}, inventories: { hand: { structure: 'none', pieceIds: [] } } },
      bob: { roles: [], properties: {}, inventories: { hand: { structure: 'none', pieceIds: [] } } },
    },
    gamepieces: { c1: card('K'), c2: card('7'), c3: card('2'), t1: card('A', true), r1: card('Q') },
  } as GameState;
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

const ofKind = <K extends StateChangeEvent['kind']>(events: StateChangeEvent[], kind: K) =>
  events.find((e) => e.kind === kind) as Extract<StateChangeEvent, { kind: K }> | undefined;

describe('projected events carry the pieces the viewer can see', () => {
  it('a card moved from a hidden deck to the public table carries its data for everyone', async () => {
    const session = makeSession();
    const changes = capture(session);
    await executeMove(session, ctx({ from: { inventory: 'deck', select: { id: 'c1' } }, to: { inventory: 'table' } }));

    for (const viewer of ['alice', 'bob']) {
      const moved = ofKind(projectStateChanges(session, changes, viewer), 'piece:moved');
      expect(moved).toMatchObject({ pieceId: 'c1', piece: { typeId: 'card', properties: { rank: 'K' } } });
    }
  });

  it('a card moved into a hand carries its data for the owner only', async () => {
    const session = makeSession();
    const changes = capture(session);
    await executeMove(session, ctx({ from: { inventory: 'deck', select: { id: 'c1' } }, to: { inventory: 'hand', player: 'actor' } }));

    expect(ofKind(projectStateChanges(session, changes, 'alice'), 'piece:moved')).toMatchObject({
      pieceId: 'c1',
      piece: { properties: { rank: 'K' } },
    });
    const bobMoved = ofKind(projectStateChanges(session, changes, 'bob'), 'piece:moved');
    expect(bobMoved?.pieceId).toBe('__redacted__');
    expect(bobMoved).not.toHaveProperty('piece');
  });

  it('never includes properties the viewer may not see', async () => {
    const session = makeSession();
    const changes = capture(session);
    await executeMove(session, ctx({ from: { inventory: 'deck', select: { id: 'c1' } }, to: { inventory: 'table' } }));

    const moved = ofKind(projectStateChanges(session, changes, 'bob'), 'piece:moved');
    expect(moved?.piece?.properties).toEqual({ rank: 'K' });
  });

  it('a card moved from the table into the hidden deck carries nothing', async () => {
    const session = makeSession();
    const changes = capture(session);
    await executeMove(session, ctx({ from: { inventory: 'table', select: { id: 't1' } }, to: { inventory: 'deck' } }));

    const moved = ofKind(projectStateChanges(session, changes, 'bob'), 'piece:moved');
    expect(moved?.pieceId).toBe('__redacted__');
    expect(moved).not.toHaveProperty('piece');
  });

  it('each dealt card carries its data for the player it was dealt to only', async () => {
    const session = makeSession();
    const changes = capture(session);
    await executeDistribute(session, ctx({ from: { inventory: 'deck', select: 'top' }, to: { inventory: 'hand' }, count: 1 }));

    for (const viewer of ['alice', 'bob']) {
      const dealt = ofKind(projectStateChanges(session, changes, viewer), 'pieces:distributed');
      expect(dealt!.deals.map((d) => d.to.inventory.ownerId).sort()).toEqual(['alice', 'bob']);
      for (const deal of dealt!.deals) {
        const mine = deal.to.inventory.ownerId === viewer;
        expect(deal.pieceId === '__redacted__').toBe(!mine);
        expect(deal.piece !== undefined).toBe(mine);
      }
    }
  });

  it('a card revealed to all carries its data for every viewer', async () => {
    const session = makeSession();
    const changes = capture(session);
    await executeReveal(session, ctx({ pieces: { inventory: 'deck', select: { id: 'c2' } }, to: 'all' }));

    for (const viewer of ['alice', 'bob']) {
      expect(ofKind(projectStateChanges(session, changes, viewer), 'piece:revealed')).toMatchObject({
        pieceId: 'c2',
        piece: { properties: { rank: '7' } },
      });
    }
  });

  it('a card flipped face up where face-up cards are visible carries its data', async () => {
    const session = makeSession();
    const changes = capture(session);
    await executeFlip(session, ctx({ pieces: { inventory: 'row', select: { id: 'r1' } }, to: 'face-up' }));

    expect(ofKind(projectStateChanges(session, changes, 'bob'), 'piece:flipped')).toMatchObject({
      pieceId: 'r1',
      faceUp: true,
      piece: { faceUp: true, properties: { rank: 'Q' } },
    });
  });

  it('a card flipped face down there carries nothing', async () => {
    const session = makeSession();
    session.state.gamepieces['r1'].faceUp = true;
    const changes = capture(session);
    await executeFlip(session, ctx({ pieces: { inventory: 'row', select: { id: 'r1' } }, to: 'face-down' }));

    const flipped = ofKind(projectStateChanges(session, changes, 'bob'), 'piece:flipped');
    expect(flipped === undefined || !('piece' in flipped)).toBe(true);
  });

  it('a new top card of a top-revealed pile carries its data', async () => {
    const session = makeSession();
    const changes = capture(session);
    await executeMove(session, ctx({ from: { inventory: 'deck', select: { id: 'c3' } }, to: { inventory: 'discard' } }));

    expect(ofKind(projectStateChanges(session, changes, 'bob'), 'inventory:top-changed')).toMatchObject({
      pieceId: 'c3',
      piece: { properties: { rank: '2' } },
    });
  });
});
