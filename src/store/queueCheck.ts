// For the board's texts only: whether the merge queue's check of a batch runs on this machine now, or was cut off (by Stop, or by the end of
// the process) and has not run again. The batch's status is "testing" in both cases. The queue does not read this to decide what runs.

import { KEYS } from "./keys.ts";
import type { Store } from "./store.ts";

interface QueueCheck {
  batch: string;
  cut?: true;
}

function read(store: Pick<Store, "getValue">): QueueCheck | null {
  try {
    const value = JSON.parse(store.getValue(KEYS.queueCheck) || "null") as QueueCheck | null;
    return typeof value?.batch === "string" ? value : null;
  } catch {
    return null;
  }
}

/** Records that the check of `batch` runs. */
export const checkStarted = (store: Pick<Store, "setValue">, batch: string): void => store.setValue(KEYS.queueCheck, JSON.stringify({ batch }));

/** Clears the record: the check passed, failed or could not be run, or GitHub runs it. */
export const checkEnded = (store: Pick<Store, "setValue">): void => store.setValue(KEYS.queueCheck, "");

/** Marks the recorded check as cut off: when Stop ended it, and at every start of Scope Soup, as a check the last process ran ended with it. */
export function checkCut(store: Pick<Store, "getValue" | "setValue">): void {
  const check = read(store);
  if (check && !check.cut) store.setValue(KEYS.queueCheck, JSON.stringify({ ...check, cut: true }));
}

/** The batch whose check was cut off and has not run again, or undefined. */
export function cutCheckOf(store: Pick<Store, "getValue">): string | undefined {
  const check = read(store);
  return check?.cut ? check.batch : undefined;
}
