// Turns: who must act next on each item, and why, in plain words.

import type { Actor, Change, Ref, Parked, ParkedAsk, Session, Turn, TurnActor, WorkItem } from "../model/types.ts";
import { HANDBACK_LABEL, holdStands, ITEM_BRANCH_PREFIX } from "../model/people.ts";
import { refKey } from "../model/types.ts";
import { batchProgress } from "./estimates.ts";
import type { Self } from "./holdings.ts";
import { actorParts, holdDetails, isSelfPerson } from "./holdings.ts";
import type { Situation } from "./lanes.ts";
import { boardWait, currentVerdicts, isApproved, isLive, laneOf, openBlockers, openChildren, owesQueue, situate } from "./lanes.ts";
import { childMap, openChildrenWords, ringOf, ringWords } from "./links.ts";
import type { Index, JobStage } from "./snapshot.ts";
import { durationWords, ms, refLabel } from "./snapshot.ts";
import { sameFilesWords } from "./sameFiles.ts";
import { itemTextHash } from "./answerReuse.ts";
import { parkedForAnswer, waitingRun } from "./phase.ts";
import type { Wait } from "./waits.ts";
import type { Step } from "./phase.ts";
import { WRITING_WAIT_MS } from "./waits.ts";
import { restartedSince } from "./restart.ts";
import { waitingCapWait } from "./waitingCaps.ts";
import { earlierPark } from "./questions.ts";
import { openBranchQuestion } from "../model/branchQuestion.ts";
import { draftQuestion } from "./draftQuestion.ts";

/** How a failure of Scope Soup's own commit of what was left starts (`pushWork`): the board advises on the files or the hook then. */
export const COMMIT_REFUSED = "The commit was refused:";
/** How a push fails when what another machine pushed cannot be merged in, and when the branch is checked out elsewhere (`pushWork`). */
export const MERGE_CONFLICTS = "Merging what another machine pushed conflicts:";
export const CHECKED_OUT = "The branch is checked out in another worktree:";

/** A push that fails so (`pushWork`'s words) does not go through by trying again: a person merges or frees the branch first. */
export function pushStuck(error: string): boolean {
  return error.startsWith(MERGE_CONFLICTS) || error.startsWith(CHECKED_OUT);
}

/** A push that fails so (`pushWork`'s words): the branch here and what another machine pushed on it conflict. */
export function pushConflicts(error: string): boolean {
  return error.startsWith(MERGE_CONFLICTS);
}

/** What a person does about a push that fails (#271), by how it failed (`pushWork`'s words), for `branch`. */
export function pushAdvice(error: string, branch: string): string {
  if (error.startsWith(COMMIT_REFUSED)) return "Fix the files or the hook; Scope Soup tries again on its own";
  if (error.startsWith(MERGE_CONFLICTS)) return `Merge the remote's ${branch} into it by hand, then Scope Soup pushes`;
  if (error.startsWith(CHECKED_OUT)) return error.includes("your project checkout") ? `Check out another branch in your project checkout, then Scope Soup pushes ${branch}` : "Free that worktree (the error names it), then Scope Soup pushes";
  return "Make the remote accept the push, or push the branch by hand; Scope Soup tries again on its own";
}

/** How a card is coloured: is it moving, waiting its turn, stuck, or a person's? */
export type Tone = "moving" | "waiting" | "blocked" | "yours" | "done";

export interface Assessment {
  situation: Situation;
  turn: Turn;
  tone: Tone;
}

export interface TurnContext {
  index: Index;
  now: Date;
  /** Keys of approved changes waiting for a batch, first in line first. */
  queue: string[];
  unblocks: Map<string, number>;
  /** Keys of the open Items not triaged yet, when the caller knows them: with triage paused they wait for it, not for a slot. */
  notTriaged?: ReadonlySet<string>;
}

function isOpen(item: WorkItem): boolean {
  return item.state !== "done" && item.state !== "abandoned";
}

/** How many decisions the item's implementor made itself that no person has accepted or overturned yet. */
export function openDecisions(item: Pick<WorkItem, "assumptions">): number {
  return (item.assumptions ?? []).filter((each) => !each.settled).length;
}

/** For each open item: how many open items are transitively blocked behind it. */
export function computeUnblocks(works: readonly WorkItem[]): Map<string, number> {
  const open = works.filter(isOpen);
  const keys = new Set(open.map((item) => refKey(item.ref)));
  const dependents = new Map<string, string[]>();
  const children = childMap(open);
  for (const item of open) {
    // A child holds its parent back as a blocker does (#386).
    for (const blocker of [...item.blockedBy, ...(children.get(refKey(item.ref)) ?? []).map((child) => child.ref)]) {
      const key = refKey(blocker);
      if (!keys.has(key)) continue;
      const list = dependents.get(key);
      if (list) list.push(refKey(item.ref));
      else dependents.set(key, [refKey(item.ref)]);
    }
  }
  const result = new Map<string, number>();
  for (const start of keys) {
    const seen = new Set<string>([start]);
    const stack = [start];
    while (stack.length > 0) {
      for (const next of dependents.get(stack.pop() as string) ?? []) {
        if (seen.has(next)) continue;
        seen.add(next);
        stack.push(next);
      }
    }
    result.set(start, seen.size - 1);
  }
  return result;
}

/**
 * Approved changes that wait in the merge queue and are in no batch yet, longest-waiting first: those of the Items in the Queued lane. An
 * approval alone is not enough: with `should` findings the change goes back to its implementor and is reviewed again first (#530).
 */
export function waitingQueue(index: Index): Change[] {
  const queued = (work: Ref): boolean => {
    const item = index.work.get(refKey(work));
    return !item || laneOf(item, index) === "queued";
  };
  return index.snapshot.changes
    .filter((change) => {
      if (!isApproved(change, index)) return false;
      if (change.works.length > 0 && !change.works.some(queued)) return false;
      const sha = change.revisions[change.revisions.length - 1]?.sha;
      // The merge queue names a member by its Item, a host's queue by its change: either is this change's.
      const keys = new Set([refKey(change.ref), ...change.works.map(refKey)]);
      return !([...keys].flatMap((key) => index.batchesByChange.get(key) ?? [])).some((batch) => {
        if (batch.status === "merged") return false;
        const member = batch.members.find((candidate) => keys.has(refKey(candidate.change)));
        if (batch.status === "failed") return member?.state === "culprit" && member.sha === sha;
        return member?.state !== "requeued" && member?.state !== "culprit";
      });
    })
    .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
}

