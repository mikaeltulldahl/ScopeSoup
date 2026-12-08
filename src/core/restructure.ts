// The check of a restructuring (decision 179): its operations against the Items as they are now and what the host allows. The list is
// taken whole or refused whole, with every reason: its edits move text between Items, so leaving one out could lose a person's text. The
// same check is made for the page and again before anything is written. Pure.

import type { DoneOp, Hierarchy, Restructuring, RestructureOp } from "../model/restructure.ts";
import { joinDone, OP_LINK_WORDS, opName } from "../model/restructure.ts";
import type { LogRecord, Ref, WorkItem } from "../model/types.ts";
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
  /**
   * The plan of the link writes themselves, made on `works` (with a stand-in for each new Item) for the operations `links`, in their order:
   * what it refuses. So the check passes no link that writing it would refuse.
   */
  linkRefused?: (works: readonly WorkItem[], links: readonly number[]) => OpProblem | undefined;
}

/** Why an operation (its place in the list) cannot be carried out. */
export interface OpProblem {
  op: number;
  why: string;
}

/**
 * What is left to write, in the order it is written: new Items (a parent before its children, each made under its parent), edits (an Item
 * that gets text from another before the one that gives it, `editOrder`), links (those removed, then those added, parents last), then closes
 * (the Item triage ran on last). An Item waits on what replaces a closed one before that is closed. The check goes through the same order.
 */
export interface OpsPlan {
  creates: { op: number; parent?: string }[];
  edits: number[];
  links: number[];
  closes: number[];
}

type EditOp = Extract<RestructureOp, { op: "edit" }>;

