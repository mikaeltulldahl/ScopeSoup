// W, what an Item waits for, worked out by the checker on its own from the job, the sessions and the switches (the table in
// issue #211). It shares no code with the product's views on purpose: when the two disagree, rule A1 says so.

import type { Job } from "../orchestrator/jobs.ts";
import type { LogRecord, WorkItem } from "../model/types.ts";
import { itemTextHash } from "../core/answerReuse.ts";
import { askOf, mergeApproved, parkedOf, pickedFor, rewritePosted, sessionIdOf, stepAt, STEP_PICK, waitingOf, writingOf } from "../orchestrator/jobs.ts";

export type Role = "triage" | "implement" | "review";
export type PersonWait = "answer" | "rewrite" | "restructuring" | "not-ready" | "escalated" | "merge" | "review" | "holds";
export type StartCause = "backlog" | "switch" | "level" | "usage" | "pace" | "timer" | "text" | "same-files" | "claim" | "elsewhere" | "cap" | "slot";

export type FirstStep = { role: Role; cause: StartCause };

export type W =
  | { kind: "nothing" }
  | { kind: "not-started" }
  | { kind: "session"; role: Role; settling?: true }
  | { kind: "person"; why: PersonWait; n?: number }
  /** Parked for a person, and nothing it asked is open any more (`settledInLog`): no person is waited for, the next tick goes on. */
  | { kind: "answered" }
  /** Parked on what an issue host could not take yet (`retry: "post"`): nobody's turn, and each tick posts it again (#452). */
  | { kind: "posting" }
  | { kind: "blocker"; on: string[] }
  | { kind: "queue" }
  | { kind: "start"; role: Role; cause: StartCause };

export interface WaitInput {
  item: WorkItem;
  job: Job | undefined;
  /** The roles of the item's live sessions. */
  live: Role[];
  /** The job names a session that is over and the tick has not settled yet. */
  settling?: boolean;
  /** That session's role, which may differ from the job's step: a person's pick over it changed the step (#268). */
  settlingRole?: Role;
  /** Open items by ref key, for blockers and children. */
  open: ReadonlyMap<string, WorkItem>;
  /** The host counts an open child of it that the store does not have as one (`unreadChild`). */
  unreadChild?: boolean;
  switches: Record<Role, string>;
  level: number;
  usageReserve: boolean;
  /** Nothing runs and a window is over its pace line and not fresh: no session starts (#223). */
  paceHolds?: boolean;
  /** As many things wait for a person as the cap on new work, or more (#223). */
  workCapped?: boolean;
  /** The same for the cap on new triage. */
  triageCapped?: boolean;
  /** A change that is not its own work is open or merged for it: no tick starts it as new. */
  covered?: boolean;
  now: string;
  /** Live sessions in all, and the limit. */
  liveCount: number;
  slots: number;
  /** Other items that are busy (implement begun, change not on main), with the paths their triage named. */
  busy: { key: string; paths: string[]; conflicts: string[] }[];
  /** This machine's claimant id. */
  claimant: string;
  /** Where claims are shared: the revision its log names, made by another machine, is in neither this clone nor the remote (#344). */
  workElsewhere?: boolean;
}

const STEP_LEVEL: Record<Role, number> = { triage: 1, implement: 2, review: 3 };

const closed = (item: WorkItem): boolean => item.state === "done" || item.state === "abandoned";

/** An Item's log: its own on the meta branch, the one in Scope Soup's records for an issue of GitHub's. */
export const recordOf = (item: WorkItem | undefined): LogRecord[] => item?.log ?? item?.hostRecord?.log ?? [];

/**
 * The paths an Item's work is known by (#369): a person's, as the newest `scope` line in its log names them, else what its triage named.
 * The checker's own reading of the log, apart from the product's (`jobScope`).
 */
