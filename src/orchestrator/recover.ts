// Jobs and the answers rebuilt from items' logs (meta branch), so the local store is never
// the only copy of where an item stands. Each item is looked at once per store: the first tick
// that sees it. A deleted store sees every item again.
//
// The rule for a restart and a lost store (#238): what is lost is only what this process or this store held; the host (each
// Item's log) and git (its branch, the remote's main) are read back, and nothing they do not say is made up.
// - A restart keeps the store: a session whose process is gone is `orphaned`, and its step starts again, not counted as a failure,
//   up to the attempts' limit in a row (`settleStep`). A change in the merge queue stays there, the queue's state being in the store.
// - A lost store: the answers are the logs', read on every read (`knownAnswers`) beside what the store has (a person may answer
//   before the first tick), and the job is what the log says: an item whose log has an open question waits for its answer; one
//   whose newest revision has a passing review and has not merged goes to merging (handed over again, so to the queue that exists now); one whose last
//   session said what comes next starts that step again. Anything else starts as a new item.
// - Either way, a change is merged when main holds it, whoever put it there: the queue's notice, the session merge check (told or
//   not, against the main the work started from), or a handed-over branch a person merged.
// - An answer on the meta branch is recorded only once the item's log took it (`answerAll` in the server), so it is never only here,
//   and every machine reads it from there.
//
// A GitHub or Jira Item is read from its record on the meta branch and the comments with its waiting triage rewrite (`hostRecord`), and
// from its question comments. `jobFromHost` reads those. Its answers stay on the host and are read from there, so none is restored into the store.

import { isIssue, withLogLines } from "../hosts/localLog.ts";
import { restructuringNow } from "../core/restructure.ts";
import { parseFinding } from "../core/rounds.ts";
import { personScope, triageScope } from "../core/scope.ts";
import type { LogRecord, OpenQuestion, RecordedAnswer, WorkItem } from "../model/types.ts";
import { refKey } from "../model/types.ts";
import { holdStands } from "../model/people.ts";
import { linkAsked, rewriteAsks } from "../core/questions.ts";
import type { Store } from "../store/store.ts";
import type { Context } from "./context.ts";
import { SCOPESOUP } from "./hostActions.ts";
import { plainText } from "./hostText.ts";
import type { Ask, Decision, Finding, Job, JobParked, JobStep, ParkedAs } from "./jobs.ts";
import { atStep, editParked, owesHandOver, parkJob, parkedOf, pick, pickReview, plainParked, proposing, stepAt, APPROVED, WRAPPED_UP } from "./jobs.ts";
import { workBranch, workspaceKey } from "./paths.ts";
import { approves, personFindings, reviewMove } from "../core/personReview.ts";
import { asksForSplit } from "./scope.ts";

const SEEN_KEY = "orchestrator.logs_read";
/** In place of the lines read: the issue was closed when it was last looked at. */
const WAS_CLOSED = -1;

const STEPS: readonly string[] = ["triage", "implement", "review"];
const PARKED_AS: readonly string[] = ["queued", "handed-over", "needs-decision", "needs-review", "not-ready", "escalated"];

const isScopeSoup = (line: { by: { who: string; agent: boolean } }): boolean => line.by.agent && line.by.who === SCOPESOUP.who;
const str = (value: unknown): string => (typeof value === "string" ? value : "");

/** The job the item's log describes, or null when the item may start as new. Pure. */
export function jobFromLog(item: WorkItem): Job | null {
  // An issue with writes off stays open after its change merged (#551). One a person reopened since is new work.
  const reopened = item.merged?.reopened;
  const log = (item.log ?? []).filter((line) => isScopeSoup(line) && (reopened === undefined || Date.parse(line.at) > Date.parse(reopened)));
  if (log.length === 0 || item.state === "done" || item.state === "abandoned" || (item.merged && !reopened)) return null;
  const { job, of, sessions, approved } = fromLines(item, log, log[0]!.at);

  // 1. Waits for the answer.
  const open = (item.openQuestions ?? []).filter(isScopeSoup);
  const asked = open[open.length - 1];
  if (asked) {
    // A question's own line: of one instant, the line of its set and text, as another park of that instant may have asked before it
    // (multiplayer long seed 11: a not-ready park answered, then a park of two questions, all in one second).
    const lineOf = (question: OpenQuestion): LogRecord | undefined => {
      const sameAt = of("question").filter((each) => Date.parse(each.at) === Date.parse(question.at));
      return sameAt.find((each) => each.fields.question === question.question && (question.set === undefined || each.fields.set === question.set)) ?? sameAt[0];
    };
    const line = lineOf(asked);
    const parked = str(line?.fields.parked);
    const as: ParkedAs = PARKED_AS.includes(parked) ? (parked as ParkedAs) : "needs-decision";
    const set = as === "needs-decision" && !asked.proposal ? questionSet(open, lineOf) : [];
    // Triage asked several questions (park writes one log line each): all of them wait again, in log order.
    if (set.length > 1) return parkOnDecisions(job, set);
    // The implement step asked: it waits at that step, and an answer goes on with its work on the pushed branch, told where the last
    // implementor stopped when it wrapped up (#271).
    const byStep = str(line?.fields.step) === "implement";
    if (byStep) {
      toImplement(job, line, approved);
      const wrapped = sessions.filter((each) => each.fields.role === "implement").pop();
      if (wrapped?.fields.wrapUp === true) job.resumeWith = `${WRAPPED_UP} ${str(wrapped.fields.summary) || "it said nothing"}`;
    }
    // A failed hand-over is past triage: it waits at the step whose work is handed over, as where it failed. At triage a person's restart
    // since would not end it (`outOfDate`), and it would ask them again (#437).
    // A person's review of the approved change waits at the review step, as its hand-over would (#462).
    if (as === "needs-review") job.at = atStep("review");
    if (line?.fields.retry === "hand-over") {
      if (sessions[sessions.length - 1]?.fields.role === "review") job.at = atStep("review");
      else toImplement(job, line, approved);
    }
    // The line says how it was parked: a failed hand-over is an escalation, and only a question or an escalation is the implement step's.
    const reason = asked.question;
    const at = fromSet(job, asked);
    const state: JobParked = line?.fields.retry === "hand-over" ? { as: "escalated", retry: "hand-over", reason, at }
      : byStep && as === "needs-decision" ? { as, byStep: true, reason, at }
      : byStep && as === "escalated" ? { as, byStep: true, reason, at }
      : plainParked(as, reason, at);
    parkJob(job, state, as === "needs-decision" ? askedOne(job, item, asked) : undefined);
    return job;
  }
  // A person started it again since the last session (To do, Triage, Start over; #271, #277): from there, not from what that session named.
  const restart = restartedSince(item);
  if (restart?.to === "todo") return null;
  // As the Triage move makes it (`applyMove`): the work before is dropped, the branch stays, and the job starts at the move.
  if (restart?.to === "triage") return { item: job.item, workspace: job.workspace, branch: job.branch, at: atStep("triage"), failures: 0, fixRounds: 0, startedAt: restart.at };
  return resumeFromLines(job, log, sessions, approved, answeredPastTriage(item));
}

