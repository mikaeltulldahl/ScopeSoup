// Which work items are ready to start, and in what order. Pure.

import type { Change, LogRecord, RecordedAnswer, Ref, WorkItem } from "../model/types.ts";
import { holdStands } from "../model/people.ts";
import { refKey } from "../model/types.ts";
import type { Job, Jobs } from "./jobs.ts";
import type { NamedFiles } from "../core/sameFiles.ts";
import { holdsBack, mayConflictWith, namedInLog, sameFilesAs, triageTime } from "../core/sameFiles.ts";
import { awaitsImplement } from "./recheck.ts";
import type { Phase } from "../core/phase.ts";
import { sessionOf } from "../core/phase.ts";
import { phaseOf } from "./phase.ts";
import { jobScope, logOf } from "./scope.ts";

export interface Readiness {
  ready: WorkItem[];
  /** Items in "todo" that are not ready (Backlog Items among them), each with the reason in words. */
  held: { item: WorkItem; reason: string }[];
}

/**
 * Ready: state todo (or doing, held by no one, with no job: marked In progress), in To do (not Backlog), not blocked, nobody holds it, no decision pending, no open change, no job.
 * Every Item in To do is a candidate: there is no invite label.
 */
export function readyItems(items: WorkItem[], changes: Change[], jobs: Jobs, now: string): Readiness {
  const byKey = new Map(items.map((item) => [refKey(item.ref), item]));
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
    let reason: string | undefined;
    const parked = parkedOf(job);
    // A draft (decision 173) waits for a person's Approve wherever it is: no agent starts or triages it.
    if (item.draft) reason = DRAFT_REASON;
    else if (job) reason = parked ? `parked as "${parked.as}": ${parked.reason}` : `already in work (${stepAt(job)})`;
    // An umbrella is never started or triaged itself.
    else if (item.openChildren > 0) reason = `has ${plural(item.openChildren, "open child item")}`;
    else if ((item.children ?? 0) > 0) reason = "all its child items are done; waiting for a person to close it";
    else if (item.needsDecision) reason = "waits for a decision by a person";
    else if (item.holder && holdStands(item.holder, at)) reason = `held by ${item.holder.actor.name}`;
    else if (touched.has(key)) reason = "an open change already covers it";
    else if (merged.has(key)) reason = "its change is merged; waiting for the host to close the item";
    // Backlog (decision 121): nothing starts it until a person moves it to To do.
    else if (item.backlog) reason = BACKLOG_REASON;
    else {
      const open = item.blockedBy.filter((blocker) => {
        const other = byKey.get(refKey(blocker));
        return !other || (other.state !== "done" && other.state !== "abandoned");
      });
      if (open.length > 0) reason = `blocked by ${open.map((blocker) => blocker.id).join(", ")}`;
    }
    if (reason) result.held.push({ item, reason });
    else result.ready.push(item);
  }
  return result;
}

/** Why a draft is not started, in words. */
export const DRAFT_REASON = "is a draft an agent proposed: it waits for a person to approve it";

/** The Items that cannot start yet (`readyItems`' held), each with the reason in words: the planned order's second group. */
export function waitingReasons(items: WorkItem[], changes: Change[], jobs: Jobs, now: string): Map<string, string> {
  return new Map(readyItems(items, foreignChanges(changes), jobs, now).held.map(({ item, reason }) => [refKey(item.ref), reason]));
}

/** Why a Backlog Item is not started, in words. */
export const BACKLOG_REASON = "is in Backlog: it waits for a person to move it to To do";

export { compareItems, hasTriage } from "./score.ts";
import { compareItems, scoreItems } from "./score.ts";
import { plural } from "../model/plural.ts";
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
 * The planned order of execution, next first: ready items in `compareItems` order, then items that
 * cannot start yet (blocked, waiting on a person, ...) in the same order, then the rest.
 * The orchestrator's pick order is the first part of this, so the board shows what will be picked.
 */
export function planOrder(items: WorkItem[], changes: Change[], jobs: Jobs, now: string, bugLabels: string[]): WorkItem[] {
  const compare = compareItems(bugLabels, jobs, items);
  const readiness = readyItems(items, foreignChanges(changes), jobs, now);
  const held = readiness.held.map((entry) => entry.item);
  const listed = new Set([...readiness.ready, ...held]);
  const rest = items.filter((item) => !listed.has(item));
  return [...readiness.ready.sort(compare), ...held.sort(compare), ...rest.sort(compare)];
}

/**
 * The group of the planned order each Item is in (#372): ready, held (umbrellas, held, blocked, Backlog...) or the rest, as
 * `planOrder` concatenates them, then triaged or not, marked In progress or not and a blocker or not, as `compareItems` sorts. A lane in planned order
 * has its bands in rising order, and a vote moves an Item only within its band: a drop on the board places it only there.
 */
export function orderBands(items: WorkItem[], changes: Change[], jobs: Jobs, now: string, bugLabels: string[]): Map<string, number> {
  const readiness = readyItems(items, foreignChanges(changes), jobs, now);
  const group = new Map<string, number>();
  for (const item of readiness.ready) group.set(refKey(item.ref), 0);
  for (const { item } of readiness.held) group.set(refKey(item.ref), 1);
  const scores = scoreItems(items, { all: items, jobs, bugLabels });
  const bands = new Map<string, number>();
  for (const item of items) {
    const key = refKey(item.ref);
    const score = scores.get(key)!;
    bands.set(key, (group.get(key) ?? 2) * 8 + (score.triaged ? 0 : 4) + (score.inProgress ? 0 : 2) + (score.blocker ? 0 : 1));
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
 * Their work is that machine's, so it is read from the store's Items, not this machine's jobs.
 */
export function busyElsewhere(items: readonly WorkItem[], jobs: Jobs, now: string, self?: string): NamedFiles[] {
  const at = Date.parse(now);
  return items.flatMap((item) => {
    const holder = item.holder;
    if (item.state === "done" || item.state === "abandoned" || jobs[refKey(item.ref)] || !holder?.actor.bot || holder.actor.id === self || !holdStands(holder, at)) return [];
    // The meta branch's log, or Scope Soup's log on an issue (GitHub, Jira).
    const named = namedInLog(item.ref, logOf(item));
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
      return true;
    case "implement":
      return phase.run.is === "running" || !awaitsImplement(job);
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
  if (sessionOf(phaseOf(job)) !== undefined || !awaitsImplement(job)) return null;
  const triagedAt = triageTime(log);
  // A busy Item that waits on this one through blockers (`waitsOnIt`) holds it back from nothing: the two would wait on each other for good.
  const busy = all.filter((each) => holdsBack(each, job.item, triagedAt) && !waitsOnIt(each.item));
  const self: NamedFiles = { item: job.item, paths: jobScope(job, log).paths };
  const waitsFor = sameFilesAs(self, busy);
  const mayConflict = mayConflictWith(self, busy, conflicts).filter((ref) => !waitsFor.some((each) => refKey(each) === refKey(ref)));
  return waitsFor.length + mayConflict.length > 0 ? { waitsFor, mayConflict } : null;
}