export function turnContext(index: Index, now: Date, notTriaged?: ReadonlySet<string>): TurnContext {
  return { index, now, queue: waitingQueue(index).map((change) => refKey(change.ref)), unblocks: computeUnblocks(index.snapshot.works), ...(notTriaged ? { notTriaged } : {}) };
}

function list(words: string[]): string {
  if (words.length <= 1) return words.join("");
  return `${words.slice(0, -1).join(", ")} and ${words[words.length - 1]}`;
}

function since(at: string | undefined, now: Date): string {
  const then = ms(at);
  return then === null ? "a while" : durationWords(now.getTime() - then);
}

function resetWords(ctx: TurnContext): string {
  const resets = (ctx.index.snapshot.usage?.windows ?? [])
    .map((window) => ms(window.resetsAt))
    .filter((at): at is number => at !== null && at > ctx.now.getTime())
    .sort((a, b) => a - b);
  return resets[0] === undefined ? "" : `; the window resets in ${durationWords(resets[0] - ctx.now.getTime())}`;
}

/**
 * Words for a step that waits for a session while usage pacing holds every start back (#223; the tick's own reading, kept in
 * the snapshot), or undefined: the step waits for a slot then. A time that has passed is not told.
 */
function pacedWords(ctx: TurnContext): string | undefined {
  const held = ctx.index.snapshot.paced;
  if (!held) return undefined;
  const left = held.resumeAt === undefined ? 0 : Date.parse(held.resumeAt) - ctx.now.getTime();
  if (held.resumeAt !== undefined && left <= 0) return undefined;
  const window = held.window ? ` (${held.window === "seven_day" ? "weekly" : "5-hour"} window)` : "";
  return `held back by usage pacing${window}${left > 0 ? `; goes on in ${durationWords(left)}` : ""}`;
}

/**
 * Where Scope Soup runs, an Item with no job starts over from its triage, whatever its own change from before says (its work was dropped,
 * or a store was lost). A change of someone else's, or one a person handed back, is not started as new.
 */
function startsOver(situation: Situation, ctx: TurnContext): boolean {
  const { item, change } = situation;
  if (ctx.index.snapshot.level === undefined || ctx.index.jobByWork.has(refKey(item.ref))) return false;
  return !change || (change.ref.host === item.ref.host && change.ref.id === item.ref.id && personOf(situation) === undefined);
}

/** W of an Item with what the board knows of the world: the card's words are read from it. */
function cardWait(situation: Situation, ctx: TurnContext): Wait {
  const { item, change, lane } = situation;
  const { snapshot } = ctx.index;
  const key = refKey(item.ref);
  const job = ctx.index.jobByWork.get(key);
  const now = ctx.now.getTime();
  const { triage, implement, review, mergeQueue } = snapshot;
  // `paused` is every role's.
  const on = (state: string): string => (snapshot.paused && state === "started" ? "paused" : state);
  // Without a job the change says which step is next. With no project configuration the divider says whether a triage is still to come.
  const next = job || !change || startsOver(situation, ctx) || startedAgain(situation, ctx) ? undefined : lane === "in-review" && !currentVerdicts(change).some((verdict) => verdict.value === "fail") ? "review" : "implement";
  // An owed hand-over's work is looked for only while the switch it waits for is on (the implementors' below level 4): a remote that
  // could not be read before a pause holds nothing now.
  const looksForWork = job?.phase.at !== "hand-over" || (owesQueue(job, ctx.index) ? mergeQueue === "started" : (snapshot.level ?? 4) >= 2 && on(implement) === "started");
  return boardWait(item, ctx.index, {
    now: ctx.now.toISOString(),
    switches: { triage: on(triage), implement: on(implement), review: on(review), mergeQueue },
    sameFiles: sameFilesOf(item, ctx)?.waitsForAny ?? [],
    usageHolds: (role) => snapshot.usage?.status === "rejected" || budgetHold(role, ctx) !== undefined,
    paceHolds: () => pacedWords(ctx) !== undefined,
    claimedElsewhere: !!item.holder?.actor.bot && holdStands(item.holder, now) && !(job && item.holder.actor.id === snapshot.claimant),
    workElsewhere: !!job?.elsewhere || (!!job?.remoteUnread && looksForWork),
    ...(snapshot.waiting ? { waiting: snapshot.waiting } : {}),
  }, { ...(next ? { next } : {}), ...(snapshot.level === undefined ? { skipsTriage: !ctx.notTriaged?.has(key) } : {}) });
}

/** What the tick's budget holds back for the role, while its time has not passed. */
function budgetHold(role: Step, ctx: TurnContext): { resumeAt?: string } | undefined {
  const held = ctx.index.snapshot.budgetHeld?.[role];
  return held && (held.resumeAt === undefined || Date.parse(held.resumeAt) > ctx.now.getTime()) ? held : undefined;
}

/** The busy Items it waits for before its first implement step, as the snapshot has them. */
function sameFilesOf(item: WorkItem, ctx: TurnContext): { waitsForAny: string[]; words: string } | undefined {
  const found = ctx.index.snapshot.sameFiles?.find((each) => refKey(each.subject) === refKey(item.ref));
  return found && { waitsForAny: [...found.waitsFor, ...(found.mayConflict ?? [])].map(refKey), words: sameFilesWords(found.waitsFor, found.mayConflict) };
}

/** What a card says of the step that is next: the words before why it has not started, and what it waits for when nothing else holds it. */
interface NextStep {
  /** "ready", "triage next", "its review is next". */
  lead: string;
  /** The whole reason when only a free slot is missing; `<lead>; waiting for a free agent slot` without it. */
  free?: string;
  since?: string;
  /** Something went wrong before it (a failed check, a culprit): the card is not merely waiting. */
  blocked?: true;
}

/**
 * The card of an Item whose next step has not started, in the words of the cause W names (#211, #542). Two things W does
 * not have are said when nothing before a slot holds it: a session a usage limit cut off, and the close of an Item with nothing left.
 */