/**
 * The job is at the implement step as `line` (a question, or the session line that names it next) left it: to merge what the review
 * approved, when the line says so and the newest revision is the approved one, as on the machine that wrote it (#437); else with a
 * review's open findings, if any.
 */
function toImplement(job: Job, line: LogRecord | undefined, approved: boolean): void {
  const merge = line?.fields.merge === true && approved;
  job.at = { kind: "implement", run: { is: "waiting" }, ...(merge ? { merge } : {}) };
  if (merge) job.resumeWith = APPROVED;
  else openFindings(job);
}

/** Whether the job's revision is named in the Item's log and no later restart, close or reopen set it aside: only then is it waited for (`workHere`). Pure. */
export function headInLog(job: Pick<Job, "head">, log: readonly LogRecord[]): boolean {
  const named = log.findLastIndex((line) => (line.kind === "revision" || line.kind === "review") && job.head !== undefined && line.fields.sha === job.head);
  return named >= 0 && !log.slice(named + 1).some(resetsWork);
}

/** A question that is over in a way that its Item goes on past triage (`answeredPastTriage`), and who answered it. */
interface Answered {
  line: LogRecord;
  by: string;
  /** The person's answer, when one is in the log. */
  text?: string;
}

/**
 * The Item's newest question, when it is over in a way that the Item goes on past triage, as on a machine that had the park (#437): the
 * implement step asked it, or a hand-over failed, and a person answered (`releaseIn`), or it was held for a split and a person's size is
 * not large now (`endHeldForSplit`). Not once work went on since: a session after the question other than the one that ended with it, a person's
 * restart, a close or a reopen. Called with no question of Scope Soup's open. Pure.
 */
function answeredPastTriage(item: WorkItem): Answered | undefined {
  const log = item.log ?? [];
  const at = log.findLastIndex((line) => line.kind === "question" && isScopeSoup(line) && line.fields.branch === undefined);
  const asked = log[at];
  if (!asked || log.slice(at + 1).some(resetsWork)) return undefined;
  // The session that asked writes its line after its question, and names no next step.
  const [own, ...since] = log.slice(at + 1).filter((line) => line.kind === "session" && isScopeSoup(line) && line.fields.wrapUp !== true);
  if (since.length > 0 || (own && (own.by.machine !== asked.by.machine || own.fields.next !== undefined))) return undefined;
  const answers = log.filter((line) => line.kind === "answer" && line.fields.toSet === asked.fields.set);
  const theirs = answers.find((line) => !line.by.agent);
  const answered: Answered = { line: asked, by: theirs?.by.who ?? "A person", ...(theirs && str(theirs.fields.answer) ? { text: str(theirs.fields.answer) } : {}) };
  if (asksForSplit(asked.fields.question)) return (personScope(log)?.size ?? "large") !== "large" ? answered : undefined;
  // One Scope Soup itself ended (the Item went to Backlog) has no answer to go on with.
  return (asked.fields.step === "implement" || asked.fields.retry === "hand-over" || asked.fields.parked === "needs-review") && !answers.some((line) => line.by.agent) ? answered : undefined;
}

/**
 * Whether a line of an Item's log starts its work again, so a revision before it is not the work any more (#344): a person's restart (To
 * do, Triage, Start over) or a state line (a close, or a reopen: an abandon clears the Item's branches). Pure.
 */
