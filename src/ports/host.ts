// What a host adapter implements. Split by capability: a deployment can combine hosts
// (one for work items, one for changes, one for CI), and a host that lacks a capability
// does not implement that port.

import type { Actor, AssumptionSettled, Batch, LabelChange, RepoLabel, Change, ConflictVersions, DecisionOption, ItemLane, Priority, Ref, Run, Runner, Turn, VerdictValue, WorkItem, WorkState } from "../model/types.ts";
import type { Hierarchy, ProposedRestructuring } from "../model/restructure.ts";

export type Capability = "work" | "changes" | "ci" | "runners" | "batches" | "turn" | "write";

/** Opaque position in a host's change feed. Hides ETags, `since=` and similar. */
export type Cursor = string;

export interface Page<T> {
  items: T[];
  cursor: Cursor;
  /** Objects that no longer exist or left the scope. */
  removed?: Ref[];
  /** Of `removed`, those that moved elsewhere (a transferred issue): ref key -> where it is now. */
  movedTo?: Record<string, string>;
  /** True when nothing changed since the cursor (a free conditional request). */
  unchanged?: boolean;
  /**
   * Call this after the page and its cursor are stored, never before. Until it is called, the next poll returns the same changes again, so
   * a poll that fails halfway loses none. (The host would not repeat them by itself: asked again, it says that nothing changed.)
   */
  taken?(): void;
}

/** "Something changed here." The core always refetches; an event carries no data to trust. */
export interface HostEvent {
  subject?: Ref;
  at: string;
  hint?: string;
}

export interface HostInfo {
  /** Short, stable name used in refs: "github". */
  id: string;
  capabilities: ReadonlySet<Capability>;
  whoami(): Promise<Actor>;
  /** A host that keeps logs per machine (meta branch): this machine's name in the lines it writes. */
  machine?: string;
  /** A host whose claims are in Scope Soup's records beside it (GitHub, Jira): this machine's name in them. */
  claimMachine?: string;
  /** The log per machine is shared with other machines (meta branch with writes and a remote), so Scope Soup claims what it starts. */
  shared?: true;
  /** About the most a comment Scope Soup posts on this host may hold, in characters; `COMMENT_LIMIT` when not given. */
  commentLimit?: number;
  /** The host's own API budget, when it reports one. */
  apiBudget?(): Promise<{ remaining: number; resetAt: string } | null>;
}

/** An open item's relationships as the host has them. */
export interface Relationships {
  item: Ref;
  parent: Ref | null;
  /** Open ones only, as `WorkItem.blockedBy`. */
  blockedBy: Ref[];
  /** Open and closed. */
  children: Ref[];
  openChildren: number;
}

export interface WorkPort {
  listWork(since?: Cursor): Promise<Page<WorkItem>>;
  /** Null when the host does not know the item. Throws `WorkGone` when it was moved elsewhere or deleted. */
  getWork(ref: Ref): Promise<WorkItem | null>;
  /** Of every open item, where a change of them does not bring the item into `listWork` (GitHub). Null: not read this time. */
  relationships?(): Promise<Relationships[] | null>;
  /** The labels the repository has, with their descriptions, where the host keeps a list of them (GitHub). */
  labels?(): Promise<RepoLabel[]>;
  /** Where reads come from a copy on this machine: brings in what the others shared, now. A remote that does not answer within `FETCH_WITHIN_MS` leaves the copy as it is. */
  fetch?(): Promise<void>;
  /** The same with the time a read's own fetch has, and what waits here is pushed as then. Returns why it failed. */
  share?(): Promise<string | undefined>;
}

/** How long a person's link or reopen waits for the remote before it is planned on the copy here (`WorkPort.fetch`). */
export const FETCH_WITHIN_MS = 10_000;

/** The item was moved to another place (`movedTo`; GitHub: a transferred issue, 301) or deleted (GitHub: 410). */
export class WorkGone extends Error {
  movedTo?: string;
  constructor(message: string, movedTo?: string) {
    super(message);
    this.name = "WorkGone";
    if (movedTo) this.movedTo = movedTo;
  }
}

/**
 * The host refuses a part of what the sync reads because the token lacks a permission it could be given (GitHub's fine-grained
 * "Actions", say). Nothing is wrong: that part stays empty or unknown. `message` names the permission.
 */
export class NotPermitted extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NotPermitted";
  }
}

