// An Item as its host returned it, into the store.

import type { WorkItem } from "../model/types.ts";
import type { Store } from "../store/store.ts";

/** GitHub and Jira can answer with data that is some seconds old. Scope Soup takes it to be at most this old. */
export const READ_BEHIND_MS = 10_000;

/** The hosts that do this. The meta branch does not, and the times in it come from other machines' clocks. */
const COPIED: readonly string[] = ["github", "jira"];

/**
 * Stores `item`, which its host returned at `at`. If the host answered with old data, it stores nothing and returns false: the answer is
 * from before the stored version, and that came in less than `READ_BEHIND_MS` ago (#543). Once more time has passed, the host is believed
 * even when its time is earlier: the project may point at another repository, or the host's data was restored.
 */
export function storeRead(store: Store, item: WorkItem, at: string): boolean {
  const stored = COPIED.includes(item.ref.host) ? store.get<WorkItem>(item.ref) : null;
  if (stored && Date.parse(item.updatedAt) < Date.parse(stored.updatedAt)) {
    const since = Date.parse(at) - Date.parse(store.storedAt(item.ref) ?? "");
    if (Math.abs(since) < READ_BEHIND_MS) return false;
  }
  store.put(item, "sync", at);
  return true;
}