export function resetsWork(line: { kind: string; by: { agent: boolean }; fields: Record<string, unknown> }): boolean {
  return line.kind === "edited" && (typeof line.fields.state === "string" || (!line.by.agent && (line.fields.restart === "todo" || line.fields.restart === "triage")));
}

/**
 * A person's To do or Triage move, or Start over, in the Item's log (#271, #277): the work so far is dropped and the Item starts again as
 * new (`todo`) or at triage. Each restart line carries in `after` how many work lines (`workLines`) the log had when it was written, and
 * holds while the log has no more: lines are only ever added (a merge of two machines' logs too), so a work line written after it ends
 * it wherever the clocks put it in the fold. Every restart line is read, not only the one that folds last: a board that had read fewer
 * lines, or whose clock is ahead, writes one that folds later without ending one that still holds. Of those that hold, the newest in the
 * fold says where. Undefined when work came since every one, or there was none. Pure.
 */
export function restartedSince(item: WorkItem): { to: "todo" | "triage"; at: string } | undefined {
  const count = workLines(item.log ?? []);
  const restart = [...(item.log ?? [])].reverse().find((line) => line.kind === "edited" && !line.by.agent && (line.fields.restart === "todo" || line.fields.restart === "triage") && line.fields.after === count);
  return restart ? { to: restart.fields.restart as "todo" | "triage", at: restart.at } : undefined;
}

/**
 * How many lines of an Item's log are work that a restart gives way to: Scope Soup's `session` lines, and a person's hand-back (a
 * `revision` with `handback`), which starts work again on its own. Part of the log's format: a restart's `after` counts these.
 */
export function workLines(log: readonly { kind: string; by: { who: string; agent: boolean }; fields: Record<string, unknown> }[]): number {
  return log.filter((line) => (line.kind === "session" && isScopeSoup(line)) || (line.kind === "revision" && !line.by.agent && line.fields.handback === true)).length;
}

/**
 * How many `session` and `blocked` lines other machines' Scope Soup wrote in the Item's log: a line is another machine's when its writer
 * and machine are not `claimant` (this machine's, as its claims name it). A job keeps the count it took the Item on with (`Job.epoch`):
 * lines are only ever added, a merge of two machines' logs too, so a greater count means another machine went on with the Item since,
 * wherever the clocks put its lines in the fold (#337 step 2). This machine's own lines, read back or not yet, never count. Nor does a
 * wrap-up: the session that asked has its own line, and a wrap-up only sums it up, perhaps long after another machine took the Item over
 * (#437). 0 without claims (one machine). Pure.
 */
export function othersLines(claimant: string | undefined, item: WorkItem | null | undefined): number {
  if (!claimant || !item) return 0;
  return (item.log ?? []).filter((line) => ((line.kind === "session" && line.fields.wrapUp !== true) || line.kind === "blocked") && isScopeSoup(line) && line.by.machine !== undefined && `${line.by.who}@${line.by.machine}` !== claimant).length;
}

/** How many sizes people set in the Item's log. Pure. */
const personScopes = (item: WorkItem): number => (item.log ?? []).filter((line) => line.kind === "scope" && !line.by.agent).length;

/**
 * How many triage rewrite rounds the Item has had: the highest round Scope Soup's question lines in its log name (`rewrite`, meta branch),
 * or its rewrite comments on an issue host (GitHub, Jira). A new rewrite is the round after it. Read from the Item, never kept on the job
 * (#337 step 5), so rounds count on across jobs: a person's restart does not number them from 1 again. Pure.
 */
export function rewriteRounds(item: WorkItem | null | undefined): number {
  const record = item?.hostRecord;
  let most = record ? Math.max(record.rewriteRounds, record.rewrite?.round ?? 0) : 0;
  for (const line of item?.log ?? []) {
    const round = line.kind === "question" && isScopeSoup(line) ? line.fields.rewrite : undefined;
    if (typeof round === "number" && Number.isInteger(round) && round > most) most = round;
  }
  return most;
}

/**
 * The park a question's set names (`<n>@<time>`, written by `parkSet`): the rebuilt job takes its number and time, so it is that park
 * again, and an answer given on this machine's board names that set (#271). A question without one keeps its own time.
 */
function fromSet(job: Job, question: OpenQuestion): string {
  const named = /^(\d+)@(.+)$/.exec(question.set ?? "");
  if (!named || Number.isNaN(Date.parse(named[2]!))) return question.at;
  job.parks = Number(named[1]);
  return named[2]!;
}

/**
 * For a GitHub or Jira Item now that Scope Soup may write to its host: a question it asked while it might not (#551) is only in Scope Soup's
 * record, not in a comment, and may still wait for a person. Then this is the Item with that record as its log, as it was read then. Undefined
 * when no such question waits: it is a comment by now, something newer was asked or answered on the host, or the work went on or started again. Pure.
 */
