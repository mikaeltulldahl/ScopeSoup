// Reads everything the board needs from the store in one go.

import { logOf } from "../orchestrator/scope.ts";
import { loadOutbox, withOutbox } from "../orchestrator/outbox.ts";
import type { JobStage, Snapshot, RunnerState, SyncState } from "../core/snapshot.ts";
import { buildIndex, emptySnapshot } from "../core/snapshot.ts";
import { laneOf } from "../core/lanes.ts";
import type { Batch, Change, Ref, Parked, ParkedAsk, Run, Session, WorkItem } from "../model/types.ts";
import { refKey } from "../model/types.ts";
import type { Job } from "../orchestrator/jobs.ts";
import { descriptionChanged } from "../core/rewriteBody.ts";
import { loadJobs, rewriteGiven, rewritePosted, resumesStep, parkedOf, stepAt, askOf, answeredOf, answeredElsewhere, postingProblem, settledWords, askedInLog, rewriteLeft, pushNotice, keepsOf } from "../orchestrator/jobs.ts";
import { phaseOf, pickOf } from "../orchestrator/phase.ts";
import { jobFromLog } from "../orchestrator/recover.ts";
import { holdStands } from "../model/people.ts";
import { readOwedPushes } from "../orchestrator/owedPushes.ts";
import { busyElsewhere, busyItems, sameFilesWait } from "../orchestrator/candidates.ts";
import { waitsOn } from "../core/sameFiles.ts";
import { readQueueHealth } from "../orchestrator/queueHealth.ts";
import { openProposedRewrites } from "../orchestrator/aboutOthers.ts";
import { readLinks } from "../store/links.ts";
import { conflictsOf } from "../core/links.ts";
import { knownAnswers } from "../store/answers.ts";
import { readPacing, waitingForPerson } from "../orchestrator/pacing.ts";
import { readControl } from "../store/control.ts";
import { cutCheckOf } from "../store/queueCheck.ts";
import { reviewQuestion } from "../core/personReview.ts";
import { KEYS } from "../store/keys.ts";
import type { Store } from "../store/store.ts";

export { KEYS } from "../store/keys.ts";

function parse<T>(text: string | null, fallback: T, ok: (value: unknown) => boolean): T {
  if (text === null) return fallback;
  try {
    const value: unknown = JSON.parse(text);
    return ok(value) ? (value as T) : fallback;
  } catch {
    return fallback;
  }
}

/**
 * The board's snapshot. `self` is this machine's claimant (`scopesoup@<machine>`): its own leftover claims are not Items another
 * machine's agent holds (`busyElsewhere`).
 */
