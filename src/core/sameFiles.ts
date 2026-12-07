// Items that would change the same files. The triage names the paths an Item will likely touch; an Item whose paths
// overlap those of a busy Item (in progress, in review, or with a change not yet on main) waits, so two branches do not race
// to change the same files. So does an Item linked to a busy one with `conflictsWith`, a link a person made or accepted (#368). An Item
// another machine's agent holds is read from its log: the paths its newest triage's `session` line named (#296). Pure.

import type { LogRecord, Ref, WorkItem } from "../model/types.ts";
import { refKey } from "../model/types.ts";
import { refLabel } from "./snapshot.ts";
import { pathsOf, personScope } from "./scope.ts";

/** An Item and the paths its triage named. */
export interface NamedFiles {
  item: Ref;
  paths: readonly string[];
  /**
   * Only on an Item another machine's agent holds whose work has not begun as far as its log tells (`namedInLog`): when its triage
   * line was written. It holds back only a candidate triaged after it (`holdsBack`), so two machines whose Items wait to start do
   * not wait for each other: the one triaged first goes.
   */
  triagedAt?: string;
}

/** Where the newest finished triage is in an Item's log: its `session` line with role triage and a verdict (`ready`). */
function newestTriage(log: readonly LogRecord[]): number {
  for (let at = log.length - 1; at >= 0; at--) {
    const line = log[at]!;
    if (line.kind === "session" && line.fields.role === "triage" && typeof line.fields.ready === "boolean") return at;
  }
  return -1;
}

/** When the newest finished triage in an Item's log was written, or undefined with none. */
export function triageTime(log: readonly LogRecord[]): string | undefined {
  const at = newestTriage(log);
  return at < 0 ? undefined : log[at]!.at;
}

/**
 * An Item's named paths as its newest triage's `session` line in the log has them (a person's `scope` line over it), for an Item
 * another machine's agent holds; null without either line. Work begun after that triage (an implement or review session line, a revision or a review)
 * makes it busy for every candidate; otherwise it carries `triagedAt`.
 */
export function namedInLog(item: Ref, log: readonly LogRecord[]): NamedFiles | null {
  const at = newestTriage(log);
  const person = personScope(log);
  // Before any triage, a person's paths are the Item's, from when they were set (#369).
  if (at < 0) return person ? { item, paths: person.paths, triagedAt: person.at } : null;
  const line = log[at]!;
  // A person's paths, when the log has them, count over the triage's (#369).
  const paths = person?.paths ?? pathsOf(line.fields.paths);
  // Only work that surely makes that machine's step no first one: a failed session may leave its job at a first implement step there (one
  // no process backs after a restart), which would then wait for this machine's Item while this one waits for it (wide seed 178).
  const begun = log.slice(at + 1).some((each) => each.kind === "revision" || each.kind === "review" || (each.kind === "session" && each.fields.outcome === "succeeded" && (each.fields.role === "implement" || each.fields.role === "review")));
  return { item, paths, ...(begun ? {} : { triagedAt: line.at }) };
}

/**
 * Whether a busy Item holds back `candidate`, whose newest triage was written at `candidateAt`: always, unless it carries `triagedAt`
 * (held elsewhere, not begun); then only when it was triaged first. The order is total and the same on every machine: the earlier time,
 * a time that is not one (not known, or not a time) after every time, then the lower ref key.
 */
export function holdsBack(busy: NamedFiles, candidate: Ref, candidateAt: string | undefined): boolean {
  if (busy.triagedAt === undefined) return true;
  const mine = Date.parse(busy.triagedAt);
  const theirs = candidateAt === undefined ? NaN : Date.parse(candidateAt);
  if (Number.isNaN(mine) || Number.isNaN(theirs)) {
    if (!Number.isNaN(mine)) return true;
    if (!Number.isNaN(theirs)) return false;
  } else if (mine !== theirs) return mine < theirs;
  return refKey(busy.item) < refKey(candidate);
}