export function askedWhileWritesOff(item: WorkItem): WorkItem | undefined {
  const log = item.hostRecord?.log ?? [];
  if (item.log || item.state === "done" || item.state === "abandoned" || !log.some((line) => line.kind === "question")) return undefined;
  const { openQuestions, ...rest } = item;
  const read = withLogLines(rest, log);
  const asked = (read.openQuestions ?? []).filter(isScopeSoup).at(-1);
  if (!asked) return undefined;
  const since = (at: string | undefined): boolean => at !== undefined && Date.parse(at) >= Date.parse(asked.at);
  const onHost = [
    ...(openQuestions ?? []).map((question) => ({ question: question.question, at: question.at })),
    ...(item.answers ?? []).map((answer) => ({ question: answer.question, at: answer.askedAt ?? answer.at })),
    ...(item.hostRecord?.rewrite ? [{ question: undefined, at: item.hostRecord.rewrite.at }] : []),
  ];
  // The same words count whatever the clocks say: the host's may be behind this machine's.
  if (onHost.some((each) => since(each.at) || each.question?.trim() === asked.question.trim())) return undefined;
  const after = log.slice(log.findLastIndex((line) => line.kind === "question" && line.fields.question === asked.question) + 1);
  // The session that asked writes its line after its question, and names no next step.
  const [own, ...more] = after.filter((line) => line.kind === "session" && line.fields.wrapUp !== true);
  return more.length > 0 || own?.fields.next !== undefined || after.some(resetsWork) ? undefined : read;
}

/**
 * The job a GitHub or Jira Item's record and comments describe, or null when the Item may start as new. Pure. A triage rewrite
 * that waits, and that the work did not go past (`wentPast`), comes back with its round, questions and rewrite comment: `original` is the body when its sha256 is the rewrite's
 * `bodySha`, else the current body, and the parked state's reason says so. Open question comments come back as the parked state that names them,
 * so their answers are read from the host. Otherwise the log's last session says which step starts again, as on the meta branch.
 */
export function jobFromHost(item: WorkItem): Job | null {
  if (item.state === "done" || item.state === "abandoned") return null;
  const left = askedWhileWritesOff(item);
  // The log names a rewrite's round and not its text: with the job gone there is nothing to accept, and its triage runs again.
  if (left && left.log?.findLast((line) => line.kind === "question" && isScopeSoup(line))?.fields.rewrite === undefined) return jobFromLog(left);
  const record = item.hostRecord;
  const log = (record?.log ?? []).filter(isScopeSoup);
  const inRewrite = new Set(record?.rewriteQuestions ?? []);
  const open = (item.openQuestions ?? []).filter((question) => isScopeSoup(question) && !inRewrite.has(question.id ?? ""));
  const rewrite = record?.rewrite;
  const startedAt = log[0]?.at ?? rewrite?.at ?? open[0]?.at;
  if (startedAt === undefined) return null;
  const { job, sessions, approved } = fromLines(item, log, startedAt);

  if (rewrite && !wentPast(log, rewrite.at)) {
    const questions = rewrite.questions.map((each): Decision => {
      const link = linkAsked(item.ref, each.question);
      return { ...plainChoices(decisionOf(each)), ...(link ? proposing(item.ref, { ...link, ...(each.context ? { reason: each.context } : {}) }) : {}) };
    });
    job.triage ??= { ready: true, size: "medium", paths: [] };
    const ids = rewrite.questions.flatMap((question) => (question.id ? [question.id] : []));
    // With no questions, the rewrite comment's own time, as `rewriteOnHost` keeps it: a read since then that lacks it says it was deleted.
    const askedAt = rewrite.questions[rewrite.questions.length - 1]?.at ?? rewrite.at;
    const asks: Ask = {
      is: "rewrite",
      rewrite: { original: (item.body ?? "").trim(), text: rewrite.text, questions, round: rewrite.round, ...(rewrite.labels ? { labels: rewrite.labels } : {}) },
      posted: { id: rewrite.id, questions: ids, ...(askedAt ? { askedAt } : {}), shown: true },
    };
    const said = rewriteAsks(rewrite.round, questions.map((each) => each.question));
    const note = rewrite.bodyKnown ? "" : " The description the rewrite read is no longer known: the current one is shown as the original.";
    parkJob(job, { as: "needs-decision", reason: `${said}${note}`, at: rewrite.at }, asks);
    return job;
  }

  const asked = open[open.length - 1];
  // A person's review of the approved change waits again at the review step, its comment's answer read from the host (#482);
  // only for a revision the reviewer approved, the newest. Else the change is reviewed again, and a person asked again after that.
  if (asked?.review) {
    job.at = atStep("review");
    if (!approved) return job;
    parkJob(job, { as: "needs-review", reason: asked.question, at: asked.at, ...(asked.id ? { questions: [asked.id] } : {}), askedAt: asked.at });
    return job;
  }
  if (asked) {
    const set = asked.proposal ? [] : open.filter((question) => !question.proposal && question.question.trim() !== "");
    if (set.length > 1) parkOnDecisions(job, set);
    else parkJob(job, { as: "needs-decision", reason: asked.question, at: asked.at }, askedOne(job, item, asked));
    const ids = (set.length > 1 ? set : [asked]).flatMap((question) => (question.id ? [question.id] : []));
    const parked = parkedOf(job)!;
    if (parked.as === "needs-decision") editParked(job, { ...parked, questions: ids, askedAt: asked.at });
    return job;
  }
  // A person's review answered on the host, and nothing done since: Approve hands that revision over, findings go to the implementor.
  const reviewed = reviewAnswered(item, log);
  if (reviewed !== undefined) return afterPersonReview(job, approved, reviewed);
  return resumeFromLines(job, log, sessions, approved);
}

