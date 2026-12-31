// The job cycle as an explicit state machine: what happens to a job when its session ends.
//   triage -> implement -> review -> (implement resumed with the findings -> review)* -> merged by the session | handed to the queue
// Below level 4 Scope Soup merges nothing: the implementor merges (level 2), or is resumed to merge after the reviewer's
// approval (level 3), and the hand-over checks that the remote's main contains the branch head. At level 4 Scope Soup merges every
// reviewed change through the merge queue; no change waits for a person's approval.
// Every other end parks the Item with a reason: needs a decision, not ready, escalated.

import { basename } from "node:path";
import { plainText } from "./hostText.ts";
import { asksForSplit, jobScope, logOf, SET_LARGE, TOO_LARGE } from "./scope.ts";
import type { Change, DraftRole, LabelChange, RecordedAnswer, Ref, RepoLabel, Session, WorkItem } from "../model/types.ts";
import { changeText, isEmptyChange, keepProposal } from "../model/labels.ts";
import { optionText, refKey } from "../model/types.ts";
import { holdStands } from "../model/people.ts";
import { itemTextHash } from "../core/answerReuse.ts";
import { opsWords, proposedOf } from "../model/restructure.ts";
import { duplicatePair, reusableAnswer } from "../core/answerReuse.ts";
import { childMap, hasLink, linksOf } from "../core/links.ts";
import { restructuringDecided } from "../core/restructure.ts";
import { readLinks } from "../store/links.ts";
import { linkQuestion, rewriteAsks } from "../core/questions.ts";
import { answersText, knownAnswers } from "../store/answers.ts";
import { CHECKED_OUT, COMMIT_REFUSED, MERGE_CONFLICTS, pushStuck } from "../core/turns.ts";
import { CheckedOutElsewhere, CommitRefused, MergeConflict, RemoteUnread } from "./worktree.ts";
import { readOwedPushes, writeOwedPushes } from "./owedPushes.ts";
import type { OwedPush } from "./owedPushes.ts";
import { persistenceLimits } from "../config/persistence.ts";
import type { Context } from "./context.ts";
import { ACTOR, errorText, thrownData } from "./context.ts";
import type { Ask, AskedText, Decision, ItemLinkAnswer, Job, JobParked, Keeps, Rewrite, SettledRewrite, JobStep, ParkedAs, Parking, ReviewAnswer, TakenDecision, TriageAnswer, Finding } from "./jobs.ts";
import { keepsOf, leaveOut, plainParked, postingReason, ACCEPT_LINK, REJECT_LINK, ASK_PERSON, answerIn, answeredInLog, askedInLog, jobNow, jobQuestions, naming, nextPark, parkSet, asImplement, asReview, asTriage, formatFindings, hasMarkup, recoverFields, keepsRecommendations, keepingAnswers, picks, questionsSettled, releaseIn, parkedRewrite, changedRewrite, sameText, atStep, stepAt, parkedOf, mergeApproved, shouldRoundOf, parkJob, editParked, setKeeps, release, nextStep, endSession, wait, oweHandOver, owesHandOver, handOverTaken, markMerged, toTriage, dropMark, pickDone, pickedFor, proposing, askOf, rewriteOf, answeredOf, takeSettled, settleAsked, rewriteSettle, adoptWritten, rewritePosted, rewriteTaken, notePosted, sessionIdOf, APPROVED, WRAPPED_UP, pushNotice, pushFailing, PUSH_EVERY_TICK_MS, PUSH_BACKOFF_MS } from "./jobs.ts";
import { providerFor } from "./providers/index.ts";
import type { Actions, ClaimResult, SessionResultRecord } from "./ports.ts";
import { CLAIM_EXPIRY_MINUTES } from "./ports.ts";
import type { QuestionWrite } from "../ports/host.ts";
import { COMMENT_LIMIT, TooLarge, UnsureLater, WriteLater } from "../ports/host.ts";
import { mergeQueueOn, switchState } from "../store/control.ts";
import { handOverToQueue } from "./queueMerge.ts";
import { personReviewWhy, reviewQuestion } from "../core/personReview.ts";
import { closeMerged } from "./mergedClose.ts";
import { type ClonesRefused, itemRepository } from "./workspaces.ts";
import { setupFailedText } from "./setup.ts";
import { triagedNow, triagedText } from "./recheck.ts";
import type { PendingOverturn } from "./overturns.ts";
import { dropOverturns, overturnMessage, overturnsFor } from "./overturns.ts";
import { restructuringId, restructuringOf } from "./restructure.ts";
import type { ProposedDraft, ProposedResult } from "./drafts.ts";
import { proposeDrafts, shouldDraft } from "./drafts.ts";
import type { ProjectConfig } from "../config/types.ts";
import { aiLabelOf, reviewRoles, reviewSettings } from "../config/types.ts";
import { busyWhy, duplicateAsked, duplicatePairSettled, isOpenItem, keepAboutOthers, linkedItem as namedItem, proposeRewrite, readWaitingAbouts, reportedDuplicates, writeWaitingAbouts } from "./aboutOthers.ts";
import type { WaitingAbout } from "./aboutOthers.ts";
import { workBranch, workspaceKey } from "./paths.ts";
import { plural } from "../model/plural.ts";
import { combineReviews, nextReviewer, passes, reviewersLeft, roundAsked } from "./reviewers.ts";
import { branchAnswer, branchQuestion } from "../model/branchQuestion.ts";
import { stepOf } from "../core/phase.ts";
import { phaseOf } from "./phase.ts";
import { othersLines, readAgain, headInLog, headIsChange, restartedSince, rewriteRounds, wentPast } from "./recover.ts";
import { SCOPESOUP } from "./hostActions.ts";
import { restartLines, loadOutbox, logLine, owesQuestion, withOutbox, writeLine } from "./outbox.ts";

const SCOPESOUP_WHO = SCOPESOUP.who;


const CONTINUE_MS = 1000;
const BACKOFF_BASE_MS = 10_000;

const PARK_EVENT: Record<ParkedAs, string> = {
  queued: "orchestrator.queued",
  "handed-over": "orchestrator.handed_over",
  "needs-decision": "orchestrator.needs_decision",
  "needs-review": "orchestrator.needs_review",
  "not-ready": "orchestrator.not_ready",
  escalated: "orchestrator.escalated",
};

function later(at: string, ms: number): string {
  return new Date(Date.parse(at) + ms).toISOString();
}

/** Delay before retry `n` (1 for the first): 10 s doubling, up to the cap. */
export function backoffMs(failures: number, capMs: number): number {
  return Math.min(BACKOFF_BASE_MS * 2 ** (failures - 1), capMs);
}

/** The session's last request is taken to have started at most this long before its last event: the cache's timer runs from there. */
export const LAST_REQUEST_MS = 60_000;
/** A hold ends this long before the session's prompt cache would go cold, so an answer read at the next tick still finds it warm (with `tickSeconds` at most 60). */
export const COLD_LEAD_MS = 60_000;

/**
 * When a held implementor's hold ends (#338, #271): 1 minute before its session's prompt cache would go cold. The cache's timer
 * runs from the start of the session's last request, which is not known; it is taken to be at most `LAST_REQUEST_MS` before the
 * session's last event (`stopped`). So a 1-hour cache holds 58 minutes from the session's stop, and a 5-minute one 3 minutes. The
 * 1-minute lead assumes `tickSeconds` is at most 60: a longer tick may read an answer, or end the hold, after the cache went cold.
 */
export function holdUntil(config: ProjectConfig, stopped: string): string {
  const cacheMs = providerFor(config, "implement").cacheMinutes(config) * 60_000;
  return later(stopped, Math.max(0, cacheMs - LAST_REQUEST_MS - COLD_LEAD_MS));
}

/** Which list of a person's a parked Item goes on. Queued work waits for the merge queue, so for nobody. */
const LIST: Record<Exclude<ParkedAs, "queued">, Parameters<Actions["answerTurn"]>[1]> = { "needs-decision": "decision", "needs-review": "decision", escalated: "escalation", "not-ready": "not-ready", "handed-over": "handover" };

/**
 * Ends the cycle for now, and tells a person (`LIST`) unless it is queued or `silent`. `how`: the park's case, or only its `as` for one
 * with nothing more. `asks` is what a park on a decision asks (none: its reason is the question). Nothing is parked or asked when a
 * person changed the job since the tick took it: their change stands, and what led here is looked at again from it (#451).
 */
export async function park(ctx: Context, job: Job, how: ParkedAs | Parking, reason: string, marks: { asks?: Ask; hold?: string; silent?: true } = {}): Promise<void> {
  const key = refKey(job.item);
  const parked: JobParked = typeof how === "string" ? plainParked(how, reason, ctx.at) : { ...how, reason, at: ctx.at };
  const as = parked.as;
  // An implementor that stopped to ask holds the Item for a quick answer (#5): claim, worktree, slot and its session stay here. Any other
  // wait with work only here keeps the claim until that work is pushed (`saveWork`), also across a restart before the push (#271).
  // `marks.hold` is when the session that asked stopped: the hold lasts while its prompt cache stays warm (`holdUntil`, #338).
  const keeps: Keeps | undefined = marks.hold !== undefined
    ? { is: "holding", until: holdUntil(ctx.config, marks.hold), ...(ctx.deps.runner.instance ? { instance: ctx.deps.runner.instance } : {}) }
    : undefined;
  if (!keeps && !job.unpushed && as !== "queued" && as !== "handed-over" && (await hasLocalWork(ctx, job))) job.unpushed = { owed: true };
  if (changedSince(ctx, job)) return;
  parkJob(job, parked, marks.asks, keeps);
  job.parks = nextPark(job, ctx.deps.store.get<WorkItem>(job.item)?.log);
  // A person's ask was for the step that ended here (#156). One whose session is still to be ended (a lost claim parks the job
  // while the pick waits for it) stays until that is over, so a session that does not go is still reported (`endingOver` drops it then).
  if (!job.pick?.ending) pickDone(job, "triage", "in-review", "merge-queue", "implement");
  ctx.commit(PARK_EVENT[as], reason, key, { step: stepAt(job) });
  const { runner } = ctx.deps;
  if (as !== "queued" && !marks.silent) await tellPeople(ctx, job, as, reason, parked.retry === "hand-over" ? parked.retry : undefined);
  if (keeps?.is === "holding") return;
  // A wait for a person's answers holds no claim (#271): the tick lets it go once its questions are posted and its work is pushed
  // (`waitsForAnswer`), and whichever machine wins the claim after the answer goes on (`holdFor`). Work handed on (queued, with a person)
  // keeps it.
  // Tried in this tick already (`branchStanding`), it is owed.
  if (job.unpushed && (triedNow(ctx, job) || (await saveWork(ctx, job, keptMessage(job))))) return;
  await ctx.act("remove the worktree", key, () => runner.releaseWorkspace(job.workspace));
}

/** The commit message of what a parked job's worktree had not committed. */
const keptMessage = (job: Job): string => `Work on ${job.item.id} so far, kept while it waits for a person`;

/**
 * A held implementor's hold is over (#5): its wrap-up ended with `summary` (`wrapped`), or none could be had (no session to resume, the
 * wrap-up failed or was cut off, implementors are paused, a person took the Item: `heldBy`): `summary` is then what it said when it
 * asked. The hold ends, the summary goes in the Item's log (a session line, which a machine that rebuilds the wait reads), and the work
 * is pushed and the worktree freed (`saveWork`); from then on it is a plain wait, and whoever wins the claim after the answer starts a fresh implementor on the branch.
 */
export async function endHold(ctx: Context, job: Job, summary: string, wrapped: boolean, heldBy?: string): Promise<void> {
  const key = refKey(job.item);
  setKeeps(job, undefined);
  // `unpushed` until the push is through, so a restart before it does not let the claim go with the work only here.
  if (!job.unpushed && (await hasLocalWork(ctx, job))) job.unpushed = { owed: true };
  const said = summary.trim() || "it said nothing";
  job.resumeWith = `${WRAPPED_UP} ${said}`;
  delete job.agentSession;
  ctx.commit("orchestrator.hold_ended", wrapped
    ? `Nobody answered ${job.item.id}'s question within its hold: its implementor committed its work and wrapped up (${clipText(said, 300)}).`
    : `Nobody answered ${job.item.id}'s question within its hold, and ${heldBy ? `${heldBy} holds it now, so its implementor was not resumed to wrap up` : "its implementor could not wrap up"}: Scope Soup keeps its work as it is, with what it said when it asked.`, key, { wrapped });
  // A session line, as a step's (`writeSession`): owed in the outbox where Scope Soup keeps the log, a comment on an issue host.
  const wrapUp = { role: "implement", outcome: wrapped ? "succeeded" : "failed", summary: said, wrapUp: true };
  if (ctx.deps.actions.keepsLog) await writeLine(ctx, job.item, "session", wrapUp, `${job.item.id}'s hold ended${wrapped ? ", wrapped up" : ""}.`);
  else await ctx.act("write the wrap-up to the item's log", key, () => ctx.deps.actions.appendLog(job.item, "session", wrapUp));
  if (job.unpushed && (await saveWork(ctx, job, `Work on ${job.item.id} so far: its implementor waits for a person's answer`))) return;
  await ctx.act("remove the worktree", key, () => ctx.deps.runner.releaseWorkspace(job.workspace));
}

/**
 * Whether the job has work only this machine may have (#271), where claims are shared (another machine may go on): commits on its branch
 * that neither the remote's branch nor main has, or edits in its workspace Scope Soup would commit (`runner.unpushed`). A branch at or
 * behind main has none, so a triage's new branch is never pushed. Past triage a branch that cannot be read counts as having some; at a
 * triage with no revision as having none (only a person's Triage pick over work begun earlier leaves commits there).
 */
export async function hasLocalWork(ctx: Context, job: Job): Promise<boolean> {
  if (!ctx.deps.actions.claims) return false;
  const { runner } = ctx.deps;
  const fresh = stepAt(job) === "triage" && job.head === undefined;
  if (!runner.unpushed) return !fresh;
  try {
    return await runner.unpushed(job.branch, job.workspace);
  } catch {
    if (!fresh) return true;
    // At a triage with no revision the remote could not be read: what is here decides. A branch at or behind main has nothing to push;
    // commits over main (a person's Triage pick over work an implementor began) count, as a branch that cannot be read does.
    try {
      return (await runner.commitsAhead?.(job.branch)) !== 0;
    } catch {
      return false;
    }
  }
}

/** Why a push of a job's work did not go through: the words, and whether trying again cannot help (a merge with another machine's push
 * that conflicts, or the branch checked out elsewhere: a person must look). */
export interface PushFailure {
  text: string;
  final: boolean;
}

/**
 * Commits what the job's worktree has not (the repository's hooks run; files Scope Soup does not commit stay), and pushes its branch to
 * the remote under the same name. Null when that went through, else why not.
 */
export async function pushWork(ctx: Context, job: Job, message: string): Promise<PushFailure | null> {
  const { runner } = ctx.deps;
  try {
    await runner.commitWork?.(job.workspace, job.branch, message);
  } catch (error) {
    return { text: error instanceof CommitRefused ? `${COMMIT_REFUSED} ${errorText(error)}` : errorText(error), final: false };
  }
  try {
    await runner.pushBranch?.(job.branch, job.workspace);
    return null;
  } catch (error) {
    const text = error instanceof MergeConflict ? `${MERGE_CONFLICTS} ${errorText(error)}` : error instanceof CheckedOutElsewhere ? `${CHECKED_OUT} ${errorText(error)}` : errorText(error);
    // Final as its words say (`pushStuck`), the one test, which a job's stored `lastError` is read with too (`releaseIn`).
    return { text, final: pushStuck(text) };
  }
}

/** Each job's push tries, by store and Item, kept in memory (`pushDue`): when the next is due, and the tick of the last one. */
const retries = new WeakMap<object, Map<string, { next?: number; tried: string }>>();

/**
 * Whether the job's push is due now: not tried in this tick already, and never failed, failing for less than `PUSH_EVERY_TICK_MS`, its
 * next try's time has come, or that time is further off than `PUSH_BACKOFF_MS` (the clock went back). A restart tries at once.
 */
export function pushDue(ctx: Context, job: Job): boolean {
  const tries = retries.get(ctx.deps.store)?.get(refKey(job.item));
  if (!tries) return true;
  if (tries.tried === ctx.at) return false;
  const now = Date.parse(ctx.at);
  return tries.next === undefined || now >= tries.next || tries.next - now > PUSH_BACKOFF_MS;
}

/** Whether the job's push was tried in this tick. */
const triedNow = (ctx: Context, job: Job): boolean => retries.get(ctx.deps.store)?.get(refKey(job.item))?.tried === ctx.at;

/** The job is gone: its push tries are forgotten. */
export function forgetPush(ctx: Context, key: string): void {
  retries.get(ctx.deps.store)?.delete(key);
}

/**
 * The job's work goes where another machine can go on with it (#271): `pushWork`, at most once a tick. Through, or nothing of it is only
 * here any more (a person pushed it, or the branch went), it owes no push and its claim may go: null. Failed, it keeps its worktree
 * (`unpushed`), and is tried again on its own (`pushDue`); a person is told on the board after `PUSH_PATIENCE_MS`, with one event when
 * that starts and one when it is over. An event is written for the first failure and when what fails changes, not for every try. `note`
 * is added to what a failure says.
 */
export async function saveWork(ctx: Context, job: Job, message: string, note?: string): Promise<PushFailure | null> {
  const key = refKey(job.item);
  const all = retries.get(ctx.deps.store) ?? new Map<string, { next?: number; tried: string }>();
  retries.set(ctx.deps.store, all);
  const was = pushFailing(job);
  const over = (why: string): null => {
    all.delete(key);
    if (!job.unpushed) return null;
    const told = pushNotice(job, ctx.at) !== undefined;
    delete job.unpushed;
    ctx.forget("orchestrator.push_stuck", key);
    ctx.commit("orchestrator.pushed", `${why}${told ? " The push failure the board showed is over." : ""}`, key);
    return null;
  };
  if (was && !(await hasLocalWork(ctx, job))) return over(`Nothing of ${job.item.id} on ${job.branch} is only here any more (it was pushed, or the branch went): no push is owed.`);
  const failed = await pushWork(ctx, job, message);
  if (!failed) return over(`The work on ${job.branch} is pushed: another machine can go on with ${job.item.id}.`);
  const since = was?.since ?? ctx.at;
  all.set(key, { tried: ctx.at, ...(Date.parse(ctx.at) - Date.parse(since) >= PUSH_EVERY_TICK_MS ? { next: Date.parse(ctx.at) + PUSH_BACKOFF_MS } : {}) });
  if (was?.lastError !== failed.text) {
    // A commit saves the jobs: the first failure, and what fails when it changes.
    job.unpushed = { since, lastError: failed.text };
    ctx.commit("orchestrator.push_failed", `The work on ${job.branch} could not be pushed where another machine can go on with it: ${failed.text}${note ? ` ${note}` : ` The job keeps its worktree here, and the push is tried again on its own.`}`, key);
  }
  if (pushNotice(job, ctx.at)) ctx.say("orchestrator.push_stuck", `The work on ${job.branch} has not been pushed since ${since}, and the board shows it as a person's turn. Scope Soup tries again every few minutes and goes on once it is through.`, key);
  return failed;
}

/**
 * This machine holds the Item before it acts on it (#271). A wait for a person's answers belongs to no machine, so work that goes on
 * after one claims the Item first. True when claims are not shared, when this machine holds a live claim, or when it wins one now.
 * Another machine's Scope Soup that holds it goes on with it: the job here is dropped without acting (`goesOnElsewhere`). A person's
 * hold, or a claim that could not be written, leaves the job as it is for a later tick.
 */
export async function holdFor(ctx: Context, job: Job): Promise<boolean> {
  const { actions, store } = ctx.deps;
  if (!actions.claims || !actions.claimant) return true;
  const key = refKey(job.item);
  const held = store.get<WorkItem>(job.item)?.holder;
  const live = holdStands(held, Date.parse(ctx.at));
  if (live && held!.actor.id === actions.claimant) return true;
  // A person's hold as the store read it last: Scope Soup leaves the Item alone until it is let go. Another machine's claim may have
  // been let go since the store read it: the claim reads the host.
  if (live && !held!.actor.bot) return false;
  let claimed: ClaimResult;
  try {
    claimed = await actions.claim(job.item, new Date(Date.parse(ctx.at) + CLAIM_EXPIRY_MINUTES * 60_000).toISOString(), ctx.at);
  } catch (error) {
    ctx.say("orchestrator.claim_lost", `${job.item.id} waits: the claim could not be written: ${errorText(error)}.`, key, thrownData(error));
    return false;
  }
  if (claimed.won) {
    // The claim read the Item from the host: another machine went on with it and waits for a person's answers itself.
    const read = store.get<WorkItem>(job.item);
    const stale = read ? outOfDate(ctx, job, read) : undefined;
    if (!stale) return true;
    // The claim goes once the job does (`releaseClaimsHeldForNothing`), after what is only here is pushed.
    await dropForOther(ctx, job, `${job.item.id} is out of date here: ${stale}`);
    return false;
  }
  ctx.say("orchestrator.claim_lost", `${job.item.id} waits: ${claimed.why}.`, key);
  await goesOnElsewhere(ctx, job);
  return false;
}

/**
 * Another machine's Scope Soup holds the Item (its claim as the store read it last, a claim's read-back included) and goes on with it
 * (#271): the job here is dropped without acting, its workspace goes back (the branch stays), and the Item's log is read again once it
 * is free (`readAgain`). True when it was dropped.
 */
export async function goesOnElsewhere(ctx: Context, job: Job): Promise<boolean> {
  const { actions, store } = ctx.deps;
  const holder = store.get<WorkItem>(job.item)?.holder;
  if (!holder?.actor.bot || holder.actor.id === actions.claimant || !holdStands(holder, Date.parse(ctx.at))) return false;
  if (asksLate(ctx, job) && !(await withdrawQuestion(ctx, job, holder.actor.name))) return false;
  return dropForOther(ctx, job, `${holder.actor.name} holds ${job.item.id} and goes on with it`, { holder: holder.actor.id });
}

/**
 * Withdraws the job's questions and drops the job, when they were shared only after another machine had claimed the Item
 * (`OpenQuestion.late`, #627) and that machine holds the Item or waits for answers to its own question (#628). True when dropped.
 */
export async function dropLate(ctx: Context, job: Job): Promise<boolean> {
  if (!asksLate(ctx, job)) return false;
  if (await goesOnElsewhere(ctx, job)) return true;
  const read = jobNow(ctx.deps.store, ctx.jobs, refKey(job.item)) === job ? ctx.deps.store.get<WorkItem>(job.item) : undefined;
  const others = read ? othersAsk(ctx, read) : undefined;
  if (!others || !(await withdrawQuestion(ctx, job, "another machine's Scope Soup"))) return false;
  return dropForOther(ctx, job, `${job.item.id} is out of date here: ${others}`);
}

/** Ends the job's late question in the log, so that nobody is asked what no work waits for. False: the write failed, or the job changed. */
async function withdrawQuestion(ctx: Context, job: Job, who: string): Promise<boolean> {
  const { store } = ctx.deps;
  const why = `${who} had ${job.item.id} and was going on with it before this question reached the other machines, so nothing waits for an answer`;
  const ended = await endOpenQuestions(ctx, job, store.get<WorkItem>(job.item), why);
  if (ended === "failed" || jobNow(store, ctx.jobs, refKey(job.item)) !== job) return false;
  // None is ended where the wait was rebuilt from another machine's question: that machine ends it.
  if (ended > 0) ctx.commit("orchestrator.question_withdrawn", `The question asked here on ${job.item.id} is withdrawn: ${why}.`, refKey(job.item));
  return true;
}

/** Whether the job waits for answers to questions that reached the log after another machine had taken the Item (`OpenQuestion.late`). */
function asksLate(ctx: Context, job: Job): boolean {
  const set = parkedOf(job) ? parkSet(job) : undefined;
  return set !== undefined && (ctx.deps.store.get<WorkItem>(job.item)?.openQuestions ?? []).some((question) => question.late && question.set === set);
}

const RESTARTED = "a person started it again on a board since its last session";

/**
 * The reason to drop the job without taking its session's result, or undefined: the Item's log has more restart lines than
 * `job.restarts`, so a person put the Item back in To do or Triage on another board after that session started. Holds as well for an
 * implementor's job that is holding for a quick answer or wrapping up (`keepsOf`). Undefined while a move to To do on this machine's own
 * board is pending on the job, because the tick carries that one out (`dropAsked`).
 */
export function restartedMeanwhile(ctx: Context, job: Job): string | undefined {
  if (job.restarts === undefined || pickedFor(job, "todo") !== undefined) return undefined;
  const item = ctx.deps.store.get<WorkItem>(job.item);
  return item && restartLines(item) > job.restarts ? `a person started it again on a board while its session ${keepsOf(job) ? "waited for an answer" : "ran"}` : undefined;
}

/**
 * Why the job, waiting here at a step, owing its hand-over, or parked with its questions still to be posted, is out of date, if it is:
 * questions another machine's Scope Soup posted on the Item are open (meta branch, where a question names its machine), so that machine
 * went on with the Item since this job last waited and now waits for a person's answers itself (#271); or, past triage, a person started
 * the Item again on a board since its last session (To do, Triage, Start over; `restartedSince`), so it starts again from there (#277);
 * or another machine's Scope Soup wrote a session or blocked line since this job took the Item on (`othersWentOn`, #337 step 2).
 */
