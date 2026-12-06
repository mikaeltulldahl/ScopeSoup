// How the board's cards glide to a new place (boardMoves.ts `useFlip`): one movement for a vote, an Undo, a drop and a refresh
// (#372). Pure (no DOM), so src/webFlip.test.ts can test it.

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

/** How long every glide takes, and how it eases. */
export const GLIDE_MS = 340;
export const GLIDE_EASING = "cubic-bezier(0.2, 0.8, 0.2, 1)";

/** A card's lift lasts this long after the click or the drop, until the board has drawn the new order. */
const LIFT_FOR_MS = 5000;

let lifting: { key: string; until: number } | undefined;

/** The card a person moved (a vote, a drop, an Undo): it passes on top of the cards it overtakes in the glide that follows. */
export function liftCard(key: string, now: number = Date.now()): void {
  lifting = { key, until: now + LIFT_FOR_MS };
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
    lifting = { key: lifting.key, until: now + GLIDE_MS };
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