/**
 * The answer to a person's review of the approved change on a GitHub or Jira Item (#482), when that review is the newest question
 * answered there, it asked about the revision of the log's newest review, and the work did not go on since that review: no restart,
 * close or reopen, no new revision or review, and no session after it but the review's own, which names no next step. The log's times
 * are its machines' clocks and the comment's the host's, so they are not compared: the log's order and the revision the question names
 * say it (fail closed: a question that names no revision is not taken). Pure.
 */
function reviewAnswered(item: WorkItem, log: readonly LogRecord[]): string | undefined {
  const answered = (item.answers ?? []).filter((answer) => answer.askedAt !== undefined && !Number.isNaN(Date.parse(answer.askedAt)));
  const newest = answered.reduce<RecordedAnswer | undefined>((last, each) => (!last || Date.parse(each.askedAt!) >= Date.parse(last.askedAt!) ? each : last), undefined);
  if (!newest?.review) return undefined;
  const at = log.findLastIndex((line) => line.kind === "review");
  const sha = at < 0 ? "" : str(log[at]!.fields.sha);
  if (sha.length < 7 || !(newest.question ?? "").includes(sha.slice(0, 7))) return undefined;
  const since = log.slice(at + 1);
  if (since.some((line) => resetsWork(line) || line.kind === "revision")) return undefined;
  const ended = since.filter((line) => line.kind === "session" && line.fields.wrapUp !== true);
  if (ended.length > 1 || ended.some((line) => line.fields.next !== undefined || line.fields.role !== "review")) return undefined;
  return newest.answer;
}

/**
 * A person's review of the approved change answered (#462): Approve hands that revision over; anything else is findings for the
 * implementor, whatever the setting says now. A revision newer than the approved one is reviewed first.
 */
function afterPersonReview(job: Job, approved: boolean, text: string | undefined): Job {
  // Answered by a move on the board: that move, not findings (#482). Its pick was the job's, lost with the store.
  // A move needs no approved revision; an Approve (or a Merge queue move) does, else the change is reviewed again.
  const move = reviewMove(text);
  if (move === "todo" || move === "triage") job.at = atStep("triage");
  else if (move === "implement") job.at = { kind: "implement", run: { is: "waiting" } };
  else if (!approved || move === "in-review") job.at = atStep("review");
  else if (approves(text) || move === "merge-queue") {
    job.at = { kind: "hand-over", step: "review" };
    if (job.reviewedHead !== undefined) job.personApproved = job.reviewedHead;
  } else {
    job.at = { kind: "implement", run: { is: "waiting" } };
    job.resumeWith = personFindings(text);
  }
  return job;
}

/**
 * Whether the work went on past a rewrite comment written at `at` that has no decision (#458): a session of Scope Soup's ended after it
 * and named the next step, or was another step's than triage. The session that asked writes its line after the comment, naming no next
 * step: that is not going on. A rewrite whose questions were answered otherwise than recommended stays without a decision while its
 * triage runs again with the answers; a triage that then rewrites nothing posts nothing, and the old comment reads as waiting. A wrap-up
 * only sums up. Pure.
 */
function wentPast(log: readonly LogRecord[], at: string): boolean {
  return log.some((line) => line.kind === "session" && line.fields.wrapUp !== true && Date.parse(line.at) > Date.parse(at) && (line.fields.next !== undefined || line.fields.role !== "triage"));
}