export function outOfDate(ctx: Context, job: Job, item: WorkItem): string | undefined {
  const at = job.at.kind;
  // A park whose questions are still to be posted (`retry: "post"` on an issue host, or owed in the outbox and not written yet) never
  // reached the log: to every other machine the job still waits at its step, so another may have taken the Item and gone on meanwhile
  // (#284, #337).
  const posting = at === "parked" && (parkedOf(job)?.retry === "post" || owesQuestion(ctx.deps.store, job));
  const here = posting || at === "hand-over" || ((at === "triage" || at === "implement" || at === "review") && !sessionIdOf(job));
  // A job a person put back in To do here goes by `dropAsked`, which keeps it while its push fails: dropped as out of date (its own
  // restart line), it would go with its work never pushed, and another machine would start the Item without it (#291, M10).
  if (!here || pickedFor(job, "todo") !== undefined) return undefined;
  const others = othersAsk(ctx, item);
  if (others) return others;
  // Read from the store's copy, which has the session line this tick just wrote (read back after it), with the lines this machine owes
  // folded in: a session line written or owed since the restart ends it. One owed when a restart that had not read it came is dropped
  // (the outbox's `session` kind), so that restart holds and the job goes (#337 step 3).
  const stored = ctx.deps.store.get<WorkItem>(job.item);
  const read = stored ? withOutbox([stored], loadOutbox(ctx.deps.store), ctx.jobs)[0]! : item;
  const went = othersWentOn(ctx, job, read);
  if (went) return went;
  // A triage park whose question never reached the log goes too: the board that restarted the Item could not have read it.
  // A park made after the log's last restart line, which `job.restarts` counts (`escalateMergeBeforePick`), stays.
  const counted = posting && job.restarts !== undefined && restartLines(read) <= job.restarts;
  if ((posting || stepAt(job) !== "triage") && !counted && restartedSince(read)) return RESTARTED;
  return undefined;
}

/**
 * A parked job goes while its park's questions still read open on the host (#290): its Item was moved to Backlog on another machine
 * whose board did not know the park (it was posted after the move). This machine's questions of that park are ended in the log with an
 * answer line of Scope Soup's own naming each, as the move on that board answers the questions it knows, so none stays open for a job
 * that is gone. The number ended, or `failed` when a write failed (said in an event): the job stays, and the next tick tries again.
 */
export async function endOpenQuestions(ctx: Context, job: Job, item: WorkItem | null, why: string, askedBy: "this-machine" | "any-machine" = "this-machine"): Promise<number | "failed"> {
  if (!item || !parkedOf(job)) return 0;
  // On GitHub the questions are comments of the Item's own, which name no machine: the park's are answered there, and its rewrite with
  // them. Another question of Scope Soup's open on the issue (another Item's triage asked it) is left, unless any machine's may go.
  const { answerQuestion, answerQuestions } = ctx.deps.actions;
  if (answerQuestion) {
    const posted = rewritePosted(job);
    const park = new Set([...(parkedOf(job)?.questions ?? []), ...(posted?.questions ?? [])]);
    const posts = (item.openQuestions ?? [])
      .filter((question) => question.id !== undefined && question.by.agent && (askedBy === "any-machine" || park.has(question.id)))
      .map((question) => ({ to: question.id!, answer: { answer: why, ...(question.proposal ? { proposal: "rejected" as const } : {}) } }));
    const rewrite = item.hostRecord?.rewrite?.id;
    if (rewrite !== undefined && (askedBy === "any-machine" || rewrite === posted?.id)) posts.push({ to: rewrite, answer: { answer: why, proposal: "rejected" as const } });
    if (posts.length === 0) return 0;
    try {
      if (posts.length > 1 && answerQuestions) await answerQuestions(job.item, posts);
      else for (const post of posts) await answerQuestion(job.item, post.to, post.answer);
    } catch (error) {
      ctx.say("orchestrator.host_write_failed", `${why}, but its questions could not be answered on ${job.item.host}, so its job here stays until they are: ${errorText(error)}`, refKey(job.item), thrownData(error));
      return "failed";
    }
    return posts.length;
  }
  const set = parkSet(job);
  const claimant = ctx.deps.actions.claimant;
  const own = (by: { who: string; machine?: string }): boolean => by.machine !== undefined && (claimant === undefined || `${by.who}@${by.machine}` === claimant);
  const open = (item.openQuestions ?? []).filter((question) => (!question.proposal || question.late) && question.set === set && (askedBy === "any-machine" || own(question.by)));
  if (open.length === 0) return 0;
  try {
    for (const asked of open) await ctx.deps.actions.appendLog(job.item, "answer", { answer: why, ...naming(asked) });
  } catch (error) {
    ctx.say("orchestrator.host_write_failed", `${why}, but the end of its question could not be written to the item's log, so its job here stays until it is: ${errorText(error)}`, refKey(job.item), thrownData(error));
    return "failed";
  }
  return open.length;
}

/**
 * Why the Item is another machine's now, if it is: questions another machine's Scope Soup posted on it are open (meta branch, where a
 * question names its machine), so that machine went on with it and waits for a person's answers (#271). Read by `outOfDate`, and by the
 * tick before it settles a session that ended here: a session whose claim ran out while it ran, and another machine asked a person about
 * the Item meanwhile, is out of date too, and its result is not taken (#290).
 */
export function othersAsk(ctx: Context, item: WorkItem): string | undefined {
  const claimant = ctx.deps.actions.claimant;
  if (claimant && (item.openQuestions ?? []).some((question) => !question.late && question.by.agent && question.by.who === SCOPESOUP_WHO && question.by.machine !== undefined && `${question.by.who}@${question.by.machine}` !== claimant)) return "another machine's Scope Soup went on with it and asks a person about it now";
  return undefined;
}

/**
 * Why the Item is another machine's now, if it is: another machine's Scope Soup wrote a `session` or `blocked` line in its log since this
 * job took it on (`othersLines` above `Job.epoch`), so that machine went on with it (#337 step 2): its claim here had run out by that
 * machine's clock, say, and a triage settled there. Read by `outOfDate`, and by the claim read-back before a start.
 */
export function othersWentOn(ctx: Context, job: Job, item: WorkItem): string | undefined {
  if (job.epoch === undefined || othersLines(ctx.deps.actions.claimant, item) <= job.epoch) return undefined;
  return "another machine's Scope Soup went on with it since this job took it on (a session or blocked line in its log)";
}

/**
 * The job goes now, with its claim and worktree, whatever happens to its work: what is only here is pushed first, once (`saveWork`; a
 * push behind another machine's merges it in, never forced). A push that failed is owed on this machine's list (`owePush`, tried again
 * on its own); one that cannot be merged is owed as well, with its branch kept here (`branch_kept`), so the board tells a person to merge
 * by hand. `why` says why the job goes. Returns the push's failure, if it failed: the branch is then owed, and kept.
 */
export async function pushBeforeGoing(ctx: Context, job: Job, why: string, data: Record<string, unknown> = {}): Promise<PushFailure | null> {
  const key = refKey(job.item);
  let failed: PushFailure | null = null;
  if (job.unpushed || (await hasLocalWork(ctx, job))) {
    job.unpushed ??= { owed: true };
    failed = await saveWork(ctx, job, `Work on ${job.item.id} so far, kept as its job here went: ${why}`, `${why}: the job here goes, and the push is owed.`);
    if (failed?.final) ctx.commit("orchestrator.branch_kept", `${why}, and ${job.branch} here cannot be merged with what was pushed (${failed.text}): it is kept here.`, key, { branch: job.branch, ...data });
    // Owed either way, so the board's notice tells a person what to do (for a conflict: merge by hand).
    if (failed) owePush(ctx, job, failed.text, `${why}, and its work on ${job.branch} could not be pushed`);
  }
  forgetPush(ctx, key);
  return failed;
}

/**
 * The job here is dropped without acting, for another machine goes on with the Item (#271); its log is read again once it is free. Work
 * only here is pushed first, once (a push behind the other machine's merges it in, never forced). The job goes whatever that push did,
 * so it never starts a step that machine took over, and its claim goes with it (`releaseClaimsHeldForNothing`): a push that failed is
 * owed on this machine's list (`owePush`, tried again on its own); one that cannot be merged is owed as well, with its branch kept here
 * (`branch_kept`), so the board tells a person to merge by hand.
 */
export async function dropForOther(ctx: Context, job: Job, why: string, data: Record<string, unknown> = {}): Promise<boolean> {
  const { store, runner } = ctx.deps;
  const key = refKey(job.item);
  await pushBeforeGoing(ctx, job, why, data);
  store.tx(() => {
    delete ctx.jobs[key];
    readAgain(store, key);
    ctx.commit("orchestrator.job_dropped", `${why}: the job here is dropped without acting (the branch stays), and the Item's log is read again once it is free.`, key, data);
  });
  await ctx.act("remove the worktree", key, () => runner.releaseWorkspace(job.workspace));
  return true;
}

/**
 * The questions or the rewrite of a parked Item could not be posted on an issue host for a reason that can change (GitHub down, a 5xx, a
 * rate limit; on the meta branch the log's lines are owed in the outbox instead, #337):
 * each tick posts them again by itself, until they are through (the parked Item is a person's question again) or refused for good (it
 * stays escalated). What GitHub took before it failed is found by the host and not posted twice.
 */
export async function retryPost(ctx: Context, job: Job): Promise<void> {
  const parked = parkedOf(job)!;
  await tellPeople(ctx, job, parked.review ? "needs-review" : "needs-decision", parked.retry === "post" ? parked.posting : parked.reason);
  // Through at last: the parked Item went from an escalation (the host could not be written) to a person's question, which is a change.
  const posted = parkedOf(job);
  if (posted && posted.retry !== "post") {
    ctx.commit("orchestrator.question_posted", `The question that could not be posted is posted now: ${clipText(posted.reason, 300)}`, refKey(job.item), { step: stepAt(job) });
  }
}

/** A question's own part of its log line or its comment, without the fields it does not use. */
const questionFields = (each: Decision): Pick<QuestionWrite, "question" | "options" | "recommendation" | "context" | "multiSelect"> => ({
  question: each.question, options: each.options,
  ...(each.recommendation ? { recommendation: each.recommendation } : {}), ...(each.context ? { context: each.context } : {}), ...(each.multiSelect ? { multiSelect: true as const } : {}),
});

/** `park`'s word to a person: the questions, rewrite or split on the item's host (GitHub), else a person's list and the item's log. */
async function tellPeople(ctx: Context, job: Job, as: Exclude<ParkedAs, "queued">, reason: string, retry?: "hand-over"): Promise<void> {
  const key = refKey(job.item);
  const { actions } = ctx.deps;
  // In the item's log too (meta branch): the question stays open until the answer names it. `parked` and `retry` let a restart put the job back.
  // A question from triage or the implementer, or a proposed restructuring.
  // A rewrite is one line naming the parked Item; its questions are answered with the rewrite on the item page.
  const asking = as === "needs-decision" ? askOf(job) : undefined;
  const rewriting = asking?.is === "rewrite" ? asking.rewrite : undefined;
  const proposal = asking?.is === "restructuring" ? asking.proposal : undefined;
  // Triage may find several decisions: each is its own question in the log.
  const questions = asking?.is === "question" ? [asking.decision] : asking?.is === "questions" ? asking.list : [];
  // On GitHub the questions are comments, which tell a person too. So are each triage round's rewrite and a proposed restructuring, and
  // a person's review of the approved change (#482): its answer is then read from the host as a question's is.
  const posted = as === "needs-review" ? actions.askQuestions !== undefined && (await askOnHost(ctx, job, [reviewQuestion(reason)])) : as === "needs-decision" && (rewriting
    ? actions.postRewrite !== undefined && (await rewriteOnHost(ctx, job, rewriting))
    : actions.askQuestions !== undefined && (await askOnHost(ctx, job, proposal
      ? [{ question: `Proposed restructuring: ${proposal.reason}`, options: [], recommendation: "", proposal: proposedOf(proposal) }]
      : questions.length > 0 ? questions : [{ question: reason, options: [], recommendation: "" }])));
  if (!posted) {
    // The questions of one park are one set: a later park's set replaces it in the log (#211).
    const set = parkSet(job);
    await ctx.act("put the item on a person's list", key, () => actions.answerTurn(job.item, LIST[as], reason));
    // What has been done of a restructuring stays in the store: the log line keeps what a person decides on.
    const asked = proposal ? [{ question: reason, proposal: proposedOf(proposal) }] : questions.length > 0 ? questions.map(questionFields)
      : as === "needs-review" ? [questionFields(reviewQuestion(reason))] : [{ question: reason }];
    const lines = asked.map((each): Record<string, unknown> => ({
      ...each, parked: as, set,
      // The implement step asked (or stopped): a machine that rebuilds the wait from the log goes on at that step (#271).
      ...(parkedOf(job)?.byStep && stepAt(job) === "implement" ? { step: "implement" } : {}),
      // It asked while it merged approved work, or the hand-over of that failed: the machine that goes on merges it too (#437).
      ...(mergeApproved(job) ? { merge: true } : {}),
      ...(rewriting ? { rewrite: rewriting.round } : {}),
      ...(rewriting && rewriting.questions.length > 0 ? { asks: rewriting.questions.map((question) => question.question) } : {}),
      ...(retry ? { retry } : {}),
    }));
    // Where Scope Soup keeps the log (meta branch) each line goes through the outbox: owed until it is read back, and asked meanwhile, for
    // every reader here (#337). One the log refuses for good parks the job as an escalation that says so.
    for (const line of lines) {
      // A person ended this park meanwhile (a move, an answer): a question written now would stay open with nobody to ask (#451).
      const now = jobNow(ctx.deps.store, ctx.jobs, key);
      if (!parkedOf(now) || parkSet(now!) !== set) return;
      if (!actions.keepsLog) {
        await ctx.act("write the question to the item's log", key, () => actions.appendLog(job.item, "question", line));
        continue;
      }
      const written = await writeLine(ctx, job.item, "question", line, `${job.item.id} asks a person: ${clipText(String(line.question), 300)}`);
      if (written) {
        await hostFailed(ctx, job, `the question${lines.length > 1 ? "s" : ""} in the item's log`, written.refused, `The question${lines.length > 1 ? "s were" : " was"}: ${lines.map((each) => String(each.question).trim()).join(" ")}`);
        return;
      }
    }
    if (parkedOf(job)?.retry === "post" && !posted) editParked(job, postedParked(parkedOf(job)!));
  }
}

/** The parked state once its questions are posted: a post that was retried shows the parked state's own reason again. */
function postedParked(parked: JobParked): JobParked {
  if (parked.retry !== "post") return parked;
  if (parked.review) return { as: "needs-review", reason: parked.posting, at: parked.at };
  return { as: "needs-decision", reason: parked.posting, at: parked.at, ...(parked.byStep ? { byStep: true } : {}) };
}

/** What was posted, in order: each question's text and its number on the host. */
const textsOf = (questions: readonly { question: string }[], numbers: readonly number[] | undefined): AskedText[] =>
  questions.map((each, index) => ({ question: each.question.trim(), ...(numbers?.[index] ? { n: numbers[index] } : {}) }));

/**
 * Posts the questions the job parked on as comments on the item's host, written through. False when the item is not on
 * that host (the log line and a person's comment follow instead). A write that fails writes `orchestrator.host_write_failed`,
 * and the Item is parked as an escalation that says so: nothing is queued.
 */
async function askOnHost(ctx: Context, job: Job, questions: readonly (Decision & Pick<QuestionWrite, "proposal">)[]): Promise<boolean> {
  const key = refKey(job.item);
  const { actions } = ctx.deps;
  // A person's review keeps its kind on the host, so a machine without the store parks it as one again (#482).
  const review = postedParked(parkedOf(job)!).as === "needs-review";
  const asking = questions.map((each): QuestionWrite => ({
    ...questionFields(each), parked: review ? "needs-review" : "needs-decision", step: stepAt(job), ...(each.proposal ? { proposal: each.proposal } : {}),
  }));
  // An earlier person's review still open there asks about a revision this one replaces (a job rebuilt without its park, say, when that
  // revision had no passing review): it is withdrawn first, so no answer to it is taken for this one (#482). Only the reviews:
  // another question can be open beside it (asked by hand, say), and it is not this one's to withdraw. A withdrawal that fails fails the
  // post: tried again with it (`WriteLater`), so the new review is never asked beside the old one.
  const stale = review && (ctx.deps.store.get<WorkItem>(job.item)?.openQuestions ?? []).some((question) => question.review);
  const withdraw = actions.withdrawQuestions;
  let asked: { ids: string[]; at: string; numbers?: number[] } | null;
  try {
    if (stale && withdraw) await withdraw(job.item, [], "reviews");
    asked = await actions.askQuestions!(job.item, asking);
  } catch (error) {
    // A restructuring too large for a comment stays on Scope Soup's board, and the parked Item says so.
    if (error instanceof TooLarge) return keptLocal(ctx, job, "split", error.limit);
    await hostFailed(ctx, job, `the question${asking.length > 1 ? "s" : ""}`, error, `The question${asking.length > 1 ? "s were" : " was"}: ${asking.map((each) => each.question.trim()).join(" ")}`);
    return true;
  }
  if (!asked) return false;
  // Questions are posted only for a park on a decision or a person's review (`tellPeople`), which is what a post tried again is once it is through.
  const parked = postedParked(parkedOf(job)!);
  if (parked.as !== "needs-decision" && parked.as !== "needs-review") throw new Error(`askOnHost: questions posted for a park as ${parked.as}`);
  editParked(job, { ...parked, questions: asked.ids, texts: textsOf(asking, asked.numbers), ...(asked.at ? { askedAt: asked.at } : {}) });
  ctx.commit("orchestrator.questions_asked", `Asked ${asked.ids.length} question${asked.ids.length > 1 ? "s" : ""} on ${job.item.host} (comment${asked.ids.length > 1 ? "s" : ""} ${asked.ids.join(", ")}); the answers are read from there.`, key, { questions: asked.ids });
  return true;
}

/** A rewrite or split over the comment limit is not posted: the parked state's reason says so, and a person's list and log take it as before. */
function keptLocal(ctx: Context, job: Job, what: "rewrite" | "split", limit: number = COMMENT_LIMIT): false {
  const note = `The ${what} is over ${limit.toLocaleString("en-GB")} characters, too large for a comment on ${job.item.host}: it stays on Scope Soup's board.`;
  editParked(job, { ...parkedOf(job)!, reason: `${parkedOf(job)!.reason} ${note}` });
  ctx.commit("orchestrator.kept_local", note, refKey(job.item), { what });
  return false;
}

/**
 * A write to the item's host failed: `orchestrator.host_write_failed`, and the Item is parked as an escalation that says so. Nothing
 * is queued. A failure that can change by itself (`WriteLater`) is retried by each tick (`retryPost`), with no comment to the
 * people on the host that could not be written; the same failure again writes nothing more. A refusal stays a person's to answer.
 */
async function hostFailed(ctx: Context, job: Job, what: string, error: unknown, said: string): Promise<void> {
  const key = refKey(job.item);
  const problem = errorText(error);
  const was = parkedOf(job)!;
  // What it was parked on keeps whether the implement step parked it; nothing else of it carries over to the escalation.
  const byStep = was.byStep ? { byStep: true as const } : {};
  if (error instanceof WriteLater) {
    const reason = postingReason(job.item.host, problem, said);
    if (was.retry === "post" && was.reason === reason) return;
    ctx.commit("orchestrator.host_write_failed", `Could not post ${what} on ${job.item.host}: ${problem} It is tried again at the next tick.`, key);
    // A person's review stays one, posted at the next tick that gets through (#482).
    const review = was.as === "needs-review" || was.review ? { review: true as const } : {};
    editParked(job, { as: "escalated", reason, at: was.at, ...byStep, retry: "post", posting: was.posting ?? was.reason, ...review });
    ctx.commit(PARK_EVENT.escalated, reason, key, { step: stepAt(job) });
    return;
  }
  ctx.commit("orchestrator.host_write_failed", `Could not post ${what} on ${job.item.host}: ${problem}`, key);
  const reason = `${job.item.host} could not be written: ${problem} ${said} Answer here to start again.`;
  editParked(job, { as: "escalated", reason, at: was.at, ...byStep });
  ctx.commit(PARK_EVENT.escalated, reason, key, { step: stepAt(job) });
  await ctx.act("put the item on a person's list", key, () => ctx.deps.actions.answerTurn(job.item, "escalation", reason));
}

/**
 * Posts the triage round's rewrite as a comment on the item's host, then its questions as question comments that name
 * it. They are answered with the rewrite on the board (`POST /api/rewrite`) or by replies (`followRewrite`). False when the item is
 * not on that host, or the rewrite is too large for a comment (then it stays on the board as before).
 */
async function rewriteOnHost(ctx: Context, job: Job, rewrite: Rewrite): Promise<boolean> {
  const key = refKey(job.item);
  const { actions } = ctx.deps;
  let posted: { id: string; at: string } | null;
  try {
    posted = await actions.postRewrite!(job.item, { round: rewrite.round, text: rewrite.text, ...(rewrite.labels ? { labels: rewrite.labels } : {}) });
  } catch (error) {
    if (error instanceof TooLarge) return keptLocal(ctx, job, "rewrite", error.limit);
    await hostFailed(ctx, job, `the rewrite of round ${rewrite.round}`, error, `The triage's rewrite (round ${rewrite.round}) waits on Scope Soup's board.`);
    return true;
  }
  if (!posted) return false;
  const id = posted.id;
  let ids: string[] = [];
  let numbers: number[] | undefined;
  let askedAt = "";
  if (rewrite.questions.length > 0) {
    try {
      const asked = await actions.askQuestions!(job.item, rewrite.questions.map((each): QuestionWrite => ({
        ...questionFields(each),
        parked: "needs-decision", step: stepAt(job), rewrite: id, keeps: keepingAnswers(each),
      })));
      ids = asked?.ids ?? [];
      numbers = asked?.numbers;
      askedAt = asked?.at ?? "";
    } catch (error) {
      await hostFailed(ctx, job, `the questions of round ${rewrite.round}`, error, `The triage's rewrite (round ${rewrite.round}) and its questions wait on Scope Soup's board.`);
      return true;
    }
  }
  // With no questions, the rewrite comment's own time: reads of the issue from before then are not looked at (`followRewrite`).
  if (ids.length === 0) askedAt = posted.at;
  // The read-back after the post has the comment, or a later read shows it (`followRewrite`): only a read after that can miss it.
  const shown = ctx.deps.store.get<WorkItem>(job.item)?.hostRecord?.rewrite?.id === id;
  editParked(job, postedParked(parkedOf(job)!));
  notePosted(job, { id, questions: ids, ...(ids.length > 0 ? { texts: textsOf(rewrite.questions, numbers) } : {}), ...(askedAt ? { askedAt } : {}), ...(shown ? { shown: true as const } : {}) });
  ctx.commit("orchestrator.rewrite_posted", `Posted the triage's rewrite of round ${rewrite.round} on ${job.item.host} (comment ${id})${ids.length > 0 ? ` with ${ids.length} question${ids.length > 1 ? "s" : ""}` : ""}.`, key, { rewrite: id, questions: ids });
  return true;
}

/**
 * A parked job whose question comments on the host were all answered (on the board or by an `An:` reply) is picked up
 * again, and the needs-decision label goes; one whose question comment was deleted is released, so the Item starts again at its
 * triage. True when the job was released.
 */
export async function followQuestions(ctx: Context, job: Job, item: WorkItem): Promise<boolean> {
  const settled = questionsSettled(job, item);
  // The wait held no claim: only the machine that wins it goes on and writes to the host (#271).
  if (!settled || !(await holdFor(ctx, job))) return false;
  const key = refKey(job.item);
  const ids = parkedOf(job)?.questions ?? [];
  const texts = parkedOf(job)?.texts ?? [];
  // A person's review is approved or answered with findings by the answer's text (#462).
  const answer = ids.flatMap((id) => (item.answers ?? []).filter((given) => given.to === id).map((given) => given.answer)).join("\n");
  // The Item starts again and the job goes: what an implementor that held for a quick answer left only here is pushed first (#271).
  if (settled.withdrawn && !(await savedHeldWork(ctx, job))) return false;
  const was = releaseIn(ctx.jobs, key, ACTOR, settled.withdrawn ? "start-over" : "go-on", answer);
  if (!was) return false;
  // Another machine may have gone on from the same answers: the next tick reads its record. Alone, a triage starts at once.
  if (!settled.withdrawn && !ctx.jobs[key] && othersLines(ctx.deps.actions.claimant, { ...item, log: item.hostRecord?.log ?? [] }) > 0) readAgain(ctx.deps.store, key);
  ctx.commit("orchestrator.job_released", settled.reason, key, { was });
  const settle = ctx.deps.actions.settleQuestions;
  if (settled.withdrawn) await questionsDeleted(ctx, job.item, settled.gone.flatMap((id) => texts[ids.indexOf(id)] ?? []));
  else {
    await keepAnswersOf(ctx, job.item);
    if (settle) await ctx.act("remove the needs-decision label", key, () => settle(job.item));
  }
  return true;
}

/**
 * A job that holds for a quick answer (#5) has not said that it owes a push, as any other wait has (`park`). Before it is forgotten its
 * hold ends and its work goes to the remote. False when the job stays: the push failed (it is owed now, and tried again on its own), or a
 * person changed the job meanwhile.
 */
async function savedHeldWork(ctx: Context, job: Job): Promise<boolean> {
  if (keepsOf(job)?.is !== "holding" || job.unpushed) return true;
  const local = await hasLocalWork(ctx, job);
  if (changedSince(ctx, job)) return false;
  setKeeps(job, undefined);
  if (local) {
    job.unpushed = { owed: true };
    if (await saveWork(ctx, job, `Work on ${job.item.id} so far, kept when its question was deleted`)) return false;
  }
  await ctx.act("remove the worktree", refKey(job.item), () => ctx.deps.runner.releaseWorkspace(job.workspace));
  return !changedSince(ctx, job);
}

/**
 * The work goes on from the answers on the item's host (GitHub, Jira): its record keeps them, so a person who deletes an answer comment
 * afterwards opens neither the question nor the rewrite again (#472). A failure is said, and the work goes on.
 */
async function keepAnswersOf(ctx: Context, item: Ref): Promise<void> {
  const keep = ctx.deps.actions.keepAnswers;
  if (keep) await ctx.act("keep the answers in the item's record", refKey(item), () => keep(item));
}

/**
 * Question comments were deleted on the host, a person's "don't ask that": the host keeps them, so the triage that runs
 * again (and every later prompt) is told not to ask them, and Scope Soup's other open questions there are withdrawn. A failure is
 * `orchestrator.host_write_failed`; the triage runs again all the same. Then the needs-decision label goes, unless the
 * Item still waits for an answer.
 */
