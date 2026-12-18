// ---------------------------------------------------------------------------
// StateChangeEvent — per-effect state mutations, emitted in batch after each
// player action. Projected per-viewer by the server before sending over the wire.
// ---------------------------------------------------------------------------

import type { InventoryPosition } from "#chaincraft/types.js";
import type { ProjectedGamepiece } from "#chaincraft/state/projection.js";
export type { InventoryPosition };

/**
 * `piece` on an event: the piece as the receiving player may see it (same shape as
 * `ProjectedState.gamepieces`). Added by per-viewer projection whenever the event names a piece
 * the viewer can see, so a client can show a piece that just became visible (dealt to them,
 * drawn face up, revealed) without fetching the whole state. Never set by effects.
 */
type WithPiece = { piece?: ProjectedGamepiece };

// ---------------------------------------------------------------------------
// Shared references
// ---------------------------------------------------------------------------

/** Identifies a specific inventory instance. */
export interface InventoryRef {
  inventoryId: string;
  /** playerId for player-scoped, pieceId for piece-scoped; omitted for game-scoped. */
  ownerId?: string;
}

// ---------------------------------------------------------------------------
// Piece events
// ---------------------------------------------------------------------------

/** A piece moved between inventories or was repositioned within one. */
export interface PieceMovedEvent extends WithPiece {
  kind: "piece:moved";
  pieceId: string;
  from: { inventory: InventoryRef; position?: InventoryPosition };
  to: { inventory: InventoryRef; position?: InventoryPosition };
}

/** Multiple pieces distributed from one source to multiple targets (a deal). */
export interface PiecesDistributedEvent {
  kind: "pieces:distributed";
  from: { inventory: InventoryRef; position?: InventoryPosition };
  /** Ordered — reflects deal sequence (first entry dealt first). */
  deals: Array<
    {
      pieceId: string;
      to: { inventory: InventoryRef; position?: InventoryPosition };
    } & WithPiece
  >;
}

/** A piece was flipped face-up or face-down. */
export interface PieceFlippedEvent extends WithPiece {
  kind: "piece:flipped";
  pieceId: string;
  faceUp: boolean;
}

/** A die was rolled — new random face value assigned. */
export interface PieceRolledEvent {
  kind: "piece:rolled";
  pieceId: string;
  faceValue: number | string;
}

/** A tile piece's orientation changed. */
export interface PieceOrientedEvent {
  kind: "piece:oriented";
  pieceId: string;
  orientationIndex: number;
}

/** A piece's exhausted state changed (tapped/untapped, used/refreshed). */
export interface PieceExhaustedEvent {
  kind: "piece:exhausted";
  pieceId: string;
  exhausted: boolean;
}

/** A property on a piece was set or adjusted. */
export interface PiecePropertyChangedEvent {
  kind: "piece:property-changed";
  pieceId: string;
  property: string;
  oldValue: unknown;
  newValue: unknown;
}

/** A piece was revealed to specific players (visibility override applied). */
export interface PieceRevealedEvent extends WithPiece {
  kind: "piece:revealed";
  pieceId: string;
  visibleTo: string[] | "all";
}

/** A piece's visibility override was removed (reverts to inventory default). */
export interface PieceHiddenEvent {
  kind: "piece:hidden";
  pieceId: string;
  /** Audience that held the override; used by projection only, never sent to clients. */
  previousVisibleTo?: string[] | "all";
}

// ---------------------------------------------------------------------------
// Inventory events
// ---------------------------------------------------------------------------

/** An inventory's piece order was randomized. */
export interface InventoryShuffledEvent {
  kind: "inventory:shuffled";
  inventory: InventoryRef;
}

/**
 * The top piece of a top-revealed stack may have changed. Produced only by
 * per-viewer projection, once per touched inventory per batch, never by effects.
 */
export interface InventoryTopChangedEvent extends WithPiece {
  kind: "inventory:top-changed";
  inventory: InventoryRef;
  /** Final top of the stack; null when empty, "__redacted__" when this viewer cannot see it. */
  pieceId: string | null;
}

// ---------------------------------------------------------------------------
// State property events
// ---------------------------------------------------------------------------

/** A game-level or player-level state property changed. */
export interface StatePropertyChangedEvent {
  kind: "state:property-changed";
  scope: "game" | "player";
  /** Present when scope is "player". */
  playerId?: string;
  property: string;
  oldValue: unknown;
  newValue: unknown;
}

// ---------------------------------------------------------------------------
// Union
// ---------------------------------------------------------------------------

export type StateChangeEvent =
  | PieceMovedEvent
  | PiecesDistributedEvent
  | PieceFlippedEvent
  | PieceRolledEvent
  | PieceOrientedEvent
  | PieceExhaustedEvent
  | PiecePropertyChangedEvent
  | PieceRevealedEvent
  | PieceHiddenEvent
  | InventoryShuffledEvent
  | InventoryTopChangedEvent
  | StatePropertyChangedEvent;
