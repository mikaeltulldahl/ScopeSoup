// The host-neutral model. Nothing here knows about GitHub, Gerrit or any other host.
// Times are ISO 8601 strings in UTC. Durations are milliseconds.

import type { BegunRestructuring, Restructuring } from "./restructure.ts";

export type RefKind = "work" | "change" | "run" | "batch" | "session";

/** Points at one object on one host (or in Scope Soup itself, host "scopesoup"). */
export interface Ref {
  host: string;
  kind: RefKind;
  id: string;
  url?: string;
}

export function refKey(ref: Ref): string {
  return `${ref.host}:${ref.kind}:${ref.id}`;
}

export interface Actor {
  id: string;
  name: string;
  bot?: boolean;
}

// --- Work items ---

/** Normalised position of an item in its life. The board's lanes are derived from this plus changes and batches. */
export type WorkState = "todo" | "doing" | "waiting" | "done" | "abandoned";

/**
 * Where an open Item waits before work starts (#221): `backlog` (a person has not chosen it yet; nothing picks it up) or
 * `todo` (agents may start it). New Items land in Backlog; a person moves them to To do.
 */
export type ItemLane = "backlog" | "todo";

/** How urgent an item is. An item may have none. */
export type Priority = "blocker" | "critical" | "major" | "minor";

export interface WorkItem {
  ref: Ref;
  title: string;
  body?: string;
  state: WorkState;
  /** The host's own status or label set, kept for display and for conventions. */
  hostState: string;
  labels: string[];
  blockedBy: Ref[];
  /** The header's own blockers (a person's), when `blockedBy` also has Scope Soup's from the log (meta branch). */
  headerBlockedBy?: Ref[];
  parent?: Ref;
  /** The parent is only in Scope Soup's records of the Item: the host cannot keep it (#386): the host does not count it as a child. */
  parentInLog?: true;
  /**
   * The links to other Items the host keeps besides `blockedBy` and the parent (#368): on the meta branch the header's `related`,
   * `conflictsWith` and `duplicateOf`. Absent on a host that keeps none of them (Scope Soup's own record has those).
   */
  links?: KeptLink[];
  /** The host's issue type as read ("Story", "Bug", "Sub-task"), refreshed each sync; absent where the host has none. */
  issueType?: string;
  openChildren: number;
  /** How many sub-items the item has in all, open or done; absent when the host did not say. */
  children?: number;
  /** A claim or an assignee. */
  holder?: { actor: Actor; until?: string };
  /** A machine has taken this Item (its claim), but the host shows something else: a person as the assignee, or a closed issue. Kept so that that machine still sees its claim and can end it; the others must leave the claim alone. GitHub and Jira only. */
  claimBehind?: { actor: Actor; until: string };
  /** The state is `doing` only because a machine has claimed the Item; on the host itself it is still to do. When the claim goes, the state goes back to `todo`. In the store only. */
  doingByClaim?: true;
  /** How the item is proved done, when the project uses verification. */
  verification?: string;
  priority?: Priority;
  /** The host's priority name when it maps to none of Scope Soup's (Jira), so a move can say it is not kept. */
  unmappedPriority?: string;
  /** The vote, a score offset in points (2 decimals), added to the Item's score; absent is 0. */
  vote?: number;
  /** True when the item waits for a decision by a person. */
  needsDecision?: boolean;
  /**
   * In Backlog (#221): a person has not moved it to To do, so no agent triages or starts it on its own. Only on an Item in
   * state `todo`; absent means To do.
   */
  backlog?: true;
  updatedAt: string;
  /** What has happened to the item, oldest first, on a host that keeps a log per item (meta branch). */
  history?: HistoryLine[];
  /** The same log as lines with their fields, oldest first (meta branch). The orchestrator rebuilds its jobs from it. */
  log?: LogRecord[];
  /** Questions in the item's log with no answer yet, oldest first (meta branch). An answer names one by its `at` and `by`. */
  openQuestions?: OpenQuestion[];
  /** The restructurings of the item a person began to decide on (#418), from its log or its record. */
  restructurings?: BegunRestructuring[];
  /** Answers kept on the host, oldest first (GitHub: answer comments and `A1:` replies). */
  answers?: RecordedAnswer[];
  /** What Scope Soup's record of the item and its comments there say (GitHub, Jira), from which `recover.ts` rebuilds a job after the store is lost. */
  hostRecord?: HostRecord;
  /** In progress on the host with no mark of a person on the Scope Soup board (Jira: no `marked` line in its log): agents leave it alone, as an Item held elsewhere (#379). */
  startedOutside?: true;
  /**
   * Scope Soup's `merged` marker on the item (GitHub): the closing comment's commit, main branch and batch, and when it was
   * written. `reopened`: the time of a `reopened` event newer than the marker, which undoes it (the Item is work again).
   */
  merged?: { sha: string; target: string; batch?: number; at: string; reopened?: string };
  /**
   * When a closed Item was last closed, on a host with no log line for a reopen (GitHub's `closed_at`, Jira's `resolutiondate`): a
   * question and an answer from before it belong to an earlier close (#342).
   */
  closedAt?: string;
  /** The Item was closed as a duplicate of this one (GitHub and Jira: the `duplicate` line in Scope Soup's records). */
  duplicateOf?: Ref;
  /**
   * A person's hand-back on a host with no pull requests (Jira: Scope Soup's hand-back comment, `id`), not adopted yet: the branch
   * and its tip, for review, check and merging.
   */
  handedBack?: { id: string; sha: string; branch: string; by: Actor; at: string; note?: string };
  /**
   * The decisions an implementor took itself as cheap to change later, oldest first, settled or not (GitHub: Scope Soup's
   * `assumption` comments; metaBranch: `assumption` lines and the `accepted` and `overturned` lines that name them).
   */
  assumptions?: Assumption[];
  /**
   * The Item an agent's work proposed this one from, as a draft (#339): the meta branch `created` line's `proposedBy` (the
   * source's ref key, on any host), the agent's role and the draft's id (`draftId`). Kept after Approve: the link to the source.
   */
  proposedBy?: { item: Ref; role: DraftRole; id: string };
  /** Still a draft (#339): proposed by an agent and not approved yet. No agent starts it; only on an open Item. */
  draft?: true;
}