async function questionsDeleted(ctx: Context, item: Ref, deleted: AskedText[]): Promise<void> {
  const withdraw = ctx.deps.actions.withdrawQuestions;
  if (!withdraw) return;
  try {
    await withdraw(item, deleted);
  } catch (error) {
    // `UnsureLater`: the host kept the deleted ones, and only the withdrawal waits (a reply there that may count could not be told now).
    const kept = error instanceof UnsureLater ? `Kept the deleted question${deleted.length === 1 ? "" : "s"} on ${item.host}, but could not withdraw the other open ones` : `Could not keep the deleted question${deleted.length === 1 ? "" : "s"} on ${item.host} or withdraw the other open ones`;
    ctx.commit("orchestrator.host_write_failed", `${kept}: ${errorText(error)}`, refKey(item));
    return;
  }
  const settle = ctx.deps.actions.settleQuestions;
  if (settle) await ctx.act("remove the needs-decision label", refKey(item), () => settle(item));
}

/**
 * The rewrite's question comments answered on the host by trusted `An:` / `A:` replies, as answers on the board count. All
 * the recommendations: the rewrite waits for Accept, Edit or Reject on the board, and the needs-decision label stays until
 * then. Any other answer:
 * the triage runs again with the answers, a new round. A deleted question comment that was not answered un-parks the Item, and the
 * Item starts again at its triage; once all the questions were answered with the recommendations (`posted.answered`), a deletion
 * after that changes nothing: the rewrite keeps waiting for a person. A deleted rewrite comment with no questions un-parks it too. True when
 * the job left its parked state.
 */
export async function followRewrite(ctx: Context, job: Job, item: WorkItem): Promise<boolean> {
  const posted = rewritePosted(job);
  const rewrite = parkedRewrite(job);
  if (!posted || !rewrite) return false;
  // The rewrite itself was decided on the host, by this board's request or another machine's. Whoever decided goes on with the settle
  // (links, a stop); this one only sees to it once that has not happened for a while (#432). A rewrite with no questions is decided alone.
  const decided = (item.answers ?? []).find((answer) => answer.to === posted.id);
  if (decided) return followDecided(ctx, job, item, rewrite, posted.questions, decided);
  if (posted.askedAt && Date.parse(item.updatedAt) < Date.parse(posted.askedAt)) return false;
  const key = refKey(job.item);
  // Another machine went on past the rewrite, which waits no more: the next tick reads its record, and no triage runs again here.
  const wentOn = (): boolean => {
    if (!wentPast(item.hostRecord?.log ?? [], parkedOf(job)!.at)) return false;
    const was = releaseIn(ctx.jobs, key, ACTOR, "start-over");
    if (!was) return false;
    if (!ctx.jobs[key]) readAgain(ctx.deps.store, key);
    ctx.commit("orchestrator.job_released", `Scope Soup went on with ${job.item.id} past the triage's rewrite (round ${rewrite.round}) on ${job.item.host}: nothing is left for this job.`, key, { was });
    return true;
  };
  // As the store has it now: the tick's own read of the Item can be from before this tick posted the rewrite.
  let onHost = (ctx.deps.store.get<WorkItem>(job.item) ?? item).hostRecord?.rewrite?.id === posted.id;
  let readNow = false;
  // The post's read-back failed, so no read has shown the comment yet, and one without it may be from before the post (`updated_at` has
  // whole seconds): the issue is read now, surely after the post. One that has the comment marks it shown; one without it is a deletion.
  if (!posted.shown) {
    if (!onHost) {
      const there = ctx.deps.actions.rewriteThere;
      let read: boolean | null = null;
      try {
        read = there ? await there(job.item, posted.id) : null;
      } catch (error) {
        ctx.say("orchestrator.host_read_failed", `Could not read ${job.item.id} on ${job.item.host} to see whether the triage's rewrite comment (round ${rewrite.round}) is there: ${errorText(error)}`, key, thrownData(error));
      }
      if (read === null) return false;
      onHost = read;
      readNow = true;
    }
    if (onHost) {
      notePosted(job, { ...posted, shown: true });
      ctx.commit("orchestrator.rewrite_read", `Read the triage's rewrite comment (round ${rewrite.round}) on ${job.item.host} after its post (comment ${posted.id}).`, key, { rewrite: posted.id });
      return followRewrite(ctx, job, item);
    }
  }
  // The rewrite comment was deleted on the host, as a question comment can be: the Item starts again at its triage, and the rewrite's
  // questions still open there are answered, so the next triage does not ask them beside these.
  if ((posted.shown || readNow) && !onHost) {
    if (wentOn()) return true;
    if (!(await holdFor(ctx, job))) return false;
    if ((await endOpenQuestions(ctx, job, item, `The triage's rewrite comment (round ${rewrite.round}) was deleted on ${job.item.host}`)) === "failed") return false;
    const was = releaseIn(ctx.jobs, key, ACTOR, "start-over");
    if (!was) return false;
    ctx.commit("orchestrator.job_released", `The triage's rewrite comment (round ${rewrite.round}) was deleted on ${job.item.host}: the Item is no longer parked, and it starts again at its triage.`, key, { was, deletedRewrite: posted.id });
    const settle = ctx.deps.actions.settleQuestions;
    if (settle) await ctx.act("remove the needs-decision label", key, () => settle(job.item));
    return true;
  }
  if (posted.questions.length === 0 || posted.answered) return false;
  const open = new Set((item.openQuestions ?? []).map((question) => question.id));
  const given = posted.questions.map((id) => (item.answers ?? []).find((answer) => answer.to === id));
  const gone = posted.questions.flatMap((id, index) => (!open.has(id) && !given[index] ? [posted.texts?.[index] ?? { question: rewrite.questions[index]?.question ?? "" }] : []));
  if (gone.length > 0) {
    // The wait held no claim: only the machine that wins it goes on and writes to the host (#271).
    if (!(await holdFor(ctx, job))) return false;
    // The rewrite comment and its other questions are answered, so the rewrite no longer waits there for a job to be rebuilt on it.
    if ((await endOpenQuestions(ctx, job, item, `A question comment of the triage's rewrite (round ${rewrite.round}) was deleted on ${job.item.host}`)) === "failed") return false;
    const was = releaseIn(ctx.jobs, key, ACTOR, "start-over");
    if (!was) return false;
    ctx.commit("orchestrator.job_released", `A question comment of the triage's rewrite (round ${rewrite.round}) was deleted on ${job.item.host}: the Item is no longer parked, and it starts again at its triage.`, key, { was });
    await questionsDeleted(ctx, job.item, gone.filter((each) => each.question.trim()));
    return true;
  }
  if (given.some((answer) => !answer)) return false;
  const answers = given.map((answer) => plainText(answer!.answer));
  const settle = ctx.deps.actions.settleQuestions;
  if (keepsRecommendations(rewrite, answers)) {
    notePosted(job, { ...posted, answered: true });
    ctx.commit("orchestrator.rewrite_questions_answered", `The questions of the triage's rewrite (round ${rewrite.round}) were answered on ${job.item.host} with the recommendations: the rewrite waits for a person to accept, edit or reject it.`, key, { round: rewrite.round });
    return false;
  }
  if (wentOn()) return true;
  if (!(await holdFor(ctx, job))) return false;
  const changed = rewrite.questions.map((question, index) => ({ question, answer: answers[index]! })).filter((each) => !picks(each.answer, each.question.recommendation));
  release(job);
  job.failures = 0;
  ctx.commit("orchestrator.rewrite_answered", `Answered on ${job.item.host} otherwise than recommended in round ${rewrite.round} of the triage (${changed.map((each) => `${each.question.question} Answered: ${each.answer}`).join(" ")}); the triage runs again with the answers.`, key, { round: rewrite.round });
  await keepAnswersOf(ctx, job.item);
  if (settle) await ctx.act("remove the needs-decision label", key, () => settle(job.item));
  return true;
}

/** How long a decision on the host is left to the board that took it, between its decision comment and its settle (seconds), or its tick's go-on. */
export const DECIDED_WAIT_MS = 5 * 60_000;

/**
 * The rewrite parked here has its decision on the host (`decided`). Within `DECIDED_WAIT_MS` nothing is done: the board that took it
 * settles its job right after the comment, and a machine that has it parked sees the other go on. After it: when a Scope Soup line
 * newer than the decision is in the Item's record, someone went on, and this job is dropped; else the settle is made from what the host
 * has (the answers and the decision, as `settleRewrite` would), so a stop or links are not lost with a board that stopped, and the
 * claim in the tick decides which machine acts. True when the job left its parked state.
 */
async function followDecided(ctx: Context, job: Job, item: WorkItem, rewrite: Rewrite, ids: readonly string[], decided: RecordedAnswer): Promise<boolean> {
  if (Date.parse(decided.at) + DECIDED_WAIT_MS > Date.parse(ctx.at)) return false;
  const key = refKey(job.item);
  const went = (item.hostRecord?.log ?? []).some((line) => line.by.agent && line.by.who === SCOPESOUP_WHO && Date.parse(line.at) > Date.parse(decided.at));
  if (went) {
    const was = releaseIn(ctx.jobs, key, ACTOR, "start-over");
    if (!was) return false;
    if (!ctx.jobs[key]) readAgain(ctx.deps.store, key);
    ctx.commit("orchestrator.job_released", `The triage's rewrite (round ${rewrite.round}) was decided on ${job.item.host} and Scope Soup went on with ${job.item.id} since: nothing is left for this job.`, key, { was });
    return true;
  }
  const answers = ids.map((id) => { const given = (item.answers ?? []).find((answer) => answer.to === id)?.answer; return given === undefined ? undefined : plainText(given); });
  if (answers.some((answer) => answer === undefined)) return false;
  const action = decided.proposal === "rejected" ? "reject" : decided.proposal === "edited" ? "edit" : "accept";
  const settle = rewriteSettle(rewrite, answers as string[], action, ctx.at);
  settleAsked(job, settle);
  ctx.commit(`orchestrator.rewrite_${settle.as}`, `${decided.by} ${settle.as} the triage's rewrite (round ${rewrite.round}) on ${job.item.host}, and nothing went on from it: its settle is made from what ${job.item.host} has.${settle.stop ? ` Answered: ${settle.stop.answer}.` : ""}`, key, { round: rewrite.round });
  await keepAnswersOf(ctx, job.item);
  return true;
}

/**
 * A parked job whose questions in the Item's log (meta branch) were answered on another machine's board, read at a fetch (#248): settled
 * as the same answers on this machine's board settle it (`answerAll` in the server). Each of several questions is kept in the job as
 * its answer comes (`answerIn`), and the last releases it; one question, a not-ready, an escalation or the line of a triage rewrite
 * (whose other boards show only that line) is released by its answer (`releaseIn`). It goes on exactly when `answeredInLog` says the
 * park is answered, the test that keeps its claim (#337); a release refused while a wrap-up runs, or one that would forget a job whose
 * work is only here, is tried again at every tick (`releaseIn`, #337 step 4). Answers given on this board settled the job already. True
 * when the job was released.
 */
export function followLog(ctx: Context, job: Job, item: WorkItem): boolean {
  const asked = askedInLog(job, item);
  const key = refKey(job.item);
  // Another machine went on from the answer already: once the job is gone, the next tick reads in the log how far.
  const wentOn = othersWentOn(ctx, job, item) !== undefined;
  if (!asked) {
    // A restructuring decided on another machine's board (#418), which starts the Item afresh as it does there. Or its question not
    // read back yet (posted late, after a failed post), but already answered by its set: on this board while its work could not be pushed or
    // its implementor wrapped up, which the answer could not release then (#271, #337).
    if (!answeredInLog(job, item)) return false;
    const proposal = restructuringOf(job);
    // Decided on this board: the request that wrote the answer settles the job. Once its hold ran out that request is gone (a crash).
    const { claimant } = ctx.deps.actions;
    const begun = item.restructurings?.find((each) => each.id === proposal?.id);
    if (begun && Date.parse(begun.until) > Date.parse(ctx.at) && (claimant === undefined || `${SCOPESOUP_WHO}@${begun.machine}` === claimant)) return false;
    const line = (item.log ?? []).filter((each) => each.kind === "answer" && !each.by.agent && each.fields.toSet === parkSet(job)).pop();
    const who = proposal ? restructuringDecided(item, proposal.id)?.by : line?.by.who;
    const was = releaseIn(ctx.jobs, key, who ?? ACTOR, "go-on", line ? String(line.fields.answer ?? "") : undefined);
    if (!was) return false;
    if (!ctx.jobs[key] && wentOn) readAgain(ctx.deps.store, key);
    ctx.commit("orchestrator.job_released", `${who ?? "A person"} ${proposal ? `decided on the restructuring of ${job.item.id}` : `answered: ${String(line?.fields.answer ?? "")}`} (read from the item's log)`, key, { was });
    return true;
  }
  const several = jobQuestions(job);
  if (several.length > 0) {
    for (const each of asked) {
      const index = several.findIndex((decision) => decision.question.trim() === each.question.trim());
      if (!each.answer || index < 0 || answeredOf(job).some((given) => given.index === index)) continue;
      const done = answerIn(ctx.jobs, key, index, each.answer.text, each.answer.by, ctx.at);
      if ("refused" in done) continue;
      const reason = `${done.reason.replace(/^A person/, each.answer.by)} (on another machine's board, read from the item's log)`;
      if (done.was) {
        ctx.commit("orchestrator.job_released", reason, key, { was: done.was });
        return true;
      }
      ctx.commit("orchestrator.question_answered", reason, key, { index, open: done.open });
    }
  }
  if (!answeredInLog(job, item)) return false;
  const said = asked.flatMap((each) => (each.answer ? [`${each.answer.by} answered: ${each.answer.text}`] : []));
  const answers = asked.flatMap((each) => (each.answer ? [each.answer.text] : []));
  const was = releaseIn(ctx.jobs, key, said.length > 0 ? asked.find((each) => each.answer)!.answer!.by : ACTOR, "go-on", answers.length > 0 ? answers.join("\n") : undefined);
  if (!was) return false;
  if (!ctx.jobs[key] && wentOn) readAgain(ctx.deps.store, key);
  ctx.commit("orchestrator.job_released", said.length > 0 ? `${said.join(" | ")} (on another machine's board, read from the item's log)` : `The question${asked.length > 1 ? "s" : ""} ${job.item.id} parked on ${asked.length > 1 ? "are" : "is"} no longer open in its log.`, key, { was });
  return true;
}

/** A tool was refused (read from the session's result): not a question for a person, but a setting only a person can change. */
function parkTools(ctx: Context, job: Job, who: string, refused: string): Promise<void> {
  const role = stepAt(job);
  const program = providerFor(ctx.config, role).refusedProgram(refused, ctx.config.roles[role].allowedTools);
  const advice = program
    ? `\`${program}\` is already allowed for the ${role} role, so what was refused was the shape of the command, not the program (a \`$(...)\`, heredoc, backtick, pipe, \`&&\` or \`;\` is not matched by the allowed form). The allowedTools do not need to change; answer here to try again with one plain command per call (a commit message goes in a file, then \`git commit -F <file>\`).`
    : `Add the command to allowedTools of the ${role} role in the project's configuration, then answer here to try again.`;
  return parkByStep(
    ctx, job, "escalated",
    `The ${who} could not finish because a tool was refused: ${refused || "no command named"}. ${advice}`,
  );
}

/** Parks the item for a reason the implement step itself raised: an answer resumes that step (`resumesStep`). */
function parkByStep(ctx: Context, job: Job, as: "needs-decision" | "escalated", reason: string, asks?: Ask): Promise<void> {
  return park(ctx, job, { as, byStep: true }, reason, asks ? { asks } : {});
}

/**
 * Parks the item for something outside the change (a setup, a restart, a branch not free): the answer runs the same step again. A review
 * is parked at its hand-over, which sends a change with no approval to review (#591), so the work is not triaged and built again.
 */
export function parkToRepeat(ctx: Context, job: Job, reason: string): Promise<void> {
  if (stepAt(job) !== "review") return parkByStep(ctx, job, "escalated", reason);
  // With no approval left, the review does not wait for a paused merge queue either.
  delete job.review;
  delete job.reviewedHead;
  return park(ctx, job, { as: "escalated", retry: "hand-over" }, reason);
}

/**
 * A question about a decision a person already answered, on an item whose text has not changed since (triage rewords its
 * questions, so the match is on the options or the subject, not the exact text). The recorded answer is taken as the reply,
 * the reuse is recorded as an event, and a person is not asked again. The answer already goes to every session in its prompt.
 */
async function reuseAnswer(ctx: Context, job: Job, item: WorkItem | null, decision: Decision, who: string): Promise<boolean> {
  if (!item) return false;
  const found = reusableAnswer(knownAnswers(ctx.deps.store), item, decision);
  if (!found) return false;
  const key = refKey(job.item);
  ctx.commit("orchestrator.answer_reused", `The ${who} asked again: ${decision.question.trim()} The answer of ${found.at} is reused: ${found.answer}`, key, { answeredAt: found.at });
  return true;
}

/** How many times a recorded answer is reused for an implementer's question on one item, so a step cannot loop. */
const MAX_REUSED = 3;

/**
 * An implementer stopped with a question. A question a person already answered on the unchanged item is
 * answered from the record and the same step runs again; any other is parked for a person, with the options on the item page.
 * Scope Soup never takes a recommended option itself: whatever the risk, a person decides.
 */
async function ask(ctx: Context, job: Job, who: string, decision: Decision | undefined, fallback: string, item: WorkItem | null, stopped: string): Promise<void> {
  const question = decision?.question.trim() ? decision : undefined;
  if (question && (job.reusedAnswers ?? 0) < MAX_REUSED && (await reuseAnswer(ctx, job, item, question, who))) {
    job.reusedAnswers = (job.reusedAnswers ?? 0) + 1;
    return next(ctx, job, stepAt(job), `The ${who} asked a question a person has answered; the answer is in its prompt. Next: ${stepAt(job)} again.`);
  }
  const text = question
    ? `${question.question} Options: ${question.options.map(optionText).join(" | ") || "none given"}. Recommended: ${question.recommendation || "nothing"}.`
    : `The ${who} stopped: ${fallback || "no reason given"}`;
  // The implementor's own question holds the Item for a quick answer (#5); one stopped without a question is a plain wait.
  if (who === "implementer" && question) return park(ctx, job, { as: "needs-decision", byStep: true }, text, { asks: { is: "question", decision: question }, hold: stopped });
  return parkByStep(ctx, job, "needs-decision", text, question ? { is: "question", decision: question } : undefined);
}

/**
 * Triage proposes to restructure the item: parked until a person accepts, edits or rejects it. The edit of the triaged Item itself is on its
 * text now, with the triage's own rewrite if a person took it. The answers recorded on the item so far are carried over into each new Item.
 */
function parkRestructure(ctx: Context, job: Job, proposed: NonNullable<TriageAnswer["restructure"]>, why: string | undefined): Promise<void> {
  // A person's decisions, not their verdicts on earlier proposals (a rejected restructuring or rewrite says nothing about a new Item).
  const answers = knownAnswers(ctx.deps.store).filter((answer) => !/^(Proposed (split|rewrite|restructuring): |Triage proposes to restructure the Item: |Triage rewrite, round )/.test(answer.question ?? ""));
  const carried = answersText(answers, refKey(job.item));
  const own = ctx.deps.store.get<WorkItem>(job.item);
  const ops = proposed.ops.map((op) => (op.op === "edit" && op.item === job.item.id && own ? { ...op, seen: itemTextHash(own) } : op));
  const reason = `Triage proposes to restructure the Item: ${opsWords(ops)}.${proposed.reason ? ` ${proposed.reason}` : ""}${why?.trim() ? ` ${why.trim()}` : ""}`;
  const proposal = { id: restructuringId(job.item, ops, ctx.at), reason, ops, ...(carried ? { carried } : {}) };
  return park(ctx, job, "needs-decision", `${reason} Accept, edit or reject it on the item page.`, { asks: { is: "restructuring", proposal } });
}

/** What the implementor is told besides its message: merge the approved change, or the round for an approval's `should` findings. */
type Told = { merge?: true; shouldRound?: true };

/**
 * Sends the change back to the implementor: its own agent session is resumed with `message` (review findings, a failed
 * merging), so it keeps its context. Without a known session the implement step starts afresh with the message after its prompt.
 */
function backToImplementor(ctx: Context, job: Job, message: string, reason: string, told: Told = {}): void {
  const key = refKey(job.item);
  // A person changed the job meanwhile (`next`): the overturns stay in the list for the work that goes on.
  if (changedSince(ctx, job)) return;
  // A person's overturns kept for the work go with it, and are taken out of the list in the same transaction.
  const overturns = handable(ctx, job);
  ctx.deps.store.tx(() => {
    if (overturns.length > 0) {
      dropOverturns(ctx.deps.store, key, overturns.map((each) => each.id));
      job.overturned = [...(job.overturned ?? []), ...overturns.map((each) => each.id)].slice(-100);
    }
    job.resumeWith = overturns.length > 0 ? [message, overturnMessage(overturns)].filter(Boolean).join("\n") : message;
    next(ctx, job, "implement", overturns.length > 0 ? `${reason} A person's overturn of ${overturns.length === 1 ? "a decision" : `${overturns.length} decisions`} goes with it.` : reason, told);
  });
}

/**
 * A person's overturns kept for the job's work and not handed to it yet. None for an Item that is done or gone: its
 * job closes, and the tick files the new Item an Overturn after merging files (`overturnsMerged`).
 */
function handable(ctx: Context, job: Job): PendingOverturn[] {
  const item = ctx.deps.store.get<WorkItem>(job.item);
  if (!item || item.state === "done" || item.state === "abandoned") return [];
  return overturnsFor(ctx.deps.store, refKey(job.item)).filter((each) => !(job.overturned ?? []).includes(each.id));
}

/**
 * A person overturned decisions while the change has not merged: the implementor's own session is resumed with the answers
 * before the next step (review, a hand-over, or the implement step that waits), as review findings are. An implement
 * step that waits keeps what it was to be told and gets the answers after it. True when it went back.
 */
export function overturnsBack(ctx: Context, job: Job): boolean {
  const pending = handable(ctx, job);
  if (pending.length === 0) return false;
  const waiting = stepAt(job) === "implement" && !mergeApproved(job) ? job.resumeWith ?? "" : "";
  // What the reviewer approved is not what a person wants: the change goes through review again before it is merged.
  dropMark(job, "merge");
  backToImplementor(ctx, job, waiting, `A person overturned ${pending.length === 1 ? "a decision" : `${pending.length} decisions`} the implementor took itself while the change has not merged. Next: the implementor's own session changes the work to match, before review.`);
  return true;
}

/** The step succeeded; the next one starts after the short continuation delay. Not when a person changed the job meanwhile, as `park`. */
function next(ctx: Context, job: Job, step: JobStep, reason: string, told: Told = {}): void {
  if (changedSince(ctx, job)) return;
  job.failures = 0;
  nextStep(job, step, later(ctx.at, CONTINUE_MS), told);
  ctx.commit("orchestrator.step", reason, refKey(job.item), { next: step });
}

/** The step failed: retry with backoff, or give the item to a person when the attempts are used up. */
async function failed(ctx: Context, job: Job, why: string, byStep = true): Promise<void> {
  job.failures++;
  endSession(job);
  // A resumed implementor that failed may have failed because of the resume (a lost session): the next attempt starts afresh.
  if (stepAt(job) === "implement" && job.resumeWith) delete job.agentSession;
  const max = persistenceLimits(ctx.config.settings.persistence.value).maxAttempts;
  if (job.failures >= max) {
    const reason = `The ${stepAt(job)} step failed ${job.failures} times; the limit is ${max}. Last failure: ${why}`;
    if (byStep) await parkByStep(ctx, job, "escalated", reason);
    else await park(ctx, job, "escalated", reason);
    return;
  }
  const delay = backoffMs(job.failures, ctx.config.settings.retryBackoffCapSeconds.value * 1000);
  const notBefore = later(ctx.at, delay);
  wait(job, notBefore);
  ctx.commit(
    "orchestrator.retry_scheduled",
    `The ${stepAt(job)} step failed (${job.failures} of ${max}): ${why} Trying again in ${Math.round(delay / 1000)} s.`,
    refKey(job.item),
    { failures: job.failures, notBefore },
  );
}

/**
 * The item's work is not on its branch (no commits over the main branch, or no clone has it): it is
 * neither reviewed nor merged, but implemented again. The reason goes into the event.
 */
export function backToImplement(ctx: Context, job: Job, reason: string): void {
  if (changedSince(ctx, job)) return;
  handOverTaken(job);
  job.failures = 0;
  delete job.head;
  // The work is gone: a new implementor starts from the Item, not from findings on work that is not there.
  delete job.resumeWith;
  delete job.agentSession;
  delete job.base;
  delete job.roundBase;
  delete job.sentBack;
  // The decisions were about work that is gone.
  delete job.taken;
  nextStep(job, "implement", later(ctx.at, CONTINUE_MS));
  dropMark(job, "merge");
  ctx.commit("orchestrator.back_to_implement", `${reason} Nothing is reviewed or merged; next: implement.`, refKey(job.item), { next: "implement" });
}

/** Null when the item's branch has commits over the main branch (or the runner cannot tell), else why not. */
export async function emptyBranch(ctx: Context, job: Job): Promise<string | null> {
  const { runner } = ctx.deps;
  if (!runner.commitsAhead) return null;
  let ahead: number;
  try {
    ahead = await runner.commitsAhead(job.branch);
  } catch (error) {
    return `The branch ${job.branch} could not be read (${errorText(error)}), so the item's work is not there.`;
  }
  return ahead > 0 ? null : `The branch ${job.branch} has no commits over ${ctx.config.mainBranch}, so there is no change to review or merge.`;
}

/**
 * Null when the Item's branch and workspace were read and hold no work (#386), else what is there or why that cannot be told.
 * Throws `RemoteUnread` when only the pushed branch is unknown, which is not a reason for a person but for trying again.
 */
