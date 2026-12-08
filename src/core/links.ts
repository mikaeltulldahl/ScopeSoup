// The links between Items a person sees and edits on the Item page (#368), the parent among them (decision 175), and the loop and
// ring checks (#365, decision 106). An Item's links are read from both sides: its own blockers, parent and the links its host keeps, the
// other Items' blockers, parents and links that name it, and the links only Scope Soup keeps (its record, on hosts that cannot keep a
// type). A parent waits on its open children as an Item waits on its blockers. Pure.

import type { KeptLinkType, LinkType, Ref, StoredLink, WorkItem } from "../model/types.ts";
import { refKey } from "../model/types.ts";

export type { StoredLink };

/** A link type in words, between two Item ids: "A-3 blocked by A-1". */
export const LINK_WORDS: Record<LinkType, string> = { blockedBy: "blocked by", blocks: "blocks", related: "related to", duplicateOf: "duplicate of", conflictsWith: "conflicts with" };

/**
 * How a link reads from one Item: `blocks` is the other side of `blockedBy`, `duplicatedBy` of `duplicateOf`, `child` of `parent`
 * (decision 175).
 */
export type LinkSide = "blockedBy" | "blocks" | "related" | "duplicateOf" | "duplicatedBy" | "conflictsWith" | "parent" | "child";

/** The parent link as a person adds it on the Item page (decision 175): this Item's parent, or one of its children. */
export type ParentLinkType = "parent" | "child";
export const PARENT_LINK_TYPES: readonly ParentLinkType[] = ["parent", "child"];
export const PARENT_WORDS: Record<ParentLinkType, string> = { parent: "child of", child: "parent of" };

/** Where a link is kept (`LinkOf.kept`). */
export type LinkKept = "host" | "log" | "scopesoup";

