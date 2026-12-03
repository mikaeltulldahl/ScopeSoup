// Pushes a branch still owes on this machine (#271): a job went (its Item closed, or another machine went on with it) after one try to
// push what was only here failed. The job is gone; the branch stays here, on this list, until `retryOwedPushes` pushes it, finds nothing
// only here any more, its Item is set abandoned, or a person starts the Item again (the work is then kept here on a branch of its own). The board shows each as a notice for the project, except while a job here owns it.

import type { Store } from "../store/store.ts";

export const OWED_PUSHES_KEY = "orchestrator.owed_pushes";

export interface OwedPush {
  /** The Item's key. */
  item: string;
  branch: string;
  /** What the last push said, and when the first failed. */
  error: string;
  since: string;
  /**
   * How many of a person's restart lines (To do, Triage, Start over) the Item's log had when the push was owed (#344): a count, not a
   * time, so clocks do not matter. One more means a person started the Item again since, and the work is set aside, not pushed.
   */
  restarts: number;
}

/** The pushes owed on this machine, oldest first. */
export function readOwedPushes(store: Store): OwedPush[] {
  try {
    const value: unknown = JSON.parse(store.getValue(OWED_PUSHES_KEY) ?? "[]");
    return Array.isArray(value) ? value.filter((each): each is OwedPush => typeof each === "object" && each !== null && typeof (each as OwedPush).branch === "string") : [];
  } catch {
    return [];
  }
}

/** Writes the list. The caller writes the event in the same transaction. */
export function writeOwedPushes(store: Store, owed: readonly OwedPush[]): void {
  store.setValue(OWED_PUSHES_KEY, JSON.stringify(owed));
}