/** Which agent proposed a draft. */
export type DraftRole = "triage" | "implementor" | "reviewer";

/** A decision an implementor took itself and recorded, for a person to accept or overturn. Text from an agent: data. */
export interface Assumption {
  /** The host's id of the decision: GitHub `<comment id>-<n>`, meta branch `<line at>#<n>` (n counts from 0 in its record). */
  id: string;
  /** When it was recorded. */
  at: string;
  /** What had to be decided. */
  question: string;
  chosen: string;
  /** The other options it weighed. */
  others: string[];
  why: string;
  /** Absent while it is open. */
  settled?: AssumptionSettled;
}

export interface AssumptionSettled {
  verdict: "accepted" | "overturned";
  at: string;
  by: string;
  /** With "overturned": the person's answer, the decision the new Item carries. */
  answer?: string;
  /** With "overturned": the Item made to rework or revert it. */
  item?: Ref;
  /** With "overturned": the change had not merged, so the answer went into the running work and no Item was made. */
  work?: true;
}

/** What Scope Soup's record of an issue, and its comments there, say about where it stands. */
export interface HostRecord {
  /** The log's lines in its record on the meta branch, oldest first, all Scope Soup's. */
  log: LogRecord[];
  /** The highest round of the issue's triage rewrite comments: the rounds so far, also when an earlier comment was deleted. */
  rewriteRounds: number;
  /** The ids of the question comments that belong to a rewrite (they do not park the Item on their own). */
  rewriteQuestions: string[];
  /** The newest triage rewrite, while it waits: unanswered and no other Scope Soup question after it. */
  rewrite?: HostRewrite;
  /** Scope Soup's questions deleted on the host, a person's "don't ask that": every prompt names them. */
  deletedQuestions?: string[];
}