export interface ChangePort {
  listChanges(since?: Cursor): Promise<Page<Change>>;
  getChange(ref: Ref): Promise<Change | null>;
}

export interface CiPort {
  runsFor(sha: string): Promise<Run[]>;
  /** Finished runs of one pipeline, newest first. History for estimates. */
  recentRuns(pipeline: string, limit: number): Promise<Run[]>;
  /** Runs that are queued or running now. */
  activeRuns(): Promise<Run[]>;
  runners?(): Promise<Runner[]>;
}

/** One check on a commit, as the host's CI reports it: a check run or a commit status. */
export interface ExternalCheck {
  /** The check run's name, or the status's context. */
  name: string;
  kind: "check-run" | "status";
  state: "pending" | "passed" | "failed";
  /** The host's own word: `success`, `failure`, `timed_out`, `in_progress`, `pending`, `error`, ... */
  conclusion: string;
  /** Where a person reads it. */
  url?: string;
  /** The host's id of a check run, for its log. */
  id?: string;
}

/**
 * The merge queue waits for the project's own CI on the host (GitHub, `mergeQueue.ci: "github"`). Only on a host Scope Soup may
 * write to: opening the batch's pull request is a write.
 */
export interface QueueCiPort {
  /**
   * Opens the pull request of a batch's commit, which Scope Soup has pushed to `branch`, into `target`; or returns the open one for
   * that branch. Its text is Scope Soup's own: the batch, its commits and its members, never text an item or agent wrote.
   */
  openBatch(input: { branch: string; target: string; batch: number; sha: string; base: string; members: Ref[] }): Promise<Ref>;
  /** Every check run and commit status on exactly this commit, the latest of each name. Empty when no CI reported anything. */
  checksOn(sha: string): Promise<ExternalCheck[]>;
  /** The end of a check's log, at most `chars` long; null when it cannot be read (not a run of the host's own CI, no rights). */
  checkLog(check: ExternalCheck, chars: number): Promise<string | null>;
  /**
   * Tidies a batch's pull request that is over. With `comment`: the batch did not merge, so the comment is posted, the pull
   * request closed and its branch deleted. Without: it merged, and only the branch is deleted, once the host shows it merged. Only a
   * pull request Scope Soup opened is touched: its head must be `branch`, a `scopesoup/batch-...` branch, and its description must end in
   * the `batch` marker, written by the token's own login; otherwise `NotScopeSoups`. A step already done is not done again.
   */
  cleanBatch(input: { change: Ref; branch: string; comment?: string }): Promise<void>;
}

export interface BatchPort {
  /** Newest first. */
  listBatches(limit: number): Promise<Batch[]>;
}

/** Only for hosts that know whose turn it is themselves (Gerrit's attention set). */
export interface TurnPort {
  turns(): Promise<Turn[]>;
}

/** What a host says about its repository, apart from the work in it. */
export interface RepositoryPort {
  /**
   * Whether the branch has protection on the host (a protection rule or a ruleset). Null when the host cannot say: no rights to
   * look, no such branch, not reachable. A guess is never made, so a caller that needs a yes or a no skips on null.
   */
  branchProtected(branch: string): Promise<boolean | null>;
}

export interface WatchPort {
  /** Calls back when something may have changed. Returns a function that stops watching. */
  watch(onEvent: (event: HostEvent) => void): Promise<() => void>;
}

/** A new item, on a host that keeps items itself (meta branch). The host gives it its id. */
export interface NewWork {
  title: string;
  /** Markdown. */
  body?: string;
  /** Default `todo`. */
  state?: WorkState;
  /** Backlog or To do (#221). Default Backlog: only a person's pick puts a new Item straight in To do. */
  lane?: ItemLane;
  labels?: string[];
  parent?: Ref;
  blockedBy?: Ref[];
  verification?: string;
  priority?: Priority;
  /** The vote, a score offset in points (meta branch header); 0 or left out: none. */
  vote?: number;
  /** Log lines written in the same commit as the item (meta branch), so no one sees the item before them: a `created` line, a person's `claimed` line. */
  log?: LogLineInput[];
  /** Logins the item is assigned to when it is created (GitHub): a person who files an item and takes it in one call. */
  assignees?: string[];
}

