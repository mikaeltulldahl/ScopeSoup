// An Item as its host returned it, into the store.

import type { WorkItem } from "../model/types.ts";
import type { Store } from "../store/store.ts";

/** How old what a read of GitHub or Jira shows can be: the copies of their data follow each other within seconds. */
export const READ_BEHIND_MS = 10_000;

/** The hosts whose data has such copies. The meta branch has none, and the times there are other machines'. */
const COPIED: readonly string[] = ["github", "jira"];

/**
 * Stores `item` as read at `at`. False, and nothing stored, when the read came from a copy of the host's data that is behind: its
 * `updatedAt` is before the stored one's, which was stored less than `READ_BEHIND_MS` ago (#543). After that the host is right whatever
 * its time says: the project can be on another repository, or the host's data was put back.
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