export function pathsInUse(item: WorkItem | undefined, job: Job | undefined): string[] {
  const log = recordOf(item);
  for (let at = log.length - 1; at >= 0; at--) {
    const line = log[at]!;
    if (line.kind === "scope" && ["small", "medium", "large"].includes(line.fields.size as string)) {
      return [...new Set((Array.isArray(line.fields.paths) ? line.fields.paths : []).filter((p): p is string => typeof p === "string" && p.trim() !== "").map((p) => p.trim()))];
    }
  }
  return [...new Set(job?.triage?.paths ?? [])];
}

/** The size in use (#369): a person's newest `scope` line's, else the triage's. */
export function sizeInUse(item: WorkItem | undefined, job: Job | undefined): string | undefined {
  const log = recordOf(item);
  for (let at = log.length - 1; at >= 0; at--) {
    const line = log[at]!;
    if (line.kind === "scope" && ["small", "medium", "large"].includes(line.fields.size as string)) return line.fields.size as string;
  }
  return job?.triage?.size;
}

export function personHolds(item: WorkItem, claimant: string): boolean {
  const holder = item.holder;
  return !!holder && holder.actor.bot !== true && holder.actor.id !== claimant;
}

/**
 * The host counts more children of `item` than the store has, and more open ones: a child made one elsewhere, read here only as the
 * parent's count. The parent waits on it as on any open child (#386). `items`: the store's, closed ones too.
 */
export function unreadChild(item: WorkItem, items: readonly WorkItem[]): boolean {
  const self = `${item.ref.host}:${item.ref.kind}:${item.ref.id}`;
  const read = items.filter((each) => each.parent && !each.parentInLog && `${each.parent.host}:${each.parent.kind}:${each.parent.id}` === self);
  return read.length < (item.children ?? item.openChildren) && read.filter((each) => !closed(each)).length < item.openChildren;
}

/** How W names a child the store does not have as one: no Item's key. */
export const unreadChildKey = (parent: string): string => `${parent}'s unread child`;

/**
 * Nothing the parked job asked is open any more in the Item's log as this store has it (#447): its question lines (those of its
 * park's set; for a job rebuilt from the log, the set of the line of its time) are all answered or ended. Before they are read back, an
 * answer to the whole set, or one to each question. Not a rewrite answered on this machine's board: its own request settles it, and a write
 * of it that failed leaves it to be pressed again. The checker's own reading, apart from the product's (`answeredInLog`).
 */
export function settledInLog(item: WorkItem, job: Job, claimant: string): boolean {
  const parked = parkedOf(job);
  if (!parked || parked.as === "queued" || parked.as === "handed-over" || parked.retry === "post") return false;
  const log = item.log ?? [];
  const ask = askOf(job);
  // Only lines that ask what this park asks: a park that took another's place in the same instant (a stopped restructuring) has its set.
  const texts = [parked.reason, ...(ask?.is === "question" ? [ask.decision.question] : ask?.is === "questions" ? ask.list.map((each) => each.question) : ask?.is === "rewrite" ? ask.rewrite.questions.map((each) => each.question) : [])];
  const questions = log.filter((line) => line.kind === "question" && line.by.agent && texts.includes(String(line.fields.question)));
  const own = `${job.parks ?? 0}@${parked.at}`;
  const rebuilt = job.parks === undefined ? questions.find((line) => Date.parse(line.at) === Date.parse(parked.at))?.fields.set : undefined;
  const set = questions.some((line) => line.fields.set === own) ? own : rebuilt ?? own;
  const asked = questions.filter((line) => line.fields.set === set);
  // By its set, an answer with `toQuestion` names only a question line of that text: one to a rewrite's question by its index (#444) names
  // none, and leaves the rewrite to its decision.
  const bySet = (line: (typeof log)[number]): boolean => line.fields.toSet === set && (typeof line.fields.toQuestion !== "string" || asked.some((each) => each.fields.question === line.fields.toQuestion));
  const here = log.some((line) => line.kind === "answer" && !line.by.agent && `scopesoup@${line.by.machine}` === claimant && (bySet(line) || asked.some((each) => line.fields.toSet === undefined && Date.parse(String(line.fields.to)) === Date.parse(each.at))));
  if (ask?.is === "rewrite" && here) return false;
  if (asked.length > 0) return !(item.openQuestions ?? []).some((q) => asked.some((line) => line.fields.question === q.question && Date.parse(line.at) === Date.parse(q.at)));
  const answers = log.filter((line) => line.kind === "answer" && !line.by.agent && line.fields.toSet === set);
  if (ask?.is === "rewrite" || ask?.is === "restructuring") return false;
  return answers.some((line) => line.fields.toQuestion === undefined) || (ask?.is === "questions" && ask.list.every((each) => answers.some((line) => line.fields.toQuestion === each.question)));
}