/** What to change in an item: a field left out stays as it is; null clears it. */
export interface WorkPatch {
  title?: string;
  body?: string;
  state?: WorkState;
  /** Moves an open Item between Backlog and To do (#221). */
  lane?: ItemLane;
  labels?: string[];
  parent?: Ref | null;
  blockedBy?: Ref[];
  verification?: string | null;
  priority?: Priority | null;
  /** The vote, a score offset in points, written in the header (meta branch); 0 clears it. */
  vote?: number;
  /**
   * With `state: "abandoned"`, closes the item as a duplicate of this one (GitHub: `state_reason: "duplicate"`). Alone, on a host that
   * keeps links (meta branch), the Duplicate of link a person keeps on an open item (#368); null removes it there.
   */
  duplicateOf?: Ref | null;
  /** The Items related to this one, and those it conflicts with, on a host that keeps them (meta branch, #368). */
  related?: Ref[];
  conflictsWith?: Ref[];
  /**
   * Links to add and remove (#368), applied by the host to the links it has at the moment of the write, so one this machine's store has
   * not read yet (another machine's, or one made on the host) is kept. Blocked by and the types the host keeps; the others are kept in
   * Scope Soup's records (`links` lines), written by the caller.
   */
  links?: LinkDelta;
}

/** Links to add and remove, by type (`WorkPatch.links`). A Duplicate of added replaces the one there. */
export type LinkDelta = Partial<Record<"blockedBy" | "related" | "conflictsWith" | "duplicateOf", { add: Ref[]; remove: Ref[] }>>;

/** One line for an item's log. The host adds the time and the machine. Text in it is data, from people and agents. */
/** A decision an implementor took itself, as it is recorded on the host. */
export interface AssumptionWrite {
  question: string;
  chosen: string;
  others: string[];
  why: string;
}

export interface LogLineInput {
  /** A short lower-case word: `claimed`, `session`, `question`, `answer`, `review`, `check`, `merged`... */
  kind: string;
  /** The person or agent the line is from. */
  by: { who: string; agent: boolean };
  /** The kind's own fields (docs/META_BRANCH.md, "Items on a meta branch"). */
  fields?: Record<string, unknown>;
  /**
   * Fields worked out from the item's log as it is at the moment of the write, inside the host's write (after any other write of this
   * machine before it), merged over `fields`. For a line that counts what the log holds (a restart's `after`, #277).
   */
  fieldsFrom?: (log: readonly LoggedLine[]) => Record<string, unknown>;
  /** The line's time, when it is not the moment of the write: a line owed since then (the orchestrator's outbox, #337 step 3). */
  at?: string;
}

/** A line of an item's log as `fieldsFrom` reads it: each line once (as the fold counts it), its own fields without `at`, `by` and `kind`. */
export interface LoggedLine {
  kind: string;
  by: { who: string; agent: boolean };
  fields: Record<string, unknown>;
}

/** The lines of a meta branch log as `fieldsFrom` reads them (`LoggedLine`), from the parsed log. */
export function loggedLines(entries: readonly { key: string; kind: string; by: { who: string; agent: boolean }; data: Record<string, unknown> }[]): LoggedLine[] {
  const seen = new Set<string>();
  return entries.filter((entry) => !seen.has(entry.key) && !!seen.add(entry.key)).map((entry) => {
    const { at: _at, by: _by, kind: _kind, ...fields } = entry.data;
    return { kind: entry.kind, by: entry.by, fields };
  });
}

/** What became of a write to an item. */
export interface WriteOutcome {
  /** The item. A new item can move to another id when another machine took its id first. */
  work: Ref;
  /** `shared`: the other machines can have it. `pending`: written here, not shared yet (see `problem`); it goes with a later round. `local`: there is nothing to share with. */
  shared: "shared" | "pending" | "local";
  problem?: string;
  /** The item's text was changed in two places at once: both versions are kept and it waits for a person. */
  conflict: boolean;
  /** A new item moved to `work` while it was shared, because another machine had made an item with this id first. */
  movedFrom?: string;
  /** False when the item was created but could not be put under its `parent` (`problem` says why); `linkChild` tries again. */
  linked?: false;
  /** The host could not nest the new item under its `parent`, so the parent is kept in Scope Soup's record of the item instead; this says why (Jira). */
  parentInRecord?: string;
  /** The new item was made without the priority it was given, because the host's scheme has no such name (Jira); this says why. */
  priorityNot?: string;
}

