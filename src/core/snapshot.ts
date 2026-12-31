// The snapshot: everything the pure rules look at, read from the store in one go.

import type { AgentsState, MergeQueueState } from "../model/types.ts";
import type { StoredLink } from "./links.ts";
import { asksNow } from "./questions.ts";
import { childMap } from "./links.ts";
import type { Batch, Change, RecordedAnswer, Ref, Parked, Run, Runner, Session, UsageSample, WorkItem } from "../model/types.ts";
import { refKey } from "../model/types.ts";
import type { Phase, Step } from "./phase.ts";
import type { PaceHold } from "./forecast.ts";
import type { WaitingCaps } from "./waitingCaps.ts";

/** A runner plus when it entered its current online/busy state, when the sync knows. */
export interface RunnerState extends Runner {
  since?: string;
}

/** How sharing the meta ref with the remote went (the writer's rounds, once a minute). */
export interface ShareState {
  /** This machine's name. */
  machine: string;
  /** When a round last ended with the remote having everything. Absent while rounds fail. */
  lastOkAt?: string;
  /** The last round failed: since when this machine's state is not shared (kept across a restart), why, and how many local writes wait. */
  failed?: { since: string; reason: string; waiting: number };
}

export interface SyncState {
  /** When the hosts were last read successfully. */
  lastAt?: string;
  /** The last sync error, in words. Cleared by a good sync. */
  error?: string;
}

/** A flake or a problem the merge queue reported. */
export interface QueueNoteView {
  at: string;
  kind: "flake" | "problem";
  text: string;
}

/** What the merge queue reports about itself, beyond its batches. */
export interface QueueHealth {
  /** Set while the engine has paused the queue. */
  paused?: { reason: string; at: string };
  /** Recent flakes and problems, oldest first. */
  notes: QueueNoteView[];
  /** Tests that failed and passed on a rerun, most recent first, with how often. */
  flaky?: { test: string; count: number; at: string }[];
  /** What the queue measured about its own runs, which batch sizing uses. */
  measured?: { timedRuns: number; reruns: number; rerunCost?: number; culpritBatches: number; culpritNamed: number };
}

export type { AgentsState, MergeQueueState };

export interface Snapshot {
  /** This machine's claimant, as its agents' claims name it (`scopesoup@<machine>`). Absent when the machine has no name. */
  claimant?: string;
  works: WorkItem[];
  changes: Change[];
  runs: Run[];
  batches: Batch[];
  sessions: Session[];
  runners: RunnerState[];
  usage: UsageSample | null;
  /** Recent readings, for the forecast. Absent when only the latest is known. */
  usageHistory?: UsageSample[];
  /** Usage pacing holds the next session back (the orchestrator's last tick, #223). */
  paced?: PaceHold;
  /** The roles whose start a usage budget holds back (the orchestrator's last tick), each with when it goes on, when that is known (#542). */
  budgetHeld?: Partial<Record<Step, { resumeAt?: string }>>;
  /** The Items the last tick tried to start but could not, as something could not be read or written: by Item key, what that was ("the git remote", "Jira" or "GitHub"), as the card names it (#646). */
  unreachable?: Record<string, string>;
  /**
   * How many things wait for a person now, and the caps on new triage and new work as the orchestrator's last tick had them (#223): a
   * card whose step they hold back says so. Absent before the first tick.
   */
  waiting?: { count: number; caps: WaitingCaps };
  /** No agent role is started (paused or stopped): no new session starts. */
  paused: boolean;
  /** The three agent roles together: "started" while any is (store/control.ts). */
  agents: AgentsState;
  /** Each role's switch, on its lane: triage (To do), implementors (In progress), review (In review). */
  triage: AgentsState;
  implement: AgentsState;
  review: AgentsState;
  mergeQueue: MergeQueueState;
  /** The project's level; absent with no project configuration (board only). */
  level?: number;
  /** Sessions planned at once (maxParallelSessions). Absent (no configuration): the forecast does not look at the pause or idle. */
  plannedSessions?: number;
  sync: SyncState;
  /** Absent in singleplayer and before the first round. */
  share?: ShareState;
  /** Why nothing is written to the project's host, in words. Absent while writes are on. */
  readOnly?: string;
  /** Why the orchestrator started nothing in its last tick, in words. Absent while it starts work. */
  idle?: string;
  /** Items the orchestrator has put down. Absent when no orchestrator runs. */
  parked?: Parked[];
  /** Scope Soup's record of the links people made or accepted (#368): who made them, and those only Scope Soup keeps. */
  storedLinks?: StoredLink[];
  answers?: RecordedAnswer[];
  /** Triaged Items whose first implement step waits for busy Items that change the same files, or are linked with `conflictsWith` (`mayConflict`; core/sameFiles.ts). Absent when none waits. */
  sameFiles?: { subject: Ref; waitsFor: Ref[]; mayConflict?: Ref[] }[];
  /** Where each Item's job is (Scope Soup's store): the lane and the card's reason follow it. Absent when there is no job (no orchestrator runs). */
  jobs?: JobStage[];
  /** The merge queue's health. Absent when no queue has run. */
  queue?: QueueHealth;
  /** Work of jobs that went that this machine could not push yet (#271), not while a job here owns the branch: a notice each. Absent when none. */
  /** `letGo`: a person's start over let go of the claim kept for it (#344). */
  owedPushes?: { id: string; branch: string; error: string; since: string; letGo?: true }[];
  /** Rewrites of open Items' descriptions that another Item's triage gave with no question, for a person (#171). Absent when none. */
  proposedRewrites?: ProposedRewriteView[];
}

