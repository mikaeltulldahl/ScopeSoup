// Lanes are derived, never dragged: from the item, its changes, live sessions and batches.

import type { Batch, BatchMember, Change, Ref, Session, Verdict, WorkItem } from "../model/types.ts";
import { refKey } from "../model/types.ts";
import type { Index, JobStage } from "./snapshot.ts";
import { parkedForPerson as isParkedForPerson } from "./phase.ts";
import { openChildrenOf } from "./links.ts";
import { itemTextHash } from "./answerReuse.ts";
import { clearWithoutTriage } from "./statedSize.ts";
import type { Wait, WaitFacts, WaitInput, WaitWorld } from "./waits.ts";
import { waitsFor } from "./waits.ts";

// Backlog: what a person has not chosen yet, which no agent starts; To do: what agents may start (#221).
export const LANES = ["backlog", "todo", "blocked", "in-progress", "in-review", "queued", "checking", "done"] as const;
export type Lane = (typeof LANES)[number];

export const LANE_TITLES: Record<Lane, string> = {
  backlog: "Backlog",
  todo: "To do",
  blocked: "Blocked",
  "in-progress": "In progress",
  "in-review": "In review",
  queued: "Queued",
  checking: "Checking",
  done: "Done",
};

/** Everything about one item that the lane and the turn are decided from. */
export interface Situation {
  item: WorkItem;
  /** Null for abandoned items: they are not on the board. */
  lane: Lane | null;
  /** The change that matters now: the newest open one, else the newest merged one. */
  change?: Change;
  /** The batch the change is in, or the failed batch it was named the culprit of. */
  batch?: Batch;
  member?: BatchMember;
  /** A session that is live, or cut off by a usage limit and due to resume. */
  session?: Session;
  approved: boolean;
}

const LIVE = new Set(["starting", "running", "stalled"]);
// "fix" is a stored session of the role removed.
const WORKING_ROLES = new Set(["implement", "fix"]);

function isOpen(item: WorkItem): boolean {
  return item.state !== "done" && item.state !== "abandoned";
}

/** Blockers that still hold the item back. A blocker the snapshot does not know is not counted. */
export function openBlockers(item: WorkItem, index: Index): WorkItem[] {
  const blockers: WorkItem[] = [];
  for (const ref of item.blockedBy) {
    const blocker = index.work.get(refKey(ref));
    if (blocker && isOpen(blocker)) blockers.push(blocker);
  }
  return blockers;
}

/** The open children a parent waits on (#386), as `openChildrenOf` counts them. */
export function openChildren(item: WorkItem, index: Index): { known: WorkItem[]; count: number } {
  return openChildrenOf(item, index.children);
}

/**
 * W of an Item as the board has it: `waitsFor` over the snapshot. The lane is read from it with no `world`, as it does not depend on why a
 * step has not started; the card's words are read from it with all the board knows (`turns.ts`).
 */
export function boardWait(item: WorkItem, index: Index, world: WaitWorld = {}, over: Pick<WaitInput, "next"> & Pick<WaitFacts, "skipsTriage"> = {}): Wait {
  const key = refKey(item.ref);
  const job = index.jobByWork.get(key);
  const { level } = index.snapshot;
  const children = openChildren(item, index);
  return waitsFor({
    ...(job ? { phase: job.phase, ...(job.picked ? { pick: { by: "a person", to: job.step } } : {}) } : over.next ? { next: over.next } : {}),
    facts: {
      closed: !isOpen(item) || index.mergedWork.has(key),
      heldByPerson: !!item.holder && !item.holder.actor.bot,
      answered: index.parkedByWork.get(key)?.ask?.is === "answered-elsewhere",
      backlog: !!item.backlog,
      blockers: [...openBlockers(item, index).map((each) => refKey(each.ref)), ...children.known.map((each) => refKey(each.ref)), ...(children.count > children.known.length ? [`${key}'s unread children`] : [])],
      // Read only for a job that waits for its text.
      get textHash() {
        return itemTextHash(item);
      },
      skipsTriage: over.skipsTriage ?? !!clearWithoutTriage(item),
    },
    world: { ...(level !== undefined ? { level } : {}), ...world },
  });
}

export function isLive(session: Session): boolean {
  return LIVE.has(session.status);
}

/** Verdicts that count for the current revision: not stale, and given on it or on no revision in particular. */
export function currentVerdicts(change: Change): Verdict[] {
  const current = change.revisions[change.revisions.length - 1]?.id;
  return change.verdicts.filter((verdict) => !verdict.stale && (verdict.revision === undefined || verdict.revision === current));
}

