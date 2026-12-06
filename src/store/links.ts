// Scope Soup's record of the links people made or accepted between Items (#368): who made each and why, and the links of a type the
// Item's host cannot keep, which only this record has (this machine's store). A JSON list in the kv table.

import type { StoredLink } from "../model/types.ts";
import { KEYS } from "./keys.ts";
import type { Store } from "./store.ts";

export function readLinks(store: Store): StoredLink[] {
  try {
    const parsed: unknown = JSON.parse(store.getValue(KEYS.links) ?? "[]");
    return Array.isArray(parsed) ? (parsed as StoredLink[]) : [];
  } catch {
    return [];
  }
}

const same = (a: Pick<StoredLink, "from" | "type" | "to">, b: Pick<StoredLink, "from" | "type" | "to">): boolean => a.from === b.from && a.type === b.type && a.to === b.to;

/** Keeps `link`, in place of one of the same Items and type, with an event in the same transaction. */
export function keepLink(store: Store, link: StoredLink, actor: string, reason: string): void {
  store.tx(() => {
    store.setValue(KEYS.links, JSON.stringify([...readLinks(store).filter((each) => !same(each, link)), link]));
    store.appendEvent({ kind: "person.link_added", subject: link.from, actor, data: { reason, type: link.type, to: link.to, kept: link.kept } }, link.at);
  });
}

/** Forgets a link, with an event in the same transaction. */
export function dropLink(store: Store, link: Pick<StoredLink, "from" | "type" | "to">, actor: string, reason: string, at: string): void {
  store.tx(() => {
    store.setValue(KEYS.links, JSON.stringify(readLinks(store).filter((each) => !same(each, link))));
    store.appendEvent({ kind: "person.link_removed", subject: link.from, actor, data: { reason, type: link.type, to: link.to } }, at);
  });
}