const closed = (item: Partial<Pick<WorkItem, "state">>): boolean => item.state === "done" || item.state === "abandoned";
/** Text without what making it inert changes. */
const inertless = (text: string): string => hostImageText(text).replaceAll("\u200b", "");
/** The words alone. */
const wordsOf = (text: string): string => inertless(text).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
/** Text without its Markdown formatting and spacing, which a host's own format may give back another way; every word, case and sign is kept. */
const plain = (text: string): string => inertless(text)
  .replace(/^[ \t>]*(?:[-*+][ \t]+|#{1,6}[ \t]+)?/gm, "")
  .replace(/^[ \t|:-]+$/gm, "")
  .replace(/[\\`|]|~~/g, "")
  .replace(/(?<![\p{L}\p{N}])[*_]+|[*_]+(?![\p{L}\p{N}])/gu, "")
  .replace(/\s+/g, " ").trim();

/** Whether the Item has the text the edit gives, as `like` compares them. */
function reads(item: WorkItem, op: EditOp, like: (text: string) => string): boolean {
  return (op.title === undefined || like(item.title) === like(op.title))
    && (op.description === undefined || like(item.body ?? "") === like(op.description))
    && (op.verification === undefined || like(item.verification ?? "") === like(op.verification));
}

/** Whether a text just written is there, in the words alone: the write said it was made, so this only sees whether someone wrote over it. */
export function hasWords(item: WorkItem, op: EditOp): boolean {
  return reads(item, op, wordsOf);
}

/** Where an edit stands: not made (`seen` is the Item's text), made (found by its text, after a crash or on a new store), or the text is another by now. */
export function editStands(item: WorkItem, op: EditOp): "open" | "made" | "changed" {
  return itemTextHash(item) === op.seen ? "open" : reads(item, op, plain) ? "made" : "changed";
}

const linesOf = (...texts: (string | undefined)[]): Set<string> => new Set(texts.flatMap((text) => (text ?? "").split("\n")).map((line) => line.trim()).filter(Boolean));

/**
 * The edits so that an Item that gets text from another is written before the one that gives it: when the writes stop in between, the text is
 * in both and not in neither. Moved text is found by its lines; where that says nothing (reworded), the edit that takes less away goes first.
 * Items that swap text cannot both go first.
 */
function editOrder(edits: readonly { index: number; op: EditOp; item: WorkItem }[]): number[] {
  const left = edits.map(({ index, op, item }) => {
    const before = linesOf(item.body, item.verification);
    const after = linesOf(op.description ?? item.body, op.verification ?? item.verification);
    const taken = [...before].filter((line) => !after.has(line));
    return { index, taken, added: new Set([...after].filter((line) => !before.has(line))), size: taken.join("").length };
  }).sort((a, b) => a.size - b.size);
  const order: number[] = [];
  while (left.length > 0) {
    const free = left.findIndex((giver) => !left.some((getter) => getter !== giver && giver.taken.some((line) => getter.added.has(line))));
    order.push(left.splice(Math.max(0, free), 1)[0]!.index);
  }
  return order;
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

/**
 * The restructuring that waits on the Item, as it stands: `kept` by the job parked on it, else the newest open question's, with what its
 * log says was begun (decision 183): a person's own version wins, whichever machine it was made on.
 */
export function restructuringNow(item: Pick<WorkItem, "openQuestions" | "restructurings">, kept?: Restructuring): Restructuring | undefined {
  const base = kept ?? (item.openQuestions ?? []).filter((question) => question.proposal).at(-1)?.proposal;
  const begun = item.restructurings?.find((each) => each.id === base?.id);
  if (!base || !begun) return base;
  const ops = begun.ops ?? base.ops;
  // What this machine knows as done is of the list it has.
  return { ...base, ops, done: JSON.stringify(ops) === JSON.stringify(base.ops) ? joinDone(base.done ?? [], begun.done) : begun.done };
}

/** What of an Item says whether a question to a person was decided. */
export type DecidedOn = Pick<WorkItem, "log" | "openQuestions" | "answers"> & Partial<Pick<WorkItem, "state">>;

/**
 * Whether the restructuring was decided, as the Item's host says, and by whom: its question was asked there (`comment`: as this comment,
 * on GitHub and Jira) and is open no more. A close ends the questions of a meta branch Item; a list that closes its own Item then only
 * lacks its decision, so a close alone does not count there. `line`: the answer in the log that ended it.
 */
export function restructuringDecided(item: DecidedOn, id: string, comment?: string): { by?: string; as?: unknown; line?: LogRecord } | undefined {
  if ((item.openQuestions ?? []).some((question) => question.proposal?.id === id || (comment !== undefined && question.id === comment))) return undefined;
  if (comment !== undefined) {
    const by = item.answers?.find((answer) => answer.to === comment)?.by;
    return by ? { by } : {};
  }
  const asked = item.log?.filter((line) => line.kind === "question" && (line.fields.proposal as { id?: unknown } | undefined)?.id === id).at(-1);
  if (!asked) return undefined;
  const answers = item.log!.filter((line) => line.kind === "answer" && typeof line.fields.to === "string" && Date.parse(line.fields.to) === Date.parse(asked.at));
  const answer = answers.find((line) => line.fields.proposal !== undefined);
  if (answer) return { by: answer.by.who, as: answer.fields.proposal, line: answer };
  // Ended by something else a person did (a move), which is no decision on it.
  return closed(item) ? undefined : answers[0] ? { line: answers[0] } : {};
}

/** What stands in for a new Item until it is made. No host has an id with a space: the id one hands out may be the name of another new Item. */
const STAND_IN = "new ";

/** The Item an operation names: a new one by what it was made as (a stand-in until then), else the Item of that id on the host. */
export function opRef(now: Pick<StructureNow, "subject" | "done">, ops: readonly RestructureOp[], name: string): Ref {
  const at = ops.findIndex((op) => op.op === "create" && op.item === name);
  const made = now.done.find((each) => each.made && each.op === at)?.made;
  return made ?? { host: now.subject.host, kind: "work", id: at < 0 ? name : `${STAND_IN}${name}` };
}

/** Names a list as it is shown: a decision on it is refused once the list is another one (triage's newer one, or a person's own version). */
export function listKey({ id, ops }: Pick<Restructuring, "id" | "ops">): string {
  return `${id}-${itemTextHash({ title: id, body: JSON.stringify(ops) })}`;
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
  // The Items as they will be, those of other hosts too: a wait may go through them.
  const then = new Map(now.works.map((work) => [refKey(work.ref), work]));
  for (const [name, at] of created) {
    // Once something is made, the name is the new Item's: the host may have handed out that very id since.
    if (over.size === 0 && then.has(refKey({ ...now.subject, id: name }))) problems.push({ op: at, why: `"${name}" is an existing Item: a new one needs a name of its own.` });
    if (!then.has(key(name))) then.set(key(name), { ref: ref(name), title: name, state: "todo", hostState: "", labels: [], blockedBy: [], openChildren: 0, updatedAt: "" });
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

  // The links, one by one in the order they are written, with nothing closed yet: what is refused here is what the write would refuse.
  const moved: { op: number; item: string }[] = [];
  const links = plan.links.map((index) => ({ index, op: ops[index] as Extract<RestructureOp, { op: "link" | "unlink" }> }));
  const isNew = (op: { op: string; type: string; item: string }): boolean => op.op === "link" && op.type === "parent" && created.has(op.item) && !over.has(created.get(op.item)!);
  // A new Item is made under its parent, before any other link is written.
  const turn = ({ op }: (typeof links)[number]): number => (isNew(op) ? 0 : op.op === "unlink" ? 1 : op.type !== "parent" ? 2 : 3);
  links.sort((a, b) => turn(a) - turn(b));
  plan.links = links.map((each) => each.index);
  const waits = (from: string, on: string): string | undefined => {
    const all = [...then.values()];
    if (!waitsThrough(at(from)!, ref(on), all)) return undefined;
    const going = new Set(plan.closes.map((index) => key(ops[index]!.item)));
    const through = !waitsThrough(at(from)!, ref(on), all.map((work) => (going.has(refKey(work.ref)) ? { ...work, state: "abandoned" as const } : work)));
    return `${said(from)} already waits on ${said(on)}, directly or through other Items${through ? " (one this list closes: that is done last, so remove its link here too)" : ""}`;
  };
  const duplicateOf = (item: WorkItem): Ref | undefined => item.links?.find((each) => each.type === "duplicateOf")?.item ?? item.duplicateOf;
  /** Why `name` cannot become a duplicate of `to`: it is one of another Item. The write would put the new one in its place. */
  const duplicate = (name: string, to: string): string | undefined => {
    const of = duplicateOf(at(name)!);
    return of && refKey(of) !== key(to) ? `${said(name)} is a duplicate of ${said(nameOf(ops, now, of))} already: an Item has at most one, so that link must be removed too.` : undefined;
  };
  let made: WorkItem[] | undefined;
  for (const { index, op } of links) {
    const no = (why: string): void => void problems.push({ op: index, why });
    const item = at(op.item)!;
    if (!made && !isNew(op)) made = [...then.values()];
    if (op.type === "blockedBy") {
      const there = item.blockedBy.some((each) => refKey(each) === key(op.to));
      if (op.op === "unlink") change(op.item, { blockedBy: item.blockedBy.filter((each) => refKey(each) !== key(op.to)) });
      else if (!there) {
        const ring = waits(op.to, op.item);
        if (ring) no(`${ring}: the two would wait on each other for good.`);
        else change(op.item, { blockedBy: [...item.blockedBy, ref(op.to)] });
      }
    }
    if (op.type === "duplicateOf") {
      const others = (item.links ?? []).filter((each) => each.type !== "duplicateOf" || refKey(each.item) !== key(op.to));
      if (op.op === "unlink") change(op.item, { links: others, ...(item.duplicateOf && refKey(item.duplicateOf) === key(op.to) ? { duplicateOf: undefined } : {}) });
      else {
        const second = duplicate(op.item, op.to);
        if (second) no(second);
        else change(op.item, { links: [...others, { type: "duplicateOf", item: ref(op.to) }] });
      }
    }
    if (op.type === "parent") {
      const there = item.parent !== undefined && refKey(item.parent) === key(op.to);
      if (op.op === "unlink") {
        if (!there) continue;
        change(op.item, { parent: undefined, parentInLog: undefined });
        // Only a parent the host itself keeps is under its issue types.
        if (!item.parentInLog) moved.push({ op: index, item: op.item });
        continue;
      }
      if (there) continue;
      const ring = waits(op.item, op.to);
      if (item.parent) no(`${said(op.item)} has a parent already, ${said(nameOf(ops, now, item.parent))}: an Item has at most one, so that link must be removed too.`);
      else if (parentLoops(item.ref, ref(op.to), [...then.values()])) no(`${said(op.to)} is under ${said(op.item)} already: the two would be each other's parent.`);
      else if (ring) no(`${ring}, and a parent waits on its children: the two would wait on each other for good.`);
      else {
        change(op.item, { parent: ref(op.to) });
        moved.push({ op: index, item: op.item });
      }
    }
  }
  for (const index of plan.closes) {
    const op = ops[index]!;
    const second = op.op === "close" && op.duplicateOf ? duplicate(op.item, op.duplicateOf) : undefined;
    if (second) problems.push({ op: index, why: second });
  }
  if (problems.length > 0) return { problems };
  const refused = plan.links.length > 0 ? now.linkRefused?.(made ?? [...then.values()], plan.links) : undefined;
  if (refused) return { problems: [refused] };

  if (now.hierarchy) {
    const rules = now.hierarchy;
    const typeOf = (item: WorkItem | undefined): string | undefined => {
      if (!item || item.issueType) return item?.issueType;
      if (!item.ref.id.startsWith(STAND_IN)) return undefined;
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
    if (under?.id.startsWith(STAND_IN)) place(created.get(name!)!);
    plan.creates.push({ op: index, ...(name !== undefined ? { parent: name } : {}) });
  };
  for (const index of created.values()) place(index);
  const last = (index: number): number => (key(ops[index]!.item) === refKey(now.subject) ? 1 : 0);
  plan.edits = editOrder(plan.edits.map((index) => ({ index, op: ops[index] as EditOp, item: at(ops[index]!.item)! })));
  plan.closes.sort((a, b) => last(a) - last(b));
  return { plan };
}

/** The name the list has for an Item: a new one's own, else its id. */
function nameOf(ops: readonly RestructureOp[], now: Pick<StructureNow, "done">, item: Ref): string {
  const made = now.done.find((each) => each.made && refKey(each.made) === refKey(item));
  return (made && ops[made.op]?.item) ?? (item.id.startsWith(STAND_IN) ? item.id.slice(STAND_IN.length) : item.id);
}
