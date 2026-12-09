// When the person last acted on this board, kept in this browser (localStorage, like person.ts): Replay (#454) starts where they
// were away from. One stored time, written on each click or key; what it was before a pause longer than AWAY_MS is when they left.
// Pure apart from the storage handed in.

import { storageKey } from "./base.ts";
import type { HeldStorage } from "./heldAnswers.ts";
import { browserStorage } from "./heldAnswers.ts";

/** A pause this long between two actions is being away. */
export const AWAY_MS = 30 * 60_000;
const KEY = storageKey("scopesoup.lastActed");

const read = (storage: HeldStorage | null): number | null => {
  try {
    const at = Number(storage?.getItem(KEY));
    return Number.isFinite(at) && at > 0 ? at : null;
  } catch {
    return null;
  }
};

/** Keeps the time of this action; returns when the person left before it, if they were away. */
export function act(storage: HeldStorage | null, now: number): number | null {
  const last = read(storage);
  try {
    storage?.setItem(KEY, String(now));
  } catch {
    // Storage that refuses: no "since you were away".
  }
  return last !== null && now - last > AWAY_MS ? last : null;
}

let away: number | null = null;

/** When the person last left this board, as far as this browser knows; null for not known. */
export const awaySince = (): number | null => away;

/** Watches the person's actions on the page (`window`) from now on; the first is this visit. */
export function watchActions(page: { addEventListener(type: string, listener: () => void, options: { capture: boolean; passive: boolean }): void }): void {
  away = act(browserStorage(), Date.now());
  const acted = () => {
    away = act(browserStorage(), Date.now()) ?? away;
  };
  page.addEventListener("pointerdown", acted, { capture: true, passive: true });
  page.addEventListener("keydown", acted, { capture: true, passive: true });
}