/** The job's start from Scope Soup's log lines: branch, head, review rounds, and what the sessions answered as far as the cycle reads it. */
function fromLines(item: WorkItem, log: readonly LogRecord[], startedAt: string) {
  const of = (kind: string): LogRecord[] => log.filter((line) => line.kind === kind);
  const revisions = of("revision");
  const newest = revisions[revisions.length - 1];
  const job: Job = {
    item: item.ref,
    workspace: workspaceKey(item.ref),
    branch: str([...revisions].reverse().find((line) => str(line.fields.branch))?.fields.branch) || workBranch(item.ref),
    at: atStep("triage"),
    failures: 0,
    fixRounds: of("review").filter((line) => line.fields.verdict === "fail").length,
    startedAt,
  };
  if (newest) job.head = str(newest.fields.sha);

  // A wrap-up written after another machine built or reviewed says nothing of where the Item is: that machine had gone on with it (#437). A
  // triage there does not count: the implementor's question may be newer, with the clocks putting its lines before that triage (seed 41).
  const ended = of("session");
  const builtBefore = (index: number): LogRecord | undefined => ended.slice(0, index).findLast((each) => each.fields.wrapUp !== true && each.fields.role !== "triage");
  const sessions = ended.filter((line, index) => line.fields.wrapUp !== true || (builtBefore(index)?.by.machine ?? line.by.machine) === line.by.machine);
  const lastOf = (role: string): LogRecord | undefined => sessions.filter((line) => line.fields.role === role).pop();
  const triage = lastOf("triage");
  if (triage) {
    const size = triage.fields.size;
    job.triage = {
      ready: true, size: size === "small" || size === "large" ? size : "medium", paths: triageScope(log)?.paths ?? [],
    };
  }
  const implement = lastOf("implement");
  if (implement) job.implement = { done: true, summary: str(implement.fields.summary) };
  const review = of("review").pop();
  if (review) {
    // Each finding's severity as its line has it (`[must]` or `[should]`); one without is a `must`. The text keeps the mark, as the
    // implementor is told it.
    const findings: Finding[] = (Array.isArray(review.fields.findings) ? review.fields.findings : []).filter((text): text is string => typeof text === "string").map((text) => ({ severity: parseFinding(text).severity ?? "must", text }));
    job.review = { verdict: review.fields.verdict === "pass" ? "approve" : "changes", findings: roundFindings(log, review) ?? findings, ...(str(review.fields.person) ? { person: str(review.fields.person) } : {}) };
    if (str(review.fields.sha)) job.reviewedHead = str(review.fields.sha);
    if (str(review.fields.criterion)) job.personAsked = str(review.fields.criterion);
    // No revision line (a host outage lost it): the revision the review read is the newest known (#268).
    if (!newest && str(review.fields.sha)) job.head = str(review.fields.sha);
  }
  // A round of review roles not finished (#463): the roles' verdicts since the last round's own line, on the newest revision.
  const roundStart = log.findLastIndex((line) => line.kind === "review" || line.kind === "revision");
  const verdicts = log.slice(roundStart + 1).filter((line) => line.kind === "reviewer" && str(line.fields.reviewer) && (job.head === undefined || str(line.fields.sha) === job.head));
  if (verdicts.length > 0) {
    // A role read twice (its line written again after a restart): its newest verdict.
    const newest = [...new Map(verdicts.map((line) => [`${str(line.fields.reviewer)}
${str(line.fields.focus)}`, line])).values()];
    job.reviewers = newest.map((line) => {
      const findings: Finding[] = (Array.isArray(line.fields.findings) ? line.fields.findings : []).filter((text): text is string => typeof text === "string").map((text) => {
        const parsed = parseFinding(text);
        return { severity: parsed.severity ?? "must", text: parsed.text };
      });
      return { role: str(line.fields.reviewer), key: str(line.fields.focus), head: job.head ?? "", review: { verdict: line.fields.verdict === "pass" ? "approve" : "changes", findings, ...(str(line.fields.person) ? { person: str(line.fields.person) } : {}) }, ...(str(line.fields.criterion) ? { asked: str(line.fields.criterion) } : {}) };
    });
  }
  // The newest revision has a passing review. A revision line a host outage lost: the review names the revision it read (#268).
  const approved = review?.fields.verdict === "pass" && (newest ? review.fields.sha === newest.fields.sha : str(review.fields.sha) !== "");
  return { job, of, sessions, approved };
}

/** Several questions wait again, in order, so the first answer does not release the item. The parked state's time is the first one's (`parkedAt`). */
function parkOnDecisions(job: Job, set: readonly OpenQuestion[]): Job {
  const decisions: Decision[] = set.map(decisionOf);
  parkJob(job, { as: "needs-decision", reason: `Triage found ${decisions.length} decisions for a person before the work can start: ${decisions.map((d, i) => `${i + 1}. ${d.question}`).join(" ")}`, at: fromSet(job, set[0]!) }, { is: "questions", list: decisions });
  job.triage ??= { ready: true, size: "medium", paths: [] };
  return job;
}

/** What one waiting question asks: a proposed restructuring, a decision with options, or (none) its text alone. */
function askedOne(job: Job, item: WorkItem, asked: OpenQuestion): Ask | undefined {
  // A proposed restructuring is still waiting for a person.
  if (asked.proposal) return { is: "restructuring", proposal: { ...restructuringNow(item, asked.proposal)! } };
  if (asked.options.length === 0) return undefined;
  job.triage ??= { ready: true, size: "medium", paths: [] };
  return { is: "question", decision: decisionOf(asked) };
}

/**
 * The findings of a round of review roles (#463) as each role's own `reviewer` line has them, marked with the role, for the round's
 * `review` line: those lines are not clipped together, so no role's `must` finding is lost. Undefined when the review was no round.
 */
function roundFindings(log: readonly LogRecord[], review: LogRecord): Finding[] | undefined {
  const at = log.indexOf(review);
  const since = log.slice(0, at).findLastIndex((line) => line.kind === "review");
  const lines = log.slice(since + 1, at).filter((line) => line.kind === "reviewer" && str(line.fields.reviewer) && str(line.fields.sha) === str(review.fields.sha));
  if (lines.length === 0) return undefined;
  const newest = [...new Map(lines.map((line) => [`${str(line.fields.reviewer)}
${str(line.fields.focus)}`, line])).values()];
  return newest.flatMap((line) => (Array.isArray(line.fields.findings) ? line.fields.findings : []).filter((text): text is string => typeof text === "string").map((text) => ({ severity: parseFinding(text).severity ?? "must", text: `(${str(line.fields.reviewer)}) ${text}` })));
}

/** A review that asked for changes and no revision since: a fresh implementor gets the findings. The log's findings already carry their severity and file. */
function openFindings(job: Job): void {
  if (job.review?.verdict !== "changes" || job.review.findings.length === 0 || (job.reviewedHead !== undefined && job.reviewedHead !== job.head)) return;
  job.resumeWith = `The reviewer asked for these changes:\n${job.review.findings.map((finding) => `- ${finding.text}`).join("\n")}\nFix them and commit.`;
}

/**
 * When the store has nothing parked: the step the last session named starts again, the implement step or the failed hand-over whose
 * question is answered goes on (`answered`), or a reviewed change that has not merged (`approved`) is handed over again.
 */