async function workHeld(ctx: Context, job: Job): Promise<string | null> {
  if (!ctx.deps.runner.workHeld) return "Whether its workspace holds work cannot be told here.";
  return ctx.deps.runner.workHeld(job.branch, job.workspace);
}

/**
 * The change is built: from level 3 (Review) it goes to review, else it is handed over. At level 2 the implementor merged it
 * itself (or opened a pull request), so the hand-over looks at what it did.
 */
export async function afterBuild(ctx: Context, job: Job, item: WorkItem | null): Promise<void> {
  if (ctx.config.level >= 3) {
    dropMark(job, "merge");
    return next(ctx, job, "review", "Built. Next: review.");
  }
  return handOver(ctx, job, item);
}

/**
 * The change is built (level 2), approved and merged (level 3), or reviewed (level 4). Below level 4 Scope Soup merges nothing: the
 * implementing session merged it (or opened a pull request), and the hand-over checks what it did. At level 4 it goes
 * to the merge queue, which merges the newest main in, runs the check and pushes the checked commit fast-forward.
 */
async function handOver(ctx: Context, job: Job, item: WorkItem | null, askedBy?: string): Promise<void> {
  // This is the hand-over that was owed, if one was: whatever happens now, it is not owed any more unless said again below.
  handOverTaken(job);
  if (pickedFor(job, "merge-queue") !== undefined) leaveOut(job);
  delete job.apartAsked;
  if (ctx.config.level < 4) return sessionMerged(ctx, job, item, askedBy);
  if (await reviewedOnMain(ctx, job)) return;
  // A person's Merge queue pick was checked against the job as it was then: only the revision the reviewer approved goes to the
  // queue. A session may have committed since (one the pick ended), so the branch's head is read again (#156).
  const queuePick = pickedFor(job, "merge-queue");
  if (queuePick !== undefined) {
    const head = await headOf(ctx, job);
    pickDone(job, "merge-queue");
    const what = notApproved(job, head);
    if (what !== null || head === null) {
      const asker = queuePick;
      if (head !== null) job.head = head;
      return next(ctx, job, "review", `${asker}'s Merge queue pick is not carried out: ${what}. Next: review.`);
    }
    // A person picked the merge queue for the revision the reviewer approved: that is a person's review of it too (#462).
    job.personApproved = head;
  }
  const { runner } = ctx.deps;
  const empty = await emptyBranch(ctx, job);
  if (empty) {
    const held = await workNotMoved(ctx, job);
    if (held && "wait" in held) {
      oweHandOver(job);
      return waitForRemote(ctx, job, held.wait);
    }
    if (held) return parkToRepeat(ctx, job, held.ask);
    // A review that was to check that nothing is left did not run (a failed setup, say): it runs now.
    if (job.nothingLeft) return next(ctx, job, "review", `${job.branch} has nothing committed, and no review has checked that nothing is left. Next: review.`);
    return backToImplement(ctx, job, empty);
  }
  let paths: string[];
  try {
    paths = await runner.changedPaths(job.branch);
  } catch (error) {
    await failed(ctx, job, `Could not read what the branch changes: ${errorText(error)}`, false);
    return;
  }
  if (paths.length === 0) {
    await failed(ctx, job, `The agent reported the work done, but ${job.branch} changes nothing.`, false);
    return;
  }
  // The revision the queue sent back is never handed to it again: the implementor's fix round comes first.
  const head = job.sentBack ? await headOf(ctx, job) : null;
  if (head && head === job.sentBack) {
    job.resumeWith ??= "The merge queue sent this revision back. Fix what it found and commit.";
    next(ctx, job, "implement", `${job.branch} is still at ${head.slice(0, 7)}, the revision the merge queue sent back; it is not handed to the queue again. Next: the implementor fixes it.`);
    return;
  }
  // A person reviews the approved revision first, when anything asks for it and nobody approved that revision yet (#462).
  const why = personReviewWhy({
    setting: reviewSettings(ctx.config), files: paths, labels: (item ?? ctx.deps.store.get<WorkItem>(job.item))?.labels ?? [],
    ...(job.review?.person ? { reviewerSays: job.review.person } : {}), ...(job.personAsked ? { askedCriterion: job.personAsked } : {}),
  });
  // The queue takes the branch as it is: only the revision the reviewer approved goes to it, and a person reviews (and approves) that one.
  // Whatever asked for this hand-over (an answer, a retry, a job rebuilt from its log, a level raised since), a change no reviewer
  // approved (#591) and a commit since the approval (a push, a turn; #482) go to review first.
  const now = head ?? (await headOf(ctx, job));
  const unapproved = notApproved(job, now);
  if (unapproved !== null || now === null) {
    if (now !== null) job.head = now;
    delete job.personApproved;
    const goes = why.length > 0 ? `A person reviews ${job.branch} before the merge queue` : `Only the revision the reviewer approved goes to the merge queue`;
    return next(ctx, job, "review", `${goes}, but ${unapproved}. Next: review.`);
  }
  // Commits pushed to the branch that it lacks here would be left out of the merge without a word (#619): newer ones are brought in by the
  // next review's start, and for those it could not merge in a person is asked. Only their Merge queue pick on that question leaves
  // them out; an Approve is for the revision they were shown.
  let pushed: Awaited<ReturnType<typeof pushedAhead>>;
  try {
    pushed = await pushedAhead(ctx, job);
  } catch (error) {
    if (changedSince(ctx, job)) return;
    oweHandOver(job);
    return waitForRemote(ctx, job, errorText(error));
  }
  if (changedSince(ctx, job)) return;
  if (pushed?.since) return next(ctx, job, "review", `${ctx.config.remote}/${job.branch} has commits, up to ${pushed.head.slice(0, 7)}, that no reviewer has seen. Next: review.`);
  if (pushed && pushed.head !== job.leftOut) {
    const theirs = `${ctx.config.remote}/${job.branch}`;
    job.apartAsked = true;
    return park(ctx, job, { as: "escalated", retry: "hand-over" }, `The reviewer approved ${job.branch} at ${now.slice(0, 7)}, but ${theirs} (at ${pushed.head.slice(0, 7)}) has commits that this branch lacks. They were not merged in when the review started (most likely they conflict, or ${ctx.config.remote} could not be read then), so the merge would leave them out. Answer here to keep them: the implementor merges them in, and the result is reviewed again. To leave them out, pick Merge queue.`);
  }
  if (why.length > 0 && (job.personApproved === undefined || job.personApproved !== job.reviewedHead)) {
    const at = job.reviewedHead ? ` at ${job.reviewedHead.slice(0, 7)}` : "";
    return park(ctx, job, "needs-review", `The reviewer approved ${job.branch}${at}. A person reviews it before the merge queue: ${why.join("; ")}. Approve, or write findings for the implementor.`);
  }
  if (!mergeQueueOn(ctx.deps.store)) {
    // The session is over: the tick hands it over by itself once the merge queue is resumed, and settles nothing again meanwhile.
    oweHandOver(job);
    ctx.commit("orchestrator.merge_queue_paused", `The merge queue is paused: ${job.branch} is not handed to the queue now; it is when the merge queue is resumed.`, refKey(job.item));
    return;
  }
  const moved = await handOverToQueue(ctx, job, now);
  if (moved === undefined) return;
  // A commit made since the check above.
  job.head = moved;
  delete job.personApproved;
  return next(ctx, job, "review", `Only the revision the reviewer approved goes to the merge queue, but ${notApproved(job, moved)}. Next: review.`);
}

/** Why the change may not go to the merge queue with its branch at `head` (null when that cannot be read), or null when the reviewer approved exactly that revision. */
function notApproved(job: Job, head: string | null): string | null {
  if (head === null) return `${job.branch} could not be read`;
  if (!job.review || job.reviewedHead === undefined) return `no reviewer has seen ${job.branch}`;
  if (head !== job.reviewedHead) return `${job.branch} is at ${head.slice(0, 7)}, not at the revision the reviewer approved (${job.reviewedHead.slice(0, 7)})`;
  return passes(job.review) ? null : "its review did not approve it";
}

/**
 * Main holds the revision the reviewer approved already: the merge queue merged it and its notice was lost with the store, or a person
 * merged it. It is merged, whoever put it there (recover.ts), so it is not handed over again: the Item closes as after a merge (#268).
 * True when it did.
 */
async function reviewedOnMain(ctx: Context, job: Job): Promise<boolean> {
  if (!job.reviewedHead || job.review?.verdict !== "approve") return false;
  const { runner } = ctx.deps;
  const main = ctx.config.mainBranch;
  let tip: string;
  try {
    const head = await runner.head(job.branch);
    if (head !== job.reviewedHead) return false;
    tip = (await runner.fetchMain(job.branch)).main;
    if ((await runner.contains(job.branch, head, tip)) !== true) return false;
  } catch {
    return false;
  }
  const head = job.reviewedHead;
  const key = refKey(job.item);
  markMerged(job, head);
  ctx.commit("orchestrator.merged", `${job.branch} is on ${main} of ${ctx.config.remote} as ${head.slice(0, 7)} already, the revision the reviewer approved: it is merged, and not handed over again.`, key, { sha: head, main: tip, by: "found" });
  await logLine(ctx, job.item, "merged", { sha: head, target: main }, `${job.branch} merged to ${main} as ${head.slice(0, 7)}.`);
  await closeMerged(ctx, job, head);
  return true;
}

/** The branch's head, or null when it cannot be read. */
async function headOf(ctx: Context, job: Job): Promise<string | null> {
  try {
    return await ctx.deps.runner.head(job.branch);
  } catch {
    return null;
  }
}

/**
 * Whether the remote's branch holds the work: `pushed`, `here` (only this machine has it), `apart` (the remote's branch has commits this
 * one lacks, so a plain push is refused), or `unread`. `uncommitted`: the commit of what the worktree held was refused. `retried`: Scope
 * Soup tries the push again.
 */
export type BranchStanding = { is: "pushed" | "here" | "apart" | "unread"; uncommitted?: true; retried?: true };

/**
 * Where a branch handed to a person is, and what they do to merge it (#598). Every machine's board shows it, so a path names its machine,
 * and what may change later says when it was so.
 */
export function whereIsIt(standing: BranchStanding, on: { remote: string; branch: string; machine: string; repo: string | null }): string {
  const { remote, branch, machine, repo } = on;
  const merge = "open a pull request from it, or merge it by hand.";
  if (standing.is === "pushed") return `${branch} is on ${remote}. To get it merged, ${merge}`;
  const at = `on ${machine}, ${repo ? `in the clone ${repo}` : "in one of the pool's clones (the Item's record there says which)"}`;
  const push = `on ${machine}, ${repo ? `run: git -C "${repo}" push ${remote} ${branch}` : `run in that clone: git push ${remote} ${branch}`}`;
  const more = `${standing.uncommitted ? " Some of it is not committed, as the commit was refused: commit it there first." : ""}${standing.retried ? " Scope Soup there tries again to push it." : ""}`;
  if (standing.is === "apart") return `When this was written ${remote} had commits on ${branch} that the work ${at}, does not have, so a plain push of it is refused.${more} To get it merged, bring the two together there and push the branch. Then ${merge}`;
  if (standing.is === "unread") return `The branch is ${at}. Whether it is on ${remote} too could not be read when this was written.${more} To get it merged, ${merge} If ${remote} does not have it, first, ${push}`;
  return `When this was written ${remote} did not have the work, which was only ${at}.${more} To get it merged, first, ${push} Then ${merge}`;
}

/**
 * Whether the remote has the job's branch as it is here, for what a person is told. Where work is shared, what only this machine has is
 * pushed first, so that the words are true when they are read (`park` pushes only after it has told).
 */
async function branchStanding(ctx: Context, job: Job): Promise<BranchStanding> {
  const more: Omit<BranchStanding, "is"> = {};
  if (!changedSince(ctx, job) && (await hasLocalWork(ctx, job))) {
    job.unpushed ??= { owed: true };
    const failed = await saveWork(ctx, job, keptMessage(job));
    if (failed?.text.startsWith(COMMIT_REFUSED)) more.uncommitted = true;
    if (failed && !failed.final) more.retried = true;
  }
  const { runner } = ctx.deps;
  try {
    if (!runner.pushedHead) return { is: "unread", ...more };
    const there = await runner.pushedHead(job.branch);
    if (there === null) return { is: "here", ...more };
    const here = await runner.head(job.branch);
    if ((await runner.contains(job.branch, here, there)) === true) return more.uncommitted ? { is: "here", ...more } : { is: "pushed" };
    return { is: (await runner.contains(job.branch, there, here)) === true ? "here" : "apart", ...more };
  } catch {
    return { is: "unread", ...more };
  }
}