/** What a host already has that a move's priority and labels meet (`WritePort.holds`). Each is left out when the host cannot say. */
export interface HostHolds {
  /** The host's name for each priority it can hold (Jira: a name of its scheme that `host.priorities` maps to it). Absent: any (GitHub: a label). */
  priorities?: Partial<Record<Priority, string>>;
  /** The names of the labels that exist already, so the others are new. */
  labels?: string[];
}

/** `onlyShared`: a write that cannot be shared with the other machines is taken back (`WriteLater`), where the host can; else its outcome says `pending`. */
export interface SharedWrite {
  onlyShared?: true;
  /**
   * With `onlyShared`, for a line in the log of an item on the meta branch: given up (`WriteLater`) when this is true of who holds the item
   * in the log without the line. Asked when the line is written, and again before it is pushed on top of what the others shared first.
   */
  unlessHeld?: (holder: WorkItem["holder"]) => boolean;
}

/** One question Scope Soup asks on an item's host (GitHub: a question comment). Its text is already inert. */
export interface QuestionWrite {
  question: string;
  options: DecisionOption[];
  recommendation?: string;
  context?: string;
  /** Several options may be picked. */
  multiSelect?: true;
  /** How the item parked (`needs-decision`) and the step that asked. */
  parked: string;
  step: string;
  /** The rewrite comment of the triage round this question belongs to. */
  rewrite?: string;
  /** With `rewrite`: the answers that keep the rewrite as written, so it still waits for Accept, Edit or Reject (`waitsForAnswer`). */
  keeps?: string[];
  /** A proposed restructuring: the question is a person's decision on it (`POST /api/proposal`). */
  proposal?: ProposedRestructuring;
}

/** One triage round's rewrite of the description, posted on the item's host (GitHub: a rewrite comment). Its text is already inert. */
export interface RewriteWrite {
  round: number;
  text: string;
  /** The description the triage read, as the Item's `body` had it: the comment says whether that is still the one there. */
  original?: string;
  /** The label changes proposed with the rewrite; its marker carries them. */
  labels?: LabelChange;
}

/** About the most a comment Scope Soup posts on GitHub may hold (GitHub allows 65,536); a rewrite or split over a host's limit stays on Scope Soup's board. Other hosts give their own (`HostInfo.commentLimit`). */
export const COMMENT_LIMIT = 60_000;

/** The answer Scope Soup posts on an item's host (GitHub: an answer comment). Its text is already inert. */
export interface AnswerWrite {
  answer: string;
  /** The question's text, kept with an answer that names no question comment (an escalation's). */
  question?: string;
  /** The option texts of the question. */
  options?: string[];
  /** `itemTextHash` of the item when the answer was given, for answer reuse. */
  textHash?: string;
  /** A person's decision on a triage rewrite or a proposed restructuring. */
  proposal?: "accepted" | "edited" | "rejected";
  /** Who answered: the board's picked person. Without it the host names the account that writes. */
  by?: string;
}

/** The question has an answer on the host already; a second one is refused. */
export class AlreadyAnswered extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AlreadyAnswered";
  }
}

/** The question or rewrite comment to answer is not on the host: it may have been deleted. */
export class AskGone extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AskGone";
  }
}

/** The issue's body changed since the triage rewrite was written; accepting it would overwrite a person's edit. */
export class BodyChanged extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BodyChanged";
  }
}

/** The pull request is not one of Scope Soup's own batch pull requests, so nothing was changed on it and nothing will be. */
export class NotScopeSoups extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NotScopeSoups";
  }
}

/**
 * The host could not be written for a reason that can change by itself (down, overloaded, offline, a rate limit). The step
 * is tried again by itself; a write that may have been taken before the failure is looked for before it is sent again.
 */
export class WriteLater extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WriteLater";
  }
}

/**
 * A write held back because whether a reply's author may answer could not be read now (GitHub's push rights, #482): a
 * `WriteLater` that says so, so a caller can tell it from a failed write. What the write keeps all the same was kept.
 */
export class UnsureLater extends WriteLater {
  constructor(message: string) {
    super(message);
    this.name = "UnsureLater";
  }
}

/** The person named was assigned, but the others could not all be taken off: the item has more assignees than the one named (#370). */
export class PartlyAssigned extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PartlyAssigned";
  }
}

/** The comment would be over the host's comment limit (`COMMENT_LIMIT` on GitHub); nothing was posted. */
export class TooLarge extends Error {
  /** The host's limit, in characters. */
  limit: number;
  constructor(message: string, limit: number = COMMENT_LIMIT) {
    super(message);
    this.name = "TooLarge";
    this.limit = limit;
  }
}

