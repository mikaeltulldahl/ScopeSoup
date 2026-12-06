// How the board's cards glide to a new place (boardMoves.ts `useFlip`): one movement and easing for a drop, a refresh, a vote and
// an Undo (#372); a vote and an Undo slower, so the two cards can be followed as they pass. Pure (no DOM), so src/webFlip.test.ts
// can test it.

/** A card's box on the page. */
export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** A glide from the old place: how far the card has to travel back. */
export interface Glide {
  key: string;
  dx: number;
  dy: number;
}

/** How long a glide takes (a drop, a refresh), and how every glide eases. */
export const GLIDE_MS = 340;
export const GLIDE_EASING = "cubic-bezier(0.2, 0.8, 0.2, 1)";
/** A vote or an Undo moves two cards past each other: slow enough to follow (as before #372). */
export const VOTE_GLIDE_MS = 650;

/** A card's lift lasts this long after the click or the drop, until the board has drawn the new order. */
const LIFT_FOR_MS = 5000;

let lifting: { key: string; until: number; ms: number } | undefined;

/**
 * The card a person moved (a vote, a drop, an Undo): it passes on top of the cards it overtakes in the glide that follows, which
 * takes `ms` (VOTE_GLIDE_MS for a vote or an Undo).
 */
export function liftCard(key: string, ms: number = GLIDE_MS, now: number = Date.now()): void {
  lifting = { key, until: now + LIFT_FOR_MS, ms };
}

/** How long the glides take: the lifted card's time when it is among them, else GLIDE_MS. */
export function glideMs(glides: readonly Glide[], now: number = Date.now()): number {
  return lifting && lifting.until >= now && glides.some((glide) => glide.key === lifting!.key) ? lifting.ms : GLIDE_MS;
}

/** Whether a box was measured: an element not laid out (detached, hidden) has none, and nothing glides from or to it. */
export const measured = (box: Box | undefined): box is Box => box !== undefined && box.w > 0 && box.h > 0 && Number.isFinite(box.x) && Number.isFinite(box.y);

/** The glide of a card that was at `was` and is at `now`: none when either box was not measured, or it has not moved. */
export function glideBetween(key: string, was: Box | undefined, now: Box | undefined): Glide | undefined {
  if (!measured(was) || !measured(now)) return undefined;
  const dx = was.x - now.x;
  const dy = was.y - now.y;
  return Math.abs(dx) < 1 && Math.abs(dy) < 1 ? undefined : { key, dx, dy };
}

/**
 * The card drawn on top while the cards glide: the one lifted if it moves, else the one that travels furthest. Undefined for no
 * glide. Once its glide starts the lift lasts as long as the glide, so a render that restarts the glides keeps it on top.
 */
export function topCard(glides: readonly Glide[], now: number = Date.now()): string | undefined {
  if (lifting && lifting.until >= now && glides.some((glide) => glide.key === lifting!.key)) {
    lifting = { ...lifting, until: now + lifting.ms };
    return lifting.key;
  }
  let best: Glide | undefined;
  for (const glide of glides) if (!best || Math.hypot(glide.dx, glide.dy) > Math.hypot(best.dx, best.dy)) best = glide;
  return best?.key;
}

/** For tests: forget the card to lift. */
export function resetLift(): void {
  lifting = undefined;
}