/** A link to a pull request the session says it opened: an http(s) URL with no spaces, as it gave it. */
export function pullRequestIn(merged: string | undefined): string | null {
  const text = merged?.trim();
  return text && text.length <= 300 && /^https?:\/\/[^\s<>"'`]+$/.test(text) ? text : null;
}

/**
 * Levels 2 and 3: the implementor said it is done, and at these levels it merges the change itself the way the
 * project's CLAUDE.md says, or opens a pull request. Scope Soup does not take its word: it fetches the remote's main, and the Item
 * is done when main contains the branch head (`merged` is written as a merge writes it). A pull request named in the answer
 * is a hand-over with that link. Anything else is parked for a person with the reason, so nothing is lost silently.
 * After a person's answer to that (`askedBy`), a branch still not merged goes on as the level says (`afterAnswer`).
 */
async function sessionMerged(ctx: Context, job: Job, item: WorkItem | null, askedBy?: string): Promise<void> {
  await settleSessionMerge(ctx, job, item, askedBy, "at-this-level");
}

/**
 * The implementor merged although the level now is one where it only commits (the level was raised while it worked): when the
 * remote's main holds what it merged, the Item is done as after a level 2 merge. Returns false, with nothing written, when
 * it cannot be shown, so the answer is settled as the level says.
 */
async function mergedUnderEarlierLevel(ctx: Context, job: Job, item: WorkItem | null, allowed: boolean): Promise<boolean> {
  return settleSessionMerge(ctx, job, item, undefined, allowed ? "at-its-start" : "never");
}

/**
 * What an implement session told to commit and stop merged to main before a person's pick reached it (#485): the pick drops its result,
 * but not the merge, which a person is told of as any untold merge (#169). The head main holds, new since the round began; null
 * when there is none, when the session was allowed to merge, or when it cannot be read (the pick then goes on as it was).
 */
export async function mergedBeforePick(ctx: Context, job: Job, session: Pick<Session, "role" | "mainAtStart">): Promise<string | null> {
  return job.sessionStart?.mayMerge === false ? mergedItself(ctx, job, session) : null;
}

/**
 * The head of the Item's branch, when the remote's main has it now and did not have it when this implement session's round began: its work
 * is merged. Null otherwise, and when git cannot say.
 */
export async function mergedItself(ctx: Context, job: Job, session: Pick<Session, "role" | "mainAtStart">): Promise<string | null> {
  // A Triage pick rebuilt the job: the session's own record says where main was when it began.
  const base = job.roundBase ?? session.mainAtStart ?? job.base;
  if (session.role !== "implement" || !base) return null;
  const { runner } = ctx.deps;
  try {
    const tip = (await runner.fetchMain(job.branch)).main;
    const head = await runner.head(job.branch);
    if ((await runner.contains(job.branch, head, base)) === true) return null;
    return (await runner.contains(job.branch, head, tip)) === true ? head : null;
  } catch {
    return null;
  }
}

/** Parks the job as escalated for what its implementor merged untold (`mergedBeforePick`), in place of the pick that dropped its result. */
export async function escalateMergeBeforePick(ctx: Context, job: Job, merged: string, by: string, to: string): Promise<void> {
  const main = ctx.config.mainBranch;
  // The restart lines in the log now came before this park, so they do not make it out of date while its question is owed (`outOfDate`, #651).
  const item = ctx.deps.store.get<WorkItem>(job.item);
  if (item) job.restarts = restartLines(item);
  await park(
    ctx, job, "escalated",
    `The implementor merged ${job.branch} to ${main} (${ctx.config.remote}/${main} contains ${merged.slice(0, 7)}) although its instructions said to commit and stop, not to merge, and its session was over before ${by}'s pick of ${to} reached it. The change is on ${main} without the review or the merge queue's check. Look at it; close the Item if it is fine, pick ${to} again, or answer here to have it looked at again.`,
  );
}

/**
 * `mayMerge`: the level the session was allowed to merge at. When that is not the level now, the Item is only finished (or, for a session
 * that was never to merge, parked) if main holds the merge; otherwise it returns false and writes nothing.
 */
async function settleSessionMerge(ctx: Context, job: Job, item: WorkItem | null, askedBy: string | undefined, mayMerge: "at-this-level" | "at-its-start" | "never"): Promise<boolean> {
  const late = mayMerge !== "at-this-level";
  const { runner } = ctx.deps;
  const key = refKey(job.item);
  const main = ctx.config.mainBranch;
  const name = `${ctx.config.remote}/${main}`;
  const said = job.implement?.mergedAs;
  let tip: string;
  let head: string;
  let contains: boolean | null;
  let onBase: boolean | null = false;
  let squash: string | null = null;
  // Without a base or an approved revision, the branch here may lack the revision the log names (`job.head`). "merged-elsewhere": main has
  // it, so it is the head read. "not-the-work": main lacks it too (#354).
  let branchHere: "the-work" | "merged-elsewhere" | "not-the-work" = "the-work";
  // A merge found after the fact is this round's: its head is new since the round's session started.
  const base = late ? (job.roundBase ?? job.base) : job.base;
  try {
    tip = (await runner.fetchMain(job.branch)).main;
    head = await runner.head(job.branch);
    contains = await runner.contains(job.branch, head, tip);
    // Only where nothing else tells the job's work: no base (which a rebased head is compared against) and no approved revision.
    const named = base === undefined && job.reviewedHead === undefined ? job.head : undefined;
    if (named !== undefined && named !== head && (await runner.contains(job.branch, named, head)) !== true) {
      // Main has the named revision: that is the merge, whatever the branch here holds (no revision is written from the branch here).
      if ((await runner.contains(job.branch, named, tip)) === true) {
        head = named;
        contains = true;
        branchHere = "merged-elsewhere";
      } else branchHere = "not-the-work";
    }
    if (base) onBase = await runner.contains(job.branch, head, base);
    // Main does not contain the head, but the session names a commit: a squash merge, when that commit is on main, new since the
    // work started, and carries the branch's files as the head has them.
    if (contains !== true && said && base && onBase !== true && runner.squashed) squash = await runner.squashed(job.branch, said, base, head, tip);
  } catch (error) {
    if (late) return false;
    await park(ctx, job, { as: "escalated", retry: "hand-over" }, `The implementor said ${job.branch} is done, but Scope Soup could not read whether ${name} contains it: ${errorText(error)} Answer here to look again.`);
    return true;
  }
  // A branch here made at a newer main for a step of this machine's, which the hand-over could not move to the work (it is checked out
  // in a worktree, or has commits of its own): on main, but not the work, so no merge; and no revision is written from it (#354).
  if (branchHere === "not-the-work") {
    if (late) return false;
    await park(ctx, job, { as: "escalated", retry: "hand-over" }, `The implementor said ${job.branch} is done, but ${job.branch} here (at ${head.slice(0, 7)}) does not hold its work, revision ${job.head!.slice(0, 7)}, which ${name} does not contain either. The branch here could not be moved to it: it is checked out in a worktree, or has commits of its own. Free it, and answer here to look again.`);
    return true;
  }
  // The head was in main before the work started: nothing was committed, whatever the answer says.
  if (onBase === true) {
    if (late) return false;
    await failed(ctx, job, `The implementer reported the work done, but ${job.branch} has no commits over ${name} as it was when the work started (${base!.slice(0, 7)}).`);
    return true;
  }
  // Without a base, only the revision the reviewer approved is this job's work: a job rebuilt from the log on a machine whose branch
  // lacks the work (only on the machine that made it) finds the branch still at main, which is no merge (as a person's merge, #299).
  const ownHead = base !== undefined || job.reviewedHead === undefined || head === job.reviewedHead;
  const merged = contains === true && ownHead ? head : squash;
  if (late && !merged) return false;
  if (merged && mayMerge === "never") {
    // Its instructions said to commit and stop: a merge nobody reviewed, or at level 4 one the merge queue's check never saw.
    await park(
      ctx, job, "escalated",
      `The implementor merged ${job.branch} to ${main} (${name} contains ${merged.slice(0, 7)}) although its instructions said to commit and stop, not to merge (its session started at level ${job.sessionStart?.level ?? "?"}; the level is ${ctx.config.level} now). The change is on ${main} without the review or the merge queue's check. Look at it; close the Item if it is fine, or answer here to have it looked at again.`,
    );
    return true;
  }
  if (branchHere === "the-work") await writeRevision(ctx, job);
  if (merged) {
    markMerged(job, merged);
    const how = contains === true
      ? `${name} at ${tip.slice(0, 7)} contains its head ${head.slice(0, 7)}`
      : `${name} at ${tip.slice(0, 7)} contains ${merged.slice(0, 7)}, a squash of its head ${head.slice(0, 7)} (the same files, new since ${base!.slice(0, 7)})`;
    ctx.commit(
      "orchestrator.merged",
      `${job.branch} is merged: ${how}. The implementing session merged it${late ? ` under the level its session started with (started at level ${job.sessionStart?.level ?? "?"}, the level is now ${ctx.config.level})` : ""}${said ? ` (it says: ${clipText(said, 200)})` : ""}.`,
      key, { sha: merged, main: tip, by: "session", ...(contains === true ? {} : { squashed: head }) },
    );
    await logLine(ctx, job.item, "merged", { sha: merged, target: main }, `${job.branch} merged to ${main} as ${merged.slice(0, 7)}.`);
    await park(ctx, job, "queued", `Merged to ${main} by the implementing session: ${name} contains ${merged.slice(0, 7)}.`);
    await closeMerged(ctx, job, merged);
    return true;
  }
  const pr = pullRequestIn(said);
  if (pr) {
    await park(ctx, job, "handed-over", `The implementing session opened a pull request instead of merging: ${pr} . ${name} does not contain ${job.branch} yet; merging the pull request is a person's call.`);
    return true;
  }
  if (askedBy) {
    afterAnswer(ctx, job, name, askedBy);
    return true;
  }
  const standing = await branchStanding(ctx, job);
  const where = whereIsIt(standing, { remote: ctx.config.remote, branch: job.branch, machine: ctx.config.machineName, repo: itemRepository(ctx.deps.store, ctx.config, job.item) });
  await park(
    ctx, job, { as: "escalated", retry: "hand-over" },
    `The implementor said the work is done, but ${name} (at ${tip.slice(0, 7)}) does not contain ${job.branch} (at ${head.slice(0, 7)}), and its answer names no pull request${said ? ` (it said: ${clipText(said, 200)})` : ""}. The change is not lost: ${where} Answer here once it is merged, and Scope Soup looks again.`,
  );
  return true;
}

/**
 * A person answered the escalation of a change the implementor said is done and did not merge, and main still does not contain it.
 * At level 2, and at level 3 once the reviewer approved, the implementor merges: its own session is resumed with the answer (the
 * person's answers go with the message). At level 3 before an approval (it was built at level 2), review comes first.
 */
function afterAnswer(ctx: Context, job: Job, name: string, askedBy: string): void {
  const what = `${name} does not contain ${job.branch} yet, and ${askedBy} answered`;
  if (ctx.config.level === 3 && !mergeApproved(job)) {
    next(ctx, job, "review", `${what}. At level 3 a reviewer looks at the change before it is merged. Next: review.`);
    return;
  }
  backToImplementor(
    ctx, job,
    `A person answered your question about merging; their answer is below. Do as it says, then merge it to ${ctx.config.mainBranch} and push the way CLAUDE.md says (or open a pull request if it says so).`,
    `${what}. At level ${ctx.config.level} the implementor merges it. Next: the implementor's own session goes on with the answer.`,
  );
}

/**
 * Level 2 and a job at the review step (the level was lowered while it waited for a reviewer): nobody reviews at level 2, and the
 * implementor merges. Its own session is resumed to merge it, as level 2 does after a build.
 */
export async function reviewOffAtLevel2(ctx: Context, job: Job): Promise<void> {
  // Nothing committed (#386): there is nothing to merge, and nobody checks it, so a person does.
  if (job.nothingLeft) return parkNothing(ctx, job, `Nothing to change: the implementor found nothing left to do, and the project is at level 2, where nobody reviews that. It said: ${job.nothingLeft.summary} If that is right, close the Item; answer here to have it try again.`);
  backToImplementor(
    ctx, job,
    `Nobody reviews at this level now. If the work is done, merge it to ${ctx.config.mainBranch} and push the way CLAUDE.md says (or open a pull request if it says so).`,
    `${job.branch} waited at the review step, but the project is at level 2, where nobody reviews and the implementor merges. Next: the implementor's own session merges it.`,
  );
}

/**
 * A change that waits in the merge queue when the level is lowered below 4 (to 2 or 3): Scope Soup merges nothing below level 4, so
 * it leaves the queue and the implementor's own session merges it, as after an approval at level 3. Left parked, it would wait for a
 * queue that is not driven.
 */
export function queueOffBelowLevel4(ctx: Context, job: Job): void {
  const was = job.queued;
  release(job);
  delete job.queued;
  backToImplementor(
    ctx, job, APPROVED,
    `${job.branch}${was ? ` (${was.slice(0, 7)})` : ""} waited in the merge queue, but the project is at level ${ctx.config.level} now, where Scope Soup merges nothing and the implementor merges. It leaves the queue. Next: the implementor's own session merges it.`,
    { merge: true },
  );
}

/** The merging failed in a way the change itself must fix: back to the implementor with the reason, within the review rounds. */
export async function sendBack(ctx: Context, job: Job, finding: string, what: string, failure?: string): Promise<void> {
  const max = persistenceLimits(ctx.config.settings.persistence.value).maxFixRounds;
  if (job.fixRounds >= max) {
    await park(ctx, job, "escalated", `${what} after ${plural(job.fixRounds, "round")} back to the implementor; the limit is ${max}. Nothing was pushed. ${finding}`);
    return;
  }
  // The same failing check (or conflict) as at the merge before: the same failure twice in a row ends the run.
  if (failure && job.mergeFailure === failure) {
    await park(ctx, job, "escalated", `${what}, the same failure as at the merge before. The same failure twice in a row ends the run. Nothing was pushed. ${finding}`);
    return;
  }
  if (failure) job.mergeFailure = failure;
  // The change goes back to its implementor: no hand-over is owed until a new revision is reviewed. A person's pick of the merge
  // queue was for the revision it sent back; what comes next goes as the level says.
  handOverTaken(job);
  pickDone(job, "merge-queue", "in-review");
  job.fixRounds++;
  job.review = { verdict: "changes", findings: [{ severity: "must", text: finding }] };
  backToImplementor(ctx, job, `Merging failed: ${finding}\nFix it and commit.`, `${what}; nothing was pushed. Next: the implementor fixes it, round ${job.fixRounds} of ${max}.`);
}

const clipText = (text: string, chars: number): string => (text.length > chars ? `${text.slice(0, chars - 3)}...` : text);

/** A `revision` line when the branch has a new head, through the outbox where Scope Soup keeps the log (`logLine`). Needs the runner's `head`. */
async function writeRevision(ctx: Context, job: Job): Promise<void> {
  const { runner } = ctx.deps;
  await ctx.act("write the revision to the item's log", refKey(job.item), async () => {
    const sha = await runner.head(job.branch);
    if (sha === job.head || changedSince(ctx, job)) return;
    job.head = sha;
    await logLine(ctx, job.item, "revision", { sha, branch: job.branch }, `${job.branch} is at a new revision, ${sha.slice(0, 7)}.`);
  });
}

/**
 * One review role's verdict (#463): a `reviewer` line on the revision it read, and its drafts, kept on the job, filed under the role and
 * definition the session ran as (the one reviewer's, when roles came in the settings while it ran). While a present role has none on that
 * revision the review step goes on with the next role, and undefined is returned; then the round's one verdict (`combineReviews`) goes on
 * as a single reviewer's. With the roles gone from the settings, a role's `must` findings are the review; an approval alone is not, and
 * the one reviewer reviews.
 */
async function reviewerDone(ctx: Context, job: Job, session: Session, own: ReviewAnswer): Promise<ReviewAnswer | undefined> {
  const roles = reviewRoles(ctx.config);
  const name = session.reviewer ?? "";
  // The head this role read (a catch-up may have moved it, #282); an empty branch's check that nothing is left has none.
  const nothing = job.nothingLeft !== undefined && (await emptyBranch(ctx, job)) !== null;
  if (!nothing) await writeRevision(ctx, job);
  if (changedSince(ctx, job)) return undefined;
  const head = job.head ?? "";
  // It approves another revision than the branch is at now: that one was not reviewed (#612).
  const outrun = !nothing && passes(own) && job.head !== session.headAtStart;
  const key = session.reviewerKey ?? "";
  if (name && !(outrun && session.headAtStart === undefined)) {
    await ctx.act("write the reviewer's verdict to the item's log", refKey(job.item), async () => {
      const sha = (outrun ? session.headAtStart : job.head) ?? (await ctx.deps.runner.head(job.branch));
      if (changedSince(ctx, job)) return;
      await logLine(ctx, job.item, "reviewer", { sha, reviewer: name, focus: key, ...reviewFields(own), ...(session.model ? { model: session.model } : {}), ...(job.personAsked ? { criterion: job.personAsked } : {}) }, `The ${name} review of ${sha.slice(0, 7)} ${passes(own) ? "passed" : "asks for changes"}.`);
    });
    if (changedSince(ctx, job)) return undefined;
  }
  await keepDrafts(ctx, job, "reviewer", own.drafts);
  if (changedSince(ctx, job)) return undefined;
  if (outrun) {
    await reviewAgain(ctx, job, session);
    return undefined;
  }
  const { drafts: _kept, ...verdict } = own;
  job.reviewers = [...(job.reviewers ?? []).filter((each) => each.head === head && !(each.role === name && each.key === key)), { role: name, key, head, review: verdict, ...(job.personAsked ? { asked: job.personAsked } : {}) }];
  const said = `The ${name || "one reviewer's"} review ${passes(own) ? "approves" : `asks for changes (${plural(own.findings.length, "finding")})`}`;
  if (roles.length === 0) {
    const combined = combineReviews([], job.reviewers, head);
    delete job.reviewers;
    if (combined.findings.length > 0) return combined;
    next(ctx, job, "review", `${said}, but the review roles were taken out of the settings while it ran: one role's approval is not the review. Next: the review.`);
    return undefined;
  }
  const left = reviewersLeft(ctx.config, job);
  if (left.length > 0) {
    next(ctx, job, "review", `${said}. Next: the ${left[0]!.name} review, ${roles.length - left.length} of ${roles.length} reviewers done.`);
    return undefined;
  }
  const combined = combineReviews(roles, job.reviewers, head);
  // Each role judged the criterion it was asked when it started: the round counts as asked one only when all were asked the same (#482).
  const asked = roundAsked(roles, job.reviewers, head);
  if (asked === undefined) delete job.personAsked;
  else job.personAsked = asked;
  delete job.reviewers;
  return combined;
}

/**
 * The head of the pushed branch when it has commits the branch here lacks, and whether they came `since` the review started (since the
 * last review, without a session). Those there before could not be merged in at its start (#282). After a review, a remote that
 * cannot be read holds nothing back, as the hand-over looks again; there (no session) it throws `RemoteUnread`.
 */
async function pushedAhead(ctx: Context, job: Job, session?: Session): Promise<{ head: string; since: boolean } | null> {
  try {
    const { runner } = ctx.deps;
    const there = (await runner.pushedHead?.(job.branch)) ?? null;
    if (there === null || (await runner.contains(job.branch, there, await runner.head(job.branch))) === true) return null;
    return { head: there, since: there !== (session ? session.pushedAtStart : job.apart) };
  } catch (error) {
    // Where work is not shared, no other machine goes on with it, and nothing waits for the remote.
    if (!session && ctx.deps.actions.claims && error instanceof RemoteUnread) throw error;
    return null;
  }
}

/**
 * The branch moved while the reviewer worked, so its approval is not for what is on the branch now (#612): the change is reviewed again. A
 * branch that moves during every review (a reviewer that commits although it is told to change nothing) goes to a person once it was
 * reviewed again as often as the limit of attempts says.
 */
async function reviewAgain(ctx: Context, job: Job, session: Session, pushed?: string): Promise<void> {
  const from = session.headAtStart;
  const what = `the reviewer approved ${from ? from.slice(0, 7) : "a revision that is not known"}, and ${job.branch} ${pushed ? `on ${ctx.config.remote} has other commits, up to ${pushed.slice(0, 7)}` : job.head ? `is at ${job.head.slice(0, 7)} now` : "moved"}`;
  const times = (job.movedInReview ?? 0) + 1;
  const max = persistenceLimits(ctx.config.settings.persistence.value).maxAttempts;
  if (times > max) {
    delete job.movedInReview;
    return parkToRepeat(ctx, job, `Commits came to ${job.branch} during ${plural(times, "review")} in a row, and it was reviewed again ${plural(max, "time")}, the limit. Last: ${what}. See who commits there (the reviewer is told to change nothing), and answer here to have it reviewed again.`);
  }
  job.movedInReview = times;
  return next(ctx, job, "review", `A commit came during the review: ${what}. Next: review of the branch as it is now.`);
}

/** A review's verdict as its log line has it: pass or fail, and its findings marked `[must]` or `[should]`. */
function reviewFields(answer: ReviewAnswer): { verdict: "pass" | "fail"; findings: string[]; person?: string } {
  // The `must` findings first, so a clipped line (20 here, and a host's own limit) keeps them.
  const ordered = [...answer.findings.filter((finding) => finding.severity === "must"), ...answer.findings.filter((finding) => finding.severity !== "must")];
  const findings = ordered.slice(0, 20).map((finding) => clipText(`[${finding.severity}]${finding.file ? ` ${finding.file}:` : ""} ${finding.text}`, 600));
  return { verdict: passes(answer) ? "pass" : "fail", findings, ...(answer.person ? { person: clipText(answer.person, 600) } : {}) };
}

/** A `review` line on the head the reviewer saw, as `writeRevision`; a round of roles (#463) names no model, each `reviewer` line has its own. */
async function writeReview(ctx: Context, job: Job, answer: ReviewAnswer, byRoles: boolean): Promise<void> {
  const { runner } = ctx.deps;
  await ctx.act("write the review to the item's log", refKey(job.item), async () => {
    const sha = job.reviewedHead ?? (await runner.head(job.branch));
    if (changedSince(ctx, job)) return;
    const fields = reviewFields(answer);
    // The reviewer's word on a person's review criterion (#462) goes with it, so a machine without the store reads it back.
    await logLine(ctx, job.item, "review", { sha, ...fields, ...(byRoles ? {} : { model: ctx.config.roles.review.model }), ...(job.personAsked ? { criterion: job.personAsked } : {}) }, `The review of ${sha.slice(0, 7)} ${fields.verdict === "pass" ? "passed" : "asks for changes"}.`);
  });
}

/**
 * A `session` line when a session is over: what it was, how it ended, and `next`, the step the
 * item goes to now (none when it is parked or only its hand-over is owed). A restart reads `next` back.
 */
async function writeSession(ctx: Context, job: Job, session: Session, record: SessionResultRecord): Promise<void> {
  const after = ctx.jobs[refKey(job.item)];
  const output = (typeof record.output === "object" && record.output !== null ? record.output : {}) as Record<string, unknown>;
  const triage = session.role === "triage" && session.status === "succeeded" && typeof output.ready === "boolean";
  const summary =
    // An answer refused for its markup: the markup is not written to the host.
    typeof output.summary === "string" && hasMarkup(output.summary) ? "The answer had tool-call markup inside its summary and was not taken."
    : typeof output.summary === "string" && output.summary.trim() ? output.summary
    : typeof output.verdict === "string" ? `${output.verdict}, ${plural(Array.isArray(output.findings) ? output.findings.length : 0, "finding")}`
    : triage ? triageWords(output)
    // A failed setup's line says where and how, never its output (it is on the board, on this machine).
    : session.setupFailed ? setupHostText(ctx, session)
    : session.endReason ?? "";
  const fields: Record<string, unknown> = {
    role: session.role,
    // Which review role it was (#463): the Rounds table shows each reviewer's row.
    ...(session.reviewer ? { reviewer: session.reviewer } : {}),
    ...(session.model ? { model: session.model } : {}),
    outcome: session.status,
    summary: clipText(summary, 4000),
    ...(session.finishedAt ? { durationMs: Math.max(0, Date.parse(session.finishedAt) - Date.parse(session.startedAt)) } : {}),
    // The session, which links the step to its cost, stream and chat; and the cost, for a machine whose store lacks it.
    sessionId: session.ref.id,
    ...(typeof session.costUsd === "number" && Number.isFinite(session.costUsd) ? { costUsd: Math.round(session.costUsd * 10_000) / 10_000 } : {}),
  };
  if (triage) fields.ready = output.ready;
  // The triage's links, for the next sessions' `{{history}}` (#176).
  const links = triage && Array.isArray(output.links) ? linkWords(output.links) : [];
  if (links.length > 0) fields.links = links;
  // The paths it named, so another machine's same-files wait reads them while this machine holds the Item (#296).
  const paths = triage && Array.isArray(output.paths) ? output.paths.filter((path): path is string => typeof path === "string" && path.trim() !== "").slice(0, 50).map((path) => clipText(path, 300)) : [];
  if (paths.length > 0) fields.paths = paths;
  if (after && stepOf(phaseOf(after)) !== null) fields.next = stepAt(after);
  // The implementor is to merge what the review approved: a machine that goes on from the log merges it too (#437).
  if (after && fields.next === "implement" && mergeApproved(after)) fields.merge = true;
  if (output.size === "small" || output.size === "medium" || output.size === "large") fields.size = output.size;
  // A person's restart before it holds until a session line follows it (#277). Where Scope Soup keeps the log (meta branch) the line goes
  // through the outbox: owed until it is read back, and counted meanwhile, so the restart does not drop the job; a restart that came after
  // it was owed drops the line, and the job goes as out of date (#337 step 3). On an issue host the line is a comment, written directly.
  const key = refKey(job.item);
  if (!ctx.deps.actions.keepsLog) {
    await ctx.act("write the session to the item's log", key, () => ctx.deps.actions.appendLog(job.item, "session", fields));
    return;
  }
  const written = await writeLine(ctx, job.item, "session", fields, `${job.item.id}'s ${session.role} session ended (${session.status}).`);
  // One the host refuses for good while a person's restart is in force parks the job for a person at once: otherwise the restart drops
  // the job, the step runs again, its line is refused in turn, and so on for ever. With no restart in force the work goes on without it.
  const parkable = ctx.jobs[key];
  if (!written || !parkable || !(parkable.at.kind === "triage" || parkable.at.kind === "implement" || parkable.at.kind === "review") || sessionIdOf(parkable)) return;
  const stored = ctx.deps.store.get<WorkItem>(job.item);
  const read = stored ? withOutbox([stored], loadOutbox(ctx.deps.store), ctx.jobs)[0] : undefined;
  if (!read || !restartedSince(read)) return;
  const refused = written.refused;
  const reason = logFull(refused) ? "The Item's log is full (size cap): Scope Soup can't record more work on it. Close it (or move the work to a new Item)."
    : formatRefusal(refused) ? `The meta branch's format refuses this Scope Soup's writes (${errorText(refused)}): upgrade Scope Soup on this machine, then answer.`
    : `Scope Soup's session line could not be written to ${job.item.id}'s log: ${errorText(refused)} The work does not go on until a person looks at the log.`;
  await park(ctx, parkable, "escalated", reason, { silent: true });
}

/** The meta branch's format refuses the write (newer than this Scope Soup's, or waiting for its migration): an upgrade passes it. */
const formatRefusal = (error: unknown): boolean => error instanceof Error && error.name === "RefusedWrite" && /^The meta branch(?:'s| is format)/.test(error.message);
/** The Item's log is at its size cap, or the line is over the host's limit. */
const logFull = (error: unknown): boolean => error instanceof TooLarge || (error instanceof Error && error.name === "RefusedWrite" && /would be over \d+ bytes/.test(error.message));

/** A triage's links as short lines: `blockedBy A-3: why`. Text from an agent: data. */
function linkWords(links: readonly unknown[]): string[] {
  return links.flatMap((each) => {
    if (typeof each !== "object" || each === null) return [];
    const link = each as Record<string, unknown>;
    if (typeof link.type !== "string" || typeof link.item !== "string") return [];
    const reason = typeof link.reason === "string" && link.reason.trim() ? `: ${link.reason.trim()}` : "";
    return [clipText(`${link.type} ${link.item}${reason}`, 300)];
  }).slice(0, 10);
}

/** A triage's verdict in a sentence, for its `session` line (its answer has no summary of its own). */
function triageWords(output: Record<string, unknown>): string {
  const size = typeof output.size === "string" ? `, ${output.size}` : "";
  const reason = typeof output.notReadyReason === "string" && output.notReadyReason.trim() ? ` ${output.notReadyReason.trim()}` : "";
  const asked = asTriage(output)?.decisions?.length ?? 0;
  const restructure = typeof output.restructure === "object" && output.restructure !== null ? output.restructure as Record<string, unknown> : {};
  const ops = Array.isArray(restructure.ops) ? restructure.ops as { op: "create" }[] : [];
  return [
    output.ready ? `Ready${size}.` : `Not ready${size}.${reason}`,
    ...(asked > 0 ? [`${asked} question${asked === 1 ? "" : "s"} for a person.`] : []),
    ...(ops.length > 0 ? [`Proposes a restructuring: ${opsWords(ops)}.`] : []),
  ].join(" ");
}

/** A failed setup as it may leave the machine: the folder and the outcome, without the output. */
function setupHostText(ctx: Context, session: Session): string {
  return setupFailedText(session.cwd ?? "the Item's workspace", session.setupOutcome ?? "it failed", ctx.config.machineName);
}

/** Called once for a job whose session is over. `main`: where the remote's main is, read right after the session. */
export async function settle(ctx: Context, job: Job, session: Session | null, record: SessionResultRecord, item: WorkItem | null, main?: string | null): Promise<void> {
  const { store } = ctx.deps;
  const key = refKey(job.item);
  const restarts = (): number => {
    const work = store.get<WorkItem>(job.item);
    return work ? restartLines(work) : 0;
  };
  const before = restarts();
  await settleStep(ctx, job, session, record, item, main);
  // A person's pick came before the result was saved: their job still names the session, whose result is then not taken (#451). Once it
  // was saved, the session has its line whatever a person did to the job since.
  if (!session || sessionIdOf(jobNow(store, ctx.jobs, key)) === session.ref.id) return;
  // A restart in the log since is not ended by the line of work from before it, as with a line owed then (#337).
  if (restarts() > before) return ctx.commit("orchestrator.line_dropped", `${job.item.id}'s ${session.role} session ended (${session.status}). It is not written to the Item's log: a person started the Item again since.`, key, { line: "session" });
  await writeSession(ctx, job, session, record);
}

/** A person changed the job since the tick took it: nothing more of its result is written or asked (#451). */
const changedSince = (ctx: Context, job: Job): boolean => jobNow(ctx.deps.store, ctx.jobs, refKey(job.item)) !== job;

async function settleStep(ctx: Context, job: Job, session: Session | null, record: SessionResultRecord, item: WorkItem | null, main?: string | null): Promise<void> {
  const key = refKey(job.item);
  // The session is over: what follows (parked, an owed hand-over, merged, the next step) is not beside a running one.
  endSession(job);
  if (!session) {
    await failed(ctx, job, "The session's record is missing from the store.");
    return;
  }

  if (session.status === "limit") {
    const notBefore = record.resumeAt ?? later(ctx.at, 30 * 60_000);
    wait(job, notBefore, session.agentSessionId);
    ctx.commit("orchestrator.limit", `The ${stepAt(job)} session was cut off by the usage limit. It is resumed after ${notBefore}.`, key, { notBefore });
    return;
  }
  if (session.status === "cancelled") {
    wait(job, later(ctx.at, CONTINUE_MS), session.agentSessionId);
    ctx.commit("orchestrator.interrupted", `The ${stepAt(job)} session was stopped (${session.endReason ?? "no reason recorded"}). It continues when work may start again; this is not counted as a failure.`, key);
    return;
  }
  // Left by an earlier run (Scope Soup restarted while it ran): the restart is not the step's failure, so the step starts again, up
  // to the attempts' limit in a row (a crash at every start ends with a person, not in a loop).
  if (session.orphaned) {
    job.orphanRestarts = (job.orphanRestarts ?? 0) + 1;
    const max = persistenceLimits(ctx.config.settings.persistence.value).maxAttempts;
    if (job.orphanRestarts >= max) {
      delete job.orphanRestarts;
      const reason = `The ${stepAt(job)} session was left by an earlier run of Scope Soup ${max} times in a row (${session.endReason ?? "no reason recorded"}): Scope Soup may be stopping while it runs. Answer here to start it again.`;
      ctx.commit("orchestrator.restart_limit", reason, key, { step: stepAt(job), restarts: max });
      await parkToRepeat(ctx, job, reason);
      return;
    }
    wait(job, later(ctx.at, CONTINUE_MS), session.agentSessionId);
    ctx.commit("orchestrator.interrupted", `The ${stepAt(job)} session was left by an earlier run of Scope Soup (${session.endReason ?? "no reason recorded"}). The step starts again; this is not counted as a failure.`, key);
    return;
  }
  delete job.orphanRestarts;
  // The setup failed, so no agent ran: the Item parked for a person with the setup's reason, not counted against the step.
  // The reason goes to the host (a comment, the item's log), so it never carries the setup's output (`setupHostText`).
  if (session.setupFailed) {
    await parkToRepeat(
      ctx, job,
      `${setupHostText(ctx, session)} This is the project's setup, not the agent's work, and it is not counted as a failed attempt. Fix the setup (setupCommand on the Settings page, or the setup script it runs) and answer here to try again.`,
    );
    return;
  }
  if (session.status !== "succeeded") {
    await failed(ctx, job, session.endReason ?? `The session ended as "${session.status}".`);
    return;
  }

  // Fields the model ran into a string as tool-call markup are taken out first; markup that is left makes the answer malformed.
  // The session line on the host is written from the same answer, so it never carries the markup.
  const repaired = recoverFields(record.output);
  if (repaired.recovered.length > 0) {
    record.output = repaired.value;
    ctx.commit("orchestrator.answer_repaired", `The ${stepAt(job)} answer had ${repaired.recovered.join(", ")} run into another field as tool-call markup; taken out and read as part of the answer.`, key, { fields: repaired.recovered });
  }

  // Closed while its session ran (a duplicate closed from another Item's answer, a restructuring accepted, closed on the host): the
  // Item's job closes on this tick, and nothing the session said is written, on this Item or on others.
  // Read again: another Item's answer earlier in this tick may have closed it.
  const now = ctx.deps.store.get<WorkItem>(job.item) ?? null;
  if (stepAt(job) === "triage" && (!now || !isOpenItem(now))) {
    endSession(job);
    // What is only here goes first, as for any job that goes with its worktree (#271; `pushBeforeGoing`).
    const failed = await pushBeforeGoing(ctx, job, `${job.item.id} was closed while its triage ran`);
    delete ctx.jobs[key];
    // A triage again on work that was built (a recheck) keeps its branch: commits on it are not Scope Soup's to throw away. A push that
    // failed keeps it too: it is owed. An abandoned Item's branch with work not on main is kept until a person says (#342).
    const judged = failed ? { kept: `its work could not be pushed (${failed.text}); the push is owed` } : now?.state === "abandoned" ? await closedBranch(ctx, now, job.branch) : now?.state === "done" ? await keptDone(ctx, job, await mergedHeads(ctx, job)) : { kept: await keptBranch(ctx, job) };
    const kept = judged.kept;
    ctx.commit("orchestrator.result_dropped", `${job.item.id} ${now ? `was ${now.duplicateOf ? `closed as a duplicate of ${now.duplicateOf.id}` : now.state}` : "left the store"} while its triage ran: the triage's result is dropped, nothing of it is written on ${job.item.id} or on other Items, and its job is closed.${kept ? ` Its branch ${job.branch} is kept: ${kept}.` : ""}`, key, { step: stepAt(job) });
    await ctx.act("remove the worktree", key, () => ctx.deps.runner.releaseWorkspace(job.workspace));
    if (!kept && !judged.deleted) await ctx.act("delete the branch", key, () => ctx.deps.runner.deleteBranch(job.branch, "localOnly" in judged && judged.localOnly ? { localOnly: true } : undefined));
    return;
  }

  if (stepAt(job) === "triage") {
    // A person's Triage pick (#156) was for this step.
    pickDone(job, "triage");
    const answer = asTriage(record.output);
    if (!answer) return failed(ctx, job, `The triage answer does not have the expected shape, has tool-call markup inside a string, or gives no reason for "not ready" or no question for "needs decision". The answer was: ${JSON.stringify(record.output ?? null).slice(0, 4000)}`);
    // An edit of another Item is on the text it had when this triage started: a text a person wrote since is not one triage has read. The
    // triaged Item's own comes when it parks (`parkRestructure`), after the rewrite.
    const read = job.triaging?.others ?? {};
    if (answer.restructure) answer.restructure.ops = answer.restructure.ops.map((op) => (op.op === "edit" ? { ...op, seen: read[op.item] ?? "" } : op));
    job.triage = answer;
    keepAboutOthers(ctx, job, "triage", answer.aboutOthers);
    await keepDrafts(ctx, job, "triage", answer.drafts);
    // What this triage saw, so it is taken again once that is out of date.
    const text = job.triaging?.text ?? (item ? triagedText(item) : undefined);
    if (text) job.triaged = triagedNow(text, item, ctx.deps.store.list<WorkItem>("work"), ctx.at, main, answer.links ?? [], job.triaging?.blockers);
    delete job.triaging;
    toTriage(job);
    // An answer with a rewrite goes through the rewrite loop. One without (from earlier) is settled as before.
    if (answer.rewrite !== undefined) return triage(ctx, job, answer, item);
    const [decision, ...more] = answer.decisions ?? [];
    // Every decision goes to a person, whatever the risk and whether a recommendation is given (core rule 5).
    // With several a person is asked all of them; only a single one is answered from a recorded answer.
    if (decision && more.length > 0) {
      const list = [decision, ...more];
      const text = `Triage found ${list.length} decisions for a person before the work can start: ${list.map((d, i) => `${i + 1}. ${d.question}`).join(" ")}`;
      return park(ctx, job, "needs-decision", text, { asks: { is: "questions", list } });
    }
    if (decision && !(await reuseAnswer(ctx, job, item, decision, "triage"))) {
      const text = `${decision.question} Options: ${decision.options.map(optionText).join(" | ") || "none given"}. Recommended: ${decision.recommendation || "nothing"}.`;
      return park(ctx, job, "needs-decision", text, { asks: { is: "question", decision } });
    }
    return afterTriage(ctx, job, answer);
  }

  if (stepAt(job) === "implement") {
    const answer = asImplement(record.output);
    // The implementor's own session: findings and merging failures resume it.
    if (session.agentSessionId) job.agentSession = session.agentSessionId;
    if (!answer) return failed(ctx, job, "The implementer's answer does not have the expected shape, or has tool-call markup inside a string.");
    // A person's Implement anyway (overruling triage) was for this step; what comes next goes as the level says.
    pickDone(job, "implement");
    job.implement = answer;
    // Set again below when it ends with nothing committed once more; a question, say, ends it.
    delete job.nothingLeft;
    // Done is the usual end here (it merged, and the host closed the Item). Closed as a duplicate while it worked: what it asked the
    // Item it duplicates goes with it, as a triage's would; drafts and questions about other Items stay.
    const partner = now?.state === "abandoned" ? now.duplicateOf : undefined;
    const about = (answer.aboutOthers ?? []).filter((entry) => {
      const other = partner && linkedItem(ctx, job.item, entry.item);
      if (!other || refKey(other.ref) !== refKey(partner!)) return true;
      ctx.commit("orchestrator.result_dropped", `${job.item.id} was closed as a duplicate of ${partner!.id} while its implementor worked: what it asked about ${partner!.id} is dropped.`, key, { step: stepAt(job), item: refKey(partner!) });
      return false;
    });
    keepAboutOthers(ctx, job, "implement", about);
    await keepDrafts(ctx, job, "implementor", answer.drafts);
    if (changedSince(ctx, job)) return;
    // The decisions it took itself go on the Item first, whether it finished or stopped to ask.
    if (answer.decisions?.length) await recordDecisions(ctx, job, answer.decisions);
    // Stopped without a question after a command was refused: a setting for a person, not a question.
    if (!answer.done && !answer.decision && record.denied?.length) return parkTools(ctx, job, "implementer", record.denied[0]!);
    if (!answer.done) return ask(ctx, job, "implementer", answer.decision, answer.summary, item, session.lastEventAt ?? session.finishedAt ?? ctx.at);
    // Level 2, or level 3 after the approval: the session merged it itself (or opened a pull request), so its branch may have no
    // commits over main any more. The hand-over looks at what it did.
    const merging = ctx.config.level === 2 || (ctx.config.level === 3 && mergeApproved(job));
    if (merging) {
      delete job.resumeWith;
      // An overturn that arrived while it worked goes back to it before the hand-over.
      if (overturnsBack(ctx, job)) return;
      return handOver(ctx, job, item);
    }
    // A round for the review's `should` findings (review.shouldFindings "fix") that committed nothing: the approved change goes on,
    // and the findings become a draft.
    if (shouldRoundOf(job)) {
      dropMark(job, "shouldRound");
      if (job.head && (await headOf(ctx, job)) === job.head) return shouldNothingNew(ctx, job, item);
    }
    const empty = await emptyBranch(ctx, job);
    // It merged although its instructions said to commit and stop: it says so (`mergedAs`), or its branch has nothing over main and
    // main holds a head that is new since the work started. Merged under the level its session started with (#169), the
    // Item is done as after a level 2 merge; merged untold, it is escalated. Either way it is not "nothing to change".
    if (answer.mergedAs || (empty && job.roundBase)) {
      if (await mergedUnderEarlierLevel(ctx, job, item, job.sessionStart?.mayMerge === true)) {
        delete job.resumeWith;
        return;
      }
    }
    // Done with nothing committed, on the first build or in a round a review of that sent back (no revision yet): the review checks that
    // nothing is left, and its approval closes the Item as done without a person (#386). Work that is not on the branch, or a
    // branch that cannot be read, is never "nothing": that goes to a person, as does a level where no review runs (to close it, or to
    // answer, which runs the step again). In any other fix round the step failed.
    // A job rebuilt after a review of nothing has main's own commit for its head: no revision either (#668).
    const log = logOf(ctx.deps.store.get<WorkItem>(job.item));
    const first = job.fixRounds === 0 || job.head === undefined || (headInLog(job, log) && !headIsChange(job, log));
    // An unreadable remote does not park it here: the close reads it again right before, and waits for it (`closeNothingLeft`).
    const held = empty && first ? await workHeld(ctx, job).catch((error: unknown) => {
      if (error instanceof RemoteUnread) return null;
      throw error;
    }) : null;
    if (empty && first && held === null && ctx.config.level >= 3) {
      delete job.resumeWith;
      job.nothingLeft = { summary: clipText(answer.summary.trim() || "nothing", 600) };
      if (overturnsBack(ctx, job)) return;
      dropMark(job, "merge");
      return next(ctx, job, "review", `Nothing committed: the implementer reported the work done and found nothing to change. Next: review checks that nothing is left.`);
    }
    if (empty && first) {
      const said = `It said: ${clipText(answer.summary.trim() || "nothing", 600)}`;
      return parkByStep(
        ctx, job, "escalated",
        held !== null
          ? `The implementer reported the work done and committed nothing on ${job.branch}, but there may be work that is not on it: ${held} ${said} Answer here to have it commit that work, or close the Item if nothing is left.`
          : `Nothing to change: the implementer reported the work done, but ${empty} ${said} If that is right, close the Item; answer here to have it try again.`,
      );
    }
    if (empty) return failed(ctx, job, `The implementer reported the work done, but: ${empty}`);
    // A fix round for a change the merge queue sent back that committed nothing: the same revision would only fail there again.
    if (job.sentBack && (await headOf(ctx, job)) === job.sentBack) {
      return failed(ctx, job, `The implementer reported the fix done, but ${job.branch} is still at ${job.sentBack.slice(0, 7)}, the revision the merge queue sent back: nothing new was committed.`);
    }
    delete job.resumeWith;
    await writeRevision(ctx, job);
    // An overturn that arrived while it worked: its own session is resumed with it at once, before review.
    if (overturnsBack(ctx, job)) return;
    return afterBuild(ctx, job, item);
  }

  if (stepAt(job) === "review") {
    dropMark(job, "shouldRound");
    const own = asReview(record.output);
    if (!own) return failed(ctx, job, "The reviewer's answer does not have the expected shape, or has tool-call markup inside a string.");
    // With review roles (#463), each role's verdict waits for the others on the same revision; the last one makes the round's verdict. A
    // role's session whose roles were taken out of the settings while it ran is settled the same way (its approval alone is no review).
    const byRoles = reviewRoles(ctx.config).length > 0 || session.reviewer !== undefined;
    const answer = byRoles ? await reviewerDone(ctx, job, session, own) : own;
    if (!answer) return;
    // A person's In review pick (#156) was for this review, all its roles; what comes next goes as the level says.
    pickDone(job, "in-review");
    job.review = answer;
    // A review of nothing committed (#386) while the branch still has nothing: there is no revision to write or approve.
    const checkedNothing = job.nothingLeft !== undefined;
    const nothing = checkedNothing && (await emptyBranch(ctx, job)) !== null;
    if (!nothing) delete job.nothingLeft;
    // The head the reviewer saw: one a fresh session's catch-up moved (work another machine pushed, merged in before the review, #282)
    // is a revision of its own, and the one reviewed.
    if (!nothing) await writeRevision(ctx, job);
    // An approval counts for the revision the reviewer started on: a commit made while it worked, by anyone, was not reviewed (#612).
    const outrun = !nothing && passes(answer) && job.head !== session.headAtStart;
    const reviewed = outrun ? session.headAtStart : job.head;
    if (reviewed !== undefined) job.reviewedHead = reviewed;
    else delete job.reviewedHead;
    if (!outrun || reviewed !== undefined) await writeReview(ctx, job, answer, byRoles);
    if (changedSince(ctx, job)) return;
    await keepDrafts(ctx, job, "reviewer", answer.drafts);
    if (changedSince(ctx, job)) return;
    const must = answer.findings.filter((finding) => finding.severity === "must");
    // Commits that came while the reviewer checked that nothing was left: it did not review them.
    if (checkedNothing && !nothing && answer.verdict === "approve" && must.length === 0) {
      delete job.reviewedHead;
      return next(ctx, job, "review", `The review found nothing left to do, but ${job.branch} has commits since. Next: review of those.`);
    }
    if (answer.verdict === "approve" && must.length === 0) {
      // A person overturned a decision while it was in review: back to the implementor, not on to the merge.
      if (overturnsBack(ctx, job)) return;
      if (outrun) return reviewAgain(ctx, job, session);
      // Commits another machine or a person pushed meanwhile: the next review's start brings them here, and that reviewer reads them.
      const pushed = nothing ? null : await pushedAhead(ctx, job, session);
      if (changedSince(ctx, job)) return;
      if (pushed?.since) return reviewAgain(ctx, job, session, pushed.head);
      // Another review would start on the same revision: the hand-over asks a person what becomes of them (#619).
      if (pushed) job.apart = pushed.head;
      else delete job.apart;
      delete job.movedInReview;
      // The `should` findings go back to the implementor once ("fix"), or become one draft and the merge goes on.
      const should = answer.findings.filter((finding) => finding.severity === "should" && finding.text.trim());
      if (should.length > 0 && reviewSettings(ctx.config).shouldFindings === "fix" && job.shouldSent === undefined) {
        job.shouldSent = true;
        return backToImplementor(
          ctx, job, `The reviewer approves, and asks for these smaller changes before the merge:\n${formatFindings(should)}\nFix them and commit.`,
          `The review approves with ${plural(should.length, "\`should\` finding")}. Next: the implementor fixes them before the merge (review.shouldFindings "fix"); this round is not counted toward the limit of rounds.`,
          { shouldRound: true },
        );
      }
      if (should.length > 0) await draftShould(ctx, job, item, should);
      // Nothing to merge: the tick closes the Item, when no blocker and no child added meanwhile holds it (`closeNothingLeft`).
      if (nothing) {
        job.nothingLeft!.approved = true;
        return next(ctx, job, "review", "The review agrees that nothing is left. Next: the Item is closed as done.");
      }
      if (ctx.config.level >= 4) return handOver(ctx, job, item);
      // Level 3: Scope Soup merges nothing below level 4. The implementor's own session is resumed to merge it.
      return backToImplementor(ctx, job, APPROVED, "The review approves. Next: the implementor merges it as the project's CLAUDE.md says.", { merge: true });
    }
    delete job.movedInReview;
    const max = persistenceLimits(ctx.config.settings.persistence.value).maxFixRounds;
    if (job.fixRounds >= max) {
      const open = answer.findings.map((finding) => finding.text).join(" / ") || "none listed";
      return park(ctx, job, "escalated", `The review still asks for changes after ${plural(job.fixRounds, "round")} back to the implementor; the limit is ${max}. Open findings: ${open}`);
    }
    job.fixRounds++;
    job.reviewSendBacks = (job.reviewSendBacks ?? 0) + 1;
    // A recorded decision that should have been a question: the implementor stops and asks it, and undoes nothing for it yet.
    const asks = answer.findings.some((finding) => finding.ask);
    const ask = asks ? `A finding marked "${ASK_PERSON}" is a decision you took that should have been a question: stop and ask it in \`question\`, and change nothing for it yet. ` : "";
    return backToImplementor(
      ctx, job, `The reviewer asked for these changes:\n${formatFindings(answer.findings)}\n${ask}Fix ${asks ? "the others" : "them"} and commit.`,
      `The review asks for changes (${plural(answer.findings.length, "finding")}). Next: the implementor fixes them, round ${job.fixRounds} of ${max}.`,
    );
  }
}

/**
 * The implementor committed nothing and the review agrees nothing is left (#386): the Item is closed as done without a person,
 * with what the implementor said; a reopen undoes it. Its branch and workspace are read once more first: anything there goes to a
 * person instead. Scope Soup's claim goes first, as after a merge. Where writes are off, it parks for a person to close it.
 */
export async function closeNothingLeft(ctx: Context, job: Job, item: WorkItem | null): Promise<void> {
  const { actions } = ctx.deps;
  const key = refKey(job.item);
  const said = job.nothingLeft?.summary ?? "nothing";
  delete job.resumeWith;
  let held: string | null;
  try {
    held = await workHeld(ctx, job);
  } catch (error) {
    if (!(error instanceof RemoteUnread) || !job.nothingLeft) throw error;
    // Not known whether a pushed branch has work: nothing is closed and nobody is asked; the next tick reads the remote again (#271, #424).
    if (job.nothingLeft.waits !== error.message) ctx.say("orchestrator.remote_wait", `${job.item.id} waits to be closed as done: ${error.message}. It is tried again when ${ctx.config.remote} answers.`, key);
    job.nothingLeft.waits = error.message;
    return;
  }
  if (job.nothingLeft) delete job.nothingLeft.waits;
  if (held !== null) {
    return parkNothing(ctx, job, `The implementor and the review found nothing left to do, but there may be work: ${held} Nothing was closed. Answer here to have the implementor commit that work, or close the Item if nothing is left. The implementor said: ${said}`);
  }
  // Its branch is all on main: where the job ends, as after a merge, so no step starts on the closed Item.
  const head = await headOf(ctx, job);
  const reason = `Nothing to change: the implementer found nothing left to do, and the review agrees. It said: ${said} Closing this Item as done; reopen it if something is left.`;
  let result: "closed" | "by-hand" = "by-hand";
  if (actions.closeDone) {
    if (actions.claims) await ctx.act("release the claim", key, () => actions.release(job.item, "closed as done: nothing to change"));
    let failed = false;
    await ctx.act("close the item as done", key, async () => {
      try {
        result = await actions.closeDone!(job.item, reason);
      } catch (error) {
        failed = true;
        throw error;
      }
    });
    if (failed) return parkNothing(ctx, job, `${reason} Closing it on ${job.item.host} failed: close it by hand, or answer here to have the implementer try again.`);
  }
  if (result === "by-hand") return parkNothing(ctx, job, `${reason} Writes to ${job.item.host} are off: close it there by hand, or answer here to have the implementer try again.`);
  markMerged(job, head ?? "");
  ctx.commit("orchestrator.item_closed", `${job.item.id} was closed as done: its implementer committed nothing, and the review agrees nothing is left.`, key, { nothingLeft: true, ...(item ? { title: item.title } : {}) });
}

/** Work that was to be closed with nothing to change goes to a person instead; their answer runs the implement step again. */
function parkNothing(ctx: Context, job: Job, reason: string): Promise<void> {
  delete job.nothingLeft;
  nextStep(job, "implement");
  return parkByStep(ctx, job, "escalated", reason);
}

/**
 * The implementor committed nothing in the round for an approval's `should` findings: the approved change is not reviewed again. The
 * findings become a draft, and the merge goes on as after the approval (level 4: the hand-over; level 3: the implementor merges it).
 */
async function shouldNothingNew(ctx: Context, job: Job, item: WorkItem | null): Promise<void> {
  delete job.resumeWith;
  const should = (job.review?.findings ?? []).filter((finding) => finding.severity === "should" && finding.text.trim());
  if (should.length > 0) await draftShould(ctx, job, item, should);
  if (ctx.config.level >= 4) return handOver(ctx, job, item);
  return backToImplementor(ctx, job, APPROVED, "The implementor committed nothing for the review's `should` findings; the approved change goes on. Next: the implementor merges it as the project's CLAUDE.md says.", { merge: true });
}

/**
 * An agent's `drafts`: each made a draft Item on the meta branch, linked to this Item (#339). One proposed before from this Item
 * is not made again. Without a meta branch that can be written here, they are dropped, with an event that says so.
 */
async function keepDrafts(ctx: Context, job: Job, role: DraftRole, drafts: readonly ProposedDraft[] | undefined): Promise<void> {
  if (!drafts || drafts.length === 0) return;
  const key = refKey(job.item);
  const titles = (list: readonly string[]): string => list.map((title) => `"${clipText(title, 120)}"`).join(", ");
  const host = ctx.deps.drafts;
  if (!host) {
    ctx.commit("orchestrator.drafts_dropped", `The ${role} of ${job.item.id} proposed ${titles(drafts.map((each) => each.title))}, but no meta branch can be written here to keep drafts on: they are dropped.`, key, { count: drafts.length });
    return;
  }
  let made: ProposedResult;
  try {
    const label = aiLabelOf(ctx.config);
    made = await proposeDrafts(ctx.deps.store, host, job.item, role, drafts, { ...(label ? { label } : {}), at: ctx.at, actor: ACTOR });
  } catch (error) {
    ctx.commit("orchestrator.host_write_failed", `The ${role} of ${job.item.id} proposed ${titles(drafts.map((each) => each.title))}; they could not be made drafts on the meta branch: ${error instanceof Error ? error.message : String(error)}`, key, { count: drafts.length });
    return;
  }
  if (made.made.length > 0) {
    ctx.commit("orchestrator.drafts_filed", `The ${role} of ${job.item.id} proposed ${made.made.length === 1 ? "a new Item" : `${made.made.length} new Items`}: ${titles(made.made.map((each) => each.title))}. ${made.made.length === 1 ? "It waits" : "They wait"} in Backlog as ${made.made.length === 1 ? "a draft" : "drafts"} (${made.made.map((each) => each.ref.id).join(", ")}) for a person to approve or deny.`, key, { role, drafts: made.made.map((each) => refKey(each.ref)) });
  }
  if (made.known.length > 0) ctx.commit("orchestrator.drafts_known", `The ${role} of ${job.item.id} proposed ${titles(made.known)} again: proposed as a draft before, not made twice.`, key, { count: made.known.length });
  if (made.error) ctx.commit("orchestrator.host_write_failed", `The ${role} of ${job.item.id} proposed ${titles(made.failed ?? [])}; they could not be made drafts on the meta branch: ${made.error}`, key, { count: made.failed?.length ?? 0 });
}

/**
 * The `should` findings of an approved change, with `review.shouldFindings` "draft" or after their one round back ("fix"), become one
 * draft from the reviewer; the merge goes on.
 */
async function draftShould(ctx: Context, job: Job, item: WorkItem | null, should: readonly Finding[]): Promise<void> {
  const listed = should.map((finding) => clipText(`${finding.file ? `${finding.file}: ` : ""}${finding.text.trim()}`, 300)).join(" / ");
  ctx.commit("orchestrator.should_drafted", `The review approved with ${plural(should.length, "\`should\` finding")}; they become a draft for a person, and ${job.nothingLeft ? "the close" : "the merge"} goes on: ${listed}`, refKey(job.item), { findings: should.length });
  await keepDrafts(ctx, job, "reviewer", [shouldDraft(item ?? { ref: job.item, title: job.item.id }, should)]);
}

/**
 * The implementor decided these itself as cheap to change later: kept on the job for the reviewer, and recorded on the
 * Item (GitHub: one comment with the `scopesoup:assumption` label, which does not block; metaBranch: an `assumption` line). The work
 * goes on; a failed write is an event and does not stop it.
 */
async function recordDecisions(ctx: Context, job: Job, decisions: readonly TakenDecision[]): Promise<void> {
  const key = refKey(job.item);
  job.taken = [...(job.taken ?? []), ...decisions].slice(-50);
  ctx.commit("orchestrator.decisions_recorded", `The implementor decided ${decisions.length === 1 ? "one question" : `${decisions.length} questions`} itself as cheap to change later: ${decisions.map((each, index) => `${index + 1}. ${each.question} Chose: ${each.chosen}.`).join(" ")} They wait on the board for Accept or Overturn; the work goes on.`, key, { count: decisions.length });
  await ctx.act("record the decisions on the item", key, () =>
    ctx.deps.actions.appendLog(job.item, "assumption", {
      decisions: decisions.map((each) => ({ question: each.question, chosen: each.chosen, others: each.others, why: each.why })),
      // What a Scope Soup from earlier shows of the line in the item's history.
      assumption: decisions.map((each) => `${each.question} ${each.chosen}`).join("; "),
    }));
}

/** Triage's verdicts once its questions (and its rewrite) are settled: a restructuring, not ready, too large, or implement. */
async function afterTriage(ctx: Context, job: Job, answer: TriageAnswer, settled = ""): Promise<void> {
  // A restructuring is proposed whatever `ready` says or the size: its Items are what can be made ready, and a large Item's
  // split is that restructuring. So the parks below come only from a triage that proposed none.
  if (answer.restructure) return parkRestructure(ctx, job, answer.restructure, answer.ready ? undefined : answer.notReadyReason);
  const blockers = answer.blockers?.length ? ` Blockers: ${answer.blockers.join("; ")}.` : "";
  if (!answer.ready) return parkVerdict(ctx, job, `Triage: not ready. ${answer.notReadyReason ?? "No reason given."}${blockers}`);
  // The size in use: a person's, when they set one, else this triage's (#369). Triage's only proposes over a person's.
  const used = jobScope(job, logOf(ctx.deps.store.get<WorkItem>(job.item)));
  const size = used.size ?? answer.size;
  if (size === "large") return parkVerdict(ctx, job, used.by ? SET_LARGE : TOO_LARGE);
  return next(ctx, job, "implement", `Triage: ready, ${size}.${blockers}${settled} Next: implement.`);
}

/** Items whose park for a split a person's request on this board is ending now: the tick leaves them to it, so one answer is written (#369). */
export const freeingForSplit = new Set<string>();

/** The job is held for a split: parked not ready because the size in use was large (#369). */
export function heldForSplit(job: Job | undefined): boolean {
  const parked = job ? parkedOf(job) : undefined;
  return parked?.as === "not-ready" && asksForSplit(parked.reason);
}

/**
 * A job held for a split goes on once the size in use is not large (#369): a person set small or medium, on any machine's board, before
 * or after the park, and whether or not the job here was rebuilt from the log. The park's questions still open are ended in the log, and
 * the implement step is next. A question another machine asked is ended only here, by a machine that can start the implement step and won
 * the claim, so one machine ends it and goes on (#437: the machine that asked may be off). True when it went on; a write that failed is
 * said, and the next tick tries again.
 */
export async function endHeldForSplit(ctx: Context, job: Job, item: WorkItem): Promise<boolean> {
  if (!heldForSplit(job) || freeingForSplit.has(refKey(job.item))) return false;
  const used = jobScope(job, logOf(item));
  // Only a person's size: a job made from the log may have another machine's older triage's, when their clocks differ.
  if (!used.by || used.size === "large") return false;
  const why = `Size set to ${used.size} by ${used.by}: no longer held for a split.`;
  const { store, actions } = ctx.deps;
  const others = othersAsk(ctx, item) !== undefined;
  if (others && (ctx.config.level < 2 || switchState(store, "implement") !== "started" || !(await holdFor(ctx, job)))) return false;
  // The claim read the Item from the host: the machine that asked may have ended its question meanwhile.
  const read = others ? store.get<WorkItem>(job.item) ?? item : item;
  if ((await endOpenQuestions(ctx, job, read, why, others ? "any-machine" : "this-machine")) === "failed") return false;
  // Read back before the job goes on: one that waits at a step beside another machine's open question is out of date (`outOfDate`).
  if (others) {
    await actions.readBack?.(job.item).catch(() => undefined);
    if (othersAsk(ctx, store.get<WorkItem>(job.item) ?? read)) return false;
  }
  release(job);
  delete job.resumeWith;
  next(ctx, job, "implement", `${why} Next: implement.`);
  return true;
}

/** Triage's own not-ready verdict: a person may overrule it with Implement anyway (`verdict`; not on a person's own stop). */
function parkVerdict(ctx: Context, job: Job, reason: string): Promise<void> {
  return park(ctx, job, { as: "not-ready", verdict: true }, reason);
}

/** The Item a triage's link names (`#12`, `12`, `A-3` or a ref key), on the subject's own host; null when the store has none. */
const linkedItem = (ctx: Context, subject: Ref, name: string): WorkItem | null => namedItem(ctx.deps.store, subject, name);

/** Closed, or Done on the board: its change merged (also while the host still shows it open). Nothing to ask about it. */
const finishedItem = (ctx: Context, work: WorkItem): boolean =>
  !isOpenItem(work) || (work.merged !== undefined && work.merged.reopened === undefined) || ctx.jobs[refKey(work.ref)]?.at.kind === "merged";

/**
 * True when `from` already waits on `target`, directly or through other open Items' `blockedBy` (Scope Soup's own blockers too) and
 * open children (a parent waits on them, #386). A blocker of `target` on `from` would then close a cycle.
 */
function waitsOn(ctx: Context, from: WorkItem, target: Ref): boolean {
  const { store } = ctx.deps;
  const children = childMap(store.list<WorkItem>("work"));
  const goal = refKey(target);
  const seen = new Set<string>([refKey(from.ref)]);
  const queue: WorkItem[] = [from];
  while (queue.length > 0) {
    const work = queue.shift()!;
    for (const ref of [...work.blockedBy, ...(children.get(refKey(work.ref)) ?? []).filter((child) => !finishedItem(ctx, child)).map((child) => child.ref)]) {
      const key = refKey(ref);
      if (key === goal) return true;
      if (seen.has(key)) continue;
      seen.add(key);
      const blocker = store.get<WorkItem>(ref);
      if (blocker && !finishedItem(ctx, blocker)) queue.push(blocker);
    }
  }
  return false;
}

/**
 * Every link the triage names is a proposal for a person (#368): a question on the rewrite with Accept and Reject (and, for Duplicate of,
 * the answer that also closes this Item as a duplicate). Nothing of it is written before a person accepts it. Left out: a link to an
 * Item not known here, to the Item itself, to one closed or Done, a link the Items have already, and, each said in an event, a
 * blocker that would make a ring of waits (#168: the other Item waits on this one already) and a second Duplicate of, beside
 * one of this answer or one the Item has: an Item has one, so accepting it would lose the first (#390).
 */
function linkProposals(ctx: Context, job: Job, links: readonly ItemLinkAnswer[], item: WorkItem | null): Decision[] {
  const self = job.item.id;
  const works = ctx.deps.store.list<WorkItem>("work");
  const stored = readLinks(ctx.deps.store);
  const closes = ctx.deps.actions.closeDuplicate !== undefined;
  const questions: Decision[] = [];
  const seen = new Set<string>();
  const has = item ? linksOf(item, works, stored).find((each) => each.side === "duplicateOf")?.other : undefined;
  for (const link of links) {
    const other = linkedItem(ctx, job.item, link.item);
    if (!other || other.ref.id === self || finishedItem(ctx, other) || seen.has(`${link.type} ${other.ref.id}`)) continue;
    seen.add(`${link.type} ${other.ref.id}`);
    if (item && hasLink(item, link.type, other.ref, works, stored)) continue;
    const [waiting, on] = link.type === "blockedBy" ? [item, other.ref] : link.type === "blocks" ? [other, job.item] : [null, null];
    if (waiting && on && waitsOn(ctx, ctx.deps.store.get<WorkItem>(on) ?? other, waiting.ref)) {
      ctx.commit("orchestrator.blocker_dropped", `The triage found ${waiting.ref.id} blocked by ${on.id}, but ${on.id} already waits on ${waiting.ref.id} (directly or through other Items): the two would wait on each other for good, so the link is not proposed.`, refKey(job.item), { blocker: refKey(on) });
      continue;
    }
    const that = other.ref.id;
    const first = link.type === "duplicateOf" ? (has ?? questions.find((each) => each.duplicateOf)?.duplicateOf) : undefined;
    if (first) {
      ctx.commit("orchestrator.duplicate_dropped", has
        ? `The triage found ${self} a duplicate of ${that}, but it has the link to ${first.id}: an Item is a duplicate of one other at most, so ${that} is not proposed.`
        : `The triage found ${self} a duplicate of ${first.id} and of ${that}: an Item is a duplicate of one other at most, so only ${first.id} is proposed.`, refKey(job.item), { duplicateOf: refKey(other.ref) });
      continue;
    }
    const proposed = proposing(job.item, { type: link.type, item: other.ref, ...(link.reason ? { reason: link.reason } : {}) });
    const stop = proposed.stopsOn;
    questions.push({
      question: linkQuestion(self, link.type, that, clipText(other.title.replace(/\s+/g, " ").trim(), 200)),
      options: [
        { label: ACCEPT_LINK, description: `The link is kept${link.type === "blockedBy" ? `, and ${self} waits in Blocked until ${that} is done` : link.type === "blocks" ? `, and ${that} waits in Blocked until ${self} is done` : ""}.` },
        ...(stop ? [{ label: stop, description: closes ? `The link is kept, and Scope Soup closes ${self} on the host as a duplicate of ${that} (abandoned).` : `The link is kept, and ${self} is parked; close it on the host yourself.` }] : []),
        { label: REJECT_LINK, description: "No link; the work goes on as it is." },
      ],
      recommendation: ACCEPT_LINK,
      ...(link.reason ? { context: link.reason } : {}),
      ...proposed,
    });
  }
  return questions;
}

/**
 * The Item is blocked (its blockers written): the claim and the worktree go, the job closes, and it waits in Blocked. Work only here (a
 * person's Triage pick over work begun earlier) is pushed first, or its push owed (#284), which keeps the claim until it is through (#344).
 */
async function waitBlocked(ctx: Context, job: Job, blockers: readonly Ref[], said: string): Promise<void> {
  const { actions, runner } = ctx.deps;
  const key = refKey(job.item);
  const failed = await pushBeforeGoing(ctx, job, `${job.item.id} is blocked by ${blockers.map((each) => each.id).join(", ")}`);
  // A push it owes keeps the claim until it goes through (#344, `releaseClaimsHeldForNothing`).
  if (actions.claims && !failed) await ctx.act("release the claim", key, () => actions.release(job.item, `blocked by ${blockers.map((each) => each.id).join(", ")}`));
  await ctx.act("remove the worktree", key, () => runner.releaseWorkspace(job.workspace));
  delete ctx.jobs[key];
  ctx.commit("orchestrator.blocked", said, key, { blockedBy: blockers.map(refKey) });
}

/**
 * The triage's answer with a rewrite. Its links are proposals for a person (#368, `linkProposals`): nothing of them is written here.
 * The questions (triage's own, then the link proposals) and the rewrite are parked for a person; with no question, no proposal and the
 * rewrite the same as the description, triage's other verdicts follow at once.
 */
async function triage(ctx: Context, job: Job, answer: TriageAnswer, item: WorkItem | null): Promise<void> {
  const answers = knownAnswers(ctx.deps.store);
  // A proposal is asked again after a person rejected or removed it: a recorded answer is never taken for it.
  const own = ownQuestions(ctx, job, answer, answers).filter((question) => question.question.trim() && !(item && reusableAnswer(answers, item, question)));
  const questions = [...own, ...linkProposals(ctx, job, answer.links ?? [], item)];
  const original = item?.body?.trim() ?? "";
  // A rewrite that changes only whitespace, or only appends the Verification field again, changes nothing.
  const rewrite = changedRewrite(answer.rewrite, original, item?.verification);
  const { change: labels, dropped } = await proposedLabels(ctx, job, answer, item);
  const droppedNote = dropped.length > 0 ? ` The triage named label${dropped.length > 1 ? "s" : ""} the repository does not have, dropped: ${dropped.join(", ")}.` : "";
  if (questions.length === 0 && rewrite === "" && isEmptyChange(labels)) return afterTriage(ctx, job, answer, ` The rewrite keeps the description as it is.${droppedNote}`);
  const round = nextRewriteRound(job, item);
  const asks: Ask = { is: "rewrite", rewrite: { original, text: rewrite || original, questions, round, ...(!isEmptyChange(labels) ? { labels } : {}), ...(dropped.length > 0 ? { droppedLabels: dropped } : {}) } };
  return park(ctx, job, "needs-decision", rewriteReason(asks.rewrite), { asks });
}

/**
 * The round of a new triage rewrite: one past the rounds the Item had (`rewriteRounds`, read from `item` as the tick reads it, with the
 * lines owed here) and past the rewrite the job waits on, which an issue host's record may not show yet.
 */
function nextRewriteRound(job: Job, item: WorkItem | null): number {
  return Math.max(rewriteRounds(item), rewriteOf(job)?.round ?? 0) + 1;
}

/** The parked reason of a triage's rewrite and its questions. */
function rewriteReason(rewrite: Rewrite): string {
  const { round, questions, labels, droppedLabels: dropped = [] } = rewrite;
  const labelNote = !labels || isEmptyChange(labels) ? "" : ` Labels: ${changeText(labels)}.`;
  const droppedNote = dropped.length > 0 ? ` The triage named label${dropped.length > 1 ? "s" : ""} the repository does not have, dropped: ${dropped.join(", ")}.` : "";
  return `${rewriteAsks(round, questions.map((each) => each.question))}${labelNote}${droppedNote}`;
}

/**
 * Duplicate proposals parked on this Item about a pair a person settled since (on the other Item: a close that took effect,
 * `duplicatePairSettled`), and link proposals about an Item a person closed since (#284), are withdrawn, each with an event: answering
 * them could only contradict that close, and the duplicate's close may close the one Item left (#209). Their comments on the
 * host are withdrawn and what is left is asked again, less the questions a person answered meanwhile (#489); with nothing left (no other question, a rewrite that changes nothing, no labels),
 * the Item goes on from triage's other verdicts as if the proposal were rejected.
 * True when the job is no longer parked as it was. The wait holds no claim, so
 * this machine claims the Item first (`holdFor`, #271).
 */
export async function withdrawSettledDuplicates(ctx: Context, job: Job): Promise<boolean> {
  const rewrite = parkedRewrite(job);
  if (!rewrite || rewrite.askedBy || !rewrite.questions.some((question) => question.duplicateOf || question.link)) return false;
  const { store } = ctx.deps;
  const answers = knownAnswers(store);
  const key = refKey(job.item);
  // A link proposal about an Item a person closed since (on another machine, read after the question was asked, #284):
  // the pair is settled too, and the question names a closed Item.
  const closed = (ref: Ref | undefined): WorkItem | undefined => {
    const other = ref ? store.get<WorkItem>(ref) : undefined;
    return other && !isOpenItem(other) ? other : undefined;
  };
  const pairs = rewrite.questions.flatMap((question) => {
    const answer = question.duplicateOf && duplicatePairSettled(store, job.item, question.duplicateOf, answers);
    if (answer) return [{ question, why: `a person answered which of ${job.item.id} and ${question.duplicateOf!.id} closes at ${answer.at} ("${clipText(answer.answer.trim(), 300)}")` }];
    const gone = closed(question.duplicateOf ?? question.link?.item);
    return gone ? [{ question, why: `${gone.ref.id} was closed (${gone.state}) since it was asked` }] : [];
  });
  if (pairs.length === 0 || !(await holdFor(ctx, job))) return false;
  const withdrawn = pairs.map((each) => each.question);
  // A question of the rewrite a person answered already (by its index, under the park withdrawn) is not asked again (#489).
  const item = store.get<WorkItem>(job.item);
  const left = rewrite.questions.filter((question) => !withdrawn.includes(question) && (question.link || question.duplicateOf || !item || !reusableAnswer(answers, item, question)));
  const settles = left.length === 0 && sameText(rewrite.text, rewrite.original) && !(rewrite.labels && !isEmptyChange(rewrite.labels));
  // With nothing left to ask, the park's question line in the Item's log is ended first, so no board shows it open after the job went on
  // (#485). Not written, the park stays as it is and the next tick tries again.
  if (settles && !ctx.deps.actions.answerQuestion) {
    const why = `${pairs.map((each) => each.why.charAt(0).toUpperCase() + each.why.slice(1)).join("; ")}: the triage's link proposal is withdrawn, and nothing else waits for an answer.`;
    if ((await endOpenQuestions(ctx, job, store.get<WorkItem>(job.item) ?? null, why, "any-machine")) === "failed") return true;
  }
  for (const { question, why } of pairs) {
    const other = (question.duplicateOf ?? question.link?.item)!;
    ctx.commit("orchestrator.question_withdrawn", `${why.charAt(0).toUpperCase()}${why.slice(1)}: the triage's proposal of a link to ${other.id} on ${job.item.id} is withdrawn.`, key, { [question.link?.type ?? "duplicateOf"]: refKey(other) });
  }
  rewrite.questions = left;
  if ((rewritePosted(job)?.questions.length ?? 0) > 0) await questionsDeleted(ctx, job.item, []);
  if (!settles) {
    await park(ctx, job, "needs-decision", rewriteReason(rewrite), { asks: { is: "rewrite", rewrite } });
    return true;
  }
  release(job);
  job.failures = 0;
  const settled = " The triage's link proposal was withdrawn, and nothing else waits for an answer.";
  if (job.triage) await afterTriage(ctx, job, job.triage, settled);
  else next(ctx, job, "implement", `${settled.trim()} Next: implement.`);
  return true;
}

/**
 * A parked triage rewrite the description reads as now: another board's accept or a person's edit changed the description under the
 * park (#285), so the rewrite changes nothing any more. Alone (no questions, no label changes) it is settled as taken: this machine
 * claims the Item first (the wait holds no claim, `holdFor`), ends the park's question line in the Item's log with an answer of Scope
 * Soup's own, so no other board shows it open, and the tick goes on from triage's other verdicts (`afterRewrite`). With questions or
 * label changes left, the rewrite is made from the description as it is now, so it proposes no other text, and they still wait. A
 * rewrite posted on the host (GitHub) is left as it is, and so is one a person answered on another board, which `followLog` settles. True when the job is not to be acted on further in this tick.
 */
export async function caughtUpRewrite(ctx: Context, job: Job, item: WorkItem): Promise<boolean> {
  // A request of this machine's board writes a person's decision on it now, and settles it: the job is left to that request (#525).
  if (rewriteTaken(job)) return true;
  const rewrite = parkedRewrite(job);
  const body = item.body?.trim() ?? "";
  if (!rewrite || rewritePosted(job) || sameText(rewrite.text, rewrite.original) || !sameText(rewrite.text, body)) return false;
  // A person answered the park on another board: that answer settles it (`followLog`), not the description.
  if (askedInLog(job, item)?.some((each) => each.answer)) return false;
  const key = refKey(job.item);
  const said = `The description of ${job.item.id} reads as the triage's rewrite of round ${rewrite.round} now`;
  if (rewrite.questions.length > 0 || (rewrite.labels && !isEmptyChange(rewrite.labels))) {
    rewrite.original = body;
    rewrite.text = body;
    ctx.commit("orchestrator.rewrite_caught_up", `${said}: there is no other text to accept, and what else it asks still waits.`, key, { round: rewrite.round });
    return false;
  }
  if (!(await holdFor(ctx, job))) return true;
  const parked = parkedOf(job)!;
  const asked = (item.openQuestions ?? []).filter((question) => !question.proposal && question.question === parked.reason).pop();
  const answer = `${said}: nothing is left to accept.`;
  try {
    await ctx.deps.actions.appendLog(job.item, "answer", { answer, ...(asked ? naming(asked) : { toSet: parkSet(job) }) });
  } catch (error) {
    // The park stays as it is, and the next tick tries again.
    ctx.say("orchestrator.host_write_failed", `${said}, but the end of its question could not be written to the item's log: ${errorText(error)}`, key, thrownData(error));
    return true;
  }
  settleAsked(job, { rewrite, as: "caught-up" });
  if (job.triaged) job.triaged = adoptWritten(job.triaged, [body]);
  ctx.commit("orchestrator.rewrite_caught_up", `${answer} Its question is ended in the log, and triage's other verdicts follow.`, key, { round: rewrite.round });
  return false;
}

/**
 * Triage's own questions, without the ones asking which of two duplicates to keep: Scope Soup asks that itself, from a `duplicateOf`
 * link, or a person answered it already (`duplicateAsked`). Each dropped is said in an event.
 */
function ownQuestions(ctx: Context, job: Job, answer: TriageAnswer, answers: readonly RecordedAnswer[]): Decision[] {
  const reported = reportedDuplicates(ctx.deps.store, job.item, answer.links);
  const answered = answers.flatMap((each) => {
    const pair = each.subject.host === job.item.host ? duplicatePair(each.question ?? "") : null;
    return pair && pair.includes(job.item.id) ? [refKey({ ...job.item, id: pair[0] === job.item.id ? pair[1] : pair[0] })] : [];
  });
  const partners = [...new Set([...reported, ...answered])].flatMap((key) => {
    const work = ctx.deps.store.list<WorkItem>("work").find((each) => refKey(each.ref) === key);
    return work ? [work.ref] : [];
  });
  return (answer.decisions ?? []).filter((question) => {
    for (const other of partners) {
      const why = duplicateAsked(ctx, job.item, other, question, reported.has(refKey(other)));
      if (!why) continue;
      ctx.commit("orchestrator.question_dropped", `Triage of ${job.item.id} asked which duplicate to keep: ${clipText(question.question.trim(), 300)} Not asked: ${why}.`, refKey(job.item), { duplicateOf: refKey(other) });
      return false;
    }
    return true;
  });
}

/**
 * The label changes the triage proposed, kept to the labels of the Item's host (`repoLabels`, read again now) and never
 * `scopesoup:*`. A label the host does not have is dropped and noted; without a list (writes off, or it cannot be read) none is kept.
 */
async function proposedLabels(ctx: Context, job: Job, answer: TriageAnswer, item: WorkItem | null): Promise<{ change: LabelChange; dropped: string[] }> {
  const none = { change: { add: [], remove: [] }, dropped: [] };
  if (!answer.labels || isEmptyChange(answer.labels) || !item || !ctx.deps.actions.repoLabels) return none;
  let repo: RepoLabel[] | null;
  try {
    repo = await ctx.deps.actions.repoLabels(job.item);
  } catch (error) {
    ctx.say("orchestrator.labels_unread", `The labels of ${job.item.host} could not be read, so the triage's label changes for ${job.item.id} are left out: ${errorText(error)}`, refKey(job.item));
    return none;
  }
  if (!repo) return none;
  return keepProposal(answer.labels, repo.map((each) => each.name), item.labels);
}

/**
 * A person settled the triage's rewrite (`settleRewrite`): a hold for a conflict makes the Item blocked by the other one; a close as a
 * duplicate closes it where the host can, else parks it as not ready; a not-ready verdict whose rewrite or questions were settled is
 * triaged again; otherwise triage's other verdicts follow.
 */
export async function afterRewrite(ctx: Context, job: Job): Promise<void> {
  const settled = takeSettled(job);
  const rewrite = settled?.rewrite;
  // Questions and a rewrite from agents of other Items: once settled, this Item is triaged again with the answers.
  if (rewrite?.askedBy) {
    // In Backlog nothing runs (#221): the job goes, and the answers wait in the store for the triage that runs once a person
    // moves the Item to To do.
    const work = ctx.deps.store.get<WorkItem>(job.item);
    if (work?.backlog && pickedFor(job, "triage") === undefined) {
      // What is only here, or a push owed from an earlier park, goes first: the worktree is freed once the job is gone (#271).
      await pushBeforeGoing(ctx, job, `${job.item.id} is in Backlog`);
      if (changedSince(ctx, job)) return;
      delete ctx.jobs[refKey(job.item)];
      ctx.commit("orchestrator.job_closed", `A person settled what ${rewrite.askedBy.join(" and ")} asked about ${job.item.id}, which is in Backlog: nothing runs on it until a person moves it to To do, and its triage then has the answers.`, refKey(job.item));
      return;
    }
    const said = settled?.as === "caught-up"
      ? `The description of ${job.item.id} already reads as the rewrite ${rewrite.askedBy.join(" and ")} asked for`
      : `A person settled what ${rewrite.askedBy.join(" and ")} asked about ${job.item.id}${settled ? ` (the rewrite ${settled.as})` : ""}`;
    return next(ctx, job, "triage", `${said}. Next: triage again, with the answers.`);
  }
  // The Item it duplicates was closed meanwhile (a person answered on that one): closing this one too would close both, so it goes on
  // as if a person had kept it (#209).
  let stop = settled?.stop;
  const partner = stop?.duplicateOf ? ctx.deps.store.get<WorkItem>(stop.duplicateOf) : undefined;
  if (partner?.state === "abandoned") {
    ctx.commit("orchestrator.duplicate_close_skipped", `A person answered "${stop!.answer}", but ${partner.ref.id} is closed already${partner.duplicateOf ? ` as a duplicate of ${partner.duplicateOf.id}` : ""}: ${job.item.id} is not closed, and its work goes on.`, refKey(job.item), { duplicateOf: refKey(partner.ref) });
    stop = undefined;
  }
  // Links a person accepted that were not written (#368): the Item waits for a person, with why, instead of going on as if they were.
  const links = settled?.links;
  if (links) {
    const why = "refused" in links ? links.refused : `the board that took the answer stopped before it wrote them (since ${links.writing}).`;
    return park(ctx, job, "escalated", `A person accepted the triage's links for ${job.item.id}, but not all are written: ${why}${stop ? ` Its answer "${stop.answer}" is not carried out either.` : ""} Add them on the Item's page, then answer here: its triage runs again with the links there (without them, it may propose them again).`);
  }
  // A blocker a person accepted, written by the board that took the answer (`accepted` holds only those it wrote; the store may not
  // have read them back yet): the Item waits in Blocked.
  const blockers = (settled?.accepted ?? [])
    .filter((link) => link.type === "blockedBy")
    .map((link) => ctx.deps.store.get<WorkItem>(link.item)).filter((other): other is WorkItem => !!other && !finishedItem(ctx, other));
  if (!stop && blockers.length > 0) {
    const names = blockers.map((each) => each.ref.id).join(", ");
    return waitBlocked(ctx, job, blockers.map((each) => each.ref), `A person accepted the triage's proposal: ${job.item.id} is blocked by ${names}. It waits in Blocked, and its triage runs again once ${blockers.length > 1 ? "they are" : "it is"} done.`);
  }
  if (stop?.duplicateOf && ctx.deps.actions.closeDuplicate) {
    // Closed on the host, written through; a failure is `orchestrator.host_write_failed`, and the Item parked as before.
    const key = refKey(job.item);
    try {
      if (await ctx.deps.actions.closeDuplicate(job.item, stop.duplicateOf)) {
        const closed = `${job.item.id} was closed on its host as a duplicate of ${stop.duplicateOf.id}, as a person answered.`;
        ctx.commit("orchestrator.item_closed", closed, key, { duplicateOf: refKey(stop.duplicateOf) });
        // Parked without a turn for a person; the next tick sees the Item abandoned and closes the job.
        return park(ctx, job, "not-ready", closed, { silent: true });
      }
    } catch (error) {
      ctx.commit("orchestrator.host_write_failed", `Could not close ${job.item.id} as a duplicate of ${stop.duplicateOf.id}: ${errorText(error)}`, key);
      return park(ctx, job, "not-ready", `A person answered: ${stop.answer}. Closing it on the host failed (${errorText(error)}); close it there yourself, or answer here to look at it again.`);
    }
  }
  if (stop) return park(ctx, job, "not-ready", `A person answered: ${stop.answer}. Scope Soup closes nothing itself; answer here to look at it again.`);
  if (!job.triage) return next(ctx, job, "implement", "The rewrite is settled. Next: implement.");
  // Not ready, and a person answered its questions or took a new description: that is what it asked for, so its verdict is not
  // parked again as it was. The triage runs again on the Item as it is now, with the answers.
  const answered = rewrite !== undefined && rewrite.questions.length > 0;
  const rewritten = settled?.as === "accepted" || settled?.as === "edited" || settled?.as === "caught-up";
  if (!job.triage.ready && !job.triage.restructure && rewrite && (answered || rewritten)) {
    const said = rewritten ? `${settledWords(settled!)}${answered ? " with the answers to its questions" : ""}` : "a person answered its questions";
    toTriage(job, {
      reasons: [`${said} after it said the Item was not ready`],
      previous: job.triage, previousAt: job.triaged?.at ?? job.startedAt, commits: [], commitCount: 0, finished: [],
      ...(rewritten && job.triaged ? { text: { title: job.triaged.title, body: rewrite.original, verification: job.triaged.verification } } : {}),
    });
    return next(ctx, job, "triage", `${capital(said)} after triage said ${job.item.id} was not ready. Next: triage again, with the answers.`);
  }
  return afterTriage(ctx, job, job.triage, settled ? ` ${capital(settledWords(settled))}.` : "");
}

/** How a rewrite was settled, in words: by a person, or by a description that already reads as it. */
function settledWords(settled: SettledRewrite): string {
  return settled.as === "caught-up" ? "the description already reads as the rewrite" : `a person ${settled.as} the rewrite`;
}

const capital = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);

/**
 * Why a job's branch is not deleted when its job closes, or null: it has a built revision (`head`), or commits ahead of main. So for an
 * Item gone from the store (no person closed it) or a triage again on work that was built. An abandoned Item follows `closedBranch` instead.
 */
export async function keptBranch(ctx: Context, job: Job): Promise<string | null> {
  if (job.head) return `it holds a built revision (${job.head.slice(0, 7)})`;
  const count = ctx.deps.runner.commitsAhead;
  if (!count) return null;
  let ahead = 0;
  try {
    ahead = await count(job.branch);
  } catch (error) {
    // Not counted: kept, as what cannot be shown to be on main is.
    return `its commits over ${ctx.config.mainBranch} could not be counted (${errorText(error)})`;
  }
  return ahead > 0 ? `it has ${plural(ahead, "commit")} ahead of ${ctx.config.mainBranch}` : null;
}

/**
 * Why a done Item's branch is kept at its job's close, merged by Scope Soup or closed as done by a person (#271, #352), or null when it
 * goes. Every head, here and pushed, must be on main or within a revision that merged (`merged`, from `mergedHeads`), judged as the
 * closed-branch sweep judges (`runner.clearBranches`, the pushed branch deleted with a lease); such as a commit pushed beyond the merged
 * revision keeps it (`branch_kept`). When the remote cannot be read, or nothing is pushed, the branch here decides, as for an abandoned
 * Item's (`closedBranch`): with no commits beyond main and what merged it goes here only (`localOnly`), its pushed copy left to the sweep.
 */
export async function keptDone(ctx: Context, job: Job, merged: string[]): Promise<{ kept: string | null; deleted?: true; localOnly?: true }> {
  const { runner } = ctx.deps;
  const key = refKey(job.item);
  const main = ctx.config.mainBranch;
  const what = `${main}${merged.length > 0 ? ` nor in what merged (${merged.map((sha) => sha.slice(0, 7)).join(", ")})` : ""}`;
  const keep = (kept: string): { kept: string } => {
    ctx.commit("orchestrator.branch_kept", `${job.item.id} is done, and ${job.branch} is kept: ${kept}. It stays until the Item is set abandoned.`, key);
    return { kept };
  };
  let unread: string | undefined;
  if (runner.clearBranches) {
    let judged: Awaited<ReturnType<NonNullable<typeof runner.clearBranches>>>;
    try {
      judged = await runner.clearBranches([{ branch: job.branch, done: true, ...(merged.length > 0 ? { merged } : {}) }]);
    } catch (error) {
      return keep(`whether it holds work that is not on ${main} could not be told (${errorText(error)})`);
    }
    if (judged.deleted.includes(job.branch)) return { kept: null, deleted: true };
    if (judged.kept.includes(job.branch)) return keep(`it holds work that is not on ${what} (here or pushed)`);
    if (!judged.unread) return { kept: null };
    unread = judged.unread;
  }
  // The remote could not be read (or nothing pushes): the branch here decides, and only it may go.
  try {
    if (!runner.commitsAhead || (await runner.commitsAhead(job.branch)) === 0) return { kept: null, localOnly: true };
    const head = await runner.head(job.branch);
    for (const sha of merged) if ((await runner.contains(job.branch, head, sha)) === true) return { kept: null, localOnly: true };
  } catch (error) {
    return keep(`its commits over ${main} could not be counted (${errorText(error)})`);
  }
  return keep(`it has commits here that are not on ${what}${unread ? `, and the remote could not be read (${unread})` : ""}`);
}

/**
 * The heads of the changes the host says merged from `branch` into the main branch (#352): a person's squash or rebase of a pull request
 * lands its head's work on main without its commits. A change merged into another branch (a stacked one) has not landed.
 */
export function mergedChangeHeads(ctx: Context, branch: string): string[] {
  return ctx.deps.store.list<Change>("change").filter((change) => change.state === "merged" && change.branch === branch && change.target === ctx.config.mainBranch).map((change) => change.revisions[change.revisions.length - 1]!.sha);
}

/**
 * The branch revisions a done Item's merge took, besides main (#352): the heads of changes the host says merged into main
 * (`mergedChangeHeads`), and for a merge of Scope Soup's the head handed to the queue, which builds its own commits, and
 * the head a session squash-merged (as `squashedOnMain` judged it at the merge).
 */
export async function mergedHeads(ctx: Context, job: Job): Promise<string[]> {
  const heads = mergedChangeHeads(ctx, job.branch);
  if (job.at.kind !== "merged") return heads;
  const { sha } = job.at;
  if (job.queued !== undefined) heads.push(job.queued);
  const base = job.base ?? job.roundBase;
  if (job.head !== undefined && job.head !== sha && base !== undefined && ctx.deps.runner.squashed) {
    try {
      if ((await ctx.deps.runner.squashed(job.branch, sha, base, job.head, sha)) !== null) heads.push(job.head);
    } catch {
      // Not counted: the pushed branch is kept rather than lost.
    }
  }
  return heads;
}

/**
 * Why an abandoned Item's branch is kept at its job's close (abandoned, or closed as a duplicate), or null when it goes (#342).
 * The Item's log says what a person answered about it (`branchAnswer`): Delete lets it go, Keep keeps it, and a question not
 * answered yet keeps it. Not asked yet, it goes when it has no commits that main does not, here or pushed (judged as the closed-branch
 * sweep judges, `runner.clearBranches`; by the commits here when the remote cannot be read), and is asked about otherwise (`askAboutBranch`).
 * `deleted`: the judgement deleted it already. `localOnly`: only the branch here goes, as its pushed head was not judged.
 */
export async function closedBranch(ctx: Context, item: WorkItem, branch: string): Promise<{ kept: string | null; deleted?: true; localOnly?: true }> {
  const said = branchAnswer(item, branch);
  if (said === "delete") return { kept: null };
  if (said === "keep") return { kept: "a person said to keep it" };
  if (said === "asked") return { kept: "a person is asked whether to delete it" };
  const { runner } = ctx.deps;
  const notOnMain = `whether it holds work that is not on ${ctx.config.mainBranch} could not be told`;
  let commits: number | undefined;
  // Every head, here and pushed, judged against main; a head another machine pushed counts as much as this one's.
  let unread = !runner.clearBranches;
  if (runner.clearBranches) {
    let judged: Awaited<ReturnType<NonNullable<typeof runner.clearBranches>>>;
    try {
      judged = await runner.clearBranches([{ branch, done: false }]);
    } catch (error) {
      return { kept: `${notOnMain} (${errorText(error)})` };
    }
    if (judged.deleted.includes(branch)) return { kept: null, deleted: true };
    if (judged.kept.includes(branch)) {
      commits = judged.ahead?.[branch];
      if (commits === undefined) return { kept: notOnMain };
    } else if (!judged.unread) return { kept: null, deleted: true };
    else unread = true;
  }
  // The remote could not be read (or nothing pushes): the commits here decide. None lets the branch go here only; its pushed copy, never
  // judged, is left to a later look at closed branches, which judges it.
  if (unread) {
    if (!runner.commitsAhead) return { kept: null, localOnly: true };
    try {
      commits = await runner.commitsAhead(branch);
    } catch (error) {
      return { kept: `its commits over ${ctx.config.mainBranch} could not be counted (${errorText(error)})` };
    }
    if (commits === 0) return { kept: null, localOnly: true };
  }
  if (commits === undefined) return { kept: notOnMain };
  await askAboutBranch(ctx, item, branch, commits);
  return { kept: `it has ${plural(commits, "commit")} not on ${ctx.config.mainBranch}, and a person is asked whether to delete it` };
}

/**
 * Asks once, on a closed Item, whether to delete the work on its branch or keep it (#342): a question on the Item's host
 * (GitHub: a comment) or in its log (the meta branch, with `branch` naming it), which the board shows in Your turn. Where claims are shared,
 * the Item is claimed for the ask (unless this machine holds it already) and its log read again: a machine that finds the question there
 * already, or loses the claim, asks nothing. True when it asked.
 */
export async function askAboutBranch(ctx: Context, item: WorkItem, branch: string, commits: number): Promise<boolean> {
  const { actions, store } = ctx.deps;
  const key = refKey(item.ref);
  const held = actions.claimant !== undefined && item.holder?.actor.id === actions.claimant;
  let claimed = false;
  if (actions.claims && !held) {
    const until = new Date(Date.parse(ctx.at) + CLAIM_EXPIRY_MINUTES * 60_000).toISOString();
    let result: ClaimResult;
    try {
      result = await actions.claim(item.ref, until, ctx.at);
    } catch (error) {
      result = { won: false, why: `the claim could not be written: ${errorText(error)}` };
    }
    // Another machine asks, or its claim stands: the next look at closed branches reads its question.
    if (!result.won) return false;
    claimed = true;
  }
  try {
    const read = store.get<WorkItem>(item.ref) ?? item;
    if (read.state !== "abandoned" || branchAnswer(read, branch) !== null) return false;
    const ask = branchQuestion(branch, commits, ctx.config.mainBranch);
    const posted = actions.askQuestions ? await actions.askQuestions(item.ref, [{ ...ask, parked: "branch", step: "closed" }]) : null;
    if (!posted) {
      await actions.appendLog(item.ref, "question", { ...ask, branch, commits });
      // Read back at once (meta branch), so a look at closed branches later in this tick finds the question asked.
      await actions.readBack?.(item.ref).catch(() => undefined);
    }
    ctx.commit("orchestrator.branch_asked", `${item.ref.id} is ${read.duplicateOf ? `closed as a duplicate of ${read.duplicateOf.id}` : "abandoned"}, and ${branch} has ${plural(commits, "commit")} not on ${ctx.config.mainBranch}: a person is asked whether to delete it or keep it. Until then it stays, on every machine.`, key, { branch, commits });
    return true;
  } catch (error) {
    ctx.say("orchestrator.branch_unread", `Whether to delete ${branch} could not be asked on ${item.ref.id}: ${errorText(error)}. It is kept, and asked later.`, key);
    return false;
  } finally {
    if (claimed) await ctx.act("release the claim", key, () => actions.release(item.ref, `asked whether to delete ${branch}`));
  }
}

/**
 * Why the job's work is not where this machine can go on with it (#344), or null when it is. Where claims are shared, the revision its
 * log names (`head`) must be on the branch here, on the remote's branch, or on main: one that only another machine has is on that machine,
 * not pushed yet. Not here, the remote is read (`runner.fetchWork`); a hand-over or a review (`bring`) reads the branch here, so the branch here is
 * made at the revision or moved up to it. Found nowhere, the job waits, says so once (`Job.elsewhere`, which the board shows) and asks
 * nobody; it goes on once the work is on the remote, or a person moves the Item to To do to start over. A revision a later restart, close
 * or reopen in the log set aside is not waited for, but one on the remote is brought here all the same (`bring`).
 */
export async function workHere(ctx: Context, job: Job, bring: boolean): Promise<string | null> {
  const { runner, actions, store } = ctx.deps;
  const head = job.head;
  if (!actions.claims || !runner.fetchWork || head === undefined) return null;
  const waitedFor = headInLog(job, store.get<WorkItem>(job.item)?.log ?? []);
  if (!bring && !waitedFor) return null;
  const key = refKey(job.item);
  let found: "here" | "remote" | "missing";
  try {
    found = await runner.fetchWork(job.branch, head, bring);
  } catch (error) {
    if (job.remoteUnread?.why !== errorText(error)) {
      job.remoteUnread = { since: job.remoteUnread?.since ?? ctx.at, why: errorText(error) };
      ctx.commit("orchestrator.remote_wait", `${job.item.id} waits: ${errorText(error)}.`, key);
    }
    return errorText(error);
  }
  // Here already, the remote was not read: a hand-over that reads it for itself says when it can be.
  if (found !== "here" || !readsBeforeQueue(ctx, job)) remoteRead(ctx, job);
  const what = `its work (revision ${head.slice(0, 7)} on ${job.branch})`;
  // `remote` for a hand-over: the branch here could not be moved up (it is checked out, or has other commits); the hand-over reads it as
  // it is, and its catch-up merges the remote's in, as before.
  if (found === "missing" && !waitedFor) return null;
  if (found !== "missing") {
    if (job.elsewhere) {
      delete job.elsewhere;
      ctx.commit("orchestrator.work_arrived", `${capital(what)} is on ${ctx.config.remote} now: ${job.item.id} goes on.`, key);
    }
    return null;
  }
  if (!job.elsewhere) {
    job.elsewhere = { head, since: ctx.at };
    ctx.commit("orchestrator.work_elsewhere", `${job.item.id} waits: ${what} is on another machine and not pushed yet, and nobody is asked. It goes on once that revision is on ${ctx.config.remote}, or a person moves it to To do to start over.`, key);
  }
  return `${what} is on another machine and not pushed yet`;
}

/**
 * A review finds no work on the branch here: whether the work is on the remote all the same, and the branch here could not be moved to it
 * (`fetchWork`): it is checked out, in a worktree left behind or by a person (#618). `ask` says so to a person; `wait` when the remote
 * cannot be read now. Null when the work is not there, or on main already.
 */
export async function workNotMoved(ctx: Context, job: Job): Promise<{ ask: string } | { wait: string } | null> {
  const { runner, actions } = ctx.deps;
  const head = job.head;
  if (!actions.claims || !runner.fetchWork || head === undefined) return null;
  const { remote, mainBranch, machineName } = ctx.config;
  try {
    if ((await runner.fetchWork(job.branch, head, false)) !== "remote") return null;
  } catch (error) {
    if (error instanceof RemoteUnread) return { wait: errorText(error) };
    throw error;
  }
  try {
    if ((await runner.contains(job.branch, head, (await runner.fetchMain(job.branch)).main)) === true) return null;
  } catch {
    // Main cannot be read: the work is on the remote all the same.
  }
  return { ask: `The review of ${job.branch} cannot start on ${machineName}: its work (revision ${head.slice(0, 7)}) is on ${remote}, but the branch on this machine has none of it and could not be moved to it, most likely because it is checked out in a worktree or a clone. Nothing is lost. Free it there (git worktree list shows where it is; git switch --detach in that folder), then answer here to have the work reviewed.` };
}

/**
 * The Item's work is on the remote and no clone of the pool can be taken for it until a person cleans one up (#618). What stands in the
 * way of each is said in the log here; the question, which goes to the host, has only the clones' folder names. The answer
 * repeats what waited: a review, or an owed hand-over, whose approval stays.
 */
export function parkClones(ctx: Context, job: Job, refused: ClonesRefused): Promise<void> {
  ctx.say("orchestrator.workspace_wait", `${job.item.id} waits for a person: ${refused.message}.`, refKey(job.item));
  const reason = `The work of ${job.item.id} (revision ${(job.head ?? "").slice(0, 7)}) is on ${ctx.config.remote}, but no clone of the pool on ${ctx.config.machineName} can be taken to go on with it: ${refused.clones.map((clone) => basename(clone)).join(", ")}. Each has something that is not Scope Soup's, and it is left as it is; the event log there says where they are and what it is (git status in the clone shows uncommitted changes and leftover files). Clean up one of them, then answer here to go on.`;
  if (job.at.kind !== "hand-over") return parkToRepeat(ctx, job, reason);
  handOverTaken(job);
  return park(ctx, job, { as: "escalated", retry: "hand-over" }, reason);
}

/** The owed hand-over of an approved change to the merge queue reads the remote first, where work is shared: commits may have been pushed to its branch (#619). */
export const readsBeforeQueue = (ctx: Context, job: Job): boolean => ctx.config.level >= 4 && !!ctx.deps.actions.claims && owesHandOver(job) && !!job.review && passes(job.review);

/** The owed hand-over waits until the remote can be read, with the reason on the card; said once. */
export function waitForRemote(ctx: Context, job: Job, why: string): void {
  if (job.remoteUnread?.why === why) return;
  job.remoteUnread = { since: job.remoteUnread?.since ?? ctx.at, why };
  ctx.commit("orchestrator.remote_wait", `The hand-over of ${job.item.id} waits: ${why}. It is tried again when ${ctx.config.remote} answers.`, refKey(job.item));
}

/** The remote was read: the job no longer waits for that. */
export function remoteRead(ctx: Context, job: Job): void {
  if (!job.remoteUnread) return;
  delete job.remoteUnread;
  ctx.commit("orchestrator.remote_read", `${ctx.config.remote} can be read again: ${job.item.id} no longer waits for that.`, refKey(job.item));
}

/** A person said "try again" after a failed hand-over: repeat it without a session, if the branch is still there. */
export async function retryHandOver(ctx: Context, job: Job, item: WorkItem | null): Promise<void> {
  handOverTaken(job);
  try {
    await ctx.deps.runner.changedPaths(job.branch);
  } catch (error) {
    delete ctx.jobs[refKey(job.item)];
    ctx.commit("orchestrator.job_closed", `The branch ${job.branch} can no longer be read (${errorText(error)}); the item starts over.`, refKey(job.item));
    return;
  }
  // A person's Try again, or the Merge queue pick that owed it (which the hand-over carries out).
  const asker = pickedFor(job, "hand-over") ?? pickedFor(job, "merge-queue");
  const who = asker ? `as ${asker} asked` : "by the tick itself: nobody asked";
  ctx.commit("orchestrator.handover_retry", `Trying the hand-over of ${job.branch} again, ${who}.`, refKey(job.item), { by: asker ?? "tick" });
  pickDone(job, "hand-over");
  await handOver(ctx, job, item, asker);
}

/**
 * Writes the questions (and the rewrite) agents of other Items asked about an Item, once it is free (`busyWhy`): the Item parks on
 * them as on triage's own rewrite and questions, with the same Accept, Edit and Reject, and the same posting on its host. Work paused
 * on it keeps its branch and its implementor's session; the answers send it back to its triage. Questions for an Item that is not
 * free wait, said once; for one unknown or closed they are dropped with an event.
 */
export async function writeAboutOthers(ctx: Context): Promise<void> {
  const { store } = ctx.deps;
  for (const [key, waitingFor] of Object.entries(readWaitingAbouts(store))) {
    if (waitingFor.length === 0) continue;
    const item = store.list<WorkItem>("work").find((work) => refKey(work.ref) === key) ?? null;
    if (!item || !isOpenItem(item)) {
      store.tx(() => {
        const waiting = readWaitingAbouts(store);
        delete waiting[key];
        writeWaitingAbouts(store, waiting);
        ctx.commit("orchestrator.about_other_dropped", `${plural(waitingFor.length, "set")} of questions from other Items waited for ${item ? `${item.ref.id}, which is now ${item.state}` : "an Item that is no longer in the store"}: dropped.`, key, { sets: waitingFor.length });
      });
      continue;
    }
    // Since kept: the asker's Item was closed (its questions went with it), or a person answered which of the two duplicates closes.
    const entries = store.tx(() => {
      const kept = askersOpen(ctx, item, waitingFor);
      if (kept.length === waitingFor.length && kept.every((each, index) => each === waitingFor[index])) return kept;
      const waiting = readWaitingAbouts(store);
      waiting[key] = kept;
      writeWaitingAbouts(store, waiting);
      return kept;
    });
    if (entries.length === 0) continue;
    const existing = jobNow(store, ctx.jobs, key);
    const busy = busyWhy(ctx, item, existing);
    if (busy) {
      ctx.say("orchestrator.about_other_wait", `Questions from ${[...new Set(entries.map((each) => each.askedBy))].join(" and ")} wait for ${item.ref.id}: ${busy}.`, key);
      continue;
    }
    // No job here: the questions make one, and this machine claims the Item to write them, as every job does before it acts (#243,
    // #271). The claim reads the Item from the host first, so one another machine works on (its claim not read here yet) is not taken
    // from it. A job here waiting for a person's answers holds no claim, so it claims too (`holdFor`).
    const { actions } = ctx.deps;
    if (existing && !(await holdFor(ctx, existing))) continue;
    if (!existing && actions.claims) {
      const until = new Date(Date.parse(ctx.at) + CLAIM_EXPIRY_MINUTES * 60_000).toISOString();
      let claimed: ClaimResult;
      try {
        claimed = await actions.claim(item.ref, until, ctx.at);
      } catch (error) {
        claimed = { won: false, why: `the claim could not be written: ${errorText(error)}` };
      }
      if (!claimed.won) {
        ctx.say("orchestrator.about_other_wait", `Questions from ${[...new Set(entries.map((each) => each.askedBy))].join(" and ")} wait for ${item.ref.id}: ${claimed.why}.`, key);
        continue;
      }
      // The claim read the Item from the host: another machine's person may have closed it since this tick's read (#243, #284). Nothing
      // is written on it; the claim goes back, and the next tick drops the questions as for any closed Item.
      const read = store.get<WorkItem>(item.ref);
      if (!read || !isOpenItem(read)) {
        const why = `${item.ref.id} is ${read ? read.state : "no longer in the store"} (closed on another machine)`;
        ctx.say("orchestrator.about_other_wait", `Questions from ${[...new Set(entries.map((each) => each.askedBy))].join(" and ")} are not written: ${why}.`, key);
        await ctx.act("release the claim", key, () => actions.release(item.ref, why));
        continue;
      }
    }
    // A person changed its job, or made one, meanwhile: the questions still wait, and the next tick looks whether it is free (#451).
    if (jobNow(store, ctx.jobs, key) !== existing) continue;
    ctx.forget("orchestrator.about_other_wait", key);
    const askedBy = [...new Set(entries.map((each) => each.askedBy))];
    const questions = entries.flatMap((each) => each.questions);
    const original = item.body?.trim() ?? "";
    // Compared with the description as it is now: whitespace alone, or the Verification field appended again, is no change. Entries
    // here have questions: a rewrite alone is a proposed rewrite (`keepAboutOthers`), which leaves the job alone.
    const rewrite = changedRewrite([...entries].reverse().find((each) => each.rewrite)?.rewrite, item.body, item.verification) || original;
    // A job parked before gave back its workspace then; one between steps holds it still.
    const holds = existing !== undefined && !parkedOf(existing);
    const job: Job = existing ?? { item: item.ref, workspace: workspaceKey(item.ref), branch: workBranch(item.ref), failures: 0, fixRounds: 0, startedAt: ctx.at, othersAsked: true, epoch: othersLines(actions.claimant, item), at: atStep("triage") };
    // Read as the claim left the store (another machine's rewrite that came with it counts) with the lines owed here, before the job
    // leaves where it is.
    const round = nextRewriteRound(job, withOutbox([store.get<WorkItem>(item.ref) ?? item], loadOutbox(store), ctx.jobs)[0]!);
    // Work paused on it keeps its branch, its implementor's session and the findings it is to be told; what it was about to do
    // next waits until the triage has run again with the answers.
    toTriage(job);
    job.failures = 0;
    for (const field of ["triaging", "answerArrived"] as const) delete job[field];
    const asks: Ask = { is: "rewrite", rewrite: { original, text: rewrite, questions, round, askedBy } };
    const reason = questions.length > 0
      ? `Asked by ${askedBy.join(" and ")}: ${rewrite !== original ? "a rewrite of the description and " : ""}${plural(questions.length, "question")} about ${item.ref.id} ${questions.length === 1 ? "waits" : "wait"} for an answer: ${questions.map((each, index) => `${index + 1}. ${each.question}`).join(" ")}`
      : `Rewrite by ${askedBy.join(" and ")}: a rewrite of ${item.ref.id}'s description waits for a person to accept, edit or reject.`;
    store.tx(() => {
      const waiting = readWaitingAbouts(store);
      delete waiting[key];
      writeWaitingAbouts(store, waiting);
      ctx.jobs[key] = job;
      ctx.commit("orchestrator.about_other_written", `Wrote on ${item.ref.id} what ${askedBy.join(" and ")} asked: ${plural(questions.length, "question")}${rewrite !== original ? " and a rewrite" : ""}.`, key, { askedBy, questions: questions.length });
    });
    if (holds) await park(ctx, job, "needs-decision", reason, { asks });
    else await parkFresh(ctx, job, reason, asks);
  }
}

/**
 * The waiting entries for `item` that still stand, each dropped one said in an event: an asker's Item closed without being done
 * (abandoned, or gone from the store) takes its questions with it, and a question which of the two duplicates to keep is not asked
 * once a person answered that (`duplicateAsked`). An entry left with neither a question nor a rewrite goes.
 */
function askersOpen(ctx: Context, item: WorkItem, entries: readonly WaitingAbout[]): WaitingAbout[] {
  const { store } = ctx.deps;
  const key = refKey(item.ref);
  return entries.flatMap((entry) => {
    const asker = store.list<WorkItem>("work").find((work) => refKey(work.ref) === entry.from);
    if (!asker || asker.state === "abandoned") {
      const how = !asker ? "left the store" : asker.duplicateOf ? `was closed as a duplicate of ${asker.duplicateOf.id}` : "was closed";
      ctx.commit("orchestrator.about_other_dropped", `What ${entry.askedBy} asked about ${item.ref.id} is dropped: ${asker?.ref.id ?? entry.from} ${how} before it was written.`, key, { from: entry.from });
      return [];
    }
    const questions = entry.questions.filter((question) => {
      const why = duplicateAsked(ctx, asker.ref, item.ref, question, false);
      if (why) ctx.commit("orchestrator.about_other_dropped", `${entry.askedBy[0]!.toUpperCase()}${entry.askedBy.slice(1)} asked ${item.ref.id} which duplicate to keep: ${clipText(question.question, 300)} Not asked: ${why}.`, key, { from: entry.from, duplicate: true });
      return !why;
    });
    if (questions.length === entry.questions.length) return [entry];
    if (questions.length > 0) return [{ ...entry, questions }];
    // A rewrite left alone is only proposed, as `keepAboutOthers` does with one: the Item's job is left as it is.
    const rewrite = changedRewrite(entry.rewrite, item.body, item.verification);
    if (rewrite) proposeRewrite(ctx, item, entry.askedBy, entry.from, rewrite);
    return [];
  });
}

/** `park` for an Item with no claim or workspace of its own to give back (no job, or one parked before). */
async function parkFresh(ctx: Context, job: Job, reason: string, asks: Ask): Promise<void> {
  parkJob(job, { as: "needs-decision", reason, at: ctx.at }, asks);
  job.parks = nextPark(job, ctx.deps.store.get<WorkItem>(job.item)?.log);
  ctx.commit(PARK_EVENT["needs-decision"], reason, refKey(job.item), { step: stepAt(job) });
  await tellPeople(ctx, job, "needs-decision", reason);
}

/**
 * A job that goes (its Item closed, or another machine goes on with it) could not push what is only here (#271): its branch stays here and
 * owes the push on this machine's list, which `retryOwedPushes` tries again. `why` says what happened, before the error. `letGo`: a person started
 * the Item over, and no claim is kept for the push.
 */
export function owePush(ctx: Context, job: Pick<Job, "item" | "branch" | "unpushed">, error: string, why: string, letGo?: true): void {
  const { store } = ctx.deps;
  const owed = readOwedPushes(store).filter((each) => each.branch !== job.branch);
  store.tx(() => {
    writeOwedPushes(store, [...owed, { item: refKey(job.item), branch: job.branch, error, since: pushFailing(job)?.since ?? ctx.at, ...(letGo ? { letGo } : {}) }]);
    ctx.commit("orchestrator.push_owed", `${why}: ${error} The branch stays here, and the push is tried again every 30 minutes.`, refKey(job.item), { branch: job.branch });
  });
}

/** When each owed push was last tried by this run of Scope Soup, by store and branch (`retryOwedPushes`). */
const owedTries = new WeakMap<object, Map<string, number>>();
const OWED_EVERY_MS = 30 * 60_000;

/**
 * The pushes this machine owes (`owePush`), tried again: one entry a tick, each every 30 minutes (and at once in a new run), whether or not
 * claims are shared. An entry goes when nothing of its branch is only here any more (pushed, or the branch is gone), when its Item was
 * set abandoned (a person threw the work away, and the branch may be cleared), or when its push goes through. One whose Item has a job
 * here is left to that job, which owns the branch. One that still fails keeps its place, with an event only when what fails changes.
 */
export async function retryOwedPushes(ctx: Context, items: readonly WorkItem[]): Promise<void> {
  const { store, runner } = ctx.deps;
  const owed = readOwedPushes(store);
  if (owed.length === 0) return;
  const tries = owedTries.get(store) ?? new Map<string, number>();
  owedTries.set(store, tries);
  const now = Date.parse(ctx.at);
  const state = new Map(items.map((item) => [refKey(item.ref), item.state]));
  const drop = (each: OwedPush, kind: string, why: string): void => {
    tries.delete(each.branch);
    store.tx(() => {
      writeOwedPushes(store, readOwedPushes(store).filter((other) => other.branch !== each.branch));
      ctx.commit(kind, why, each.item, { branch: each.branch });
    });
  };
  const id = (each: OwedPush): string => each.item.split(":").pop() ?? each.item;
  for (const each of owed.filter((one) => state.get(one.item) === "abandoned")) drop(each, "orchestrator.push_dropped", `${id(each)} was set abandoned: the push of ${each.branch} it owed is not tried any more. The branch stays here; holding work that main does not have, it is kept until a person answers whether to delete it.`);
  const due = readOwedPushes(store).find((each) => !ctx.jobs[each.item] && (tries.get(each.branch) === undefined || now - tries.get(each.branch)! >= OWED_EVERY_MS || tries.get(each.branch)! > now));
  if (!due || !runner.pushBranch) return;
  tries.set(due.branch, now);
  try {
    if (runner.unpushed && !(await runner.unpushed(due.branch))) return drop(due, "orchestrator.pushed", `Nothing of ${id(due)} on ${due.branch} is only here any more (it was pushed, or the branch is gone): the push it owed since ${due.since} is not owed any more.`);
    await runner.pushBranch(due.branch);
    // Pushed from one clone; another (a pool's) may still hold commits only there: the entry stays for those.
    if (runner.unpushed && (await runner.unpushed(due.branch))) return;
    drop(due, "orchestrator.pushed", `The work of ${id(due)} on ${due.branch}, owed since ${due.since}, is pushed.`);
  } catch (error) {
    const text = error instanceof MergeConflict ? `${MERGE_CONFLICTS} ${errorText(error)}` : error instanceof CheckedOutElsewhere ? `${CHECKED_OUT} ${errorText(error)}` : errorText(error);
    if (text === due.error) return;
    store.tx(() => {
      writeOwedPushes(store, readOwedPushes(store).map((each) => (each.branch === due.branch ? { ...each, error: text } : each)));
      ctx.commit("orchestrator.push_failed", `The work of ${id(due)} on ${due.branch}, owed since ${due.since}, could not be pushed: ${text} It is tried again in 30 minutes.`, due.item, { branch: due.branch });
    });
  }
}
