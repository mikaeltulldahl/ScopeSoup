// The store is a cache of the project's host (decision 182): what it holds of any other host is not the project's Items. Made from the
// settings as they are at start, so a machine that was off while the host changed, and one that made the change, end the same.

import type { RefKind, WorkItem } from "../model/types.ts";
import type { Store } from "../store/store.ts";
import { cursorKey, lastOkKey } from "./syncHost.ts";

/** How much of a host this machine reads: all its Items, or (the meta branch beside GitHub or Jira) only the drafts. */
export type HostScope = "all" | "drafts";

const ACTOR = "sync";
const KINDS: readonly RefKind[] = ["work", "change", "run", "batch"];
/** The scope a host was last read with, so a cursor made for another scope is not trusted. */
export const scopeKey = (hostId: string): string => `sync:${hostId}:scope`;

export interface Left {
  /** The hosts whose rows were dropped. */
  hosts: string[];
  rows: number;
}

/**
 * Drops the rows of every host that is not one of `current` (Items, changes, runs, batches: not Scope Soup's own sessions, which are
 * under the host `scopesoup`), and of a draft-only host what is not a draft. A host's cursors go with its rows, and with a change of scope,
 * so the next pass lists it afresh: going back to a host reads its Items again from it. Nothing is written to any host; events, usage,
 * links and the Item drafts on the meta branch stay.
 */
export function keepCurrentHosts(store: Store, current: ReadonlyMap<string, HostScope>, isDraft: (work: WorkItem) => boolean, at: string): Left {
  const left: Left = { hosts: [], rows: 0 };
  const forget = (hostId: string): void => {
    for (const part of ["work", "changes"] as const) store.deleteValue(cursorKey(hostId, part));
    store.deleteValue(lastOkKey(hostId));
    store.deleteValue(scopeKey(hostId));
  };
  store.tx(() => {
    const seen = new Set<string>();
    for (const kind of KINDS) {
      for (const object of store.list<{ ref: { host: string; kind: RefKind; id: string } }>(kind)) {
        const host = object.ref.host;
        if (host === "scopesoup") continue;
        const scope = current.get(host);
        if (scope === "all" || (scope === "drafts" && kind === "work" && isDraft(object as unknown as WorkItem))) continue;
        const reason = scope ? `${object.ref.id} is not a draft: the project reads only the drafts on ${host}.` : `${object.ref.id} is on ${host}, which is not the project's host any more; it leaves the board and stays there.`;
        if (store.remove(object.ref, ACTOR, at, { reason })) left.rows += 1;
        seen.add(host);
      }
    }
    for (const host of seen) {
      forget(host);
      if (!current.has(host) && !left.hosts.includes(host)) left.hosts.push(host);
    }
    for (const [host, scope] of current) {
      if (store.getValue(scopeKey(host)) === scope) continue;
      // Read as another scope last time (or never): its cursors say what that read had, not what this one needs.
      for (const part of ["work", "changes"] as const) store.deleteValue(cursorKey(host, part));
      store.setValue(scopeKey(host), scope);
    }
  });
  return left;
}
