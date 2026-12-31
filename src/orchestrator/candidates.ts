// Which work items are ready to start, and in what order. Pure.

import type { Change, LogRecord, Ref, WorkItem } from "../model/types.ts";
import { holdStands } from "../model/people.ts";
import { refKey } from "../model/types.ts";
import type { Job, Jobs } from "./jobs.ts";
import type { NamedFiles } from "../core/sameFiles.ts";
import { holdsBack, mayConflictWith, namedInLog, sameFilesAs, triageTime } from "../core/sameFiles.ts";
import { childMap, openChildrenOf, openChildrenWords } from "../core/links.ts";
import type { Phase } from "../core/phase.ts";
import { firstImplement, sessionOf } from "../core/phase.ts";
import type { Wait } from "../core/waits.ts";
import { waitsFor } from "../core/waits.ts";
import { phaseOf } from "./phase.ts";
import { jobScope, logOf } from "./scope.ts";

export interface Readiness {
  ready: WorkItem[];
  /** Items in "todo" that are not ready (Backlog Items among them), each with the reason in words. */
  held: { item: WorkItem; reason: string; as: HeldAs }[];
}

/** Why an Item in To do cannot start now, in the five kinds that the status line counts: "2 wait for a person, 1 is blocked". */
export type HeldAs = "person" | "blocked" | "agent" | "queue" | "working";

const HELD_WORDS: Record<HeldAs, [one: string, more: string]> = {
  person: ["waits for a person", "wait for a person"],
  blocked: ["is blocked", "are blocked"],
  agent: ["is held by another agent", "are held by other agents"],
  queue: ["is in the merge queue", "are in the merge queue"],
  working: ["has work under way", "have work under way"],
};

/** "2 wait for a person, 1 is blocked": how many Items of each kind, for the status line. No ids and no reasons, which can be long: each Item's card has its own (#596). */
export function heldCounts(held: Readiness["held"]): string {
  return (Object.keys(HELD_WORDS) as HeldAs[]).flatMap((as) => {
    const n = held.filter((each) => each.as === as).length;
    return n > 0 ? [`${n} ${HELD_WORDS[as][n === 1 ? 0 : 1]}`] : [];
  }).join(", ");
}

/** The kind for an Item that has a job: "working" also when only a comment on its host is still to be posted, which Scope Soup does by itself. */
function jobHeldAs(item: WorkItem, job: Job): HeldAs {
  const parked = parkedOf(job);
  if (item.draft) return "person";
  return !parked || parked.retry === "post" ? "working" : parked.as === "queued" ? "queue" : "person";
}

/**
 * Ready: state todo (or doing, held by no one, with no job: marked In progress), in To do (not Backlog), not blocked and no open child, nobody holds it, no decision pending, no open change, no job.
 * Every Item in To do is a candidate: there is no invite label.
 */
export function readyItems(items: WorkItem[], changes: Change[], jobs: Jobs, now: string): Readiness {
  const byKey = new Map(items.map((item) => [refKey(item.ref), item]));
  const childrenByParent = childMap(items);
  const touched = new Set<string>();
  const merged = new Set<string>();
  for (const change of changes) {
    if (change.state === "open") for (const work of change.works) touched.add(refKey(work));
    if (change.state === "merged") for (const work of change.works) merged.add(refKey(work));
  }
  const at = Date.parse(now);
  const result: Readiness = { ready: [], held: [] };
  for (const item of items) {
    const key = refKey(item.ref);
    const job = jobs[key];
    // In progress (state doing) is a person's mark that it is started: with no job and no hold it is ready like a To do Item, and goes
    // first (`compareItems`, #379). Work under way, or held, is not a candidate.
    if (item.state === "doing" ? job !== undefined || item.holder !== undefined || item.startedOutside : item.state !== "todo") continue;
    if (job) {
      const parked = parkedOf(job);
      result.held.push({ item, reason: item.draft ? DRAFT_REASON : parked ? `parked as "${parked.as}": ${parked.reason}` : `already in work (${stepAt(job)})`, as: jobHeldAs(item, job) });
      continue;
    }
    const open = item.blockedBy.filter((blocker) => {
      const other = byKey.get(refKey(blocker));
      return !other || (other.state !== "done" && other.state !== "abandoned");
    });
    // A parent waits on its open children as on its blockers (#386); once they are done it is started like any Item.
    const children = openChildrenOf(item, childrenByParent);
    const blockers = [...(open.length > 0 ? [`blocked by ${open.map((blocker) => blocker.id).join(", ")}`] : []), ...(children.count > 0 ? [`waits for its ${openChildrenWords(children)}`] : [])];
    const holder = item.holder && holdStands(item.holder, at) ? item.holder.actor : undefined;
    // The switches, the level, usage, pace and caps are the dispatch's to look at, per start.
    const w = waitsFor({
      facts: {
        closed: false, heldByPerson: holder !== undefined && !holder.bot, answered: false, draft: item.draft === true, asks: item.needsDecision,
        ...(touched.has(key) ? { change: "open" as const } : merged.has(key) ? { change: "merged" as const } : {}), backlog: item.backlog === true, blockers, textHash: "",
      },
      world: { claimedElsewhere: holder?.bot === true },
    });
    if (w.kind === "start" && w.cause === "slot") result.ready.push(item);
    else result.held.push({ item, reason: heldWords(w, holder?.name), as: w.kind === "blocker" ? "blocked" : w.kind === "start" ? "agent" : w.kind === "change" || w.kind === "nothing" ? "working" : "person" });
  }
  return result;
}

