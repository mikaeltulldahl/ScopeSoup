// A person sets an Item's state on its page (#154): the moves that change what Scope Soup's agents do with it. Triage again,
// back to To do (the work under way dropped), the review step now, and the merge queue now. Each acts on this machine's
// job for the Item, the way the orchestrator's own steps do. The level limits only what Scope Soup does on its own: a person may
// pick In review or Merge queue at any level when what they need is there (#156). A move that replaces the step that runs
// marks the job's pick (`ending`): the tick ends that session at once, as Stop does, and does not settle its result. When the Item's
// work runs on another machine, the server writes the pick as a request on the meta ref instead (`elsewhere`), and that machine
// decides with these same rules. The other states are the existing actions (claim, release, the state edit). Implement anyway is
// not a state but a button by triage's not-ready verdict (#159): the implement step now, with triage's notes as they are.
// The rules are pure (`moveWhys`), so the server and its tests read the same ones.

import type { Lane } from "../core/lanes.ts";
import { holdStands } from "../model/people.ts";
import type { Ref, WorkItem } from "../model/types.ts";
import { refKey } from "../model/types.ts";
import type { RequestStep } from "../hosts/metaBranch/requests.ts";
import type { Job, Jobs } from "../orchestrator/jobs.ts";
import { workBranch, workspaceKey } from "../orchestrator/paths.ts";
import { othersLines } from "../orchestrator/recover.ts";
import { sessionOf, stepOf, waitsForAnswer as answerAwaited } from "../core/phase.ts";
import { phaseOf, workWait } from "../orchestrator/phase.ts";
import { atStep, stepAt, mergeApproved, sessionIdOf, parkedOf, release, nextStep, handOverTaken, toReview, pick, pickedFor, keepsOf, startSession } from "../orchestrator/jobs.ts";

export const MOVES = ["triage", "todo", "in-review", "merge-queue", "implement"] as const;
export type Move = (typeof MOVES)[number];

export const isMove = (value: unknown): value is Move => typeof value === "string" && (MOVES as readonly string[]).includes(value);

export interface MoveInput {
  item: WorkItem;
  /** This machine's job for the Item. */
  job?: Job;
  lane: Lane | null;
  level: number;
  /** Whether the merge queue's switch is on. */
  mergeQueueOn: boolean;
  /** Milliseconds, for whether a claim stands. */
  at: number;
  /**
   * The role of a step session the store has as live on the Item. The runner stores a session when it starts it, before the tick
   * saves the job's `sessionId`, so this counts a session that is starting as running.
   */
  liveRole?: string;
  /** What Triage, In review and Implement anyway lack here, as a person reads it: the agents' program. */
  needs?: { triage?: string; review?: string; implement?: string };
  /**
   * The machine whose agent holds a live claim on the Item, when it is another and a request can reach it: that machine decides the rest.
   * A job here then is stale (#271: the claim decides who goes on), and no move acts on it (#281).
   */
  elsewhere?: string;
  /** This machine's claimant, as its agents' claims name it: a job a move makes counts the other machines' lines from it (`othersLines`). */
  claimant?: string;
  /**
   * This machine owes a push of the Item's work and keeps its claim for it, with no job here (#344): To do and Triage start it over, and
   * this machine lets the Item go (the push stays owed, and goes into the branch when it can).
   */
  owesPush?: true;
  /** An open pull request for this Item that is not from the Item's own branch, in words ("pull request 12 by Ada"). Agents start the Item only once it is closed (#655). */
  heldByChange?: string;
  /** Everything the job asked is answered, as the board shows it. */
  answered?: true;
}

/** Each move, with why it cannot be made now; absent where the move does nothing for this Item (the page uses another action). */
export type MoveWhys = Partial<Record<Move, { why?: string }>>;

/** The merge queue is Scope Soup's own, from level 4 (#156): no person hands a change to it below. */
const QUEUE_OFF = "the merge queue runs from level 4";

export const ROLE_WORDS: Record<string, string> = { triage: "the triage", implement: "the implementor", review: "the reviewer" };

