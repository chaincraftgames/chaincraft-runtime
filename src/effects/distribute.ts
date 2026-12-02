// ---------------------------------------------------------------------------
// Effect executor: distribute
//
// Deals a fixed number of pieces from a source inventory to all players,
// optionally filtered by role.
//
// Effect shape:
//   {
//     kind: 'distribute',
//     from: GamepieceSelectorSchema,   // source (from.count is overridden internally)
//     to: {
//       inventory: string,             // player-scoped destination inventory type
//       roles?: string[],              // optional — restrict to players holding one of these roles
//     },
//     count: number,                   // pieces to deal to each player
//     style: 'round-robin' | 'batch',  // default 'round-robin'
//   }
//
// Dealing styles:
//   round-robin — deal 1 piece to each player in turn, repeat 'count' times.
//                 Mimics natural card dealing. Piece order: player[i % n].
//   batch       — deal 'count' pieces to player[0], then player[1], etc.
//                 Useful for handing out resource bundles.
//
// Role filtering:
//   When to.roles is set, only players whose property values include one of
//   the listed role IDs receive pieces.
// ---------------------------------------------------------------------------

import type { GameSession, EffectContext } from "#chaincraft/types.js";
import { selectGamepieceRefs } from "#chaincraft/effects/gamepiece-selector.js";
import type { GamepieceSelector } from "#chaincraft/effects/gamepiece-selector.js";
import { getInventory } from "#chaincraft/inventory/index.js";
import { clearRevealOverride } from "#chaincraft/effects/reveal-hide.js";

type DistributeTarget = { inventory: string; roles?: string[] };
type DistributeEffectDef = {
  from: GamepieceSelector;
  to: DistributeTarget;
  count: number;
  style?: "round-robin" | "batch";
};

/**
 * Resolve the ordered list of player IDs that will receive pieces.
 * Always all players, optionally filtered to those holding a listed role.
 */
function resolveTargetPlayers(
  session: GameSession,
  to: DistributeTarget,
): string[] {
  let players = [...session.players];

  if (to.roles && to.roles.length > 0) {
    players = players.filter((playerId) =>
      to.roles!.some((role) =>
        session.state.players[playerId]?.roles.includes(role),
      ),
    );
  }

  return players;
}

export async function executeDistribute(
  session: GameSession,
  ctx: EffectContext<DistributeEffectDef>,
): Promise<void> {
  const {
    from,
    to,
    count: countPerTarget,
    style = "round-robin",
  } = ctx.effectDef;

  // 1. Resolve target players
  const targetPlayerIds = resolveTargetPlayers(session, to);
  if (targetPlayerIds.length === 0) return;

  // 2. Select pieces from source — override count to totalNeeded
  const totalNeeded = countPerTarget * targetPlayerIds.length;
  const fromWithCount = { ...from, count: totalNeeded };
  const selected = selectGamepieceRefs(session, ctx, fromWithCount);
  if (selected.length === 0) return;
  const pieceIds = selected.map((r) => r.pieceId);

  // 3. Remove selected pieces from the inventory each came from
  const sourceInvId = from.inventory;
  // The deal event reports one source; a multi-player source reports the first owner.
  const sourcePlayerId = selected[0].ownerId;
  for (const { pieceId, inventory } of selected) {
    if (inventory.has(pieceId)) inventory.remove(pieceId);
  }

  // 4. Distribute to targets
  const destInvId = to.inventory;
  const numTargets = targetPlayerIds.length;

  type Deal = {
    pieceId: string;
    to: { inventory: { inventoryId: string; ownerId?: string } };
  };
  const deals: Deal[] = [];

  if (style === "round-robin") {
    // Piece i goes to targetPlayerIds[i % numTargets]
    for (let i = 0; i < pieceIds.length; i++) {
      const targetPlayerId = targetPlayerIds[i % numTargets];
      const destInv = getInventory(session, destInvId, targetPlayerId);
      if (destInv) {
        destInv.add(pieceIds[i]);
        const piece = session.state.gamepieces[pieceIds[i]];
        if (piece) piece.ownerId = targetPlayerId;
        deals.push({
          pieceId: pieceIds[i],
          to: {
            inventory: { inventoryId: destInvId, ownerId: targetPlayerId },
          },
        });
      }
    }
  } else {
    // batch: deal countPerTarget pieces to each target in sequence
    for (let t = 0; t < numTargets; t++) {
      const targetPlayerId = targetPlayerIds[t];
      const destInv = getInventory(session, destInvId, targetPlayerId);
      if (destInv) {
        for (let i = 0; i < countPerTarget; i++) {
          const pieceIdx = t * countPerTarget + i;
          if (pieceIdx >= pieceIds.length) break;
          destInv.add(pieceIds[pieceIdx]);
          const piece = session.state.gamepieces[pieceIds[pieceIdx]];
          if (piece) piece.ownerId = targetPlayerId;
          deals.push({
            pieceId: pieceIds[pieceIdx],
            to: {
              inventory: { inventoryId: destInvId, ownerId: targetPlayerId },
            },
          });
        }
      }
    }
  }

  if (deals.length > 0) {
    session.events.emit({
      kind: "state:change",
      change: {
        kind: "pieces:distributed",
        from: {
          inventory: { inventoryId: sourceInvId, ownerId: sourcePlayerId },
        },
        deals,
      },
    });

    for (const { pieceId } of deals) {
      const hidden = clearRevealOverride(session, pieceId);
      if (hidden) session.events.emit({ kind: "state:change", change: hidden });
    }
  }
}