/** Approved for the queue: a passing review on the current revision, and nothing failing. */
export function isApproved(change: Change, index: Index): boolean {
  if (change.state !== "open" || change.draft) return false;
  const verdicts = currentVerdicts(change);
  if (verdicts.some((verdict) => verdict.value === "fail")) return false;
  const passes = verdicts.filter((verdict) => verdict.dimension === "review" && verdict.value === "pass");
  return passes.length > 0;
}

/** Parked for a person (a question, a hand-over, an escalation, not ready): not waiting in the merge queue, whatever its verdicts. */
function parkedForPerson(work: Ref, index: Index): boolean {
  const phase = index.jobByWork.get(refKey(work))?.phase;
  return !!phase && isParkedForPerson(phase);
}

function currentChange(item: WorkItem, index: Index): Change | undefined {
  const changes = [...(index.changesByWork.get(refKey(item.ref)) ?? [])].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return changes.find((change) => change.state === "open") ?? changes.find((change) => change.state === "merged");
}

function sessionFor(item: WorkItem, change: Change | undefined, index: Index): Session | undefined {
  const sessions = [...(index.sessionsBySubject.get(refKey(item.ref)) ?? [])];
  if (change) sessions.push(...(index.sessionsBySubject.get(refKey(change.ref)) ?? []));
  sessions.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  const live = sessions.find(isLive);
  if (live) return live;
  // Cut off by a usage limit: it resumes after the reset, unless something newer replaced it or, where Scope Soup runs, its job is gone
  // (a person put the Item back in To do).
  if (index.snapshot.level !== undefined && !index.jobByWork.has(refKey(item.ref))) return undefined;
  return sessions[0]?.status === "limit" ? sessions[0] : undefined;
}

/**
 * The batch an Item is in. The merge queue names a member by the Item (`queueMerge` hands it `job.item`) and a host's queue by its change:
 * either is the Item's, so it is looked up by both.
 */
function batchFor(change: Change | undefined, index: Index, work: Ref): { batch: Batch; member: BatchMember } | undefined {
  const keys = new Set([refKey(work), ...(change ? [refKey(change.ref)] : [])]);
  const sha = change?.revisions[change.revisions.length - 1]?.sha;
  const batches = [...new Set([...keys].flatMap((key) => index.batchesByChange.get(key) ?? []))].sort((a, b) => (b.startedAt ?? "").localeCompare(a.startedAt ?? ""));
  const pick = (test: (batch: Batch, member: BatchMember) => boolean) => {
    for (const batch of batches) {
      const member = batch.members.find((candidate) => keys.has(refKey(candidate.change)));
      if (member && test(batch, member)) return { batch, member };
    }
    return undefined;
  };
  return (
    pick((batch) => batch.status === "testing" || batch.status === "bisecting" || batch.status === "forming") ??
    // A culprit stays marked until the change gets a new revision.
    pick((batch, member) => batch.status === "failed" && member.state === "culprit" && member.sha === sha)
  );
}

/** The lane of a session's role: a triage in To do (or Backlog, when a person asked for one there), an implementor In progress, a reviewer In review. */
function roleLane(role: string, item: WorkItem): Lane {
  if (WORKING_ROLES.has(role)) return "in-progress";
  if (role === "review") return "in-review";
  return waitLane(item);
}

/** Where an Item waits before any change: Backlog, In progress when a person marked it (state doing, held by no agent, #379), else To do. */
function waitLane(item: WorkItem): Lane {
  if (item.backlog) return "backlog";
  return item.state === "doing" && !item.holder?.actor.bot ? "in-progress" : "todo";
}

/**
 * The job owes its change's hand-over to the merge queue (from level 4, where there is one): the tick tries it when the merge queue is
 * on. It may still go to a person's review, or back to review, first (an owed hand-over from a recovery or a person's Try again).
 */
export function owesQueue(job: JobStage, index: Index): boolean {
  return job.phase.at === "hand-over" && (index.snapshot.level ?? 4) >= 4;
}

/**
 * With a job (Scope Soup's store), the lane follows W (`boardWait`, #211): a session that runs is in its role's lane; a wait for a person is
 * in the lane of the stage its work is at, never Queued or Checking; a blocker is Blocked; anything else waits at its stage (a change
 * from before, with the job back at its start, is not looked at). Null in the merge queue's hands.
 */
function jobLane(job: JobStage, situation: Situation, index: Index): Lane | null {
  const { item, session } = situation;
  const stage = job.stage === "implement" ? "in-progress" : job.stage === "review" ? "in-review" : job.stage === "queue" ? null : waitLane(item);
  const w = boardWait(item, index);
  if (w.kind === "person" && w.why === "holds") return stage;
  if (session && isLive(session)) return roleLane(session.role, item);
  switch (w.kind) {
    case "start":
      // Its hand-over to the merge queue is owed (the merge queue is paused, say): it waits in the queue's lane, not for a reviewer (#507).
      return owesQueue(job, index) ? null : stage;
    case "person":
      return w.why === "merge" ? "in-review" : stage ?? "in-review";
    case "answered":
    case "posting":
      return stage ?? "in-review";
    case "blocker":
      // Another machine asks a person about it: that wait comes before the blocker. In Backlog it stays there, blocked or not (#221).
      return item.needsDecision || stage === "backlog" ? stage : "blocked";
    default:
      return stage;
  }
}