function startTurn(w: Extract<Wait, { kind: "start" }>, next: NextStep, situation: Situation, ctx: TurnContext): Draft {
  const { item, session } = situation;
  const { snapshot } = ctx.index;
  const job = ctx.index.jobByWork.get(refKey(item.ref));
  const { lead } = next;
  const role = w.role as Step;
  const draft = (actor: TurnActor, tone: Tone, reason: string): Draft => ({ actor, tone, reason, ...(next.since ? { since: next.since } : {}) });
  const tone: Tone = next.blocked ? "blocked" : "waiting";
  switch (w.cause) {
    case "backlog":
      return draft("nobody", "waiting", IN_BACKLOG);
    case "text":
      return textWaitTurn(situation, ctx)!;
    case "same-files":
      return draft("nobody", "waiting", sameFilesOf(item, ctx)!.words);
    case "switch":
      if (role === "review") return draft("agent", "blocked", `${lead}, but review is paused (Resume on In review)`);
      if (snapshot.paused) return draft("nobody", "blocked", `${lead}, but agents are paused (press Resume all)`);
      if (role === "triage") return draft("nobody", "blocked", `${lead}, but triage is paused (Resume on To do)`);
      // A To do card says only that it is ready: the status line says that implementors are paused.
      return lead === READY ? draft("nobody", "waiting", lead) : draft("agent", "blocked", `${lead}, but implementors are paused (Resume on In progress)`);
    case "level":
      // The same for a To do card and the level.
      return situation.lane === "in-progress" || situation.lane === "in-review" ? draft("nobody", "blocked", `${lead}, and at level ${snapshot.level} ${role === "review" ? "nobody reviews" : "nothing is built or merged"} (raise the level to go on)`) : draft("nobody", "waiting", lead);
    case "usage": {
      if (snapshot.usage?.status === "rejected") return draft("nobody", "blocked", `${lead}, but the usage limit is reached${resetWords(ctx)}`);
      const at = budgetHold(role, ctx)?.resumeAt;
      return draft("nobody", "blocked", `${lead}, but the usage budget is reached${at ? `; goes on in ${durationWords(Date.parse(at) - ctx.now.getTime())}` : ""}`);
    }
    case "pace":
      return draft("agent", tone, `${lead}; ${pacedWords(ctx)}`);
    case "timer": {
      const timer = waitingRun(job!.phase)!.timer!;
      const left = durationWords(Date.parse(timer.time) - ctx.now.getTime());
      if (session?.status === "limit") return { actor: "nobody", tone: "waiting", since: session.lastEventAt ?? session.startedAt, reason: `the ${session.role} session stopped at the usage limit; it resumes in ${left}` };
      if (timer.failures) return { actor: "agent", tone: "blocked", reason: `the ${role} step failed ${timer.failures === 1 ? "once" : `${timer.failures} times`}; it tries again in ${left}` };
      return { actor: "agent", tone: "waiting", reason: `its ${role} step starts in ${left}` };
    }
    case "claim":
      return heldTurn(item, ctx);
    case "elsewhere":
      return elsewhereTurn(job!)!;
    case "cap":
    case "slot":
    case "next":
      if (session?.status === "limit") return sessionTurn(session, ctx);
      // The review found nothing left and the close waits to read the remote (#424): nobody is asked.
      if (job?.closeWaits) return { actor: "nobody", tone: "blocked", reason: `nothing is left to do, and it is closed as done once the remote can be read; it tries again by itself (${job.closeWaits})` };
      // A cap on what waits for a person, as the status line says it (#223, #526): nobody's turn on this Item.
      if (w.cause === "cap") return draft("nobody", "waiting", `${lead}; ${waitingCapWait(role === "triage" ? "triage" : "work", snapshot.waiting!.count, snapshot.waiting!.caps)}`);
      return draft("agent", tone, next.free ?? `${lead}; waiting for a free agent slot`);
  }
}

/** The lead of a To do card whose implement step is next: before its triage it is not ready (#517). */
const READY = "ready";
const IN_BACKLOG = "in Backlog: waits for a person to move it to To do";

function batchName(ref: Ref): string {
  return `batch ${ref.id}`;
}

type Draft = { actor: TurnActor; reason: string; waits?: string; tone: Tone; since?: string; person?: Actor };

/**
 * The person an item is with now, if any: a person who holds it, else the person whose hand-back is its newest revision
 * (a `revision` line with `handback: true` on the meta branch, an open pull request labelled for review on GitHub, `handedBack` on Jira). Scope Soup's own later
 * revision supersedes a hand-back.
 */
export function personOf(situation: Pick<Situation, "item" | "change">): Actor | undefined {
  const { item, change } = situation;
  if (item.holder && !item.holder.actor.bot) return item.holder.actor;
  if (item.handedBack && !item.handedBack.by.bot) return item.handedBack.by;
  const newest = [...(item.log ?? [])].reverse().find((line) => line.kind === "revision");
  if (newest && !newest.by.agent && newest.fields.handback === true) {
    const { who, machine } = newest.by;
    return machine ? { id: `${who}@${machine}`, name: `${who} on ${machine}` } : { id: who, name: who };
  }
  if (change?.state === "open" && (change.labels ?? []).includes(HANDBACK_LABEL) && change.author && !change.author.bot) return change.author;
  return undefined;
}

/**
 * Held and no session running here. A person's hold is their turn and has no stall timer: it never runs out and is never
 * called stuck; after a quiet day it only says so. An agent's (another machine's) claim runs out at its `until`.
 */
function heldTurn(item: WorkItem, ctx: TurnContext): Draft {
  const holder = item.holder!;
  if (!holder.actor.bot) {
    const details = holdDetails(item, ctx.now);
    const touched = [...(item.log ?? [])].pop()?.at ?? item.updatedAt;
    return {
      actor: "person", person: holder.actor, tone: "yours", ...(details?.since ? { since: details.since } : {}),
      waits: `held by ${actorParts(holder.actor).who}`,
      reason: `held by ${holder.actor.name}; Scope Soup leaves it alone until they hand it back or release it${details?.quiet ? `. Quiet: nothing written for ${since(touched, ctx.now)}` : ""}`,
    };
  }
  const expired = !holdStands(holder, ctx.now.getTime());
  return {
    actor: "agent",
    tone: expired ? "blocked" : "waiting",
    reason: expired ? `held by ${holder.actor.name}, but the claim ran out ${since(holder.until, ctx.now)} ago and no session is running` : `held by ${holder.actor.name}; no session is running here`,
  };
}