/** Why a move to To do is refused on an Item with nothing under way; one in Backlog changes its lane in another way (#529). */
const nothingToDrop = (lane: Lane | null): string =>
  lane === "backlog" ? 'it is in Backlog with nothing under way, and this move only drops work under way; to put it in To do, give POST /api/item/pick the step { "kind": "lane", "lane": "todo" }' : "nothing under way to drop";

/** The role of the step session that runs on the Item here, if one does. */
export const runningRole = (input: Pick<MoveInput, "job" | "liveRole">): string | undefined => {
  const phase = input.job ? phaseOf(input.job) : undefined;
  return (phase && sessionOf(phase) ? stepOf(phase) : undefined) ?? input.liveRole;
};

/** Why no move can touch the Item now: an agent of another machine holds it (and no request reaches it), or a person does. */
function busy(input: MoveInput): { why: string; person?: string } | undefined {
  const { item, job, at } = input;
  const holder = item.holder;
  if (holder && holdStands(holder, at)) {
    // Only this machine's own claim, kept for a push it owes, is no agent on it (#344).
    if (holder.actor.bot && !job && !input.elsewhere && !(input.owesPush && holder.actor.id === input.claimant)) return { why: `an agent on ${holder.actor.name} is on it` };
    if (!holder.actor.bot) return { why: `held by ${holder.actor.name}`, person: holder.actor.name };
  }
  return undefined;
}

/** What each move would say now. Pure. */
export function moveWhys(input: MoveInput): MoveWhys {
  const { item, job, lane, level } = input;
  const phase = job ? phaseOf(job) : undefined;
  const closed = item.state === "done" || item.state === "abandoned";
  // A draft (#339) gets no session until a person approves it: no move starts or reviews it.
  if (item.draft && !closed) {
    const draft = { why: "it is a draft: approve it first" };
    return { triage: draft, "in-review": draft, ...(level >= 4 ? { "merge-queue": draft } : {}) };
  }
  const off = busy(input);
  const running = runningRole(input);
  const why = (text: string | undefined) => (text === undefined ? {} : { why: text });

  // Implement anyway: only over triage's own not-ready verdict (not a person's stop), on this machine's job.
  const overrule: MoveWhys = phase?.at === "not-ready" && phase.verdict && !closed
    ? { implement: why(input.needs?.implement ?? off?.why ?? (pickedFor(job, "todo") ? "back to To do already" : undefined)) }
    : {};

  // The work runs on another machine: that machine has the job, so it decides; here only what is known everywhere refuses. A job here
  // is stale then (its claim ran out and the other machine took the Item), so it decides nothing (#281).
  if (input.elsewhere) {
    if (closed) return { triage: { why: "reopen it first" }, "in-review": { why: "reopen it first" }, ...(level >= 4 ? { "merge-queue": { why: "reopen it first" } } : {}) };
    return {
      triage: why(input.needs?.triage ?? off?.why),
      todo: why(off && !off.person ? off.why : undefined),
      "in-review": why(input.needs?.review ?? off?.why),
      ...(level >= 4 ? { "merge-queue": why(off?.why) } : {}),
    };
  }

  // The merge queue holds the branch (waiting, in a batch, or merged by it): the job is not taken from under it.
  // What its work waits for; who holds it is said above (`busy`), and hides none of this from To do.
  const w = workWait(item, job, { answered: input.answered === true });
  const queued = w.kind === "queue" || phase?.at === "merged" || job?.queued !== undefined || lane === "queued" || lane === "checking";
  const queuedWhy = lane === "checking" ? "the merge queue is checking it" : "it is in the merge queue";
  // A job parked for a person (a question, an escalation, a rewrite, a restructuring) waits for their answer on the page, until
  // everything it asked is answered: then its next tick goes on.
  const parkedWhy = !phase || !answerAwaited(phase) ? undefined
    : w.kind === "answered" ? "everything it asked is answered, and its work goes on by itself"
    : w.kind === "posting" ? "its questions are not posted yet"
    : "it waits for an answer on this page";
  const result: MoveWhys = { ...overrule };

  // Triage again: the old triage is dropped and the job starts at triage, ahead of new Items. A step that runs is interrupted.
  result.triage = why(
    closed ? "reopen it first"
      : input.needs?.triage ? input.needs.triage
      : off ? off.why
      : running === "triage" ? "the triage is on it now"
      // From level 1 Scope Soup triages Items in To do itself; at level 0, or in Backlog (which nothing triages on its own,
      // #221), a person's pick makes the job (#156).
      : !job ? (level >= 1 && !item.backlog && !input.owesPush ? "in line for triage already" : undefined)
      : pickedFor(job, "todo") ? "back to To do already"
      : w.kind === "start" && w.role === "triage" && !running ? "next for triage already"
      : queued ? queuedWhy
      : undefined,
  );

  // Back to To do: the job is dropped (its branch stays), so the agents start it again from triage.
  if (!closed && !job && input.owesPush) result.todo = why(off && !off.person ? off.why : undefined);
  // Another machine's agent holds it and no request reaches that machine (an issue host): To do is refused with who holds it, not as nothing
  // under way. Once that claim lapses there is nothing here to drop.
  else if (!closed && !job && off && !off.person) result.todo = why(off.why);
  if (!closed && job) result.todo = why(off && !off.person ? off.why : pickedFor(job, "todo") ? "back to To do already" : queued ? queuedWhy : undefined);

  // The review step now: needs a revision on the Item's branch and the agent program, at any level (#156).
  result["in-review"] = why(
    closed ? "reopen it first"
      : off ? off.why
      : running === "review" ? "in review already"
      : !job || job.head === undefined || stepAt(job) === "triage" ? "nothing to review yet"
      : input.needs?.review ? input.needs.review
      : pickedFor(job, "todo") ? "back to To do already"
      : queued ? queuedWhy
      : parkedWhy ? parkedWhy
      : w.kind === "start" && w.role === "review" && !running ? "in review already"
      : undefined,
  );

  // The merge queue now: a reviewed change, at any level when the queue can run (#156). The tick hands it over as after an
  // approval. Approved on the revision the branch is at now: a newer one (a fix round after an approval) is not reviewed yet.
  const approved = job?.review?.verdict === "approve" && !job.review.findings.some((finding) => finding.severity === "must")
    && job.head !== undefined && job.reviewedHead === job.head && (stepAt(job) === "review" || mergeApproved(job));
  // Below level 4 the merge queue is not offered at all (#156): it is Scope Soup's own, not a person's.
  if (level < 4) return result;
  result["merge-queue"] = why(
    closed ? "reopen it first"
      : off ? off.why
      : queued ? "in the merge queue already"
      : pickedFor(job, "todo") ? "back to To do already"
      : parkedWhy ? parkedWhy
      : !job || !approved ? "not reviewed yet"
      : job.sentBack !== undefined && job.sentBack === job.head ? "the merge queue sent it back; it needs a fix"
      : !input.mergeQueueOn ? "the merge queue is paused"
      : undefined,
  );
  return result;
}

