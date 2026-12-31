// The stored case of a job (`Job.at`) read as its `Phase` (src/core/phase.ts): one switch over the case, with what the phase derives
// from the job's data (whether the implement step has begun, what a parked job asks) and nothing stored twice.

import type { Ask, From, Phase, Pick, Run } from "../core/phase.ts";
import type { Wait } from "../core/waits.ts";
import { waitsFor } from "../core/waits.ts";
import type { WorkItem } from "../model/types.ts";
import type { Ask as JobAsk, Job, JobParked, JobStep, StepRun } from "./jobs.ts";
import { STEP_PICK, stepAt } from "./jobs.ts";

export function phaseOf(job: Job): Phase {
  const at = job.at;
  switch (at.kind) {
    case "merged":
      return { at: "merged", sha: at.sha, closeOwed: at.closeOwed !== undefined };
    case "hand-over":
      return { at: "hand-over" };
    case "parked":
      return parkedPhase(at.step, at.parked, at.ask);
    case "triage":
      return { at: "triage", run: runOf(job, at.run), why: at.settled ? "settled" : at.recheck ? "again" : "first" };
    case "implement":
      return { at: "implement", run: runOf(job, at.run), why: begun(job, at.run, at.merge) ? "again" : "first" };
    case "review":
      return { at: "review", run: runOf(job, at.run) };
  }
}

function parkedPhase(step: JobStep, parked: JobParked, asks: JobAsk | undefined): Phase {
  const from: From = step === "triage" ? "triage" : parked.byStep && step === "implement" ? "implement" : step === "review" ? "review" : "change";
  if (parked.retry === "hand-over") return { at: "stuck", from: "hand-over" };
  // Questions an issue host could not take yet are asked all the same (`retry: "post"`, #337).
  if (parked.retry === "post") {
    return { at: "asked", from, ask: askPhase(asks), posting: true };
  }
  switch (parked.as) {
    case "queued":
      return { at: "queued" };
    case "handed-over":
      return { at: "with-person" };
    case "needs-review":
      return { at: "person-review" };
    case "not-ready":
      return { at: "not-ready", verdict: parked.verdict === true };
    case "escalated":
      return { at: "stuck", from };
    case "needs-decision":
      return { at: "asked", from, ask: askPhase(asks), posting: false };
  }
}

/**
 * The job only waits for a person's answers to what it posted: asked (posted), not ready, or stuck (escalated, or its hand-over failed),
 * and holds no work here only: its hold for a quick answer is over and its work is pushed. Such a wait belongs to no machine (#271):
 * every machine reads its questions in the Item's log, so it holds no claim.
 */
export function waitsForAnswer(job: Job): boolean {
  // Holding for a quick answer, or with work not pushed yet: this machine has what no other can reach, and keeps the claim (#5).
  if (job.unpushed || (job.at.kind === "parked" && job.at.keeps)) return false;
  const phase = phaseOf(job);
  return (phase.at === "asked" && !phase.posting) || phase.at === "not-ready" || phase.at === "stuck";
}

/** The person's pick the job carries out, if any: a drop, the pick of the step it is at, or the queue. */
export function pickOf(job: Job): Pick | undefined {
  const picked = job.pick;
  if (!picked) return undefined;
  const step = stepAt(job);
  if (picked.to === "todo") return { by: picked.by, to: "drop" };
  if (picked.to === STEP_PICK[step]) return { by: picked.by, to: step };
  if (picked.to === "merge-queue") return { by: picked.by, to: "queue" };
  return undefined;
}

/**
 * What this Item's own work is at or waits for (a session that runs, a person's answer, its next step), from the Item and its job. For
 * checking whether the work may be taken over or the Item moved.
 * It leaves out what this machine or other Items hold back (a paused role, the level, usage, slots, blockers), so it does not say whether
 * the next step can start. It leaves out a person's pick too: until the tick drops the job, its work is there.
 * Check for a closed Item or a draft yourself: a session may still run on one.
 * `takenByOther`: a person or another machine has taken the Item, so this machine must leave its work alone.
 */
export function workWait(item: WorkItem, job: Job | undefined, facts: { takenByOther?: boolean; chat?: boolean; answered?: boolean } = {}): Wait {
  return waitsFor({
    ...(job ? { phase: phaseOf(job) } : {}),
    facts: {
      closed: false, heldByPerson: facts.takenByOther === true, chat: facts.chat === true, answered: facts.answered === true,
      backlog: item.backlog === true, blockers: [], textHash: "",
    },
    world: {},
  });
}

/** Something of the implement step has begun: a change, an answer, a session to resume, a failed attempt, an approval to merge. */
function begun(job: Job, run: StepRun, merge: true | undefined): boolean {
  return job.head !== undefined || job.implement !== undefined || job.agentSession !== undefined || (run.is === "waiting" && run.resume !== undefined) || job.resumeWith !== undefined || job.failures > 0 || merge === true;
}

function runOf(job: Job, run: StepRun): Run {
  if (run.is === "running") return { is: "running", session: run.session };
  return {
    is: "waiting",
    ...(run.writing ? { text: { from: run.writing.from, at: run.writing.at } } : {}),
    ...(run.notBefore ? { timer: { time: run.notBefore, failures: job.failures, limit: run.resume !== undefined } } : {}),
  };
}

function askPhase(asks: JobAsk | undefined): Ask {
  switch (asks?.is) {
    case undefined:
    case "question":
      return { is: "question" };
    case "questions":
      return { is: "questions", n: asks.list.length, answered: (asks.answered ?? []).length };
    case "rewrite":
      return { is: "rewrite" };
    case "restructuring":
      return { is: "restructuring" };
  }
}