/** Why an Item with no job is not started, in words after its number. */
function heldWords(w: Wait, holder = "someone"): string {
  switch (w.kind) {
    case "person":
      return w.why === "draft" ? DRAFT_REASON : w.why === "holds" ? `held by ${holder}` : "waits for a decision by a person";
    case "change":
      return "an open change already covers it";
    case "nothing":
      return "its change is merged; waiting for the host to close the item";
    case "blocker":
      return w.on.join("; ");
    case "start":
      return `held by ${holder}`;
    default:
      return BACKLOG_REASON;
  }
}

/** Why a draft is not started, in words. */
export const DRAFT_REASON = "is a draft an agent proposed: it waits for a person to approve it";

/** Why a Backlog Item is not started, in words. */
export const BACKLOG_REASON = "is in Backlog: it waits for a person to move it to To do";

export { compareItems, hasTriage } from "./score.ts";
import { compareItems, scoreItems } from "./score.ts";
import { parkedOf, stepAt } from "./jobs.ts";

/**
 * Changes that count against readiness. On a host that keeps a log per item, an item's change has the
 * item's own id: it is Scope Soup's work on the item's branch, which a new start of the item continues.
 * It does not hold the item back the way someone else's change does.
 */
export function foreignChanges(changes: Change[]): Change[] {
  return changes.filter((change) => !change.works.some((work) => work.host === change.ref.host && work.id === change.ref.id));
}

/**
 * The planned order, next first: every Item in `compareItems` order, one order whether it can start or not (#372). Held Items, ones
 * waiting for a decision and the like keep their place; the tick picks the first ready one (`readyItems`) and passes over the rest.
 */
export function planOrder(items: WorkItem[], jobs: Jobs, bugLabels: string[]): WorkItem[] {
  return [...items].sort(compareItems(bugLabels, jobs, items));
}

/**
 * The band of the planned order each Item is in (#372): triaged or not, marked In progress or not and a blocker or not, the keys
 * `compareItems` sorts by before the score. A vote cannot move an Item across them, so a lane in planned order has its bands in
 * rising order and a drop on the board places a card only among those of its band. Whether it can start is not a band.
 */
export function orderBands(items: WorkItem[], jobs: Jobs, bugLabels: string[]): Map<string, number> {
  const scores = scoreItems(items, { all: items, jobs, bugLabels });
  const bands = new Map<string, number>();
  for (const item of items) {
    const key = refKey(item.ref);
    const score = scores.get(key)!;
    bands.set(key, (score.triaged ? 0 : 4) + (score.inProgress ? 0 : 2) + (score.blocker ? 0 : 1));
  }
  return bands;
}

/**
 * The busy Items, with the paths in use (a person's, else what their triage named, #369): a running or started implement step, a review, or a change that
 * exists and is not on main yet (in the merge queue, handed over, or parked for a person after a revision was written), and an implement
 * step that began and parked on a question or an escalation before any commit. A job
 * parked before any change exists (a triage question, a rewrite, not ready) holds nothing back; a merged one is over.
 */
