// A proposed restructuring (decision 179) in the store: the job parked on it, what has been done of it, and the texts it writes. A person
// accepts, edits or rejects it on the item page (`POST /api/proposal`); nothing is written before. Its check is `src/core/restructure.ts`.

import { createHash } from "node:crypto";
import { newMarker } from "../core/restructure.ts";
import type { DoneOp, Restructuring, RestructureOp } from "../model/restructure.ts";
import { opsWords, opWords } from "../model/restructure.ts";
import type { ItemLane, Ref } from "../model/types.ts";
import { refKey } from "../model/types.ts";
import type { LogLineInput, NewWork } from "../ports/host.ts";
import type { Store } from "../store/store.ts";
import type { Job } from "./jobs.ts";
import { askOf, loadJobs, parkedOf, parkJob, releaseIn, saveJobs, stepAt } from "./jobs.ts";
import { workBranch, workspaceKey } from "./paths.ts";
import type { AgentRunner } from "./ports.ts";
import { RemoteUnread } from "./worktree.ts";

type CreateOp = Extract<RestructureOp, { op: "create" }>;

/** The restructuring this job is parked on, if it parked on one. */
export function restructuringOf(job: Job | undefined): Restructuring | undefined {
  const ask = parkedOf(job)?.as === "needs-decision" ? askOf(job) : undefined;
  return ask?.is === "restructuring" ? ask.proposal : undefined;
}

/** A restructuring's own id, from the Item, the operations and the time they were proposed: its marker lines carry it. */
export function restructuringId(item: Ref, ops: readonly RestructureOp[], at: string): string {
  return createHash("sha256").update(JSON.stringify([refKey(item), ops, at])).digest("hex").slice(0, 8);
}

/** Text with any line shaped like a new Item's marker broken, so no text can pose as one. */
export function withoutMarkers(text: string): string {
  return text.replace(/^(\s*)I(tem \S+ of restructuring)/gim, "$1I​$2");
}

/**
 * A person accepts the restructuring, which fixes it: their own version (`edited`) while nothing is done, else the stored one, so a retry
 * finishes the same. `done` is what is known to be done, the host's included. Nothing when the item is not parked on it here.
 */
export function acceptRestructuring(store: Store, item: Ref, edited: RestructureOp[] | undefined, done: DoneOp[], actor: string, at: string): void {
  store.tx(() => {
    const jobs = loadJobs(store);
    const key = refKey(item);
    const proposal = restructuringOf(jobs[key]);
    if (!proposal) return;
    if (done.length > 0) proposal.done = done;
    else if (edited) proposal.ops = edited;
    saveJobs(store, jobs);
    const reason = done.length === 0
      ? `A person accepted the restructuring: ${opsWords(proposal.ops)}.`
      : `A person accepted the restructuring again: ${done.length} of ${proposal.ops.length} operations are done, the rest are carried out now.`;
    store.appendEvent({ kind: "orchestrator.restructure_accepted", subject: key, actor, data: { reason, id: proposal.id, ops: proposal.ops.length, done: done.map((each) => each.op) } }, at);
  });
}

/** Operations were carried out: recorded at once, so a failure on the next one, or a second press, does nothing twice. */
export function recordDone(store: Store, item: Ref, proposal: Restructuring, done: DoneOp[], actor: string, at: string): void {
  if (done.length === 0) return;
  store.tx(() => {
    const jobs = loadJobs(store);
    const key = refKey(item);
    const stored = restructuringOf(jobs[key]);
    if (stored) {
      stored.done = [...(stored.done ?? []), ...done].sort((a, b) => a.op - b.op);
      saveJobs(store, jobs);
    }
    const words = done.map((each) => `${opWords(proposal.ops, proposal.ops[each.op]!)}${each.made ? ` (${each.made.id})` : ""}`).join("; ");
    store.appendEvent({ kind: "orchestrator.restructure_op_done", subject: key, actor, data: { reason: `Restructuring: ${words}.`, id: proposal.id, ops: done.map((each) => ({ op: each.op, ...(each.made ? { made: refKey(each.made) } : {}) })) } }, at);
  });
}

/**
 * The restructuring is over: the proposal is spent and the item parked as "not-ready" with `reason`. `as` "done" with the Item still open
 * releases it instead, so it starts afresh: it waits on its blockers and children, and triage looks at it again.
 */
