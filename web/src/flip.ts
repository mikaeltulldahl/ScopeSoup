// How the board's cards glide to a new place (boardMoves.ts `useFlip`). Pure (no DOM), so src/webFlip.test.ts can test it.

/** A glide from the old place: how far the card has to travel back. */
export interface Glide {
  key: string;
  dx: number;
  dy: number;
}

/** How long a card takes to settle after a drop or an agent's move. */
export const GLIDE_MS = 220;
/** A vote moves two cards past each other: slow enough to follow. */
export const VOTE_GLIDE_MS = 650;
/** A vote's card stays the one to lift this long after the click, until the board has shown the new order. */
const LIFT_FOR_MS = 5000;

let lifting: { key: string; until: number } | undefined;

/** The card a person voted on: it passes on top of the card it overtakes, in the glide that follows. */
export function liftCard(key: string, now: number = Date.now()): void {
  lifting = { key, until: now + LIFT_FOR_MS };
}

/**
 * The card to draw on top while the cards glide: the one voted on if it moves, else the one that travels furthest (the card that
 * jumped over the others, not the ones it pushed aside). Undefined for no glide.
 */
export function topCard(glides: readonly Glide[], now: number = Date.now()): string | undefined {
  if (lifting && lifting.until >= now && glides.some((glide) => glide.key === lifting!.key)) return lifting.key;
  let best: Glide | undefined;
  for (const glide of glides) if (!best || Math.hypot(glide.dx, glide.dy) > Math.hypot(best.dx, best.dy)) best = glide;
  return best?.key;
}

/** Whether the glides that follow are a vote's: slower. Ends the lift once the voted card has glided. */
export function glideTime(glides: readonly Glide[], now: number = Date.now()): number {
  const voted = lifting !== undefined && lifting.until >= now && glides.some((glide) => glide.key === lifting!.key);
  if (voted) lifting = undefined;
  return voted ? VOTE_GLIDE_MS : GLIDE_MS;
}

/** For tests: forget the card to lift. */
export function resetLift(): void {
  lifting = undefined;
}