/** A triage rewrite comment and its question comments, answered or not. */
export interface HostRewrite {
  id: string;
  round: number;
  at: string;
  /** The proposed description, as the comment shows it. */
  text: string;
  /** True when the issue's body is still the one the rewrite read (its sha256 is the marker's `bodySha`). */
  bodyKnown: boolean;
  questions: OpenQuestion[];
  /** The label changes the rewrite's marker proposes. */
  labels?: LabelChange;
  /** The rewrite changes nothing, and none of its questions is on the host: they are not posted yet, or were deleted. So there is nothing to ask a person, and the Item does not wait for one (#637). */
  unasked?: true;
}

/** Who wrote a log line, as the log has it. */
export interface LogWriter {
  who: string;
  machine?: string;
  agent: boolean;
}

/** One readable line of an item's log. The fields are data from people and agents. */
export interface LogRecord {
  at: string;
  by: LogWriter;
  kind: string;
  /** The line's own fields, without `at`, `by` and `kind`. */
  fields: Record<string, unknown>;
}

/**
 * One option of a decision: a short label and what choosing it means and why. Older lines and answers
 * carry plain text, which stays valid.
 */
export type DecisionOption = string | { label: string; description: string };

/** An option as one line of text: the plain text, or "label: description". */
export function optionText(option: DecisionOption): string {
  if (typeof option === "string") return option;
  return option.description ? `${option.label}: ${option.description}` : option.label;
}

/** The options of an agent's answer or a log line: plain text or `{ label, description }`, anything else dropped. */
export function asOptions(value: unknown): DecisionOption[] {
  if (!Array.isArray(value)) return [];
  const out: DecisionOption[] = [];
  for (const entry of value) {
    if (typeof entry === "string") {
      if (entry.trim() !== "") out.push(entry);
    } else if (typeof entry === "object" && entry !== null && typeof (entry as { label?: unknown }).label === "string" && (entry as { label: string }).label.trim() !== "") {
      const { label, description } = entry as { label: string; description?: unknown };
      out.push({ label: label.trim(), description: typeof description === "string" ? description.trim() : "" });
    }
  }
  return out;
}

export interface OpenQuestion {
  /** The host's own id for the question, where it has one (GitHub: the question comment's id). */
  id?: string;
  /** The question line's `at`: an answer's `to`. */
  at: string;
  /** The question line's writer: an answer's `toBy`. */
  by: LogWriter;
  question: string;
  options: DecisionOption[];
  recommendation?: string;
  /** What the asker said beyond the options. */
  context?: string;
  /** Several options may be picked. */
  multiSelect?: true;
  /** Only the options answer it: no answer in a person's own words is offered (a draft's Approve or Deny, #339). */
  fixed?: true;
  /** Set when the question is a proposed restructuring of the item. */
  proposal?: Restructuring;
  /** The question is a triage's rewrite on one line (a meta-branch log): its round, and each question it asks. */
  rewrite?: { round: number; questions: string[] };
  /** The park that asked it (a meta-branch log's `set`): an answer names it too, as two parks of one instant may ask the same text. */
  set?: string;
  /** Its asker had lost the Item to the machine that holds it now before the question reached the others: that machine goes on, and nothing waits for an answer. */
  late?: true;
  /** It is a person's review of the approved change (#462; a question comment's `parked`, GitHub and Jira). */
  review?: true;
}

/** An item whose text was changed on two machines: what it says now and each version put aside (`id` names it in a resolution). */
export interface ConflictVersions {
  current: string | null;
  aside: { id: string; name: string; text: string }[];
}