export function endRestructuring(store: Store, item: Ref, as: "done" | "stopped" | "by-hand" | "closed", actor: string, at: string, reason: string): void {
  store.tx(() => {
    const jobs = loadJobs(store);
    const key = refKey(item);
    const job = jobs[key];
    const proposal = restructuringOf(job);
    if (!job || !proposal) return;
    parkJob(job, { as: "not-ready", reason, at });
    if (as === "done") releaseIn(jobs, key, actor);
    saveJobs(store, jobs);
    store.appendEvent({ kind: as === "stopped" ? "orchestrator.restructure_stopped" : "orchestrator.restructure_done", subject: key, actor, data: { reason, id: proposal.id } }, at);
  });
}

/** The answers carried over into a new Item: a section of its text. */
function carriedSection(subject: Ref, carried: string | undefined): string {
  return carried?.trim() ? `\n\n## Decisions carried over from ${subject.id}\n\n${carried.trim()}` : "";
}

/**
 * The new Item an operation makes, under `parent` when it has one. The decisions recorded on the Item triage ran on are carried into its
 * text, which ends with its marker line. A host without a verification field (GitHub) gets it as a section of the text. `inert` makes the
 * text safe for the host.
 */
export function newWork(op: CreateOp, options: { subject: Ref; id: string; inert: (text: string) => string; parent?: Ref; carried?: string; verificationInBody?: boolean; issueNumbers?: boolean; label?: string; by: LogLineInput["by"]; lane: ItemLane }): NewWork {
  const { subject, inert } = options;
  const verification = inert(op.verification);
  const inBody = options.verificationInBody && verification ? `\n\n## Verification\n\n${verification}` : "";
  return {
    title: inert(op.title),
    body: `${inert(`${op.description}${carriedSection(subject, options.carried)}`)}${inBody}\n\n${newMarker(subject, options.id, op.item, options.issueNumbers)}`.trim(),
    ...(options.parent ? { parent: options.parent } : {}),
    labels: options.label ? [options.label] : [],
    // It goes where the Item triage ran on is (decision 121): a person accepted the split of work they had chosen, or not yet.
    lane: options.lane,
    ...(!options.verificationInBody && verification ? { verification } : {}),
    log: [{ kind: "created", by: options.by, fields: { via: `restructuring of ${subject.id}` } }],
  };
}

/**
 * The restructuring as text, for a person to carry out by hand (a read-only host, or the rest after Stop here). Each new Item keeps its
 * marker line. What is done is left out.
 */
export function restructuringText(subject: Ref, proposal: Restructuring, done: readonly DoneOp[] = []): string {
  return proposal.ops.flatMap((op, index) => {
    if (done.some((each) => each.op === index)) return [];
    const head = `### ${index + 1}. ${opWords(proposal.ops, op)}`;
    if (op.op !== "create" && op.op !== "edit") return [head];
    const isNew = op.op === "create";
    return [[
      head,
      ...(!isNew && op.title ? [`Title: ${op.title}`] : []),
      ...(isNew || op.description ? [`${op.description || "(no description)"}${isNew ? carriedSection(subject, proposal.carried) : ""}`] : []),
      ...(isNew || op.verification ? [`## Verification\n\n${op.verification || "(none given)"}`] : []),
      ...(isNew ? [newMarker(subject, proposal.id, op.item)] : []),
    ].join("\n\n")];
  }).join("\n\n");
}

/** The work an Item's branch (here or pushed) and workspace hold, as a sentence, or null when there is none: closing the Item would leave it behind. */
export async function workLeft(store: Store, runner: Pick<AgentRunner, "workHeld">, item: Ref): Promise<string | null> {
  const job = loadJobs(store)[refKey(item)];
  const built = job !== undefined && (job.implement !== undefined || job.head !== undefined || stepAt(job) !== "triage");
  if (!runner.workHeld) return "Whether its workspace holds work cannot be told here.";
  try {
    return await runner.workHeld(job?.branch ?? workBranch(item), job?.workspace ?? workspaceKey(item), built);
  } catch (error) {
    // A person's close, which is asked again: the reason says that the remote could not be read.
    if (error instanceof RemoteUnread) return `Whether the pushed branch holds work cannot be told: ${error.message}`;
    throw error;
  }
}