/**
 * Makes the move on the jobs (the caller saves them with the event, in one transaction). Returns the event's words, or why not.
 * `by` is the person.
 */
export function applyMove(jobs: Jobs, key: string, move: Move, input: MoveInput, by: string, at: string): { ok: true; reason: string } | { ok: false; why: string } {
  const said = moveWhys(input)[move];
  if (!said) return { ok: false, why: move === "merge-queue" ? QUEUE_OFF : move === "implement" ? "only triage's not-ready verdict can be overruled" : nothingToDrop(input.lane) };
  if (said.why) return { ok: false, why: said.why };
  const id = input.item.ref.id;
  if (!jobs[key] && move === "triage" && !input.elsewhere) {
    // Level 0, or in Backlog: no job yet. The person's pick makes one at triage, which the tick runs whatever the level (#156).
    const ref = input.item.ref;
    jobs[key] = { item: ref, workspace: workspaceKey(ref), branch: workBranch(ref), at: atStep("triage"), failures: 0, fixRounds: 0, startedAt: at, pick: { by, to: "triage" }, epoch: othersLines(input.claimant, input.item) };
    return { ok: true, reason: `${by} set ${id} to triage: its triage runs next${input.item.backlog ? "; it stays in Backlog, and nothing more starts until a person moves it to To do" : ""}.` };
  }
  const job = jobs[key];
  // Only a push this machine owes holds the Item: the server marks it let go (`letGoOwedClaim`), and the tick lets the claim go.
  if (!job && !input.elsewhere && input.owesPush && move === "todo") return { ok: true, reason: `${by} put ${id} back in To do: this machine then lets the Item go, and its unpushed work is pushed into the branch when it can be. The agents start it again from triage.` };
  if (!job || input.elsewhere) return { ok: false, why: `its work runs on ${input.elsewhere ?? "another machine"}; pick it on the Item page, which asks that machine` };
  // The step that runs is replaced: the tick ends its session at once and does not settle it (`interrupted` in the tick).
  // A held implementor's wrap-up that runs (#5) is that job's session: it stays named on the job until the tick has ended it, so nothing
  // drops the job or starts work beside it while it runs.
  const kept = keepsOf(job);
  const wrapUp = kept?.is === "wrapping" ? kept.session : undefined;
  const running = runningRole(input) ?? (wrapUp ? "implement" : undefined);
  const ending = running ? at : undefined;
  const role = running ? (ROLE_WORDS[running] ?? "the agent") : "";
  const ends = running ? ` ${role.charAt(0).toUpperCase()}${role.slice(1)}'s session is ended now; its result is not taken.` : "";
  if (move === "triage") {
    // The session that runs goes on until the tick ends it. As for a triage taken again: the one that runs is told the answer before, as data.
    const session = sessionIdOf(job) ?? wrapUp;
    const recheck = job.triage ? { reasons: [`${by} asked for it on the board`], previous: job.triage, previousAt: job.triaged?.at ?? job.startedAt, commits: [], commitCount: 0, finished: [] } : undefined;
    jobs[key] = {
      item: job.item, workspace: job.workspace, branch: job.branch, failures: 0, fixRounds: 0, startedAt: at,
      ...(job.triaged ? { triaged: job.triaged } : {}), pick: { by, to: "triage", ...(ending ? { ending } : {}) },
      // Work only here that waits to be pushed stays owed (#271): the triage starts on the same branch.
      ...(job.unpushed ? { unpushed: job.unpushed } : {}),
      // What the implement session that runs was told about merging: one that merged untold is escalated all the same (#485).
      ...(session && job.sessionStart ? { sessionStart: job.sessionStart } : {}),
      // The person looked at the Item as it is now: the job takes it on from here, other machines' work in its log so far too (#337).
      epoch: othersLines(input.claimant, input.item),
      at: { kind: "triage", run: session ? { is: "running", session } : { is: "waiting" }, ...(recheck ? { recheck } : {}) },
    };
    return { ok: true, reason: `${by} set ${id} to triage: its triage is taken again, next; the one before and the work since are dropped (the branch stays).${ends}` };
  }
  if (move === "implement") {
    // Triage's verdict is overruled: the implement step runs next whatever the level, with triage's notes as they are.
    release(job);
    nextStep(job, "implement");
    delete job.resumeWith;
    job.failures = 0;
    // A fresh start of the work: no review send-backs yet, so no step-up of the implementor's model (#159).
    delete job.reviewSendBacks;
    pick(job, by, "implement");
    return { ok: true, reason: `${by} overruled triage's verdict on ${id} (Implement anyway): its implement step starts next, with triage's notes as they are.` };
  }
  if (move === "todo") {
    // The tick drops it: only it can give back this machine's claim on the host and the workspace (`dropAsked` in the tick).
    pick(job, by, "todo", ending);
    // What it was parked on is answered in its log with the move, and a hand-over it owed is not made: it waits for nothing but the drop
    // (#268: an owed hand-over left the product's wait saying hand-over while the tick drops the job).
    if (parkedOf(job)) release(job);
    if (wrapUp) startSession(job, wrapUp);
    handOverTaken(job);
    return { ok: true, reason: `${by} put ${id} back in To do: the work under way is dropped (the branch stays) and the agents start it again from triage${input.heldByChange ? ` once ${input.heldByChange} is closed` : ""}.${ends}` };
  }
  // A hand-over is undone here (a reviewed change handed to a person, or one whose hand-over failed), or the step that runs is
  // replaced; no answer is pending. The session id stays until the tick has ended that session.
  job.failures = 0;
  toReview(job, move !== "in-review");
  delete job.resumeWith;
  if (move === "in-review") {
    // Whatever the level: the tick runs a review step a person asked for (#156). One pick at a time: it replaces the one before.
    pick(job, by, "in-review", ending);
    return { ok: true, reason: `${by} set ${id} to review: its review step starts next.${ends}` };
  }
  // Whatever the level: the hand-over goes to the merge queue (#156).
  pick(job, by, "merge-queue", ending);
  return { ok: true, reason: `${by} queued ${id}'s reviewed change for the merge queue: it is handed over next.${ends}` };
}