/** One line of an item's log, in words. The text is data from people and agents. */
export interface HistoryLine {
  at: string;
  by: Actor;
  /** The log's kind: `created`, `edited`, `question`, `answer`... */
  kind: string;
  text: string;
}

// --- Changes ---

export interface Revision {
  id: string;
  sha: string;
  number?: number;
  createdAt: string;
  author?: Actor;
}

export type VerdictValue = "pass" | "fail" | "pending" | "none";

/** One judgement of one revision in one dimension. */
export interface Verdict {
  /** "review", "ci", or a host's own label name. */
  dimension: string;
  value: VerdictValue;
  /** Numeric vote where the host has one (Gerrit). */
  score?: number;
  by?: Actor;
  /** The revision id the verdict was given on. */
  revision?: string;
  /** Given on an older revision and not carried forward. */
  stale: boolean;
  url?: string;
}

export interface Change {
  ref: Ref;
  title: string;
  author: Actor;
  state: "open" | "merged" | "closed";
  draft: boolean;
  /** Target branch. */
  target: string;
  /** The branch the change's commits are on, when the host keeps one per change. */
  branch?: string;
  /** Oldest first; the last one is current. At least one. */
  revisions: Revision[];
  verdicts: Verdict[];
  labels: string[];
  /** The work items this change is for. */
  works: Ref[];
  stack?: { parent?: Ref; position?: number };
  mergeable?: boolean;
  /** Why it cannot merge, in words. */
  blockers?: string[];
  updatedAt: string;
}

// --- CI ---

export type RunStatus = "queued" | "running" | "passed" | "failed" | "cancelled";

export interface RunStep {
  name: string;
  status: RunStatus;
  startedAt?: string;
  finishedAt?: string;
}

export interface Run {
  ref: Ref;
  /** The kind of run, used to group history for estimates: "full suite", "light check". */
  pipeline: string;
  sha: string;
  branch?: string;
  status: RunStatus;
  createdAt?: string;
  startedAt?: string;
  finishedAt?: string;
  /** The host's own estimate when it has one (Jenkins). */
  estimateMs?: number;
  runner?: string;
  steps?: RunStep[];
}

export interface Runner {
  id: string;
  name: string;
  online: boolean;
  busy: boolean;
  labels: string[];
  current?: Ref;
}

// --- Batches ---

export type BatchStatus = "forming" | "testing" | "bisecting" | "merged" | "failed";

export type BatchMemberState = "waiting" | "testing" | "merged" | "culprit" | "requeued";

export interface BatchMember {
  change: Ref;
  sha: string;
  state: BatchMemberState;
}

/** One test of a prefix of the batch during a bisect. */
export interface BisectProbe {
  /** How many members from the start of the chain the probe covers. */
  prefix: number;
  status: RunStatus;
  run?: Ref;
  startedAt?: string;
  finishedAt?: string;
  /** How long the check took, in milliseconds, when it was measured. */
  ms?: number;
  /** The result was taken from an earlier check of the same commit or tree: nothing ran. */
  reused?: boolean;
  /** A rerun of the failed test files only, not the whole check. */
  rerun?: boolean;
}

export interface Batch {
  ref: Ref;
  status: BatchStatus;
  /** The commit on the main branch the chain was built on. */
  base: string;
  /** In chain order. */
  members: BatchMember[];
  runs: Ref[];
  probes: BisectProbe[];
  /** The member the failure report points at, if any. */
  suspect?: Ref;
  note?: string;
  startedAt?: string;
  finishedAt?: string;
}

// --- Sessions ---

/** The three roles: triage (`triage`), implement, review. A stored session of the removed "fix" role keeps its role string. */
export type SessionRole = "triage" | "implement" | "review";

export type SessionStatus = "starting" | "running" | "stalled" | "succeeded" | "failed" | "cancelled" | "limit";