function sessionTurn(session: Session, ctx: TurnContext): Draft {
  const who = session.model ? ` (${session.model})` : "";
  if (session.status === "limit") {
    return { actor: "nobody", tone: "blocked", since: session.lastEventAt ?? session.startedAt, reason: `the ${session.role} session stopped at the usage limit and resumes on its own${resetWords(ctx)}` };
  }
  if (session.status === "stalled") {
    return { actor: "agent", tone: "blocked", since: session.lastEventAt ?? session.startedAt, reason: `the ${session.role} session has stalled: no activity for ${since(session.lastEventAt ?? session.startedAt, ctx.now)}` };
  }
  const doing = session.lastAction ? `: ${session.lastAction}` : "";
  return { actor: "agent", tone: "moving", since: session.startedAt, reason: `${session.role} session running for ${since(session.startedAt, ctx.now)}${who}${doing}` };
}

/** In Backlog (#221): nothing starts it but a triage a person asked for there, or the triage again after their answer. */
function waitsInBacklogTurn(situation: Situation, w: Wait, ctx: TurnContext): Draft {
  const job = ctx.index.jobByWork.get(refKey(situation.item.ref));
  if (w.kind !== "start" || w.role === "hand-over") return { actor: "nobody", tone: "waiting", reason: IN_BACKLOG };
  if (job?.picked) return startTurn(w, { lead: "triage asked" }, situation, ctx);
  // Not asked for: only its timed waits are said.
  return startTurn(w.cause === "text" || w.cause === "timer" || w.cause === "claim" ? w : { ...w, cause: situation.session?.status === "limit" ? "slot" : "backlog" }, { lead: "triage next" }, situation, ctx);
}

/**
 * Every open question the store reads on the Item is of a park its job settled already: the answer is written, and its read-back was
 * lost (#268). They ask nothing now.
 */
function settledAsks(situation: Situation, ctx: TurnContext): boolean {
  const job = ctx.index.jobByWork.get(refKey(situation.item.ref));
  const open = situation.item.openQuestions ?? [];
  return !!job && open.length > 0 && open.every((question) => earlierPark(question, job.parks, parkedForAnswer(job.phase)));
}

/** The words of a step that waits for the description written at a person's Accept to be read back, or null when it does not. */
function textWaitTurn(situation: Situation, ctx: TurnContext): Draft | null {
  const { item } = situation;
  const job = ctx.index.jobByWork.get(refKey(item.ref));
  const text = job ? waitingRun(job.phase)?.text : undefined;
  const textLeft = text && itemTextHash(item) === text.from ? Date.parse(text.at) + WRITING_WAIT_MS - ctx.now.getTime() : 0;
  return textLeft > 0 ? { actor: "nobody", tone: "waiting", reason: `waits until the description written at a person's Accept is read back from ${item.ref.host} (at most ${durationWords(textLeft)} more)` } : null;
}

/** Its work is on another machine and not pushed yet (#344), or the remote could not be read to look for it: nobody is asked; it goes on once that is over. */
function elsewhereTurn(job: JobStage | undefined): Draft | undefined {
  const away = job?.elsewhere;
  const unread = job?.remoteUnread;
  if (!away && unread) return { actor: "nobody", tone: "blocked", since: unread.since, reason: `waits until the git remote can be read again, to look for its work there; it tries again by itself (${unread.why})` };
  return away ? { actor: "nobody", tone: "blocked", since: away.since, reason: `its work (revision ${away.head.slice(0, 7)}) is on another machine and not pushed yet; it goes on once that machine pushes it, or move it to To do to start over` } : undefined;
}

function progressTurn(situation: Situation, w: Wait, ctx: TurnContext): Draft {
  const { item, change, batch, member, session } = situation;
  const job = ctx.index.jobByWork.get(refKey(item.ref));
  if (w.kind !== "start") return { actor: "agent", tone: "waiting", reason: "the next tick goes on with it" };
  if (batch && member?.state === "culprit") {
    const lead = `it broke ${batchName(batch.ref)} and was taken out`;
    return startTurn(w, { lead, free: `${lead}; waiting for an implementor session`, blocked: true, ...(batch.finishedAt ? { since: batch.finishedAt } : {}) }, situation, ctx);
  }
  if (change) return startTurn(w, { lead: "its pull request is not marked ready for review and no session is running", since: change.updatedAt }, situation, ctx);
  // The change is not read from the host yet (the meta branch before its next sync): the job says which step is next.
  if (job) return startTurn(w, { lead: `its ${job.step} step is next`, free: `its ${job.step} step waits for a free agent slot` }, situation, ctx);
  if (session) return sessionTurn(session, ctx);
  if (item.holder) return heldTurn(item, ctx);
  // Marked In progress by a person (#379): agents start it before anything in To do, when a slot is free.
  return startTurn(w, { lead: "marked In progress", free: "marked In progress; waiting for a free agent slot, ahead of To do" }, situation, ctx);
}

/** A pull request that is not an item branch and was not handed back is not Scope Soup's to review. */
function notReviewed(change: Change): boolean {
  return change.branch !== undefined && !change.branch.startsWith(ITEM_BRANCH_PREFIX) && !(change.labels ?? []).includes(HANDBACK_LABEL);
}

