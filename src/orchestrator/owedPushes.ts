// Pushes a closed Item's branch still owes on this machine (#271): a close as done, or a branch kept at close, tried to push what was
// only here once and failed. The job is gone (a closed Item keeps no job, claim or worktree); the branch stays here, on this list, until
// the pass over closed Items' branches (`clearClosedBranches`) pushes it. The board shows each as a notice for the project.

import type { Store } from "../store/store.ts";

export const OWED_PUSHES_KEY = "orchestrator.owed_pushes";

export interface OwedPush {
  /** The Item's key and id. */
  item: string;
  id: string;
  branch: string;
  /** What the last push said, and when the first failed. */
  error: string;
  since: string;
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
