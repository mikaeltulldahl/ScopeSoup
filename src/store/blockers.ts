// Scope Soup's own blockers live in the Item's log (a `blocked` line, meta branch), so every machine folds the same ones. A line this
// machine could not write (the meta remote did not answer) is owed here, the newest per Item, and the tick writes it again
// (`retryOwedBlocked` in orchestrator/cycle.ts). Until it is written, this machine reads its owed line as the Item's newest one
// (`withOwedBlocked`), so it does not start the Item it just found blocked; the other machines read it once it is written.

import type { Ref, WorkItem } from "../model/types.ts";
import { refKey } from "../model/types.ts";
import type { Store } from "./store.ts";

const KEY = "scopesoup.owedBlocked";

/** A `blocked` line owed to an Item's log: the Item, its blockers (empty: clears them) and when it was first owed. */
export interface OwedBlocked {
  item: Ref;
  on: Ref[];
  since: string;
}

const plain = (ref: Ref): Ref => ({ host: ref.host, kind: ref.kind, id: ref.id });

export function loadOwedBlocked(store: Store): Record<string, OwedBlocked> {
  const text = store.getValue(KEY);
  if (!text) return {};
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, OwedBlocked>) : {};
  } catch {
    return {};
  }
}

/** Owes `item`'s `blocked` line (replacing one owed before), with an event. */
export function oweBlocked(store: Store, item: Ref, on: readonly Ref[], at: string, reason: string): void {
  store.tx(() => {
    const all = loadOwedBlocked(store);
    const key = refKey(item);
    all[key] = { item: plain(item), on: on.map(plain), since: all[key]?.since ?? at };
    store.setValue(KEY, JSON.stringify(all));
    store.appendEvent({ kind: "orchestrator.blocked_owed", subject: key, actor: "orchestrator", data: { reason, on: on.map(refKey) } }, at);
  });
}

/** Drops the line owed to `item` (written, or no longer needed), with an event; nothing when none is owed. */
export function settleOwedBlocked(store: Store, item: Ref, at: string, kind: string, reason: string): void {
  const all = loadOwedBlocked(store);
  const key = refKey(item);
  if (!all[key]) return;
  store.tx(() => {
    delete all[key];
    store.setValue(KEY, JSON.stringify(all));
    store.appendEvent({ kind, subject: key, actor: "orchestrator", data: { reason } }, at);
  });
}

/**
 * The items with an owed `blocked` line read as if it were written: Scope Soup's blockers from the log's newest `blocked` line are
 * replaced by the owed ones. Items without one are returned as they are.
 */
export function withOwedBlocked(items: WorkItem[], owed: Record<string, OwedBlocked>): WorkItem[] {
  if (Object.keys(owed).length === 0) return items;
  return items.map((item) => {
    const line = owed[refKey(item.ref)];
    if (!line) return item;
    const logged = (item.log ?? []).filter((each) => each.kind === "blocked").pop()?.fields.on;
    const before = new Set(Array.isArray(logged) ? logged : []);
    const kept = item.blockedBy.filter((each) => !before.has(each.id));
    return { ...item, blockedBy: [...kept, ...line.on.filter((each) => !kept.some((other) => other.id === each.id))] };
  });
}