export interface Session {
  ref: Ref;
  role: SessionRole;
  subject: Ref;
  status: SessionStatus;
  model?: string;
  /** The agent provider that ran it (`src/orchestrator/providers`), whose format its stream file is in. */
  provider?: string;
  /** The agent's own session id, used to resume. */
  agentSessionId?: string;
  pid?: number;
  attempt: number;
  startedAt: string;
  lastEventAt?: string;
  finishedAt?: string;
  /** The last thing the agent did, for the card. */
  lastAction?: string;
  /** Dollars billed, only for a session on an API key (`AgentResult.costUsd`). */
  costUsd?: number;
  /** Exactly one reason once the session is over. */
  endReason?: string;
  /** Where the raw stream is kept. */
  streamPath?: string;
  /** The folder the agent ran in (the worktree, or the project's repository in a clone of the pool). A chat turn resumes there: the agent CLI keeps a session per folder. */
  cwd?: string;
  /**
   * The commit the remote's main was at in that folder once its branch was ready, read before the agent started: what the session's
   * work is measured against. Read later, main may already hold what the session pushed.
   */
  mainAtStart?: string;
  /**
   * A review session: the commit its branch was at when it started, or, when it resumes a session that was cut off, when that one did.
   * Its approval counts for this revision only (#612).
   */
  headAtStart?: string;
  /** With it: the commit of the remote's branch of that name then, when it had one. What was there already did not come during the review. */
  pushedAtStart?: string;
  /** A turn of a person's chat with an earlier session of the item (`agentSessionId`); never a step of the cycle. */
  chat?: true;
  /** A review session of one of the project's review roles (`review.roles`, #463): the role's name, and its definition's key (`roleKey`). */
  reviewer?: string;
  reviewerKey?: string;
  /** The project's setup failed in the folder, so no agent ran: the setup's failure, not the agent's. */
  setupFailed?: true;
  /** Left by an earlier run of Scope Soup: no process of this run backs it (a restart). Its step starts again, not counted as a failure. */
  orphaned?: true;
  /** With `setupFailed`: what happened, in a few words and without the setup's output ("exit 1"). What leaves the machine is built from it. */
  setupOutcome?: string;
}

// --- Turns ---

/**
 * "person" is one named person (`Turn.person`): an item they hold, or a parked Item on their hand-back. "anyone" is every
 * person's turn: a question Scope Soup asks, in everyone's list until someone answers it (people are equals).
 */
export type TurnActor = "anyone" | "person" | "agent" | "queue" | "runner" | "nobody";

/** Who must act next on a subject, and why, in words. */
export interface Turn {
  subject: Ref;
  actor: TurnActor;
  /** For actor "person": who (`who@machine` on the meta branch, the login on GitHub). */
  person?: Actor;
  reason: string;
  /** Only what waits and how many ("2 questions", "a rewrite to accept"), for "Your turn". */
  waits?: string;
  since?: string;
  /** How many other items wait behind this one. Used to order the "Your turn" list. */
  unblocks?: number;
}

// --- Parked and answers ---

/**
 * What a parked Item asks a person, as the job's own `Ask` (src/orchestrator/jobs.ts) and what is known of its answers make it. Every reader
 * tells the cases apart by `is`.
 */