export function loadSnapshot(store: Store, now: string, self?: string): Snapshot {
  const queue = readQueueHealth(store);
  const idle = store.getValue(KEYS.idle);
  const pacing = readPacing(store);
  const paced = pacing?.held;
  const cutCheck = cutCheckOf(store);
  const proposedRewrites = openProposedRewrites(store);
  const works = withOutbox(store.list<WorkItem>("work"), loadOutbox(store), loadJobs(store));
  const byKey = new Map(works.map((work) => [refKey(work.ref), work]));
  return {
    ...(self ? { claimant: self } : {}),
    ...(proposedRewrites.length > 0 ? { proposedRewrites } : {}),
    ...(idle ? { idle } : {}),
    ...(paced ? { paced } : {}),
    ...(pacing?.budgetHeld ? { budgetHeld: pacing.budgetHeld } : {}),
    // Counted as the tick counts it before a new start, from the store as it is now.
    ...(pacing?.caps ? { waiting: { count: waitingForPerson(store.list<WorkItem>("work"), loadJobs(store)), caps: pacing.caps } } : {}),
    ...(() => {
      // Not while a job here owns the branch: that job pushes it, and the entry waits.
      const jobs = loadJobs(store);
      const owed = readOwedPushes(store).filter((each) => !jobs[each.item]).map(({ item, branch, error, since, letGo }) => {
        // Another machine or a person holds the Item: this machine keeps no claim on it.
        const holder = byKey.get(item)?.holder;
        const heldBy = holder && holder.actor.id !== self && holdStands(holder, Date.now()) ? holder.actor.name : undefined;
        return { id: item.split(":").pop() ?? item, branch, error, since, ...(letGo ? { letGo } : {}), ...(heldBy ? { heldBy } : {}) };
      });
      return owed.length > 0 ? { owedPushes: owed } : {};
    })(),
    ...(queue ? { queue } : {}),
    // Scope Soup's own blockers show as the host's do.
    works,
    changes: store.list<Change>("change"),
    runs: store.list<Run>("run"),
    batches: store.list<Batch>("batch"),
    ...(cutCheck !== undefined ? { cutCheck } : {}),
    sessions: store.list<Session>("session"),
    runners: parse<RunnerState[]>(store.getValue(KEYS.runners), [], Array.isArray),
    usage: store.latestUsageSample(),
    usageHistory: store.usageSamplesSince(new Date(Date.now() - 25 * 3600_000).toISOString()),
    ...(() => {
      const control = readControl(store);
      return { paused: control.agents !== "started", agents: control.agents, triage: control.triage, implement: control.implement, review: control.review, mergeQueue: control.mergeQueue };
    })(),
    // Read from the Items as `works` has them and the tick reads them: an answer to a question its log is still owed counts (#450).
    parked: Object.values(loadJobs(store)).flatMap((job) => parkedView(job, byKey.get(refKey(job.item)) ?? null, self) ?? []),
    // Absent with no job at all (a board with no orchestrator): the lanes are read from the host alone.
    ...(() => {
      const jobs = Object.values(loadJobs(store)).map((job) => jobStage(job, now));
      return jobs.length > 0 ? { jobs } : {};
    })(),
    // The links people made or accepted, for the Item page (#368).
    storedLinks: readLinks(store),
    // The triaged Items that wait for a busy Item that changes the same files or may conflict with it.
    ...(() => {
      const jobs = loadJobs(store);
      // A closed Item's job is busy no more, though the tick drops it only later.
      const closed = (ref: Ref): boolean => ["done", "abandoned"].includes(store.get<WorkItem>(ref)?.state ?? "");
      // And the Items another machine's agent holds (#296).
      const busy = [...busyItems(jobs, (ref) => logOf(store.get<WorkItem>(ref))).filter((each) => !closed(each.item)), ...busyElsewhere(store.list<WorkItem>("work"), jobs, now, self)];
      const works = store.list<WorkItem>("work");
      const stored = readLinks(store);
      const sameFiles = Object.values(jobs).flatMap((job) => {
        const work = store.get<WorkItem>(job.item);
        const wait = sameFilesWait(job, busy, work ? conflictsOf(work, works, stored) : [], logOf(work), waitsOn(works, job.item));
        return wait ? [{ subject: job.item, waitsFor: wait.waitsFor, ...(wait.mayConflict.length > 0 ? { mayConflict: wait.mayConflict } : {}) }] : [];
      });
      return sameFiles.length > 0 ? { sameFiles } : {};
    })(),
    answers: knownAnswers(store),
    sync: parse<SyncState>(store.getValue(KEYS.sync), {}, (value) => typeof value === "object" && value !== null && !Array.isArray(value)),
  };
}

/**
 * The snapshot of a moment of the past, for Rewind (#454): the Items and changes alone, with no jobs, as none are kept. A reviewer's
 * approval looks like the merge queue then, but the change may wait for a person's review or be back with its implementor (#520): the
 * Item's log says which, read as a machine without the store reads it (`jobFromLog`). One whose log says only its hand-over is next is
 * in the queue: the log has no line for that.
 */
export function pastSnapshot(works: WorkItem[], changes: Change[], at: string): Snapshot {
  const read: Snapshot = { ...emptySnapshot(), works, changes };
  const index = buildIndex(read);
  const found = works.flatMap((item) => {
    const job = laneOf(item, index) === "queued" ? jobFromLog(item) : null;
    return job && phaseOf(job).at !== "hand-over" ? [{ job, item }] : [];
  });
  if (found.length === 0) return read;
  return { ...read, jobs: found.map(({ job }) => jobStage(job, at)), parked: found.flatMap(({ job, item }) => parkedView(job, item, undefined) ?? []) };
}

/** The job's parked state for the board, if it is parked. */
function parkedView(job: Job, item: WorkItem | null, self: string | undefined): Parked | undefined {
  const parked = parkedOf(job);
  if (!parked) return undefined;
  const { as, reason, at } = parked;
  if (as === "queued" || as === "handed-over") return { subject: job.item, as, reason, at };
  // Questions an issue host could not take yet (`retry: "post"`): the next ticks post them. Nothing to answer on the host until then.
  if (parked.retry === "post") {
    const of = parkedAsk(job, item);
    if (of.is !== "answered-elsewhere" && of.is !== "posting") return { subject: job.item, as: "needs-decision", reason: postingWords(job, of, parked.reason), at, ask: { is: "posting", of } };
  }
  // Deleted on the host: nothing to answer. The job stays until its work is pushed (#634).
  if (parked.gone) return { subject: job.item, as, reason: `Its question was deleted on ${job.item.host}: it starts again at its triage once its work here is pushed`, at, ask: { is: "answered-elsewhere", deleted: true } };
  const elsewhere = item ? answeredElsewhere(job, item, self) : undefined;
  if (elsewhere) return { subject: job.item, as, reason: elsewhere, at, ask: { is: "answered-elsewhere" } };
  const base = { subject: job.item, reason, at, ...(resumesStep(job) ? { canStartOver: true } : {}) };
  const ask = as === "needs-decision" ? parkedAsk(job, item) : undefined;
  // Answered here before the tick goes on: it asks nothing, as when another machine's board answered it.
  const settled = item ? settledWords(job, item, ask?.is === "questions" ? ask.list.map((each) => each.answer) : []) : undefined;
  if (settled) return { subject: job.item, as, reason: settled, at, ask: { is: "answered-elsewhere" } };
  if (as === "needs-review") return { ...base, as, ask: { is: "question", decision: reviewQuestion(reason) } };
  return as === "needs-decision" ? { ...base, as, ask: ask! } : { ...base, as, ask: { is: "text" } };
}

