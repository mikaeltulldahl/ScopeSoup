// The links between Items a person sees and edits on the Item page (#368), and the hierarchy's loop check (#365). An Item's links are
// read from both sides: its own blockers and the links its host keeps, the other Items' blockers and links that name it, and the links
// only Scope Soup keeps (its record, on hosts that cannot keep a type). Pure.

import type { KeptLinkType, LinkType, Ref, WorkItem } from "../model/types.ts";
import { refKey } from "../model/types.ts";

/**
 * Scope Soup's record of a link a person made or accepted: who made it and why (`by` "triage" for an accepted proposal, with its
 * reason), and whether the host keeps it (`kept: "host"`) or only this record does (`kept: "scopesoup"`, a type the host cannot keep).
 * `from` and `to` are ref keys; `blockedBy` is kept on the blocked Item.
 */
export interface StoredLink {
  from: string;
  type: KeptLinkType | "blockedBy";
  to: string;
  by: string;
  at: string;
  reason?: string;
  kept: "host" | "scopesoup";
}

/** A link type in words, between two Item ids: "A-3 blocked by A-1". */
export const LINK_WORDS: Record<LinkType, string> = { blockedBy: "blocked by", blocks: "blocks", related: "related to", duplicateOf: "duplicate of", conflictsWith: "conflicts with" };

/** How a link reads from one Item: `blocks` is the other side of `blockedBy`, `duplicatedBy` of `duplicateOf`. */
export type LinkSide = "blockedBy" | "blocks" | "related" | "duplicateOf" | "duplicatedBy" | "conflictsWith";

/** One link of an Item as its page shows it. */
export interface LinkOf {
  side: LinkSide;
  other: Ref;
  /** Where the link is kept: on the host, or only in Scope Soup's record (this machine's). */
  kept: "host" | "scopesoup";
  by?: string;
  reason?: string;
  at?: string;
}

/** The side a link of `type` reads as from the Item it starts at, and from the other one. */
const SIDES: Record<KeptLinkType | "blockedBy", [LinkSide, LinkSide]> = {
  blockedBy: ["blockedBy", "blocks"],
  related: ["related", "related"],
  conflictsWith: ["conflictsWith", "conflictsWith"],
  duplicateOf: ["duplicateOf", "duplicatedBy"],
};

/** The side a link type a person or triage names reads as on the Item it is added to. */
export function sideOf(type: LinkType): LinkSide {
  return type === "blocks" ? "blocks" : SIDES[type][0];
}

/** The link as it is kept: on which Item, of which type, to which. Blocks is the other Item's Blocked by. */
export function keptAs(subject: Ref, type: LinkType, other: Ref): { from: Ref; type: KeptLinkType | "blockedBy"; to: Ref } {
  return type === "blocks" ? { from: other, type: "blockedBy", to: subject } : { from: subject, type, to: other };
}

/** The links an Item keeps itself on its host: its blockers, its `links`, and a close as a duplicate. */
function ownLinks(work: WorkItem): { type: KeptLinkType | "blockedBy"; to: Ref }[] {
  const links: { type: KeptLinkType | "blockedBy"; to: Ref }[] = [
    ...work.blockedBy.map((to) => ({ type: "blockedBy" as const, to })),
    ...(work.links ?? []).map((link) => ({ type: link.type, to: link.item })),
  ];
  if (work.duplicateOf && !links.some((link) => link.type === "duplicateOf" && refKey(link.to) === refKey(work.duplicateOf!))) links.push({ type: "duplicateOf", to: work.duplicateOf });
  return links;
}