/** What a move carries into the new issue's record (`WritePort.carryOver`). `from` is the old Item's id. */
export interface CarriedFacts {
  from: string;
  /** The vote, a score offset in points, and who gave it. */
  vote?: { value: number; by: string };
  /** A person's size and paths, and who set them. */
  scope?: { size: string; paths: string[]; person: string };
}

/** Every method is optional: a host implements what it can. */
export interface WritePort {
  /**
   * The link types `editWork` keeps on the host besides the blockers (#368): Jira's Related and Duplicate of as issue links. Absent: the
   * host keeps none (GitHub), or all of them (meta branch, which Scope Soup writes itself).
   */
  keepsLinks?: readonly ("related" | "duplicateOf")[];
  /** What the host has now that a move's priority and labels meet: the labels that exist, and the priorities the host can hold. Reads only. */
  holds?(): Promise<HostHolds>;
  /** What the project's issue types allow as parents (Jira), read now. Absent: any Item may be under any. */
  hierarchy?(): Promise<Hierarchy>;
  /** Why `editWork` would refuse any new description of the Item (Jira: a panel or a mention in it), read now; null when it would not. */
  descriptionFixed?(work: Ref): Promise<string | null>;
  /** Creates an item; on a host that keeps items itself. */
  createWork?(input: NewWork, options?: SharedWrite): Promise<WriteOutcome>;
  /**
   * Changes an item's fields. An item whose text was changed in two places at once is in conflict
   * and is refused, unless `resolveConflict` names the versions put aside that this edit settles
   * (as the host shows them, e.g. blob ids). Only those are removed: a version the person did not
   * see stays, and the outcome says the item is still in conflict.
   */
  editWork?(work: Ref, patch: WorkPatch, options?: { resolveConflict?: { supersedes: string[] } } & SharedWrite): Promise<WriteOutcome>;
  /**
   * Adds blockers to an item and never removes one (a triage's blockers, on a host whose items are issues). Only the
   * missing ones are written; a re-read must show them. Throws when the host refuses or did not apply it.
   */
  addBlockers?(work: Ref, blockers: Ref[]): Promise<WriteOutcome>;
  /** An item in conflict: its text as it stands and the versions put aside, whole, as the host stores them. Null when it is not in conflict. */
  conflictVersions?(work: Ref): Promise<ConflictVersions | null>;
  /**
   * Settles a conflict: `text` becomes the item's whole text (as the host stores it, e.g. `item.md`)
   * and the versions named in `supersedes` (their `id`s from `conflictVersions`) are removed.
   */
  resolveConflict?(work: Ref, text: string, supersedes: string[]): Promise<WriteOutcome>;
  /** Puts an existing item under a parent, where the link is a call of its own (GitHub sub-issues). Nothing when it is already there. */
  linkChild?(parent: Ref, child: Ref): Promise<void>;
  /**
   * Links two existing items as related, where the host keeps such links apart from the text (Jira: "relates to"). Nothing when the
   * link is there already. Hosts without it name the item in the text (GitHub: `#N`).
   */
  linkRelated?(item: Ref, related: Ref): Promise<void>;
  /** Adds a line to an item's log. A log is append-only: lines are never changed or removed. */
  appendLog?(work: Ref, line: LogLineInput, options?: SharedWrite): Promise<WriteOutcome>;
  /** Several lines added to an item's log in one write (the answers of one Send). */
  appendLogs?(work: Ref, lines: LogLineInput[]): Promise<WriteOutcome>;
  comment?(subject: Ref, markdown: string): Promise<void>;
  /**
   * Posts each question as a comment of its own, numbered on from the item's earlier questions, and marks the item as
   * waiting for an answer (GitHub: the `scopesoup:needs-decision` label). Returns the question ids in order and the host's time of
   * the last one. Throws when the host refuses or did not apply it; `WriteLater` when that can change by itself. A
   * question still open on the item with the same text (and rewrite) is not posted again: its comment is returned, so a retry
   * after a post that was taken before the failure posts no second one. `numbers` are the questions' numbers (`Qn`), in order.
   */
  askQuestions?(work: Ref, questions: QuestionWrite[]): Promise<{ ids: string[]; at: string; numbers?: number[] }>;
  /**
   * Question comments of Scope Soup's were deleted on the host (a person's "don't ask that"): they are kept with the item
   * (in its record) with their numbers, which are never used again, and every other open question of Scope Soup's on
   * the item is withdrawn (edited to say so), because the triage runs again. The texts are as they were asked. With `only`
   * "reviews", only the open person's reviews are withdrawn (one about an earlier revision, before the next is asked).
   */
  withdrawQuestions?(work: Ref, deleted: { question: string; n?: number }[], only?: "reviews"): Promise<void>;
  /**
   * Posts the answer to question `to` (null: to none, an escalation's answer). Throws `AlreadyAnswered` when the
   * question has an answer already. With the last open question answered, the item stops waiting (the label goes). Returns how
   * many questions are still open.
   */
  answerQuestion?(work: Ref, to: string | null, answer: AnswerWrite): Promise<{ open: number }>;
  /** Several answers sent together, in one write (GitHub: one comment with `A1:` and `A2:` lines). Refused whole as `answerQuestion`. */
  answerQuestions?(work: Ref, answers: { to: string | null; answer: AnswerWrite }[]): Promise<{ open: number }>;
  /**
   * Posts a triage round's rewrite as a comment, with the hash of the body it read. Throws `TooLarge` (nothing posted)
   * over `COMMENT_LIMIT`. Returns the comment's id and the host's time. `WriteLater` as `askQuestions`; an unanswered rewrite
   * of the same round with the same text is returned instead of posting a second one.
   */
  postRewrite?(work: Ref, rewrite: RewriteWrite): Promise<{ id: string; at: string }>;
  /**
   * Before a rewrite is accepted: throws `BodyChanged` when the body is no longer the one the rewrite read, `AlreadyAnswered`
   * when the rewrite has an answer, and an error when the rewrite comment is gone.
   */
  checkRewrite?(work: Ref, rewrite: string): Promise<void>;
  /** Adds a line to the log Scope Soup keeps of the item beside its host (GitHub, Jira: src/hosts/records.ts), as Scope Soup's own unless `by` says whose. `fieldsFrom` as in `appendLog`. Throws when it was not written. */
  logLine?(work: Ref, line: { kind: string; by?: LogLineInput["by"]; fields: Record<string, unknown>; fieldsFrom?: LogLineInput["fieldsFrom"] }): Promise<Pick<WriteOutcome, "shared" | "problem">>;
  /** Changes the links, and the parent by its id (null: none), that are kept there because the host cannot keep them. Returns the parent named there before. */
  logLinks?(work: Ref, change: { links?: LinkDelta; parent?: string | null }): Promise<string | null>;
  /**
   * Keeps in the issue's record what Scope Soup kept of an Item that moved here and the host has no field for: a vote and a person's size
   * and paths (#394). One commit; a `carried` line in it says it is done, so a second call writes nothing, and a vote or size a
   * person set on the issue meanwhile is never overwritten. Returns what it wrote. Throws when it was not written.
   */
  carryOver?(work: Ref, facts: CarriedFacts): Promise<{ vote: boolean; scope: boolean }>;
  /** The item stops waiting for an answer (the label goes) when no question is open on it any more, and no triage rewrite waits. */
  settleQuestions?(work: Ref): Promise<void>;
  /**
   * The work went on from the answers on the item's thread: the record beside the host keeps those it does not keep yet, so a person who
   * deletes an answer comment afterwards does not open its question or rewrite again (#472). Throws when it was not written.
   */
  keepAnswers?(work: Ref): Promise<void>;
  /**
   * The decisions an implementor took itself, as one comment on the item with the `scopesoup:assumption` label (GitHub), which
   * does not block and is not `scopesoup:needs-decision`. The texts are inert already. Throws when the host refuses or did not apply it.
   */
  postAssumptions?(work: Ref, decisions: AssumptionWrite[]): Promise<{ id: string }>;
  /** Looked at before an Item is filed for a verdict: throws `AlreadyAnswered` when one of the decisions is settled, after a fetch, and `WriteLater` when a verdict could not be shared now. */
  checkVerdicts?(work: Ref, ids: readonly string[]): Promise<void>;
  /**
   * A person's verdicts on decisions (`<comment id>-<n>`), sent together in one write to the item's record; the label goes once no
   * decision on the item is open. Throws `AlreadyAnswered` when one is settled already or not there.
   */
  settleAssumptions?(work: Ref, settles: { id: string; settled: AssumptionSettled }[]): Promise<void>;
  /**
   * Closes an item as done, after the comment is written; on a host whose items are issues. With `merged` the comment
   * carries the `merged` marker (GitHub, with the conventions on).
   */
  closeWork?(work: Ref, comment: string, merged?: { sha: string; target: string; batch?: number }): Promise<void>;
  /** Comments on a change, then closes it unless the host already marks it merged. */
  closeChange?(change: Ref, comment: string): Promise<void>;
  /**
   * Proposes a branch that is already on the host as a change. When an open change for the
   * branch exists it is returned instead of a second one being made.
   */
  openChange?(input: { branch: string; target: string; title: string; body: string; draft?: boolean }): Promise<Ref>;
  setLabels?(subject: Ref, add: string[], remove: string[]): Promise<void>;
  /**
   * A triage rewrite's label changes, at Accept: reads the item's labels, then one call per label to add (only one the
   * repository has and the item lacks) or remove (only one the item has), never a full replace; then a re-read that must show
   * them. Returns what was sent. Throws when the host refuses or did not apply it.
   */
  changeLabels?(work: Ref, add: string[], remove: string[]): Promise<{ added: string[]; removed: string[] }>;
  /**
   * Scope Soup claims the item for this machine until `until`, or renews its live claim (GitHub, Jira: src/hosts/records.ts). Not won
   * when a person or another machine has it. Throws when the claim could not be shared with the other machines.
   */
  claim?(work: Ref, claim: { until: string }): Promise<{ won: true } | { won: false; why: string }>;
  /** Lets go of this machine's claim. */
  releaseClaim?(work: Ref): Promise<void>;
  /** Adds and removes assignees (logins) of an item, on a host where the assignee is the holder (GitHub). A person's hold, never a claim. */
  setAssignees?(work: Ref, add: string[], remove: string[]): Promise<void>;
  /**
   * Makes `login` the item's only assignee (GitHub, #370): it is added first and the add read back, and only then are the others removed,
   * so a name the host does not take leaves the assignees as they were. Logins compare in any case.
   */
  assignOnly?(work: Ref, login: string): Promise<void>;
  /**
   * A person's hand-back on a host with no pull requests (Jira): a comment that names the Item's branch and its tip, read back as
   * `WorkItem.handedBack`. The note is inert already. `person`: who handed it back when the write goes through another account's
   * token (the board's, through the server's), its name inert already; read back as `handedBack.by` from the host's own account only.
   */
  recordHandback?(work: Ref, handback: { sha: string; branch: string; note?: string; person?: { id: string; name: string } }): Promise<void>;
  setWorkState?(work: Ref, state: WorkState): Promise<void>;
  vote?(change: Ref, revision: string, dimension: string, value: VerdictValue, score?: number): Promise<void>;
  /** `expectSha` makes sure no revision other than the tested one can merge. */
  merge?(change: Ref, expectSha: string, mode: "fast-forward" | "host-default"): Promise<{ sha: string }>;
  triggerCi?(pipeline: string, gitRef: string, inputs?: Record<string, string>): Promise<Ref | null>;
}

/** The project's votes on a host that has no field for them: kept in Scope Soup's records beside it, also when the host is read-only. */
export interface VotePort {
  /** Sets the votes one action changes, in one write; 0 clears one. `pending`: written here, shared with the other machines later. */
  setVotes(votes: readonly { item: Ref; vote: number }[], who: string): Promise<Pick<WriteOutcome, "shared" | "problem">>;
}

/** What the rest of the program is handed for one configured host. */
export interface Host {
  info: HostInfo;
  /** Ends whatever the host still has running (a push in flight), on shutdown. */
  stop?(): Promise<void>;
  work?: WorkPort;
  changes?: ChangePort;
  ci?: CiPort;
  batches?: BatchPort;
  turns?: TurnPort;
  watch?: WatchPort;
  repository?: RepositoryPort;
  write?: WritePort;
  votes?: VotePort;
  /** The agent that holds the Item by its claim in Scope Soup's records, read after a fetch, also when a person is assigned; nothing when none does. `WriteLater` when the other machines' claims cannot be fetched. */
  agentClaim?(work: Ref): Promise<string | undefined>;
  /** The merge queue's wait for the project's own CI; only with writes on. */
  queueCi?: QueueCiPort;
}