function resumeFromLines(job: Job, log: readonly LogRecord[], sessions: readonly LogRecord[], approved: boolean, answered?: Answered): Job | null {
  // 2. The last session was an implementor's wrap-up (#5) and its question is answered: a fresh implementor goes on with the pushed
  // branch, told where it stopped.
  const last = sessions[sessions.length - 1];
  if (last?.fields.wrapUp === true) {
    toImplement(job, answered?.line, approved);
    job.resumeWith = `${WRAPPED_UP} ${str(last.fields.summary) || "it said nothing"}`;
    return job;
  }
  // The last session said which step comes next: that step starts again.
  const next = str(last?.fields.next);
  if (STEPS.includes(next)) {
    // A review sent the change back to the implementor with its findings, or it is to be merged.
    if (next === "implement" && (last?.fields.role === "review" || last?.fields.merge === true)) toImplement(job, last, approved);
    else job.at = atStep(next as JobStep);
    return job;
  }

  // Its question was answered before this machine made a job of the wait (#437): it goes on as the machine that asked would.
  if (answered?.line.fields.retry === "hand-over") {
    // Unless the answer was their In review pick.
    if (reviewMove(answered.text) === "in-review" && job.head !== undefined) {
      pickReview(job, answered.by);
      return job;
    }
    // The hand-over is done again as that person asked, with their answer for the implementor when it is still not merged.
    job.at = { kind: "hand-over", step: last?.fields.role === "review" ? "review" : "implement", ...(answered.line.fields.merge === true && approved ? { merge: true as const } : {}) };
    pick(job, answered.by, "hand-over");
    return job;
  }
  // A person's review of the approved change (#462).
  if (answered?.line.fields.parked === "needs-review") return afterPersonReview(job, approved, answered.text);
  if (answered) {
    toImplement(job, answered.line, approved);
    return job;
  }

  // 3. Reviewed and not merged: the hand-over (merging) is done again, without a session. Not when a triage ran after that review:
  // the work was dropped and started again from triage (a person's To do or Triage pick), so the old approval hands nothing over.
  const reviewed = log.findLastIndex((line) => line.kind === "review");
  if (approved && !sessions.some((line) => line.fields.role === "triage" && log.indexOf(line) > reviewed)) {
    job.at = { kind: "hand-over", step: "review" };
    return job;
  }
  return null;
}

/** The host holds a question's options and recommendation made inert; the answers they are compared with are read plain (`plainText`). */
const plainChoices = (decision: Decision): Decision => ({
  ...decision, recommendation: plainText(decision.recommendation),
  options: decision.options.map((option) => (typeof option === "string" ? plainText(option) : { ...option, label: plainText(option.label) })),
});

const decisionOf = (asked: OpenQuestion): Decision => ({ question: asked.question, options: asked.options, recommendation: asked.recommendation ?? "", ...(asked.context ? { context: asked.context } : {}), ...(asked.multiSelect ? { multiSelect: true as const } : {}) });

/**
 * The open questions of the newest park, in log order: those of its set (`parkSet`), kept when a "needs-decision" park asked them and not
 * a proposed restructuring. Not read from where the lines stand: other lines of the same second may come between them (#390).
 */
function questionSet(open: readonly OpenQuestion[], lineOf: (question: OpenQuestion) => LogRecord | undefined): OpenQuestion[] {
  const newest = open[open.length - 1]!;
  return open.filter((question) => question.set === newest.set && !question.proposal && lineOf(question)?.fields.parked === "needs-decision" && question.question.trim() !== "");
}

/** The Items whose log was read, by key: how many lines of other machines' work (`othersLines`) and of people's sizes it had then. */
function readSeen(store: Store): Record<string, number> {
  try {
    const value: unknown = JSON.parse(store.getValue(SEEN_KEY) ?? "{}");
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, number>) : {};
  } catch {
    return {};
  }
}

/**
 * The Item's log is read again, as at first sight, once no other machine holds it: its job here was dropped because another machine
 * goes on with it (#271), so what this machine knew of it is old.
 */
export function readAgain(store: Store, key: string): void {
  const { [key]: read, ...seen } = readSeen(store);
  if (read !== undefined) store.setValue(SEEN_KEY, JSON.stringify(seen));
}

/** Whether an Item's log was read for a job already: one whose job was dropped in this tick (`readAgain`) is read by the next, and not started as new before. */
export function logsRead(store: Store): (item: WorkItem) => boolean {
  const seen = readSeen(store);
  return (item) => seen[refKey(item.ref)] !== undefined;
}

/**
 * What is said when this machine takes on an Item whose holder's claim ran out: a machine that lets its claim go pushed its work first,
 * and one whose claim ran out (it is off) may not have. A revision the log names is looked for before the step starts (`workHere`), so
 * the step may wait for it.
 */
function unpushedElsewhere(job: Job, item: WorkItem, claimant: string | undefined): string {
  const holder = item.holder;
  if (!claimant || !holder?.actor.bot || holder.actor.id === claimant) return "";
  const from = headInLog(job, item.log ?? []) ? `once revision ${job.head!.slice(0, 7)} is here or on the remote` : "from what is pushed";
  return `, ${from}: the claim of ${holder.actor.name} ran out, and work it has not pushed is merged into the branch once that machine is back`;
}