/** What the card says of questions that wait to be posted: what, where, that it is tried again, and why when it is known. */
function postingWords(job: Job, of: Exclude<ParkedAsk, { is: "answered-elsewhere" | "posting" }>, reason: string): string {
  const what = of.is === "rewrite" ? `The rewrite of the description${of.rewrite.questions.length > 0 ? " and its questions" : ""}`
    : of.is === "questions" ? "The questions" : of.is === "restructuring" ? "The restructuring" : "The question";
  const problem = postingProblem(reason);
  return `${what} could not be posted on ${job.item.host} yet; Scope Soup tries again at each tick by itself.${problem ? ` The last failure: ${problem}` : ""}`;
}

/** What a job parked on a decision asks, with the answers known here. */
function parkedAsk(job: Job, item: WorkItem | null): ParkedAsk {
  const ask = askOf(job);
  switch (ask?.is) {
    case undefined:
      return { is: "text" };
    case "question": {
      const keeps = keepsOf(job);
      return { is: "question", decision: ask.decision, ...(keeps?.is === "holding" ? { holdUntil: keeps.until } : {}) };
    }
    case "questions": {
      // On GitHub each question is a comment, and its answer is read from there.
      const onHost = parkedOf(job)?.questions;
      // One of several answered on another machine's board is answered here too, before the tick takes it into the job.
      const inLog = item ? askedInLog(job, item) ?? [] : [];
      return {
        is: "questions",
        list: ask.list.map((each, index) => {
          const answer = onHost ? item?.answers?.find((given) => given.to !== undefined && given.to === onHost[index])?.answer
            : answeredOf(job).find((given) => given.index === index)?.answer ?? inLog.find((given) => given.question.trim() === each.question.trim())?.answer?.text;
          return { ...each, ...(answer !== undefined ? { answer } : {}) };
        }),
      };
    }
    case "rewrite": {
      const { original, text, round, questions, labels, droppedLabels } = ask.rewrite;
      // A question answered by its index before the decision (#444), which the decision takes as given.
      const given = rewriteGiven(job, item);
      return {
        is: "rewrite", left: rewriteLeft(job, item) === "rewrite" ? "rewrite" : "all",
        // The one reading of whether Accept is still possible (`descriptionChanged`), for the card and the page.
        ...(item && descriptionChanged(ask.rewrite, item, rewritePosted(job) !== undefined) ? { description: "changed" as const } : {}),
        rewrite: {
          original, text, round,
          questions: questions.map(({ question, options, recommendation, context, multiSelect, stopsOn, link }, index) => ({ index, question, options, recommendation, ...(context ? { context } : {}), ...(multiSelect ? { multiSelect } : {}), ...(stopsOn ? { stopsOn } : {}), ...(link ? { link } : {}), ...(given[index] !== undefined ? { answer: given[index] } : {}) })),
          ...(labels ? { labels } : {}), ...(droppedLabels ? { droppedLabels } : {}),
        },
      };
    }
    case "restructuring":
      return ask;
  }
}

/** Where a job is, for the board (#211: a person's wait shows in the lane of the stage its work is at). */
export function jobStage(job: Job, now: string): JobStage {
  const phase = phaseOf(job);
  const stage: JobStage["stage"] = phase.at === "queued" ? "queue" : stepAt(job) === "review" || job.reviewedHead ? "review" : job.head || (stepAt(job) === "implement" && job.implement) ? "implement" : "start";
  const push = pushNotice(job, now);
  return { subject: job.item, stage, step: stepAt(job), phase, ...(pickOf(job)?.to === stepAt(job) ? { picked: true as const } : {}), ...(job.parks ? { parks: job.parks } : {}), ...(push ? { push } : {}), ...(job.elsewhere ? { elsewhere: job.elsewhere } : {}), ...(job.remoteUnread ? { remoteUnread: job.remoteUnread } : {}), ...(job.nothingLeft?.waits ? { closeWaits: job.nothingLeft.waits } : {}) };
}