// A parent's move takes its open children with it (#362). Pure, so the server and its tests read the same rules.

/**
 * Where a pick puts the Item, if it moves it: Triage again, To do (the move or the lane), or Backlog; the last such step decides. The move
 * to To do only drops the work: an Item that is in Backlog after it (`backlog`) stayed there, and was not moved (#390).
 */
export type Target = "triage" | "todo" | "backlog";

export function pickTarget(steps: readonly RequestStep[], backlog: boolean): Target | undefined {
  let target: Target | undefined;
  for (const step of steps) {
    if (step.kind === "lane") target = step.lane;
    else if (step.kind === "move" && step.to === "todo") target = backlog ? undefined : "todo";
    else if (step.kind === "move" && step.to === "triage") target = "triage";
  }
  return target;
}

/** The open Items under `root`, children before their children: the whole subtree, going down through open Items only. */
export function openDescendants(works: readonly WorkItem[], root: Ref): WorkItem[] {
  const out: WorkItem[] = [];
  const queue = [refKey(root)];
  for (let at = 0; at < queue.length; at++) {
    for (const work of works) {
      if (work.parent === undefined || refKey(work.parent) !== queue[at] || work.state === "done" || work.state === "abandoned" || out.includes(work)) continue;
      out.push(work);
      queue.push(refKey(work.ref));
    }
  }
  return out;
}