export type ParkedAsk =
  /** The parked state's `reason` is the question. */
  | { is: "text" }
  /** One question. `holdUntil`: the implementor that asked holds the Item until then (#5, #338): an answer before it resumes its session. */
  | { is: "question"; decision: Omit<ParkedQuestion, "answer">; holdUntil?: string }
  /**
   * Several questions from triage, in order, each with its answer once given. An answer names its question by its place in the list
   * (`question` in `POST /api/answer`); the item is picked up once all have one.
   */
  | { is: "questions"; list: ParkedQuestion[] }
  /**
   * The triage's rewrite of the description with its questions, settled together (`POST /api/rewrite`). `left`: what the host still has no
   * answer to: "rewrite" when every question has one and only Accept, Edit or Reject is left. A rewrite decided on the host asks nothing
   * (`answered-elsewhere`).
   */
  | { is: "rewrite"; rewrite: ParkedRewrite; left: "all" | "rewrite"; description?: "changed" }
  /** Triage's proposed restructuring of the item (a person accepts, edits or rejects it). */
  | { is: "restructuring"; proposal: Restructuring }
  /**
   * Nothing any more: the answers are in, and the next tick goes on. A person on another machine's board answered it, or here: every one
   * of several questions, a restructuring decided on this board, a rewrite decided on the host. `reason` says who and what.
   */
  | { is: "answered-elsewhere" }
  /**
   * On an issue host (GitHub, Jira) the questions, or the rewrite with its questions, could not be posted for a reason that can change
   * (`retry: "post"`), and the next ticks post them again. `of` is what they ask. Nobody's turn: there is nothing to answer on the host
   * yet, and a failure only a person can mend is an escalation, not this.
   */
  | { is: "posting"; of: Exclude<ParkedAsk, { is: "answered-elsewhere" | "posting" }> };

/** An item the orchestrator has put down, and why. Most parked wait for a person. */
export type Parked = {
  subject: Ref;
  reason: string;
  at: string;
  /** An answer goes on with the implement or fix step that asked; "Start over" (back to triage) is offered as a separate action. */
  canStartOver?: boolean;
} & (
  /**
   * Ends of the cycle, not questions: an answer does not restart them. "handed-over": left to a person to merge (a pull request the
   * session opened, or a change that waited for an approval that was removed).
   */
  | { as: "queued" | "handed-over"; ask?: undefined }
  | { as: "not-ready" | "escalated"; ask: Extract<ParkedAsk, { is: "text" | "answered-elsewhere" }> }
  | { as: "needs-decision"; ask: ParkedAsk }
  /** A person reviews the change the agent reviewer approved (#462): one question, Approve or findings in their own words. */
  | { as: "needs-review"; ask: Extract<ParkedAsk, { is: "question" | "answered-elsewhere" }> }
);

/** How the triage says an Item relates to another, and the links a person keeps (#368). */
export type LinkType = "blockedBy" | "blocks" | "duplicateOf" | "conflictsWith" | "related";

/**
 * Scope Soup's record of a link a person made or accepted (#368): who made it and why (`by` "triage, accepted by …" for an accepted
 * proposal, with its reason), and whether the host keeps it (`kept: "host"`) or only this record does (`kept: "scopesoup"`, a type the
 * host cannot keep). `from` and `to` are ref keys; `blockedBy` is kept on the blocked Item.
 */
export interface StoredLink {
  from: string;
  type: KeptLinkType | "blockedBy";
  to: string;
  by: string;
  at: string;
  reason?: string;
  kept: "host" | "scopesoup";
}

/** A link kept on one side only, apart from `blockedBy` (whose other side is Blocks) and the parent (#368). */
export type KeptLinkType = "related" | "conflictsWith" | "duplicateOf";
export const KEPT_LINK_TYPES: readonly KeptLinkType[] = ["related", "conflictsWith", "duplicateOf"];

/** One such link from an Item to another. `inLog`: kept in Scope Soup's records (a type the host has no link for, #368). */
export interface KeptLink {
  type: KeptLinkType;
  item: Ref;
  inLog?: true;
}

/** One typed link from a triage: the other Item's id as the session wrote it, and why. Text from an agent: data. */
export interface ItemLinkAnswer {
  type: LinkType;
  item: string;
  reason?: string;
}