export function busyItems(jobs: Jobs, logs: (item: Ref) => readonly LogRecord[] = () => []): NamedFiles[] {
  return Object.values(jobs).flatMap((job) => {
    if (!isBusy(job, phaseOf(job))) return [];
    // The paths in use: a person's from the Item's log (`logs`), else its triage's (#369).
    return [{ item: job.item, paths: jobScope(job, logs(job.item)).paths }];
  });
}

/**
 * The Items another machine's agent holds a live claim on (#296), with the paths and links their newest triage named in the log
 * (`namedInLog`): an agent's claim that stands, on an open Item with no job here, and not this machine's own (`self`, the claimant).
 * Their work is that machine's, so it is read from the store's Items, not this machine's jobs. One that a machine's Scope
 * Soup holds (`scopesoup@<machine>`), whose work has not begun and that waits on an open blocker or child cannot start there, so it is left
 * out: else a ring of waits closes through it (#390). An agent that claimed it itself is held by no blocker, and counts.
 */
export function busyElsewhere(items: readonly WorkItem[], jobs: Jobs, now: string, self?: string): NamedFiles[] {
  const at = Date.parse(now);
  const children = childMap(items);
  const open = new Set(items.filter((item) => item.state !== "done" && item.state !== "abandoned").map((item) => refKey(item.ref)));
  return items.flatMap((item) => {
    const holder = item.holder;
    if (item.state === "done" || item.state === "abandoned" || jobs[refKey(item.ref)] || !holder?.actor.bot || holder.actor.id === self || !holdStands(holder, at)) return [];
    // The meta branch's log, or the record of a GitHub or Jira issue.
    const named = namedInLog(item.ref, logOf(item));
    if (named?.triagedAt !== undefined && holder.actor.id.startsWith("scopesoup@") && (item.blockedBy.some((blocker) => open.has(refKey(blocker))) || openChildrenOf(item, children).count > 0)) return [];
    return named ? [named] : [];
  });
}

function isBusy(job: Job, phase: Phase): boolean {
  switch (phase.at) {
    case "merged":
    case "triage":
      return false;
    case "review":
    case "hand-over":
    case "queued":
    case "with-person":
    case "person-review":
      return true;
    case "implement":
      return phase.run.is === "running" || !firstImplement(phase);
    // Parked for a person: busy once a change exists, or once the implement step itself began and asked.
    case "asked":
    case "stuck":
      return job.head !== undefined || job.queued !== undefined || phase.from === "implement";
    case "not-ready":
      return job.head !== undefined || job.queued !== undefined;
  }
}

/** What a job waits for before its first implement step: busy Items that change the same files, and busy ones linked to it with `conflictsWith`. */
export interface SameFilesWait {
  waitsFor: Ref[];
  /** Linked with `conflictsWith` (not also in `waitsFor`). */
  mayConflict: Ref[];
}

/**
 * The busy Items a job waits for before its first implement step (`busyItems`): those whose named paths overlap its own, and those
 * linked to it with `conflictsWith` (`conflicts`: the Items its accepted links name, from either side, #368). An Item held elsewhere (`busyElsewhere`)
 * whose work has not begun counts only when it was triaged before this one, by the triage lines in the logs (`holdsBack`; `log` is
 * this job's Item's). One that waits on this job's Item through blockers (`waitsOnIt`) is left out. Null for a job that is not about to
 * start implementing, or that waits for none.
 */
export function sameFilesWait(job: Job, all: readonly NamedFiles[], conflicts: readonly Ref[], log: readonly LogRecord[] = [], waitsOnIt: (other: Ref) => boolean = () => false): SameFilesWait | null {
  if (sessionOf(phaseOf(job)) !== undefined || !firstImplement(phaseOf(job))) return null;
  const triagedAt = triageTime(log);
  // A busy Item that waits on this one through blockers (`waitsOnIt`) holds it back from nothing: the two would wait on each other for good.
  const busy = all.filter((each) => holdsBack(each, job.item, triagedAt) && !waitsOnIt(each.item));
  const self: NamedFiles = { item: job.item, paths: jobScope(job, log).paths };
  const waitsFor = sameFilesAs(self, busy);
  const mayConflict = mayConflictWith(self, busy, conflicts).filter((ref) => !waitsFor.some((each) => refKey(each) === refKey(ref)));
  return waitsFor.length + mayConflict.length > 0 ? { waitsFor, mayConflict } : null;
}