/**
 * On GitHub a question is a comment, and so is its answer: nothing the job asked there is open any more once each question it waits on has an
 * answer in the Item as this store has it, or one was deleted, or the rewrite it waits on has its decision. A read older than the questions says nothing.
 */
export function settledInComments(item: WorkItem, job: Job): boolean {
  const parked = parkedOf(job);
  const given = (id: string): boolean => (item.answers ?? []).some((answer) => answer.to === id);
  const rewrite = rewritePosted(job);
  if (rewrite) return given(rewrite.id);
  const ids = parked?.questions ?? [];
  if (ids.length === 0 || (parked?.askedAt && Date.parse(item.updatedAt) < Date.parse(parked.askedAt))) return false;
  const open = (id: string): boolean => (item.openQuestions ?? []).some((q) => q.id === id);
  // One that is neither open nor answered was deleted there: the Item starts again, whatever the others get (#634).
  return ids.some((id) => !open(id) && !given(id)) || ids.every((id) => given(id) && !open(id));
}

export function waitsFor(input: WaitInput): W {
  const { item } = input;
  // A merged job of an Item reopened since (its merge marker undone, or a close with nothing to change undone) is over: the next tick
  // drops it, and the Item waits as one with no job (#482).
  const reopened = input.job?.at.kind === "merged" && !closed(item) && (item.merged?.reopened !== undefined || input.job.nothingLeft !== undefined);
  const job = reopened ? undefined : input.job;
  if (closed(item) || job?.at.kind === "merged") return { kind: "nothing" };
  // #211: a person's hold; a running session; parked for a person; blocker; text; same files; switch or level; usage; timer;
  // claim; slot.
  if (personHolds(item, input.claimant)) return { kind: "person", why: "holds" };
  const role = (job ? stepAt(job) : "triage") as Role;
  if (input.live.length > 0) return { kind: "session", role: input.live[input.live.length - 1]! };
  // A session that ended and that the tick has not read yet is still the step's session.
  if (input.settling) return { kind: "session", role: input.settlingRole ?? role, settling: true };
  const parked = parkedOf(job);
  if (job && parked) {
    if (parked.retry === "post") return { kind: "posting" };
    if (parked.as === "queued") return { kind: "queue" };
    if (parked.as === "handed-over") return { kind: "person", why: "merge" };
    if (settledInLog(item, job, input.claimant) || settledInComments(item, job)) return { kind: "answered" };
    if (parked.as === "not-ready") return { kind: "person", why: "not-ready" };
    if (parked.as === "escalated") return { kind: "person", why: "escalated" };
    if (parked.as === "needs-review") return { kind: "person", why: "review" };
    const ask = askOf(job);
    if (ask?.is === "restructuring") return { kind: "person", why: "restructuring" };
    if (ask?.is === "rewrite") return { kind: "person", why: "rewrite" };
    const asked = ask?.is === "questions" ? ask.list.length : 1;
    const answered = ask?.is === "questions" ? ask.answered?.length ?? 0 : 0;
    return { kind: "person", why: "answer", n: Math.max(0, asked - answered) };
  }
  // In Backlog with no work under way, nothing starts until a person moves it to To do, whatever else holds it back (#221): the
  // board shows it in Backlog, blocked or not (a person's Triage pick there that found a blocker, say).
  if (!job && item.backlog) return { kind: "not-started" };
  const self = `${item.ref.host}:${item.ref.kind}:${item.ref.id}`;
  // A parent waits on its open children as on its blockers (#386).
  const children = [...input.open.entries()].filter(([, other]) => other.parent && `${other.parent.host}:${other.parent.kind}:${other.parent.id}` === self).map(([key]) => key);
  const blockers = [...item.blockedBy.map((ref) => `${ref.host}:${ref.kind}:${ref.id}`).filter((key) => input.open.has(key)), ...children, ...(input.unreadChild ? [unreadChildKey(self)] : [])];
  // A person's Triage pick runs on a blocked Item too (#156): they asked for a look at it as it is, blockers and all (#243, A4).
  const pickedTriage = role === "triage" && pickedFor(job, "triage") !== undefined;
  if (blockers.length > 0 && !pickedTriage) return { kind: "blocker", on: [...new Set(blockers)] };
  // A job a person put back (To do, Backlog) is dropped by the next tick: nothing of it waits.
  if (!job || pickedFor(job, "todo")) return { kind: "not-started" };
  const start = (cause: StartCause): W => ({ kind: "start", role, cause });
  // In Backlog after a person's one-off triage, the implement step waits for a person to move it to To do (#221); work begun
  // (a revision, an implementor's result or session, something to resume, a failed attempt, an approval to merge) is never held there.
  if (item.backlog && role === "implement" && !pickedFor(job, "implement") && newWork(job)) return start("backlog");
  // An owed hand-over is made without a session and reads no description: only the step after it waits for the text.
  const writing = job.at.kind === "hand-over" ? undefined : writingOf(job);
  if (writing && writing.from === itemTextHash(item) && Date.parse(input.now) - Date.parse(writing.at) < 30 * 60_000) return start("text");
  const begun = implementBegun(job);
  if (role === "implement" && !begun) {
    const paths = pathsInUse(item, job);
    // The Items a person linked it to with `conflictsWith` (#368); the other side is the busy Item's own `conflicts`.
    const mine = (item.links ?? []).filter((l) => l.type === "conflictsWith").map((l) => l.item.id);
    const id = item.ref.id;
    if (input.busy.some((other) => other.paths.some((p) => paths.includes(p)) || mine.includes(other.key.split(":").pop()!) || other.conflicts.includes(id))) return start("same-files");
  }
  const picked = pickedFor(job, STEP_PICK[role]);
  // A switch the level does not show yet is not what holds it.
  if (STEP_LEVEL[role] > input.level && !picked) return start("level");
  // A pick runs whatever the level, but from the level that shows the role's switch the switch decides (#156); below it,
  // Stop (every role's switch stopped) holds the pick too (#482).
  const stopped = Object.values(input.switches).every((each) => each === "stopped");
  if (input.switches[role] !== "started" && (!picked || input.level >= STEP_LEVEL[role] || stopped)) return start("switch");
  if (input.usageReserve) return start("usage");
  if (input.paceHolds) return start("pace");
  const notBefore = waitingOf(job)?.notBefore;
  if (notBefore && notBefore > input.now) return start("timer");
  const holder = item.holder;
  if (holder && holder.actor.bot === true && holder.actor.id !== input.claimant && (!holder.until || holder.until > input.now)) return start("claim");
  // Its work is on another machine and not pushed yet: it waits for that, not for a slot (#344).
  if (input.workElsewhere) return start("elsewhere");
  // New work waits while too much waits for a person; a person's pick does not (#223).
  if (input.workCapped && newWork(job) && !pickedFor(job, "implement")) return start("cap");
  return start("slot");
}