/** Every link of `item`, from both sides, one per side and other Item, in the order: its own, the other Items', Scope Soup's record. */
export function linksOf(item: WorkItem, works: readonly WorkItem[], stored: readonly StoredLink[]): LinkOf[] {
  const key = refKey(item.ref);
  const found = new Map<string, LinkOf>();
  const said = (from: string, type: string, to: string): StoredLink | undefined => stored.find((each) => each.from === from && each.type === type && each.to === to);
  const add = (side: LinkSide, other: Ref, kept: "host" | "scopesoup", record: StoredLink | undefined): void => {
    if (refKey(other) === key) return;
    const id = `${side} ${refKey(other)}`;
    if (found.has(id)) return;
    found.set(id, { side, other, kept, ...(record ? { by: record.by, at: record.at, ...(record.reason ? { reason: record.reason } : {}) } : {}) });
  };
  for (const link of ownLinks(item)) add(SIDES[link.type][0], link.to, "host", said(key, link.type, refKey(link.to)));
  for (const work of works) {
    const from = refKey(work.ref);
    if (from === key) continue;
    for (const link of ownLinks(work)) if (refKey(link.to) === key) add(SIDES[link.type][1], work.ref, "host", said(from, link.type, key));
  }
  for (const record of stored) {
    if (record.kept !== "scopesoup") continue;
    const ref = (text: string): Ref => works.find((work) => refKey(work.ref) === text)?.ref ?? refOf(text);
    if (record.from === key) add(SIDES[record.type][0], ref(record.to), "scopesoup", record);
    else if (record.to === key) add(SIDES[record.type][1], ref(record.from), "scopesoup", record);
  }
  return [...found.values()];
}

/** A ref from its key ("host:work:id"). */
export function refOf(key: string): Ref {
  const [host = "", kind = "work", ...rest] = key.split(":");
  return { host, kind: kind as Ref["kind"], id: rest.join(":") };
}

/** The Items `item` is linked to with `conflictsWith`, from either side (its first implement step waits while one is busy, decision 115). */
export function conflictsOf(item: WorkItem, works: readonly WorkItem[], stored: readonly StoredLink[]): Ref[] {
  return linksOf(item, works, stored).filter((link) => link.side === "conflictsWith").map((link) => link.other);
}

/** Whether `item` has a link of `type` to `other` already, from either side. */
export function hasLink(item: WorkItem, type: LinkType, other: Ref, works: readonly WorkItem[], stored: readonly StoredLink[]): boolean {
  const side = sideOf(type);
  return linksOf(item, works, stored).some((link) => link.side === side && refKey(link.other) === refKey(other));
}

const isOpen = (work: WorkItem | undefined): boolean => !!work && work.state !== "done" && work.state !== "abandoned";

/**
 * Whether `from` already waits on `target`, directly or through other open Items' blockers (decision 106). A blocker of `target` on
 * `from` would then make a ring of waits.
 */
export function waitsThrough(from: WorkItem, target: Ref, works: readonly WorkItem[]): boolean {
  const byKey = new Map(works.map((work) => [refKey(work.ref), work]));
  const goal = refKey(target);
  const seen = new Set<string>([refKey(from.ref)]);
  const queue: WorkItem[] = [from];
  while (queue.length > 0) {
    for (const ref of queue.shift()!.blockedBy) {
      const key = refKey(ref);
      if (key === goal) return true;
      if (seen.has(key)) continue;
      seen.add(key);
      const next = byKey.get(key);
      if (isOpen(next)) queue.push(next!);
    }
  }
  return false;
}

/** Whether making `parent` the parent of `item` would make a loop: `parent` is the Item itself, or one of its descendants. */
export function parentLoops(item: Ref, parent: Ref, works: readonly WorkItem[]): boolean {
  const byKey = new Map(works.map((work) => [refKey(work.ref), work]));
  const goal = refKey(item);
  const seen = new Set<string>();
  for (let at: Ref | undefined = parent; at; at = byKey.get(refKey(at))?.parent) {
    const key = refKey(at);
    if (key === goal) return true;
    if (seen.has(key)) return false;
    seen.add(key);
  }
  return false;
}

/** The Items whose parent is `item`, in the order of `works`. */
export function childrenOf(item: Ref, works: readonly WorkItem[]): WorkItem[] {
  const key = refKey(item);
  return works.filter((work) => work.parent && refKey(work.parent) === key);
}