/**
 * Rebuilds jobs for items seen for the first time in this store, or seen again after another machine's Scope Soup held them or worked on
 * them while there was no job here (this machine was off and never read that claim, #437), and returns their keys. Their answers are
 * read from the logs on every read (`knownAnswers`).
 */
export function recoverFromLogs(ctx: Context, items: readonly WorkItem[]): string[] {
  const { store } = ctx.deps;
  const seen = readSeen(store);
  // An item another machine holds is its work: its log is not taken over here. It is read again once the claim is gone, so a wait
  // for a person's answers that machine posted (it holds no claim, #271) is a wait here too, and the claim decides who goes on.
  const claimant = ctx.deps.actions.claimant;
  const heldElsewhere = (item: WorkItem): boolean =>
    !!claimant && !!item.holder && item.holder.actor.id !== claimant && holdStands(item.holder, Date.parse(ctx.at));
  const takenElsewhere = new Set(items.filter((item) => heldElsewhere(item) && item.holder!.actor.bot === true && !ctx.jobs[refKey(item.ref)]).map((item) => refKey(item.ref)));
  const known = Object.fromEntries(Object.entries(seen).filter(([key]) => !takenElsewhere.has(key)));
  const fresh: WorkItem[] = [];
  for (const item of items) {
    const key = refKey(item.ref);
    const read = known[key];
    if (read === undefined && heldElsewhere(item)) continue;
    // An issue whose log is its record (writes off, #551): a close on the host writes no line, so the questions open then are open again
    // when a person reopens it, and wait again.
    if (isIssue(item) && item.log && (item.state === "done" || item.state === "abandoned")) {
      known[key] = WAS_CLOSED;
      continue;
    }
    if (read === WAS_CLOSED) {
      if (heldElsewhere(item)) continue;
      known[key] = othersLines(claimant, item) + personScopes(item);
      if (item.needsDecision || askedWhileWritesOff(item)) fresh.push(item);
      continue;
    }
    // A person's size counts too: set after the log was read, it may take an answered question about a split past triage (#485).
    const lines = othersLines(claimant, item) + personScopes(item);
    // With a job here the tick itself looks at what other machines wrote (`outOfDate`). On GitHub or Jira, an open issue whose question
    // or rewrite comments of Scope Soup's wait with no job here (it was closed and reopened there, say) waits on them again: a rewrite
    // no job is parked on could be decided by nobody.
    const asksOnHost = !item.log && item.needsDecision === true && !ctx.jobs[key] && !heldElsewhere(item);
    if (read === undefined || (lines > read && !ctx.jobs[key] && !heldElsewhere(item)) || asksOnHost) fresh.push(item);
    else if (!ctx.jobs[key]) continue;
    known[key] = lines;
  }
  const rebuilt: string[] = [];
  for (const item of fresh) {
    const key = refKey(item.ref);
    if (ctx.jobs[key]) continue;
    // An Item of GitHub or Jira (a question comment has an id).
    const onHost = !item.log && (!!item.hostRecord || (item.openQuestions ?? []).some((question) => question.id !== undefined));
    if (!item.log && !onHost) continue;
    const job = onHost ? jobFromHost(item) : jobFromLog(item);
    if (!job) continue;
    // Backlog is no work (#221): a step that would start again there is not rebuilt, as a move to Backlog drops it (the
    // move's drop may have been lost with the store). What waits for a person there still waits. Said with an event, as an owed
    // hand-over of approved work is not made either (a GitHub Item whose To do label was taken off, say).
    if (item.backlog && !parkedOf(job)) {
      const owes = owesHandOver(job);
      const what = owes ? "the hand-over of its reviewed change is not made" : `its ${stepAt(job)} step does not start again`;
      ctx.commit("orchestrator.recover_skipped", `Not rebuilt from the item's ${onHost ? `record and comments on ${item.ref.host}` : "log"}: ${item.ref.id} is in Backlog, so ${what}. A person moves it to To do to start it again.`, key, { step: stepAt(job), ...(owes ? { owes: "hand-over" } : {}) });
      continue;
    }
    // Rebuilt on an Item in To do: seen there, so a move to Backlog on another machine gives it up (`readInBacklog`, #221).
    if (!item.backlog) job.seenInTodo = true;
    // It takes the Item on with what its log says now, other machines' work in it too.
    job.epoch = othersLines(claimant, item);
    ctx.jobs[key] = job;
    rebuilt.push(key);
    const parked = parkedOf(job);
    const elsewhere = unpushedElsewhere(job, item, claimant);
    const said = parked ? `parked as "${parked.as}": ${parked.reason}` : `${owesHandOver(job) ? `${job.pick ? "a person answered its failed hand-over" : "reviewed and not merged"}: the hand-over is done again` : `the ${stepAt(job)} step ${elsewhere ? "is next" : "starts again"}`}${elsewhere}`;
    ctx.commit("orchestrator.recovered", `Rebuilt from the item's ${onHost ? `record and comments on ${item.ref.host}` : "log"}: ${said}`, key, { step: stepAt(job) });
  }
  const now = JSON.stringify(known);
  if (now !== JSON.stringify(seen)) store.setValue(SEEN_KEY, now);
  return rebuilt;
}