/**
 * Where W is `not-started` for an Item with no job that a tick takes as new: the step its job would start with, and the first cause in
 * #211's order that keeps it from starting (#542). Undefined for any other W, and when no tick takes the Item as new (a draft, a question
 * of its own, a change that covers it, a state that is not To do or a person's bare In progress mark). Every new Item starts with its
 * triage, but for one that states its size (a `size:small` or `size:medium` label) from level 2. Rule A1 reads it for the card's words;
 * W itself, which the other rules read, is as before. The checker's own reading, apart from the product's (`readyItems`, the tick's
 * dispatch).
 */
export function firstStep(input: WaitInput, w: W): FirstStep | undefined {
  const { item } = input;
  if (input.job || w.kind !== "not-started" || item.backlog) return undefined;
  const marked = item.state === "doing" && !item.holder && !item.startedOutside;
  if ((item.state !== "todo" && !marked) || item.draft || item.needsDecision || (item.openQuestions ?? []).length > 0 || input.covered) return undefined;
  const sized = item.labels.some((label) => ["size:small", "size:medium"].includes(label.trim().toLowerCase()));
  const role: Role = input.level >= 2 && sized ? "implement" : "triage";
  const cause = (): StartCause => {
    if (STEP_LEVEL[role] > input.level) return "level";
    if (input.switches[role] !== "started") return "switch";
    if (input.usageReserve) return "usage";
    if (input.paceHolds) return "pace";
    // Any agent's claim that stands: with no job here, this machine's own left over holds it too.
    const holder = item.holder;
    if (holder && holder.actor.bot === true && (!holder.until || holder.until > input.now)) return "claim";
    // New triage and new work wait while too much waits for a person (#223).
    if (role === "triage" ? input.triageCapped : input.workCapped) return "cap";
    return "slot";
  };
  return { role, cause: cause() };
}

