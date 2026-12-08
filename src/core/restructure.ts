// The check of a restructuring (decision 179): its operations against the Items as they are now and what the host allows. The list is
// taken whole or refused whole, with every reason: its edits move text between Items, so leaving one out could lose a person's text. The
// same check is made for the page and again before anything is written. Pure.

import type { DoneOp, Hierarchy, Restructuring, RestructureOp } from "../model/restructure.ts";
import { OP_LINK_WORDS, opName } from "../model/restructure.ts";
import type { Ref, WorkItem } from "../model/types.ts";
import { refKey } from "../model/types.ts";
import { itemTextHash } from "./answerReuse.ts";
import { parentLoops, waitsThrough } from "./links.ts";
import { hostImageText } from "./media.ts";

export interface StructureNow {
  /** The Item triage ran on; every Item of the list is on its host. */
  subject: Ref;
  works: readonly WorkItem[];
  /** The operations carried out already: not checked, their effect is in `works`. */
  done: readonly DoneOp[];
  hierarchy?: Hierarchy;
  /** Why the Item's text or state must not be changed under whoever works on it, in words after its id. */
  held?: (item: WorkItem, op: "edit" | "close") => string | undefined;
}

/** Why an operation (its place in the list) cannot be carried out. */
export interface OpProblem {
  op: number;
  why: string;
}

/**
 * What is left to write, in the order it is written: new Items (a parent before its children, each made under its parent), edits (the Item
 * triage ran on last, so text it gives away is in its new place first), links, then closes (that Item last).
 */
export interface OpsPlan {
  creates: { op: number; parent?: string }[];
  edits: number[];
  links: number[];
  closes: number[];
}

type EditOp = Extract<RestructureOp, { op: "edit" }>;