/** An Item with no job waits for a blocker or an open child; a person's hold does not move its card (#379). */
function heldBack(item: WorkItem, index: Index): boolean {
  const { holder: _holder, ...unheld } = item;
  return !item.needsDecision && boardWait(unheld, index).kind === "blocker";
}

export function situate(item: WorkItem, index: Index): Situation {
  const change = currentChange(item, index);
  const session = sessionFor(item, change, index);
  const base: Situation = { item, lane: null, change, session, approved: false };
  if (item.state === "abandoned") return base;
  // A merged change is Done even while the host still shows the issue open (the close failed or writes are off).
  if (item.state === "done" || index.mergedWork.has(refKey(item.ref))) return { ...base, lane: "done" };
  const job = index.jobByWork.get(refKey(item.ref));
  if (job && change?.state !== "merged") {
    const found = !change || change.state === "open" ? batchFor(change, index, item.ref) : undefined;
    const situation: Situation = { ...base, batch: found?.batch, member: found?.member, approved: change ? isApproved(change, index) : false };
    const lane = jobLane(job, situation, index);
    if (lane) return { ...situation, lane };
    // In the merge queue's hands: waiting for a batch, or in one being checked.
    if (job.stage === "queue" || owesQueue(job, index)) {
      const testing = found && found.batch.status !== "failed" && found.batch.status !== "forming" && found.member.state !== "requeued" && found.member.state !== "culprit";
      return { ...situation, lane: testing ? "checking" : "queued" };
    }
  }
  const working = session !== undefined && WORKING_ROLES.has(session.role);
  // Reviewed and handed to a person to merge: it waits in review, whether or not a pull request exists.
  const handedOver = job?.phase.at === "with-person";
  if (!change && handedOver && !working) return { ...base, lane: "in-review" };
  if (!change) {
    if (working || item.state === "doing") return { ...base, lane: "in-progress" };
    // Backlog until a person moves it to To do, whatever else holds it back.
    if (item.state === "todo" && item.backlog) return { ...base, lane: "backlog" };
    // An item that itself waits for an answer stays in Your turn, in the To do lane as before.
    if (item.state === "todo" && heldBack(item, index)) return { ...base, lane: "blocked" };
    return { ...base, lane: "todo" };
  }
  if (change.state === "merged") return { ...base, lane: "done" };

  const found = batchFor(change, index, item.ref);
  const situation: Situation = { ...base, batch: found?.batch, member: found?.member, approved: isApproved(change, index) };
  if (found && found.batch.status !== "failed") {
    const testing = found.batch.status !== "forming" && found.member.state !== "requeued" && found.member.state !== "culprit";
    return { ...situation, lane: testing ? "checking" : found.member.state === "culprit" ? "in-progress" : "queued" };
  }
  if (working || found || change.draft) return { ...situation, lane: "in-progress" };
  if (session?.role === "review" && isLive(session)) return { ...situation, lane: "in-review" };
  // A change from before and no job (its work was dropped, or a store lost): an open blocker holds it in Blocked, as it holds an Item
  // with no change (#211: a blocker comes before the stage).
  if (!job && index.snapshot.level !== undefined && item.state === "todo" && heldBack(item, index)) return { ...situation, lane: "blocked" };
  // Parked for a person (a question from a fix round after review, say): it waits in review for them, not in the queue. Where Scope Soup
  // runs, an Item with no job is not in its merge queue (its work was dropped, or not taken up yet), whatever the change's verdicts.
  const queueHasIt = situation.approved && !parkedForPerson(item.ref, index) && !(index.snapshot.level !== undefined && !job);
  return { ...situation, lane: queueHasIt ? "queued" : "in-review" };
}

export function laneOf(item: WorkItem, index: Index): Lane | null {
  return situate(item, index).lane;
}

/** True when the host's own state says something the lane does not: open on the host in the Done lane, or closed outside it. */
export function hostDiffers(lane: Lane | null, hostState: string): boolean {
  const closed = hostState.startsWith("closed") || hostState === "done" || hostState === "abandoned";
  const open = hostState === "open" || ["todo", "doing", "waiting"].includes(hostState);
  if (!closed && !open) return true;
  return closed !== (lane === "done" || lane === null);
}