function reviewTurn(situation: Situation, change: Change, w: Wait, ctx: TurnContext): Draft {
  const { session } = situation;
  const since = change.updatedAt;
  if (notReviewed(change)) return personsTurn(situation, change, ctx);
  if (w.kind !== "start") return { actor: "agent", tone: "waiting", since, reason: "the next tick goes on with it" };
  const idle = noJobTurn(situation, change, w, ctx);
  if (idle) return idle;
  const { level } = ctx.index.snapshot;
  // What only the host's change says goes before the causes that are Scope Soup's own, but not before a wait of the job itself.
  // Usage and pacing come before a timer of the job (#211), and hide no wait of its own.
  const job = ctx.index.jobByWork.get(refKey(situation.item.ref));
  const timer = job && waitingRun(job.phase)?.timer;
  const timed = (w.cause === "usage" || w.cause === "pace") && timer !== undefined && Date.parse(timer.time) > ctx.now.getTime();
  const own = timed || w.cause === "text" || w.cause === "timer" || w.cause === "claim" || w.cause === "elsewhere" || session?.status === "limit";
  // Approved below level 4, where there is no merge queue: its implementor or a person merges it.
  if (situation.approved && level !== undefined && level < 4 && !own) return queueTurn(situation, change, ctx);
  const failed = currentVerdicts(change).filter((verdict) => verdict.value === "fail");
  const fails = failed.some((verdict) => verdict.dimension === "ci") ? "the checks failed on the current revision" : failed.length > 0 ? `the ${list(failed.map((verdict) => verdict.dimension))} verdict is a fail` : undefined;
  if (fails) return startTurn(w, { lead: fails, free: `${fails}; waiting for ${w.role === "review" ? "a reviewer" : "an implementor"} session`, since, blocked: true }, situation, ctx);
  if (change.verdicts.some((verdict) => verdict.stale && verdict.dimension === "review")) {
    return startTurn(w, { lead: "it has a new revision since the last review", free: `it has a new revision since the last review; waiting for ${w.role === "implement" ? "an implementor" : "a reviewer"} session`, since }, situation, ctx);
  }
  // Below level 3 nobody reviews, and the review switch is not shown: the change waits for its implementor to merge it.
  if (level !== undefined && level < 3 && !own) return belowReviewTurn(change, level, ctx);
  return startTurn(w, w.role === "implement" ? { lead: "its implement step is next", free: "waiting for an implementor session", since } : { lead: "its review is next", free: "waiting for a reviewer session", since }, situation, ctx);
}

/** The card of an Item that a person's own pull request covers: it holds the Item until it is closed. */
function personsTurn({ item }: Situation, change: Change, ctx: TurnContext): Draft {
  const again = !item.backlog && !ctx.index.jobByWork.has(refKey(item.ref)) && restartedSince(item) !== undefined;
  return { actor: "nobody", tone: "waiting", since: change.updatedAt, reason: `open pull request by ${change.author?.name ?? "someone"}; Scope Soup does not review it${again ? ", and starts the Item again once it is closed" : ""}` };
}

/**
 * Whether the Item has an open pull request of Scope Soup's that nothing works on: this machine has no job for it, as a person restarted
 * the Item or the machine lost its store. No reviewer comes then (#655). Not so when anyone holds the Item (this machine too, while it
 * owes a push), or the change is approved or was handed back; nor on the meta branch, where the change and the Item are one.
 */
function ownWithNoJob({ item, change, approved }: Situation, ctx: TurnContext): boolean {
  if (!change || change.state !== "open" || !change.branch?.startsWith(ITEM_BRANCH_PREFIX) || change.ref.id === item.ref.id || (change.labels ?? []).includes(HANDBACK_LABEL)) return false;
  return !approved && !item.holder && !item.handedBack && !ctx.index.jobByWork.has(refKey(item.ref));
}

/** The same, where it was a person who restarted the Item: its triage is next. */
const startedAgain = (situation: Situation, ctx: TurnContext): boolean => ownWithNoJob(situation, ctx) && !situation.item.backlog && restartedSince(situation.item) !== undefined;

function noJobTurn(situation: Situation, change: Change, w: Extract<Wait, { kind: "start" }>, ctx: TurnContext): Draft | undefined {
  const { item } = situation;
  if (!ownWithNoJob(situation, ctx)) return undefined;
  // A person's pull request beside it holds the Item all the same.
  const persons = (ctx.index.changesByWork.get(refKey(item.ref)) ?? []).find((each) => each.state === "open" && notReviewed(each));
  if (persons) return personsTurn(situation, persons, ctx);
  if (startedAgain(situation, ctx)) return startTurn(w, { lead: `a person started it again: ${w.role === "triage" ? "triage" : "its implement step is"} next`, since: change.updatedAt }, situation, ctx);
  return { actor: "nobody", tone: "waiting", since: change.updatedAt, reason: `its pull request is open and no agent works on it; to start it again, move it to ${item.backlog ? "To do" : "Backlog and back to To do"}` };
}

/** Below level 2 nothing is built or merged: a change made before waits for the level. */
const belowBuildTurn = (level: number, since: string): Draft => ({ actor: "nobody", tone: "blocked", since, reason: `its change is not merged, and at level ${level} nothing is built or merged (raise the level to go on)` });

/** A change not merged below level 3, where nobody reviews: at level 2 its implementor merges it; below that nothing is built or merged. */
function belowReviewTurn(change: Change, level: number, ctx: TurnContext): Draft {
  if (level < 2) return belowBuildTurn(level, change.updatedAt);
  const paused = ctx.index.snapshot.implement !== "started" ? ", but implementors are paused (Resume on In progress)" : "";
  return { actor: "agent", tone: paused ? "blocked" : "waiting", since: change.updatedAt, reason: `its change is not merged; nobody reviews at level 2: its implementor merges it${paused}` };
}

/**
 * An owed hand-over below level 4, where there is no merge queue: a tick looks whether the change is merged, and resumes its implementor
 * if not. It waits for the level or the implementors' switch, as the tick has it, and for no description to be read back.
 */
function owedTurn(situation: Situation, ctx: TurnContext): Draft {
  const { snapshot } = ctx.index;
  const since = situation.change?.updatedAt ?? situation.item.updatedAt;
  if (snapshot.level !== undefined && snapshot.level < 2) return belowBuildTurn(snapshot.level, since);
  if (snapshot.implement !== "started") return { actor: "agent", tone: "blocked", since, reason: "its change is not merged, and implementors are paused (Resume on In progress)" };
  return { actor: "agent", tone: "waiting", since, reason: "Scope Soup looks next whether its change is merged" };
}