/** What a child does when its parent moves to `target`: the steps it takes, nothing (it is there already), or why it stays. */
export type ChildPlan = { steps: RequestStep[] } | { already: true } | { stays: string };

/**
 * `underWay`: the child has this machine's job, or sits in progress, in review or in the merge queue. A child a person holds stays
 * wherever it is.
 */
export function childPlan(target: Target, child: WorkItem, underWay: boolean, at: number): ChildPlan {
  const holder = child.holder;
  if (holder && !holder.actor.bot && holdStands(holder, at)) return { stays: `held by ${holder.actor.name}` };
  const inBacklog = child.backlog === true;
  // A move never touches work under way: the child keeps running, and the result says so (a move to To do leaves it where it is anyway).
  // One whose triage runs in Backlog stays behind a parent in To do, which waits on it: that is said (#390).
  if (underWay) return target !== "todo" ? { stays: "under way" } : inBacklog ? { stays: "under way in Backlog" } : { already: true };
  if (target === "backlog") return inBacklog ? { already: true } : { steps: [{ kind: "lane", lane: "backlog" }] };
  if (target === "todo") return inBacklog ? { steps: [{ kind: "lane", lane: "todo" }] } : { already: true };
  return { steps: [{ kind: "move", to: "triage" }] };
}


/**
 * A person takes back their Triage ask before it runs (the card's "Triage asked" pressed again): the job is marked put back, as To do
 * marks it, and the tick drops it before it starts anything, with its claim and workspace. Only a triage a person asked for that has not
 * started: once its session runs, it is the triage's to finish (or To do's to end). Returns the event's words, or why not.
 */
export function takeBackTriage(jobs: Jobs, key: string, input: MoveInput, by: string): { ok: true; reason: string } | { ok: false; why: string } {
  const job = jobs[key];
  const id = input.item.ref.id;
  if (input.elsewhere) return { ok: false, why: `its work runs on ${input.elsewhere}` };
  if (!job || pickedFor(job, "triage") === undefined || job.at.kind !== "triage") return { ok: false, why: "no triage is asked on it" };
  if (runningRole(input) || job.at.run.is === "running" || job.pick?.ending) return { ok: false, why: "its triage runs already" };
  pick(job, by, "todo");
  return { ok: true, reason: `${by} took back the triage ask on ${id}: it does not run${input.item.backlog ? ", and the Item stays in Backlog" : ""}.` };
}