/** One link of an Item as its page shows it. */
export interface LinkOf {
  side: LinkSide;
  other: Ref;
  /** Where the link is kept: on the host, in Scope Soup's records on the meta branch (a type the host has no link for), or only in this machine's store. */
  kept: LinkKept;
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

/** Who made a draft's link to the Item it was proposed from (decision 173). */
export const proposedWords = (role: string): string => `the ${role}, which proposed this draft`;

/**
 * The links an Item keeps itself on its host: its blockers, its `links`, a close as a duplicate, and a draft's Related link to the Item
 * it was proposed from (decision 173, kept in its log's `created` line, on any host).
 */
function ownLinks(work: WorkItem): { type: KeptLinkType | "blockedBy"; to: Ref; kept: LinkKept; by?: string }[] {
  const links: { type: KeptLinkType | "blockedBy"; to: Ref; kept: LinkKept; by?: string }[] = [
    ...work.blockedBy.map((to) => ({ type: "blockedBy" as const, to, kept: "host" as const })),
    ...(work.links ?? []).map((link) => ({ type: link.type, to: link.item, kept: link.inLog ? ("log" as const) : ("host" as const) })),
  ];
  if (work.proposedBy) links.push({ type: "related", to: work.proposedBy.item, kept: "log", by: proposedWords(work.proposedBy.role) });
  if (work.duplicateOf && !links.some((link) => link.type === "duplicateOf" && refKey(link.to) === refKey(work.duplicateOf!))) links.push({ type: "duplicateOf", to: work.duplicateOf, kept: "host" });
  return links;
}

/** Every link of `item`, from both sides, one per side and other Item, in the order: its own, the other Items', Scope Soup's record. */
export function linksOf(item: WorkItem, works: readonly WorkItem[], stored: readonly StoredLink[]): LinkOf[] {
  const key = refKey(item.ref);
  const found = new Map<string, LinkOf>();
  const said = (from: string, type: string, to: string): StoredLink | undefined => stored.find((each) => each.from === from && each.type === type && each.to === to);
  const add = (side: LinkSide, other: Ref, kept: LinkKept, record: StoredLink | undefined, by?: string): void => {
    if (refKey(other) === key) return;
    const id = `${side} ${refKey(other)}`;
    if (found.has(id)) return;
    found.set(id, { side, other, kept, ...(record ? { by: record.by, at: record.at, ...(record.reason ? { reason: record.reason } : {}) } : by ? { by } : {}) });
  };
  // The parent is kept on the host (a sub-issue, Jira's parent field, the meta branch's header), or in its log where it cannot be.
  if (item.parent) add("parent", item.parent, item.parentInLog ? "log" : "host", undefined);
  for (const link of ownLinks(item)) add(SIDES[link.type][0], link.to, link.kept, said(key, link.type, refKey(link.to)), link.by);
  for (const work of works) {
    const from = refKey(work.ref);
    if (from === key) continue;
    if (work.parent && refKey(work.parent) === key) add("child", work.ref, work.parentInLog ? "log" : "host", undefined);
    for (const link of ownLinks(work)) if (refKey(link.to) === key) add(SIDES[link.type][1], work.ref, link.kept, said(from, link.type, key), link.by);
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

/** One wait between two Items: `item` is blocked by `on`, or has `on` as an open child (decision 175). */
export interface WaitLink {
  item: Ref;
  as: "blockedBy" | "child";
  on: Ref;
}

/** What the waits are read from: the Items by key, and each parent's children (`childMap`). */
export interface WaitGraph {
  work: ReadonlyMap<string, WorkItem>;
  children: ReadonlyMap<string, readonly WorkItem[]>;
}

const waitGraph = (works: readonly WorkItem[]): WaitGraph => ({ work: new Map(works.map((work) => [refKey(work.ref), work])), children: childMap(works) });

/**
 * The shortest way in which `from` waits on `target`, directly or through other open Items' blockers and open children; null when it
 * does not. `from` and `target` count when they are closed too: opened again they would wait and be waited on.
 */
function waitPath(from: WorkItem, target: Ref, { work, children }: WaitGraph): WaitLink[] | null {
  const goal = refKey(target);
  const seen = new Set<string>([refKey(from.ref)]);
  const queue: { at: WorkItem; path: WaitLink[] }[] = [{ at: from, path: [] }];
  while (queue.length > 0) {
    const { at, path } = queue.shift()!;
    const waits: WaitLink[] = [
      ...at.blockedBy.map((on) => ({ item: at.ref, as: "blockedBy" as const, on })),
      ...(children.get(refKey(at.ref)) ?? []).map((child) => ({ item: at.ref, as: "child" as const, on: child.ref })),
    ];
    for (const wait of waits) {
      const key = refKey(wait.on);
      if (key === goal) return [...path, wait];
      if (seen.has(key)) continue;
      seen.add(key);
      const next = work.get(key);
      if (isOpen(next)) queue.push({ at: next!, path: [...path, wait] });
    }
  }
  return null;
}

/**
 * Whether `from` already waits on `target`, directly or through other open Items' blockers and open children (decision 106; a parent
 * waits on its open children, decision 175). A blocker of `target` on `from`, or `from` made a child of `target`, would then make a
 * ring of waits.
 */
export function waitsThrough(from: WorkItem, target: Ref, works: readonly WorkItem[]): boolean {
  return waitPath(from, target, waitGraph(works)) !== null;
}

/**
 * The ring of waits `item` is in, or would be in once opened (decision 184); null when there is none. It starts at the ring's first
 * Item by id, so every Item of a ring is told the same.
 */
export function ringOf(item: WorkItem, waits: WaitGraph | readonly WorkItem[]): WaitLink[] | null {
  const ring = waitPath(item, item.ref, "work" in waits ? waits : waitGraph(waits));
  if (!ring) return null;
  const byId = (a: WaitLink, b: WaitLink): number => refKey(a.item).localeCompare(refKey(b.item), "en", { numeric: true });
  const start = ring.indexOf([...ring].sort(byId)[0]!);
  return [...ring.slice(start), ...ring.slice(0, start)];
}

/**
 * A ring in words: its Items, its links, and one to remove. Any of them ends it; the one named is a blocker where there is one, as a
 * parent says more than a wait.
 */
export function ringWords(ring: readonly WaitLink[], would: boolean, label: (ref: Ref) => string = (ref) => ref.id): string {
  const names = ring.map((each) => label(each.item));
  const link = (each: WaitLink): string => `${label(each.item)} ${each.as === "blockedBy" ? LINK_WORDS.blockedBy : PARENT_WORDS.child} ${label(each.on)}`;
  const remove = [...ring].reverse().find((each) => each.as === "blockedBy") ?? ring.at(-1)!;
  const who = names.length === 1 ? `${names[0]} ${would ? "would wait" : "waits"} on itself` : `${names.slice(0, -1).join(", ")} and ${names.at(-1)} ${would ? "would wait" : "wait"} on each other`;
  return `${who} for good (${ring.map(link).join(", ")}). Remove one of these links, such as "${link(remove)}"`;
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

/** The Items of `works` by the key of their parent, each list in the order of `works`. */
export function childMap(works: readonly WorkItem[]): Map<string, WorkItem[]> {
  const map = new Map<string, WorkItem[]>();
  for (const work of works) {
    if (!work.parent) continue;
    const key = refKey(work.parent);
    const list = map.get(key);
    if (list) list.push(work);
    else map.set(key, [work]);
  }
  return map;
}

/**
 * The open children `item` waits on (decision 175): those the store has (`children`, from `childMap`, or `works`), and how many in all.
 * When the store has as many children as the host counts, open or done, the store says (it reads each child's own close, where the
 * parent's count may be older); else the host's open count when it says more (GitHub's sub-issue summary, Jira's sub-tasks: children
 * the store does not have).
 */
export function openChildrenOf(item: WorkItem, children: ReadonlyMap<string, readonly WorkItem[]> | readonly WorkItem[]): { known: WorkItem[]; count: number } {
  const listed = Array.isArray(children) ? childrenOf(item.ref, children as readonly WorkItem[]) : ((children as ReadonlyMap<string, readonly WorkItem[]>).get(refKey(item.ref)) ?? []);
  const known = listed.filter(isOpen);
  // A child whose parent is only in its log is not one the host counts (decision 175).
  const onHost = (list: readonly WorkItem[]): number => list.filter((child) => !child.parentInLog).length;
  const all = onHost(listed) >= (item.children ?? item.openChildren);
  return { known, count: all ? known.length : known.length - onHost(known) + Math.max(onHost(known), item.openChildren) };
}

/** "2 open children (A-4, A-5)", or without the ids when the store does not have them all. */
export function openChildrenWords(open: { known: readonly WorkItem[]; count: number }, label: (ref: Ref) => string = (ref) => ref.id): string {
  const words = `${open.count} open ${open.count === 1 ? "child" : "children"}`;
  return open.known.length === open.count ? `${words} (${open.known.map((child) => label(child.ref)).join(", ")})` : words;
}
