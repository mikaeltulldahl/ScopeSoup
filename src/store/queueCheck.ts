// The merge queue's check on this machine: that one runs, and that one was cut off (Stop, or Scope Soup itself stopped) and has not run
// again. The batch stays "testing" meanwhile, so the board reads here whether its check runs.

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

/** The check of `batch` starts now. */
export const checkStarted = (store: Pick<Store, "setValue">, batch: string): void => store.setValue(KEYS.queueCheck, JSON.stringify({ batch }));

/** The check that ran came to its end. */
export const checkEnded = (store: Pick<Store, "setValue">): void => store.setValue(KEYS.queueCheck, "");

/** Whatever check ran is cut off: by Stop, or, read at a start-up, with the process that ran it. */
export function checkCut(store: Pick<Store, "getValue" | "setValue">): void {
  const check = read(store);
  if (check && !check.cut) store.setValue(KEYS.queueCheck, JSON.stringify({ ...check, cut: true }));
}

/** The batch whose check was cut off and has not run again. */
export function cutCheckOf(store: Pick<Store, "getValue">): string | undefined {
  const check = read(store);
  return check?.cut ? check.batch : undefined;
}