function queueTurn(situation: Situation, change: Change | undefined, ctx: TurnContext): Draft {
  const { batch, member } = situation;
  // An Item whose work has no pull request (a host with no change of its own) is in the queue under its own ref.
  const changeRef = change?.ref ?? situation.item.ref;
  const updatedAt = change?.updatedAt ?? situation.item.updatedAt;
  if (change && change.mergeable === false) {
    const why = change.blockers && change.blockers.length > 0 ? `: ${change.blockers.join("; ")}` : "";
    return { actor: "agent", tone: "blocked", since: updatedAt, reason: `approved, but it cannot merge${why}; the branch needs a rebase on main` };
  }
  if (batch && batch.status === "forming") return { actor: "queue", tone: "waiting", since: updatedAt, reason: `in ${batchName(batch.ref)}, which is being prepared for its check` };
  const again = batch && member?.state === "requeued" ? `back in the queue after ${batchName(batch.ref)} failed on another change` : "approved";
  // Below level 4 Scope Soup merges nothing and the merge queue's switch is not shown: the implementor (or a person) merges it.
  const level = ctx.index.snapshot.level;
  if (level !== undefined && level < 4 && !batch) {
    const merger = level >= 2 ? "its implementor or a person" : "a person";
    return { actor: "nobody", tone: "waiting", since: updatedAt, reason: `${again}; at level ${level} Scope Soup merges nothing itself: ${merger} merges it` };
  }
  // Its hand-over to the queue is owed (#507): not in the queue yet, and the next tick may still find it needs a person's review first.
  const job = ctx.index.jobByWork.get(refKey(situation.item.ref));
  const owed = !batch && !!job && owesQueue(job, ctx.index);
  // Where Scope Soup runs (a level is known), the merge queue's own switch holds it; the agents' switches do not.
  const queueSwitch = ctx.index.snapshot.mergeQueue;
  if (level !== undefined && queueSwitch !== "started") {
    return { actor: "queue", tone: "blocked", since: updatedAt, reason: owed ? `waits to be handed to the merge queue, which is ${queueSwitch} (Resume on Merge queue)` : `${again}, but the merge queue is ${queueSwitch} (Resume on Merge queue)` };
  }
  if (level === undefined && ctx.index.snapshot.paused) return { actor: "queue", tone: "blocked", since: updatedAt, reason: `${again}, but the queue is paused` };
  if (owed) return { actor: "queue", tone: "waiting", since: updatedAt, reason: "waits to be handed to the merge queue" };
  const position = ctx.queue.indexOf(refKey(changeRef));
  const place = position >= 0 ? ` (position ${position + 1} of ${ctx.queue.length})` : "";
  return { actor: "queue", tone: "waiting", since: updatedAt, reason: `${again}; waiting in the queue${place}` };
}

function testTurn(situation: Situation, ctx: TurnContext): Draft {
  const batch = situation.batch!;
  const name = batchName(batch.ref);
  const { snapshot } = ctx.index;
  if (batch.status === "bisecting") {
    const suspect = batch.suspect && [situation.item.ref, ...(situation.change ? [situation.change.ref] : [])].some((each) => refKey(batch.suspect!) === refKey(each));
    return {
      actor: "queue",
      tone: suspect ? "blocked" : "waiting",
      since: batch.startedAt,
      reason: suspect ? `${name} failed and this change is the suspect; the bisect is checking` : `${name} failed; a bisect is finding which change broke it`,
    };
  }
  const progress = batchProgress(batch, ctx.index.run, snapshot.runs, snapshot.batches, ctx.now);
  if (progress.state === "waiting-for-runner") {
    const none = snapshot.runners.length > 0 && !snapshot.runners.some((runner) => runner.online);
    return { actor: "runner", tone: none ? "blocked" : "waiting", since: progress.startedAt, reason: none ? `in ${name}, waiting for a runner: none is online` : `in ${name}, ${progress.words}` };
  }
  return { actor: "runner", tone: progress.likelyStuck ? "blocked" : "moving", since: progress.startedAt ?? batch.startedAt, reason: `in ${name}, checking: ${progress.words}` };
}

/**
 * The orchestrator put the item down and waits for a person. Each kind says what is asked of them. A question (a decision
 * or what an item needs before it can start) is everyone's turn until someone answers it. A hand-over or an escalation on
 * an item a person holds or handed back is that person's turn; otherwise everyone's.
 */
function parkedTurn(parked: Parked, situation: Situation, now: Date): Draft {
  const { as, ask, reason, at: since } = parked;
  const { change, item } = situation;
  const person = as === "needs-decision" || as === "needs-review" || as === "not-ready" ? undefined : personOf(situation);
  const base = { ...(person ? { actor: "person" as const, person } : { actor: "anyone" as const }), tone: "yours" as const, since };
  switch (ask?.is) {
    case "answered-elsewhere":
      return { actor: "nobody", tone: "waiting", since, reason };
    // Nobody can answer what is not posted yet; it is tried again, and the card says why it failed.
    case "posting":
      return { actor: "nobody", tone: "waiting", since, reason };
    case "question": {
      // A person's review of the approved change (#462): Approve, or findings in their own words.
      if (as === "needs-review") return { ...base, waits: "a review", reason: `Review the change: ${reason}` };
      // An implementor holding the Item for a quick answer (#5, #338): how long its session still waits, warm, for the answer.
      const left = ask.holdUntil ? Date.parse(ask.holdUntil) - now.getTime() : undefined;
      const hold = left === undefined ? "" : left > 0 ? ` (its session waits ${durationWords(left)} more for a quick answer, then sums up and stops)` : " (its session's wait for a quick answer is over; it sums up and stops)";
      return { ...base, waits: "1 question", reason: `${ask.decision.options.length > 0 ? "Pick an option" : "Answer the question"}: ${ask.decision.question}${hold}` };
    }
    case "questions": {
      const open = ask.list.filter((question) => question.answer === undefined);
      return { ...base, waits: `${open.length} question${open.length === 1 ? "" : "s"}`, reason: `Answer ${open.length} of ${ask.list.length} questions: ${(open[0] ?? ask.list[0]!).question}` };
    }
    case "rewrite": {
      const { round, questions } = ask.rewrite;
      // The description changed since the rewrite was written: Accept is refused, so only Edit and Reject are left.
      const changed = ask.description === "changed";
      const lead = changed ? "Edit or reject" : "Accept, edit or reject";
      const since = changed ? "; the description changed since the rewrite was written" : "";
      const words = questions.length === 0 ? `${lead} the rewrite of the description (triage, round ${round})${since}`
        : ask.left === "rewrite" ? `${lead} the rewrite of the description: its questions are answered (triage, round ${round})${since}`
        : `${lead} the rewrite of the description (triage, round ${round})${since}; another answer to its question${questions.length === 1 ? "" : "s"} runs the triage again`;
      return { ...base, waits: changed ? "a rewrite to decide" : "a rewrite to accept", reason: words };
    }
    case "restructuring":
      return { ...base, waits: "a restructuring to accept", reason: `Accept, edit or reject the proposed restructuring: ${ask.proposal.reason}` };
    case "text":
      if (as === "not-ready") return { ...base, waits: "not ready", reason: `Answer or edit the item so it can start: ${reason}` };
      if (as === "escalated") return { ...base, waits: "escalated", reason: `Look at it and decide what next: the agents gave up. ${reason}` };
      return { ...base, waits: "1 question", reason: `Answer the question: ${reason}` };
    // Handed over: a queued one waits for the merge queue, and does not come here.
    case undefined:
      return { ...base, waits: "to merge", reason: `${change ? `Merge pull request ${change.ref.id}` : `Merge branch ${ITEM_BRANCH_PREFIX}${item.ref.id}`}: handed over to you. ${reason}` };
  }
}


