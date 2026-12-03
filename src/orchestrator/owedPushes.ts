// Pushes a branch still owes on this machine (#271): a job went (its Item closed, or another machine went on with it) after one try to
// push what was only here failed. The job is gone; the branch stays here, on this list, until `retryOwedPushes` pushes it, finds nothing
// only here any more, or its Item is set abandoned. While it is owed this machine keeps its claim on the open Item (#344), until a person's
// To do or Triage move here lets it go (`letGoOwedClaim`). The board shows each as a notice for the project, except while a job here owns it.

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
   * A person's To do or Triage move on this machine let go of the claim kept for this push (#344): the push stays owed, and merges into
   * the branch like any push once it goes through.
   */
  letGo?: true;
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

/**
 * A person's To do or Triage move on this machine, which owes a push of the Item's work and keeps its claim for it (#344): the claim goes at
 * the next tick, and the push stays owed. Writes the event in the same transaction. False when no push of the Item is owed here.
 */
export function letGoOwedClaim(store: Store, key: string, by: string, at: string): boolean {
  const owed = readOwedPushes(store);
  if (!owed.some((each) => each.item === key && !each.letGo)) return false;
  store.tx(() => {
    writeOwedPushes(store, owed.map((each) => (each.item === key ? { ...each, letGo: true as const } : each)));
    store.appendEvent({ kind: "orchestrator.owed_claim_let_go", subject: key, actor: by, data: { reason: `${by} started the Item over: this machine lets it go, and its unpushed work is pushed into the branch when it can be.` } }, at);
  });
  return true;
}
