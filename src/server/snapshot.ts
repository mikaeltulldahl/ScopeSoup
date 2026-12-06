// Reads everything the board needs from the store in one go.

import { logOf } from "../orchestrator/scope.ts";
import { loadOutbox, withOutbox } from "../orchestrator/outbox.ts";
import type { JobStage, Snapshot, RunnerState, SyncState } from "../core/snapshot.ts";
import type { Batch, Change, CreatedPart, ProposedPart, Ref, Parked, ParkedQuestion, Run, Session, WorkItem } from "../model/types.ts";
import { refKey } from "../model/types.ts";
import type { Job } from "../orchestrator/jobs.ts";
import { loadJobs, jobQuestions, resumesStep, parkedOf, stepAt, askOf, answeredOf, pushNotice, keepsOf } from "../orchestrator/jobs.ts";
import { phaseOf, pickOf } from "../orchestrator/phase.ts";
import { readOwedPushes } from "../orchestrator/owedPushes.ts";
import { busyElsewhere, busyItems, sameFilesWait } from "../orchestrator/candidates.ts";
import { waitsOn } from "../core/sameFiles.ts";
import { markedParts, partLinked } from "../orchestrator/restructure.ts";
import { readQueueHealth } from "../orchestrator/queueHealth.ts";
import { openProposedRewrites } from "../orchestrator/aboutOthers.ts";
import { readLinks } from "../store/links.ts";
import { conflictsOf } from "../core/links.ts";
import { knownAnswers } from "../store/answers.ts";
import { loadVotes, withVotes } from "../store/votes.ts";
import { readControl } from "../store/control.ts";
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
  const proposedRewrites = openProposedRewrites(store);
  return {
    ...(proposedRewrites.length > 0 ? { proposedRewrites } : {}),
    ...(idle ? { idle } : {}),
    ...(() => {
      // Not while a job here owns the branch: that job pushes it, and the entry waits.
      const jobs = loadJobs(store);
      const owed = readOwedPushes(store).filter((each) => !jobs[each.item]).map(({ item, branch, error, since, letGo }) => ({ id: item.split(":").pop() ?? item, branch, error, since, ...(letGo ? { letGo } : {}) }));
      return owed.length > 0 ? { owedPushes: owed } : {};
    })(),
    ...(queue ? { queue } : {}),
    // Scope Soup's own blockers show as the host's do.
    works: withVotes(withOutbox(store.list<WorkItem>("work"), loadOutbox(store), loadJobs(store)), loadVotes(store)),
    changes: store.list<Change>("change"),
    runs: store.list<Run>("run"),
    batches: store.list<Batch>("batch"),
    sessions: store.list<Session>("session"),
    runners: parse<RunnerState[]>(store.getValue(KEYS.runners), [], Array.isArray),
    usage: store.latestUsageSample(),
    usageHistory: store.usageSamplesSince(new Date(Date.now() - 25 * 3600_000).toISOString()),
    ...(() => {
      const control = readControl(store);
      return { paused: control.agents !== "started", agents: control.agents, triage: control.triage, implement: control.implement, review: control.review, mergeQueue: control.mergeQueue };
    })(),
    parked: Object.values(loadJobs(store)).flatMap((job): Parked[] => {
      const parked = parkedOf(job);
      if (!parked) return [];
      const asked = parked.as === "needs-decision";
      const ask = asked ? askOf(job) : undefined;
      // A rewrite's questions are shown with the rewrite, not as the parked state's one decision.
      const rewrite = ask?.is === "rewrite" ? ask.rewrite : undefined;
      const decision = ask?.is === "question" ? ask.decision : ask?.is === "questions" ? ask.list[0] : undefined;
      // A job stored with a proposed rewrite (removed) has no parts; the tick releases it.
      const stored = ask?.is === "restructuring" && ask.proposal.parts?.length ? ask.proposal : undefined;
      // On GitHub each question is a comment, and its answer is read from there.
      const onHost = parked.questions;
      // There a restructuring's parts are the items that carry its part lines; they are not stored.
      const proposal = stored && onHost ? { ...stored, created: hostParts(store, job.item, stored) } : stored;
      const hostAnswers = onHost ? store.get<WorkItem>(job.item)?.answers ?? [] : [];
      const questions = jobQuestions(job).map((each, index): ParkedQuestion => {
        const answer = onHost ? hostAnswers.find((given) => given.to !== undefined && given.to === onHost[index])?.answer : answeredOf(job).find((given) => given.index === index)?.answer;
        return { ...each, ...(answer !== undefined ? { answer } : {}) };
      });
      const keeps = keepsOf(job);
      return [{ subject: job.item, as: parked.as, reason: parked.reason, at: parked.at, ...(keeps?.is === "holding" ? { holdUntil: keeps.until } : {}), ...(resumesStep(job) ? { canStartOver: true } : {}), ...(decision && !proposal ? { decision } : {}), ...(proposal ? { proposal } : {}), ...(questions.length > 0 ? { questions } : {}), ...(rewrite ? { rewrite: { original: rewrite.original, text: rewrite.text, round: rewrite.round, questions: rewrite.questions.map(({ question, options, recommendation, context, multiSelect, stopsOn, link }) => ({ question, options, recommendation, ...(context ? { context } : {}), ...(multiSelect ? { multiSelect } : {}), ...(stopsOn ? { stopsOn } : {}), ...(link ? { link } : {}) })), ...(rewrite.labels ? { labels: rewrite.labels } : {}), ...(rewrite.droppedLabels ? { droppedLabels: rewrite.droppedLabels } : {}) } } : {}) }];
    }),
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

/** Where a job is, for the board (decision 2: a person's wait shows in the lane of the stage its work is at). */
export function jobStage(job: Job, now: string): JobStage {
  const phase = phaseOf(job);
  const stage: JobStage["stage"] = phase.at === "queued" ? "queue" : stepAt(job) === "review" || job.reviewedHead ? "review" : job.head || (stepAt(job) === "implement" && job.implement) ? "implement" : "start";
  const push = pushNotice(job, now);
  return { subject: job.item, stage, step: stepAt(job), phase, ...(pickOf(job)?.to === stepAt(job) ? { picked: true as const } : {}), ...(job.parks ? { parks: job.parks } : {}), ...(push ? { push } : {}), ...(job.elsewhere ? { elsewhere: job.elsewhere } : {}) };
}

/** The parts of an item's restructuring that exist on its host, found by their part lines; a child is `linked` when it is a sub-issue of the item. */
export function hostParts(store: Store, item: Ref, proposal: { id: string; parts: readonly ProposedPart[] }): CreatedPart[] {
  return [...markedParts(store.list<WorkItem>("work", item.host), item, proposal)]
    .map(([part, work]) => ({ part, ref: work.ref, linked: partLinked(proposal.parts[part]!, work, item) }))
    .sort((a, b) => a.part - b.part);
}

