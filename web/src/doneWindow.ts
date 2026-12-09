// How far back the overview's Done lane reaches. The choice is the viewer's own, kept in this browser (localStorage) like the
// person and the theme, so it needs no config key. Pure (no DOM at import), so src/webDoneWindow.test.ts can test it.

import type { HeldStorage } from "./heldAnswers.ts";
import { browserStorage } from "./heldAnswers.ts";

export const DONE_WINDOWS = ["day", "week", "month", "all"] as const;
export type DoneWindow = (typeof DONE_WINDOWS)[number];
/** A week: the Items a person still remembers, without the lane growing for ever. */
export const DEFAULT_DONE_WINDOW: DoneWindow = "week";
export const DONE_WINDOW_KEY = "scopesoup.doneWindow";

/** The drop-down's words, and the words of the hidden count ("... finished more than a week ago"). */
export const DONE_WINDOW_WORDS: Readonly<Record<DoneWindow, { option: string; ago: string }>> = {
  day: { option: "1 day", ago: "a day" },
  week: { option: "1 week", ago: "a week" },
  month: { option: "1 month", ago: "a month" },
  all: { option: "all", ago: "" },
};

const DAY = 24 * 3600_000;
const SPAN: Record<DoneWindow, number> = { day: DAY, week: 7 * DAY, month: 30 * DAY, all: Infinity };

export function readDoneWindow(storage: HeldStorage | null = browserStorage()): DoneWindow {
  try {
    const value = storage?.getItem(DONE_WINDOW_KEY);
    return DONE_WINDOWS.find((each) => each === value) ?? DEFAULT_DONE_WINDOW;
  } catch {
    return DEFAULT_DONE_WINDOW;
  }
}

/** Remembers the choice; a storage that throws is left alone (the choice then holds for this page only). */
export function writeDoneWindow(storage: HeldStorage | null, value: DoneWindow): void {
  try {
    storage?.setItem(DONE_WINDOW_KEY, value);
  } catch {
    // No storage here.
  }
}

/** The cards finished within the interval (a card without a time stays), and how many were hidden. `now` is in milliseconds. */
export function hideOld<T extends { since?: string }>(cards: readonly T[], window: DoneWindow, now: number): { shown: T[]; hidden: number } {
  const shown = cards.filter((card) => card.since === undefined || now - Date.parse(card.since) <= SPAN[window]);
  return { shown, hidden: cards.length - shown.length };
}