const closed = (item: WorkItem): boolean => item.state === "done" || item.state === "abandoned";
/** Text without what a host's own format, or making it inert, changes. */
const plain = (text: string): string => hostImageText(text).replaceAll("​", "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/** Whether the Item has the text the edit gives, as the host's format lets it read back. */
export function hasText(item: WorkItem, op: EditOp): boolean {
  return (op.title === undefined || plain(item.title) === plain(op.title))
    && (op.description === undefined || plain(item.body ?? "") === plain(op.description))
    && (op.verification === undefined || plain(item.verification ?? "") === plain(op.verification));
}

/** Where an edit stands: not made (`seen` is the Item's text), made (found by its text, after a crash or on a new store), or the text is another by now. */
export function editStands(item: WorkItem, op: EditOp): "open" | "made" | "changed" {
  return itemTextHash(item) === op.seen ? "open" : hasText(item, op) ? "made" : "changed";
}

/**
 * The last line of a new Item's text: which one of which restructuring of which Item it is, so a retry finds it instead of making it
 * again. `#N` on a host whose items are numbered issues (GitHub), so the host links it; else the ref key.
 */
export function newMarker(subject: Ref, id: string, name: string, issueNumbers = false): string {
  return `Item ${name} of restructuring ${id} of ${issueNumbers ? `#${subject.id}` : refKey(subject)}.`;
}

const MARKER = /^Item (\S+) of restructuring ([0-9a-f]+) of (\S+)\.$/gm;

/**
 * What has been done of a restructuring: what the store says (`done`), and what is found on the host when it does not know (a crash
 * between a write and its record, a store rebuilt from nothing): new Items by their marker line with the restructuring's own id, whatever
 * became of them since, and edits by their text. Links and closes are not counted: one that is there is simply not written again.
 */
export function doneOps(works: readonly WorkItem[], subject: Ref, proposal: Restructuring): DoneOp[] {
  const done = new Map((proposal.done ?? []).map((each) => [each.op, each]));
  for (const work of works) {
    if (work.ref.host !== subject.host || refKey(work.ref) === refKey(subject)) continue;
    // On GitHub the marker line may follow the Verification section, so it is read as part of the verification.
    for (const [, name, id, of] of `${work.body ?? ""}
${work.verification ?? ""}`.matchAll(MARKER)) {
      const index = proposal.ops.findIndex((op) => op.op === "create" && op.item === name);
      if (id === proposal.id && (of === refKey(subject) || of === `#${subject.id}`) && index >= 0 && !done.has(index)) done.set(index, { op: index, made: work.ref });
    }
  }
  for (const [index, op] of proposal.ops.entries()) {
    const item = op.op === "edit" && !done.has(index) ? works.find((work) => work.ref.host === subject.host && work.ref.id === op.item) : undefined;
    if (item && editStands(item, op as EditOp) === "made") done.set(index, { op: index });
  }
  return [...done.values()].sort((a, b) => a.op - b.op);
}

/** The Item an operation names: the new one by what it was made as, else the Item of that id on the host. */
export function opRef(now: Pick<StructureNow, "subject" | "done">, ops: readonly RestructureOp[], name: string): Ref {
  const made = now.done.find((each) => each.made && ops[each.op]?.item === name)?.made;
  return made ?? { host: now.subject.host, kind: "work", id: name };
}

/** The plan for what is left of the list, or every reason why it cannot be carried out. */
export function checkOps(ops: readonly RestructureOp[], now: StructureNow): { plan: OpsPlan } | { problems: OpProblem[] } {
  const problems: OpProblem[] = [];
  const over = new Set(now.done.map((each) => each.op));
  const plan: OpsPlan = { creates: [], edits: [], links: [], closes: [] };
  const said = (name: string): string => opName(ops, name);
  const created = new Map(ops.flatMap((op, at) => (op.op === "create" ? [[op.item, at] as const] : [])));
  const ref = (name: string): Ref => opRef(now, ops, name);
  const key = (name: string): string => refKey(ref(name));
  // The Items as they will be. A new one stands in under its name until it is made.
  const then = new Map(now.works.filter((work) => work.ref.host === now.subject.host).map((work) => [refKey(work.ref), work]));
  for (const [name, at] of created) {
    if (!over.has(at) && then.has(key(name))) problems.push({ op: at, why: `"${name}" is an existing Item: a new one needs a name of its own.` });
    else if (!then.has(key(name))) then.set(key(name), { ref: ref(name), title: name, state: "todo", hostState: "", labels: [], blockedBy: [], openChildren: 0, updatedAt: "" });
  }
  const at = (name: string): WorkItem | undefined => then.get(key(name));
  const change = (name: string, patch: Partial<WorkItem>): void => void then.set(key(name), { ...at(name)!, ...patch });

  const seen = new Map<string, number>();
  for (const [index, op] of ops.entries()) {
    const no = (why: string): void => void problems.push({ op: index, why });
    const before = (id: string): boolean => seen.has(id) || !seen.set(id, index);
    if (op.op === "link" || op.op === "unlink") {
      if (key(op.item) === key(op.to)) no(`${said(op.item)} cannot be linked to itself.`);
      const ends = op.type === "related" || op.type === "conflictsWith" ? [op.item, op.to].sort() : [op.item, op.to];
      seen.set(`${op.op} ${op.type} ${ends.join(" ")}`, index);
      if (seen.has(`${op.op === "link" ? "unlink" : "link"} ${op.type} ${ends.join(" ")}`)) no(`the link "${said(op.item)} ${OP_LINK_WORDS[op.type]} ${said(op.to)}" is both added and removed.`);
    } else if (before(`${op.op} ${op.item}`)) no(op.op === "create" ? `two new Items have the name "${op.item}".` : `${said(op.item)} has two operations of this kind: make them one.`);
    if (over.has(index)) continue;
    const item = at(op.item);
    if (!item) {
      no(`there is no Item ${said(op.item)} on ${now.subject.host}.`);
      continue;
    }
    if (op.op === "create") continue;
    if (op.op === "link" || op.op === "unlink") {
      if (op.op === "link" && !at(op.to)) no(`there is no Item ${said(op.to)} on ${now.subject.host}.`);
      plan.links.push(index);
      continue;
    }
    if (created.has(op.item)) {
      no(`${said(op.item)} is made by this restructuring: ${op.op === "edit" ? "its text goes in the operation that makes it." : "leave it out instead of closing it."}`);
      continue;
    }
    if (op.op === "edit") {
      const stands = editStands(item, op);
      if (stands === "made") continue;
      if (closed(item)) no(`${said(op.item)} is closed (${item.state}).`);
      else if (stands === "changed") no(`the text of ${said(op.item)} changed after this was proposed, so the edit would overwrite the newer text.`);
      const held = now.held?.(item, "edit");
      if (held) no(`${said(op.item)} cannot be edited now: ${held}.`);
      plan.edits.push(index);
      continue;
    }
    if (op.op === "close" && op.duplicateOf) {
      const of = at(op.duplicateOf);
      if (!of) no(`there is no Item ${said(op.duplicateOf)} on ${now.subject.host}.`);
      else if (key(op.duplicateOf) === key(op.item)) no(`${said(op.item)} cannot be a duplicate of itself.`);
      else if (of.state === "abandoned" || ops.some((each) => each.op === "close" && key(each.item) === key(op.duplicateOf!))) no(`${said(op.duplicateOf)}, which ${said(op.item)} is to be a duplicate of, is closed itself.`);
    }
    if (closed(item)) continue;
    const held = now.held?.(item, "close");
    if (held) no(`${said(op.item)} cannot be closed now: ${held}.`);
    plan.closes.push(index);
  }
  if (problems.length > 0) return { problems };

  // The structure as it will be: closes and removed links first, so only what stays can make a loop, a ring or a second parent.
  const moved: { op: number; item: string }[] = [];
  for (const index of plan.closes) change(ops[index]!.item, { state: "abandoned" });
  const links = plan.links.map((index) => ({ index, op: ops[index] as Extract<RestructureOp, { op: "link" | "unlink" }> }));
  for (const { index, op } of links.filter((each) => each.op.op === "unlink")) {
    const item = at(op.item)!;
    if (op.type === "blockedBy") change(op.item, { blockedBy: item.blockedBy.filter((each) => refKey(each) !== key(op.to)) });
    if (op.type === "parent" && item.parent && refKey(item.parent) === key(op.to)) {
      change(op.item, { parent: undefined, parentInLog: undefined });
      // Only a parent the host itself keeps is under its issue types.
      if (!item.parentInLog) moved.push({ op: index, item: op.item });
    }
  }
  for (const { index, op } of links.filter((each) => each.op.op === "link")) {
    const no = (why: string): void => void problems.push({ op: index, why });
    const item = at(op.item)!;
    const all = [...then.values()];
    if (op.type === "blockedBy") {
      if (item.blockedBy.some((each) => refKey(each) === key(op.to))) continue;
      if (waitsThrough(at(op.to)!, item.ref, all)) no(`${said(op.to)} already waits on ${said(op.item)}, directly or through other Items: the two would wait on each other for good.`);
      else change(op.item, { blockedBy: [...item.blockedBy, ref(op.to)] });
    }
    if (op.type === "parent") {
      if (item.parent && refKey(item.parent) === key(op.to)) continue;
      if (item.parent) no(`${said(op.item)} has a parent already, ${said(nameOf(ops, now, item.parent))}: an Item has at most one, so that link must be removed too.`);
      else if (parentLoops(item.ref, ref(op.to), all)) no(`${said(op.to)} is under ${said(op.item)} already: the two would be each other's parent.`);
      else if (waitsThrough(item, ref(op.to), all)) no(`${said(op.item)} already waits on ${said(op.to)}, and a parent waits on its children: the two would wait on each other for good.`);
      else {
        change(op.item, { parent: ref(op.to) });
        moved.push({ op: index, item: op.item });
      }
    }
  }
  if (problems.length > 0) return { problems };

  if (now.hierarchy) {
    const rules = now.hierarchy;
    const typeOf = (item: WorkItem | undefined): string | undefined => {
      if (!item || item.issueType) return item?.issueType;
      const isNew = ops.some((op, index) => op.op === "create" && !over.has(index) && key(op.item) === refKey(item.ref));
      if (!isNew) return undefined;
      if (!item.parent) return rules.top;
      const above = typeOf(then.get(refKey(item.parent)));
      return above === undefined ? undefined : rules.below[above]?.[0];
    };
    for (const { op, item: name } of moved) {
      const item = at(name)!;
      if (!item.parent) {
        if (item.issueType && rules.needsParent.includes(item.issueType)) problems.push({ op, why: `${said(name)} is a ${item.issueType}, which always has a parent in ${rules.of}.` });
        continue;
      }
      const above = typeOf(then.get(refKey(item.parent)));
      const may = above === undefined ? undefined : rules.below[above];
      if (!may) continue;
      const parent = said(nameOf(ops, now, item.parent));
      if (may.length === 0) problems.push({ op, why: `${parent} is a ${above}, and ${rules.of} has no issue type below ${above}.` });
      else if (item.issueType && !may.includes(item.issueType)) problems.push({ op, why: `${said(name)} is a ${item.issueType}, which cannot be under ${parent}, a ${above}: in ${rules.of} only ${may.join(", ")} can.` });
    }
    if (problems.length > 0) return { problems };
  }

  // A parent before its children: each new Item is put right after its new parent's turn.
  const placed = new Set<number>();
  const place = (index: number): void => {
    if (placed.has(index) || over.has(index)) return;
    placed.add(index);
    const under = at(ops[index]!.item)!.parent;
    const name = under && nameOf(ops, now, under);
    if (name !== undefined && created.has(name)) place(created.get(name)!);
    plan.creates.push({ op: index, ...(name !== undefined ? { parent: name } : {}) });
  };
  for (const index of created.values()) place(index);
  const last = (index: number): number => (key(ops[index]!.item) === refKey(now.subject) ? 1 : 0);
  plan.edits.sort((a, b) => last(a) - last(b));
  plan.closes.sort((a, b) => last(a) - last(b));
  return { plan };
}

/** The name the list has for an Item: a new one's own, else its id. */
function nameOf(ops: readonly RestructureOp[], now: Pick<StructureNow, "done">, item: Ref): string {
  const made = now.done.find((each) => each.made && refKey(each.made) === refKey(item));
  return (made && ops[made.op]?.item) ?? item.id;
}
