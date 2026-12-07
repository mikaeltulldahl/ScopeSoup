// What a move carries of an Item's relationships (decision 177): its parent, its blockers and its other links, as source ids that
// are moved (now, or by an earlier run), and what it leaves behind with the reason. Pure: no host is called here.

import { LINK_WORDS } from "../core/links.ts";
import type { KeptLinkType, WorkItem } from "../model/types.ts";

export interface Carried {
  /** The source id of the parent, when it moves and the link makes no loop. */
  parent?: string;
  blockedBy: string[];
  links: { type: KeptLinkType; id: string }[];
  /** What is not carried, in words with the reason ("blocked by A-9 (stays on the meta branch)"). */
  skipped: string[];
}

const open = (item: WorkItem | undefined): boolean => !!item && item.state !== "done" && item.state !== "abandoned";

/**
 * The relationships of `items` to carry, by source id. A target counts when it is among `items` or moved before (`movedBefore`, which the
 * caller has confirmed on the new host: an old `moved` line alone proves nothing); any other is left out and named: an open Item that stays, one already closed, or one on another host. The meta branch's own link to such an Item
 * stays on the old Item, which is closed.
 *
 * A parent waits on its children as an Item on its blockers (decision 175), so a parent loop and a blocker ring are the same thing here:
 * a ring of waits. Edges are taken in id order, the parent first, and one that would close a ring is left out and named, so the same
 * data gives the same answer on every run, and a move that is run again writes the same links. The Items moved before take part with
 * their own edges, so a rerun with fewer Items ticked leaves out the same edge as the first run.
 *
 * `order` is `items` with every parent ahead of its children, ids otherwise.
 */
export function carriedLinks(items: readonly WorkItem[], all: readonly WorkItem[], movedBefore: ReadonlySet<string>): { carried: Map<string, Carried>; order: WorkItem[] } {
  const byId = new Map([...all, ...items].map((item) => [item.ref.id, item]));
  /** Items of this run and those an earlier run moved (confirmed by the caller): the Items that exist on the new host, whose waits count. */
  const live = new Set([...items.map((item) => item.ref.id), ...movedBefore]);
  const sorted = [...byId.values()].filter((item) => live.has(item.ref.id)).sort((a, b) => a.ref.id.localeCompare(b.ref.id, undefined, { numeric: true }));
  /** `from` waits on each id in the set. */
  const waits = new Map<string, Set<string>>();
  const reaches = (from: string, goal: string): boolean => {
    const seen = new Set<string>();
    const stack = [from];
    while (stack.length > 0) {
      const at = stack.pop()!;
      if (at === goal) return true;
      if (seen.has(at)) continue;
      seen.add(at);
      stack.push(...(waits.get(at) ?? []));
    }
    return false;
  };
  const carried = new Map<string, Carried>();
  for (const item of sorted) {
    const own: Carried = { blockedBy: [], links: [], skipped: [] };
    carried.set(item.ref.id, own);
    /** The target's id when it can be carried, else null with the reason said. */
    const target = (words: string, ref: { host: string; id: string }): string | null => {
      if (ref.id === item.ref.id && ref.host === item.ref.host) return null;
      if (ref.host !== item.ref.host) {
        own.skipped.push(`${words} ${ref.id} (on another host)`);
        return null;
      }
      if (live.has(ref.id)) return ref.id;
      const known = byId.get(ref.id);
      own.skipped.push(`${words} ${ref.id} (${!known ? "not on the meta branch" : open(known) ? "stays on the meta branch" : "already closed, not moved"})`);
      return null;
    };
    const wait = (words: string, ref: { host: string; id: string }, from: string, to: string): boolean => {
      const id = target(words, ref);
      if (id === null) return false;
      if (reaches(to, from)) {
        own.skipped.push(`${words} ${ref.id} (it would make a ring of waits)`);
        return false;
      }
      if (!waits.has(from)) waits.set(from, new Set());
      waits.get(from)!.add(to);
      return true;
    };
    if (item.parent) {
      // The parent waits on this Item, so the edge runs from the parent.
      const id = item.parent.id;
      if (wait("parent", item.parent, id, item.ref.id)) own.parent = id;
    }
    const seen = new Set<string>();
    for (const blocker of item.blockedBy) {
      if (seen.has(blocker.id)) continue;
      seen.add(blocker.id);
      if (wait(LINK_WORDS.blockedBy, blocker, item.ref.id, blocker.id)) own.blockedBy.push(blocker.id);
    }
    const linked = new Set<string>();
    for (const link of item.links ?? []) {
      const key = `${link.type} ${link.item.id}`;
      if (linked.has(key)) continue;
      linked.add(key);
      const id = target(LINK_WORDS[link.type], link.item);
      if (id !== null) own.links.push({ type: link.type, id });
    }
  }
  // Parents first: an Item's depth is how many parents it has among the Items of this run.
  const parentOf = (id: string): string | undefined => carried.get(id)?.parent;
  const mine = new Set(items.map((item) => item.ref.id));
  const depth = (id: string): number => {
    let count = 0;
    for (let at = parentOf(id); at !== undefined && mine.has(at); at = parentOf(at)) count += 1;
    return count;
  };
  const order = sorted.filter((item) => mine.has(item.ref.id)).map((item) => ({ item, depth: depth(item.ref.id) })).sort((a, b) => a.depth - b.depth).map((each) => each.item);
  return { carried, order };
}
