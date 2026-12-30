// An Item as its host returned it, into the store.

import type { WorkItem } from "../model/types.ts";
import type { Store } from "../store/store.ts";

/** How old what a read of GitHub or Jira shows can be: the copies of their data follow each other within seconds. */
export const READ_BEHIND_MS = 10_000;

/**
 * Stores `item` as read at `at`. False, and nothing stored, when the read came from a copy of the host's data that is behind: its
 * `updatedAt` is before the stored one's, which was stored less than `READ_BEHIND_MS` ago (#543). After that the host is right whatever
 * its time says: the project can be on another repository, or the host's data was put back. On a host whose Items are logs
 * (`keepsLogs`, the meta branch) there are no such copies, and the times are other machines'.
 */
export function storeRead(store: Store, item: WorkItem, at: string, keepsLogs: boolean): boolean {
  const stored = keepsLogs ? null : store.get<WorkItem>(item.ref);
  if (stored && Date.parse(item.updatedAt) < Date.parse(stored.updatedAt)) {
    const since = Date.parse(at) - Date.parse(store.storedAt(item.ref) ?? "");
    if (Math.abs(since) < READ_BEHIND_MS) return false;
  }
  store.put(item, "sync", at);
  return true;
}