/** The triage's rewrite description parked for a person. Text from an agent: data. */
export interface ParkedRewrite {
  /** The description as the triage read it. */
  original: string;
  text: string;
  /** Round of the rewrite loop, from 1; there is no cap. */
  round: number;
  /**
   * `index`: its place among the answers `POST /api/rewrite` takes; one that asks nothing any more is left out here (#422).
   * `stopsOn`: an answer that stops the Item (close it as a duplicate, hold for a conflict) and still keeps the rewrite.
   */
  questions: { index: number; question: string; options: DecisionOption[]; recommendation: string; context?: string; multiSelect?: true; stopsOn?: string; /** A link the triage proposed (#368): answered Accept or Reject. */ link?: { type: LinkType; item: Ref; reason?: string }; /** Answered by its index before the decision (#444): the decision takes it. */ answer?: string }[];
  /** The label changes proposed with the rewrite (existing labels only, never `scopesoup:*`), applied with it at Accept. */
  labels?: LabelChange;
  /** Labels the triage named that the repository does not have: dropped, and noted here. */
  droppedLabels?: string[];
}

/** Labels to add to and remove from an Item, by name. */
export interface LabelChange {
  add: string[];
  remove: string[];
}

/** One of the repository's labels, as the triage is shown them. Text from the host: data. */
export interface RepoLabel {
  name: string;
  description?: string;
}

/** One of several open questions an item parked on, and the answer to it so far. */
export interface ParkedQuestion {
  question: string;
  options: DecisionOption[];
  recommendation: string;
  context?: string;
  /** Several options may be picked. */
  multiSelect?: true;
  answer?: string;
}

/** What a person answered on an item (`by` names who). Kept by Scope Soup; sessions on the item are given it. */
export interface RecordedAnswer {
  subject: Ref;
  /** The host's id of the question it answers, where it has one (GitHub: the question comment's id). */
  to?: string;
  /** The question it answers, when it answered one. */
  question?: string;
  /** When that question was asked (GitHub, Jira: the question comment's time), when it answered one. */
  askedAt?: string;
  /** The option texts of that question, when it had options. */
  options?: string[];
  /** Hash of the item's text when the answer was given: the answer is reused for a reworded question only while it is the same. */
  textHash?: string;
  /** The set of the park it answered (`parkSet`), when given on this board to a parked job: the same answer to it again is not kept twice. */
  set?: string;
  answer: string;
  by: string;
  at: string;
  /** A person's decision on a triage rewrite (GitHub, Jira): which one, when this answers the rewrite's own comment. */
  proposal?: "accepted" | "edited" | "rejected";
  /** It answers a person's review of the approved change (GitHub, Jira; #482): a lost store reads it back as that review's answer. */
  review?: true;
}

// --- Budget ---

export type UsageWindowKind = "five_hour" | "seven_day";

/** A window's budget: a share of its even pace from 0 to 2, or null for no cap (pacing never holds a session back for that window). */
export type Budget = number | null;

export interface UsageWindow {
  kind: UsageWindowKind;
  /** 0 to 1. Undefined when the source did not say. */
  utilization?: number;
  resetsAt: string;
}

export interface UsageSample {
  at: string;
  windows: UsageWindow[];
  /** "allowed", "allowed_warning" or "rejected", as the agent reported it. */
  status?: string;
  usingOverage?: boolean;
}

// --- Events ---

/** One row of the append-only log. */
export interface ScopeSoupEvent {
  seq: number;
  at: string;
  /** Dotted, object first: "work.updated", "session.started", "batch.probe". */
  kind: string;
  /** refKey of the subject, when there is one. */
  subject?: string;
  /** Who or what did it: "sync", "orchestrator", "queue", or the person's name. */
  actor: string;
  data: unknown;
}

/** One of the people's switches over an agent role (triage, implementors, review): Resume, Pause, or Stop (store/control.ts). */
export type AgentsState = "started" | "paused" | "stopped";
/** The people's switch over mergeQueue: Resume, Pause (a merge under way finishes), or Stop (it is cut off). */
export type MergeQueueState = "started" | "paused" | "stopped";

/** Whether anyone may read a repository. "unknown": it could not be read, or the host is not GitHub (#410). */
export type Visibility = "public" | "private" | "unknown";