/** What a parked decision still has open, in words for "It also waits for ...": nothing for one that asks nothing any more. */
function openAsks(ask: ParkedAsk): string {
  switch (ask.is) {
    case "answered-elsewhere":
    case "posting": return "";
    case "questions": {
      const open = ask.list.filter((question) => question.answer === undefined).length;
      return open > 0 ? `${open} question${open === 1 ? "" : "s"}` : "";
    }
    case "rewrite": {
      const open = ask.left === "rewrite" ? 0 : ask.rewrite.questions.length;
      return open > 0 ? `the rewrite and ${open} question${open === 1 ? "" : "s"}` : "the rewrite to be decided";
    }
    case "restructuring": return "a decision on the restructuring";
    default: return "1 question";
  }
}

/**
 * The card's reason. Where several causes hold, the first wins (#211): a person's hold; a running session; parked for a person; then
 * what W says (`cardWait`), each cause of a step that has not started in its own words (`startTurn`).
 */
function draft(situation: Situation, ctx: TurnContext): Draft {
  const { item, lane, change, session } = situation;
  if (lane === null) {
    // Scope Soup asks before it throws a closed Item's work away (#342): everyone's turn, though the Item is on no lane.
    const asked = openBranchQuestion(item);
    if (asked) return { actor: "anyone", tone: "yours", since: asked.at, waits: "1 question", reason: `Pick an option: ${asked.question}` };
    return { actor: "nobody", tone: "done", reason: item.duplicateOf ? `duplicate of ${refLabel(item.duplicateOf)}` : "abandoned" };
  }
  if (lane === "done") {
    return { actor: "nobody", tone: "done", since: item.updatedAt, reason: item.state === "done" ? "done" : "its change is merged; waiting for the host to close the item" };
  }
  const key = refKey(item.ref);
  // The host's own state holds it back (its file cannot be read, a status Scope Soup does not know), before anything else.
  if (item.state === "waiting" && (lane === "todo" || lane === "blocked") && !(session && isLive(session))) return { actor: "nobody", tone: "blocked", reason: `waiting on the host (status "${item.hostState}")` };
  if (item.holder && !item.holder.actor.bot) return heldTurn(item, ctx);
  if (session && isLive(session)) {
    const turn = sessionTurn(session, ctx);
    return lane === "in-progress" && situation.member?.state === "culprit" ? { ...turn, reason: `it broke ${batchName(situation.batch!.ref)}; ${turn.reason}` } : turn;
  }
  // Its work could not be pushed for a while (#271): anyone who can fix the remote, or push by hand. What it waits for besides (its
  // questions) stays on the Item page as it is.
  const push = ctx.index.jobByWork.get(key)?.push;
  const parked = ctx.index.parkedByWork.get(key);
  if (push) {
    // Scope Soup's own commit of what was left was refused (a hook): the files or the hook, not the remote.
    const commit = push.error.startsWith(COMMIT_REFUSED);
    const advice = pushAdvice(push.error, ITEM_BRANCH_PREFIX + item.ref.id);
    // What is really open: of several questions, those without an answer; a rewrite with its questions; a restructuring.
    const open = parked?.as === "needs-decision" ? openAsks(parked.ask) : "";
    const also = open ? ` It also waits for ${open}.` : "";
    return { actor: "anyone", tone: "yours", since: push.since, waits: "a push that fails", reason: `Its work could not be ${commit ? "committed" : "pushed"} since ${push.since}: ${push.error} ${advice}, and goes on once it is through.${also}` };
  }
  // Answered on another machine's board, it asks nothing more, unless the Item has another question open.
  if (parked && parked.as !== "queued" && !(parked.ask?.is === "answered-elsewhere" && item.needsDecision)) return parkedTurn(parked, situation, ctx.now);
  // An open question in the item's own record does not take the turn from a session that works on the Item, nor from a step that waits
  // for the description a person's answer wrote: the store reads the Item as it was before that answer, its question too (#268).
  if (item.needsDecision && !(situation.session && isLive(situation.session)) && !textWaitTurn(situation, ctx) && !settledAsks(situation, ctx)) return { actor: "anyone", tone: "yours", waits: "1 question", reason: "Answer the question: the item needs a decision" };
  // Another Item's triage proposed a rewrite of the description (#171): a person's turn while nothing else runs on the Item.
  const proposed = (lane === "backlog" || lane === "todo" || lane === "blocked") && !situation.session ? ctx.index.snapshot.proposedRewrites?.find((each) => refKey(each.subject) === refKey(item.ref)) : undefined;
  if (proposed) return { actor: "anyone", tone: "yours", since: proposed.at, waits: "a rewrite to accept", reason: `Accept, edit or reject the rewrite of the description by ${proposed.askedBy}` };
  // A draft an agent proposed (#339): its question, Approve or Deny, is anyone's to answer; no agent starts it meanwhile.
  const draftAsk = draftQuestion(item);
  if (draftAsk && !(session && isLive(session))) return { actor: "anyone", tone: "yours", since: draftAsk.at, waits: "1 question", reason: `Pick an option: ${draftAsk.question}` };
  const w = cardWait(situation, ctx);
  if (lane === "backlog") return waitsInBacklogTurn(situation, w, ctx);
  // Its open change keeps it in another lane, but nothing starts it in Backlog (#221). A person's own pull request covers the Item in To
  // do too, so the move would change nothing: the card names that instead.
  if (w.kind === "not-started" && item.backlog && !(change && notReviewed(change))) return { actor: "nobody", tone: "waiting", reason: IN_BACKLOG };
  // Its open blockers and its open children hold it alike (#386).
  if (w.kind === "blocker" && lane !== "queued" && lane !== "checking") {
    // Opened again on the host, or linked on two machines at once, it can be in a ring of waits (#422): only a person ends that.
    const ring = ringOf(item, ctx.index);
    if (ring) return { actor: "anyone", tone: "yours", waits: "a link to remove", reason: `${ringWords(ring, false, refLabel)}.` };
    const words = openBlockers(item, ctx.index).map((blocker) => `${refLabel(blocker.ref)}${blocker.needsDecision ? " (needs your decision)" : ""}`);
    const children = openChildren(item, ctx.index);
    const waits = [...(words.length > 0 ? [`blocked by ${list(words)}`] : []), ...(children.count > 0 ? [`waits for its ${openChildrenWords(children, refLabel)}`] : [])];
    return { actor: "nobody", tone: "blocked", reason: waits.join("; ") };
  }
  const job = ctx.index.jobByWork.get(key);
  if (job && w.kind === "start" && w.role === "hand-over") {
    // Its work comes first, when that is on another machine; from level 4 the hand-over is to the merge queue, in its lane.
    if (w.cause === "elsewhere") return elsewhereTurn(job)!;
    if (!owesQueue(job, ctx.index)) return owedTurn(situation, ctx);
  }
  // In the merge queue's hands, with or without a pull request: what it waits for is the queue's or the check's, not a claim's.
  if (lane === "queued") return queueTurn(situation, change, ctx);
  if (lane === "checking") return testTurn(situation, ctx);
  if (lane === "todo" || lane === "blocked" || (change && startsOver(situation, ctx))) {
    if (w.kind !== "start") return { actor: "nobody", tone: "waiting", reason: w.kind === "not-started" ? "put back by a person: the next tick starts it over" : "the next tick goes on with it" };
    return startTurn(w, { lead: w.role === "triage" ? "triage next" : READY }, situation, ctx);
  }
  if (lane === "in-progress" || !change) return progressTurn(situation, w, ctx);
  return reviewTurn(situation, change, w, ctx);
}