/**
 * A named path as a plain path or folder: separators made "/", leading "./" and "/" and trailing "/" dropped. A glob is
 * cut back to the folder before its first wildcard ("src/core/*.ts" is "src/core"). Empty when nothing is left, such as a
 * glob at the root: it names no place, so it overlaps nothing.
 */
function place(raw: string): string {
  let path = raw.trim().replace(/\\/g, "/").replace(/^(\.\/)+/, "").replace(/^\/+/, "");
  const wild = path.search(/[*?[]/);
  if (wild >= 0) path = path.slice(0, path.lastIndexOf("/", wild) + 1);
  return path.replace(/\/+$/, "");
}

/** Whether two lists of named paths share a file: the same path, or one inside the other's folder. */
export function pathsOverlap(a: readonly string[], b: readonly string[]): boolean {
  const others = b.map(place).filter(Boolean);
  for (const one of a.map(place)) {
    if (!one) continue;
    for (const other of others) {
      if (one === other || one.startsWith(`${other}/`) || other.startsWith(`${one}/`)) return true;
    }
  }
  return false;
}

/**
 * Whether an Item waits on `target` through the blockers and children of open Items (`items`, decision 175: a parent waits on its open
 * children), by its ref: `target` is among its open blockers or children, or among theirs, and so on. A busy Item that does holds `target` back from nothing (`sameFilesWait`): else the two wait on each other
 * for good. False for an Item not in `items`.
 */
export function waitsOn(items: readonly WorkItem[], target: Ref): (other: Ref) => boolean {
  const open = new Map(items.filter((item) => item.state !== "done" && item.state !== "abandoned").map((item) => [refKey(item.ref), item]));
  const children = new Map<string, Ref[]>();
  for (const item of open.values()) if (item.parent) children.set(refKey(item.parent), [...(children.get(refKey(item.parent)) ?? []), item.ref]);
  const goal = refKey(target);
  return (other) => {
    const seen = new Set<string>([refKey(other)]);
    const todo = [refKey(other)];
    while (todo.length > 0) {
      const at = todo.pop()!;
      for (const blocker of [...(open.get(at)?.blockedBy ?? []), ...(children.get(at) ?? [])]) {
        const key = refKey(blocker);
        if (key === goal) return true;
        if (seen.has(key) || !open.has(key)) continue;
        seen.add(key);
        todo.push(key);
      }
    }
    return false;
  };
}

/** The Items of `busy` whose named paths overlap `candidate`'s, in `busy`'s order. None when the candidate named no paths. */
export function sameFilesAs(candidate: NamedFiles, busy: readonly NamedFiles[]): Ref[] {
  return busy.filter((each) => each.item.host !== candidate.item.host || each.item.id !== candidate.item.id).filter((each) => pathsOverlap(candidate.paths, each.paths)).map((each) => each.item);
}

/**
 * The Items of `busy` linked to `candidate` with `conflictsWith` (`conflicts`: the Items its links name, from either side, as a person
 * made or accepted them, #368), in `busy`'s order, and never the candidate itself.
 */
export function mayConflictWith(candidate: NamedFiles, busy: readonly NamedFiles[], conflicts: readonly Ref[]): Ref[] {
  const named = new Set(conflicts.map(refKey));
  return busy.filter((each) => refKey(each.item) !== refKey(candidate.item) && named.has(refKey(each.item))).map((each) => each.item);
}

const listed = (refs: readonly Ref[]): string => {
  const labels = refs.map(refLabel);
  return labels.length <= 1 ? labels.join("") : `${labels.slice(0, -1).join(", ")} and ${labels[labels.length - 1]}`;
};

/** The card's words: "waits for #5, which changes the same files", "waits for #6, which may conflict with it", or both joined. */
export function sameFilesWords(waitsFor: readonly Ref[], mayConflict: readonly Ref[] = []): string {
  const parts: string[] = [];
  if (waitsFor.length > 0) parts.push(`${listed(waitsFor)}, which ${waitsFor.length === 1 ? "changes" : "change"} the same files`);
  if (mayConflict.length > 0) parts.push(`${listed(mayConflict)}, which may conflict with it`);
  return `waits for ${parts.join(", and ")}`;
}