/** Where an Item's job is: the stage its work is at, and a timed wait before its next step. */
export interface JobStage {
  subject: Ref;
  /**
   * `start`: no change yet (triage, or an implement step not begun); `implement`: a change in the implementor's hands; `review`: the change
   * is reviewed or under review; `queue`: the merge queue has it.
   */
  stage: "start" | "implement" | "review" | "queue";
  /** The step that runs next, or that parked. */
  step: Step;
  /** Where the job is: the lane, the card's wait and its timed waits are read from it. */
  phase: Phase;
  /** A person picked the step that runs next (#156): below the level that shows its switch, no switch holds it. */
  picked?: true;
  /** Its work could not be pushed for a while (#271): since when, and the last error. A person's turn on the board until it goes through. */
  push?: { since: string; error: string };
  /** Its work is on another machine and not pushed yet, as the tick last looked (#344): the revision, and since when. */
  elsewhere?: { head: string; since: string };
  /** The remote could not be read when the tick last looked for its work: since when, and why. */
  remoteUnread?: { since: string; why: string };
  /** The review found nothing left, and the Item is not closed yet because the remote cannot be read (#424): why. It is tried again every tick. */
  closeWaits?: string;
  /** How many times the job parked: a question line of a lower park number is one it settled already (`earlierPark`). */
  parks?: number;
}

/** A rewrite another Item's triage proposed for this one's description, with no question. Agent text: data. */
export interface ProposedRewriteView {
  subject: Ref;
  /** "triage of A-3". */
  askedBy: string;
  /** The description it was written against. */
  original: string;
  text: string;
  at: string;
}

export function emptySnapshot(): Snapshot {
  return { works: [], changes: [], runs: [], batches: [], sessions: [], runners: [], usage: null, paused: false, agents: "started", triage: "started", implement: "started", review: "started", mergeQueue: "started", sync: {} };
}

/** Lookups over a snapshot, built once per view. */
export interface Index {
  snapshot: Snapshot;
  work: Map<string, WorkItem>;
  change: Map<string, Change>;
  run: Map<string, Run>;
  /** Changes per work item key. */
  changesByWork: Map<string, Change[]>;
  /** Batches per change key. */
  batchesByChange: Map<string, Batch[]>;
  /** Sessions per subject key, newest first. */
  sessionsBySubject: Map<string, Session[]>;
  /** The parked state of each work item that has one, by item key. */
  parkedByWork: Map<string, Parked>;
  /** Keys of the items whose change has merged. */
  mergedWork: Set<string>;
  /** Where each item's job is, by item key. */
  jobByWork: Map<string, JobStage>;
  /** The Items under each parent, by the parent's key (#386: a parent waits on its open children). */
  children: Map<string, WorkItem[]>;
}

function push<T>(map: Map<string, T[]>, key: string, value: T): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

/**
 * The jobs' merges, and each Item's `merged` marker (GitHub): it counts while no `reopened` event is newer; a newer
 * one undoes the merge, so a reopened merged Item is work again.
 */
function mergedKeys(snapshot: Snapshot): Set<string> {
  const keys = new Set((snapshot.jobs ?? []).filter((job) => job.phase.at === "merged").map((job) => refKey(job.subject)));
  for (const work of snapshot.works) {
    if (!work.merged) continue;
    if (work.merged.reopened) keys.delete(refKey(work.ref));
    else keys.add(refKey(work.ref));
  }
  return keys;
}

export function buildIndex(read: Snapshot): Index {
  const snapshot = asksNow(read);
  const index: Index = {
    snapshot,
    work: new Map(snapshot.works.map((item) => [refKey(item.ref), item])),
    change: new Map(snapshot.changes.map((change) => [refKey(change.ref), change])),
    run: new Map(snapshot.runs.map((run) => [refKey(run.ref), run])),
    parkedByWork: new Map((snapshot.parked ?? []).map((parked) => [refKey(parked.subject), parked])),
    mergedWork: mergedKeys(snapshot),
    jobByWork: new Map((snapshot.jobs ?? []).map((job) => [refKey(job.subject), job])),
    children: childMap(snapshot.works),
    changesByWork: new Map(),
    batchesByChange: new Map(),
    sessionsBySubject: new Map(),
  };
  for (const change of snapshot.changes) for (const work of change.works) push(index.changesByWork, refKey(work), change);
  for (const batch of snapshot.batches) for (const member of batch.members) push(index.batchesByChange, refKey(member.change), batch);
  const sessions = [...snapshot.sessions].sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  for (const session of sessions) push(index.sessionsBySubject, refKey(session.subject), session);
  return index;
}

/** "#342" for numeric ids, the id itself otherwise. */
export function refLabel(ref: Ref): string {
  return /^\d+$/.test(ref.id) ? `#${ref.id}` : ref.id;
}

export function ms(iso: string | undefined): number | null {
  if (!iso) return null;
  const value = Date.parse(iso);
  return Number.isNaN(value) ? null : value;
}

/** "42 s", "14 min", "3 h 05 min", "2 d". For reasons and the status line. */
export function durationWords(durationMs: number): string {
  const seconds = Math.max(0, Math.round(durationMs / 1000));
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return minutes % 60 === 0 ? `${hours} h` : `${hours} h ${String(minutes % 60).padStart(2, "0")} min`;
  return `${Math.round(hours / 24)} d`;
}