export function assess(situation: Situation, ctx: TurnContext): Assessment {
  const result = draft(situation, ctx);
  const turn: Turn = {
    subject: situation.item.ref,
    actor: result.actor,
    ...(result.person ? { person: result.person } : {}),
    reason: result.reason,
    ...(result.waits ? { waits: result.waits } : {}),
    since: result.since ?? situation.item.updatedAt,
    unblocks: ctx.unblocks.get(refKey(situation.item.ref)) ?? 0,
  };
  return { situation, turn, tone: result.tone };
}

/**
 * Every item on the board with its turn, in snapshot order. Abandoned items are left out, but for one that asks a person whether to throw
 * its branch away (#342): it has no lane, and is in Your turn only.
 */
export function assessAll(index: Index, now: Date, notTriaged?: ReadonlySet<string>): Assessment[] {
  const ctx = turnContext(index, now, notTriaged);
  return index.snapshot.works.map((item) => assess(situate(item, index), ctx)).filter((assessment) => assessment.situation.lane !== null || assessment.turn.actor === "anyone");
}

/**
 * This turn is the viewer's. Everyone's turns (questions) are on every board: people are equals and anyone answers. A
 * person's turn is only that person's board's. A board that does not know its person (none picked) shows every person's turn.
 */
export function isMyTurn(turn: Pick<Turn, "actor" | "person">, self?: Self): boolean {
  if (turn.actor === "anyone") return true;
  if (turn.actor !== "person" || !turn.person) return false;
  return !self?.person || isSelfPerson(turn.person, self);
}

/**
 * The decisions to look at on an open Item, as an entry of Your turn. Its card in the lane keeps its own turn: the work goes on meanwhile.
 * They are listed because they count as waiting for a person (`countWaiting`), and stop doing so once the Item is closed.
 */
function decisionsEntry(assessment: Assessment): Assessment | null {
  const { item } = assessment.situation;
  const open = isOpen(item) ? openDecisions(item) : 0;
  if (open === 0) return null;
  const { person: _person, ...turn } = assessment.turn;
  const since = (item.assumptions ?? []).filter((each) => !each.settled).map((each) => each.at).sort()[0]!;
  const count = `${open} decision${open === 1 ? "" : "s"}`;
  return { ...assessment, tone: "yours", turn: { ...turn, actor: "anyone", since, waits: `${count} to look at`, reason: `Accept or overturn ${count} its implementor made without asking; the work goes on meanwhile` } };
}

/**
 * The viewer's list: everyone's turns and the viewer's own, most unblocking first, then longest waiting; after them, in the same order,
 * the other Items with decisions to look at.
 */
export function yourTurn(assessments: readonly Assessment[], self?: Self): Assessment[] {
  const order = (a: Assessment, b: Assessment): number => (b.turn.unblocks ?? 0) - (a.turn.unblocks ?? 0) || (a.turn.since ?? "").localeCompare(b.turn.since ?? "");
  const mine = assessments.filter((assessment) => isMyTurn(assessment.turn, self));
  const decisions = assessments.filter((assessment) => !isMyTurn(assessment.turn, self)).map(decisionsEntry).filter((entry) => entry !== null);
  return [...mine.sort(order), ...decisions.sort(order)];
}