/**
 * Something of the implement step has begun: a change, an implementor's result, a session to resume (one a limit cut off, #268: its
 * files are in that session's hands), or a failed attempt. Only a first implement step waits for the same files. Kept apart from the product's own count, so
 * the checker can catch a mistake there.
 */
export function implementBegun(job: Job): boolean {
  // A failed attempt of the step (its `failures`) has begun it too: the retry is no first implement step (#296, multiplayer seeds 14, 356).
  return !!(job.head || job.implement || waitingOf(job)?.resume || (stepAt(job) === "implement" && job.failures > 0));
}

/**
 * Busy, for same-files waits (#187): its implement step has begun or runs, or its change is with review, the queue or a person,
 * and it is not on main.
 */
export function isBusy(job: Job, onMain: boolean): boolean {
  const parked = parkedOf(job);
  const step = stepAt(job);
  if (job.at.kind === "merged" || onMain) return false;
  if (parked) return parked.as === "queued" || parked.as === "handed-over" || !!job.head || !!job.queued || (parked.byStep === true && step === "implement");
  return step === "review" || (step === "implement" && (!!sessionIdOf(job) || !!job.head || !!job.implement || !!job.agentSession || !!job.resumeWith || !!waitingOf(job)?.resume || job.failures > 0));
}

export function wText(w: W): string {
  switch (w.kind) {
    case "session":
      return `session(${w.role})`;
    case "person":
      return `person(${w.why}${w.n !== undefined ? ` ${w.n}` : ""})`;
    case "blocker":
      return `blocker(${w.on.map((key) => key.split(":").pop()).join(",")})`;
    case "start":
      return `start(${w.role}, ${w.cause})`;
    default:
      return w.kind;
  }
}

/** The lane a person's wait is in under #211 (a): the stage the work is at; with no change yet, To do (or Backlog, #221). */
export function stageLane(item: WorkItem, job: Job | undefined): string {
  if (job && (stepAt(job) === "review" || job.reviewedHead)) return "in-review";
  if (job && (job.head || (stepAt(job) === "implement" && job.implement))) return "in-progress";
  return item.backlog ? "backlog" : item.state === "doing" && !item.holder?.actor.bot ? "in-progress" : "todo";
}

/** The implement step is new work: it has not begun (no change, no session of it, nothing to resume, no attempt yet). */
export function newWork(job: Job): boolean {
  return stepAt(job) === "implement" && !job.head && !job.implement && !job.agentSession && job.resumeWith === undefined && !waitingOf(job)?.resume && job.failures === 0 && !mergeApproved(job);
}
