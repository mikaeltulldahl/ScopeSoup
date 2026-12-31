// What the tick needs from the runner and from the hosts, as interfaces the caller injects.

import type { ReviewRole } from "../config/types.ts";
import type { Hierarchy } from "../model/restructure.ts";
import type { LabelChange, Ref, RepoLabel, Session, SessionRole } from "../model/types.ts";
import type { AnswerWrite, RewriteWrite, QuestionWrite, WorkPatch } from "../ports/host.ts";
import type { AssumptionOutcome, AssumptionPick } from "./assumptions.ts";
import type { LiveWork } from "./strayRefs.ts";

export interface SessionRequest {
  role: SessionRole;
  /** The work item the session is for. */
  subject: Ref;
  /** 1 for the first try of a step. */
  attempt: number;
  /** Names the worktree, or the item's hold on a clone of the pool; one per item, shared by the item's sessions. */
  workspace: string;
  branch: string;
  /** Values for the prompt template. */
  vars: Record<string, string>;
  /** The agent's own session id, to continue a session a limit cut off, or the implementor's session findings go back to. */
  resume?: string;
  /**
   * A short message for the agent: with `resume`, it is all the session is sent, in place of the role's prompt; without,
   * it goes after the prompt (a fresh implementor, when the session that wrote the change is not known).
   */
  message?: string;
  /**
   * A turn of a person's chat with the session `resume`: it is sent only `message`, with the role's model, permission mode
   * and tools but without its answer schema. The reply is free text and is never read as the role's answer.
   */
  chat?: true;
  /**
   * A held implementor's own resume (its wrap-up, or an answer within its hold, #5): this machine kept the claim throughout, so no other
   * machine pushed, and the checkout is not brought up to the remote's branch (#284).
   */
  held?: true;
  /** The model in place of the role's (the implementor's model by size, or its step-up, or a review role's). */
  model?: string;
  /** A review session of one of the project's review roles (`review.roles`, #463): its focus goes into the prompt as `{{focus}}`. */
  reviewer?: ReviewRole;
  /** The environment variables of the resource units the session holds (taken by the caller; the runner gives them back). */
  env?: Record<string, string>;
}

/** What a finished session left behind besides the Session object. Stored under `session.result:<id>`. */
export interface SessionResultRecord {
  /** The structured answer, when the run produced one that fits the schema. */
  output?: unknown;
  /** For status "limit": when the limit resets. */
  resumeAt?: string;
  turns?: number;
  subtype?: string;
  malformedLines?: number;
  /** Commands (or tools) the permission check refused during the run. */
  denied?: string[];
  /** Premium requests and AI credits the agent's session used so far, when its provider says. */
  premiumRequests?: number;
  aiCredits?: number;
}

export interface AgentRunner {
  /**
   * Starts a session and returns once the process is launched. A start that is refused or
   * fails still returns a Session, already over, with the reason in `endReason`.
   */
  start(request: SessionRequest): Promise<Session>;
  /** Kills stalled and overdue sessions; settles sessions the store calls running that no process backs. */
  reconcile(): Promise<void>;
  /** Stops every running session, or only those of `roles` (and their setups under way). Returns how many were told to stop. */
  stopAll(reason: string, roles?: readonly SessionRole[]): number;
  /**
   * Stops the running sessions of one item (and its setup under way); with `stepsOnly`, a person's chat turn on it is left alone.
   * Returns how many were told to stop. Absent in fakes that do not need it.
   */
  stopFor?(subject: Ref, reason: string, stepsOnly?: boolean): number;
  /** Sessions with a live process. */
  running(): number;
  /**
   * A session for this item is being started or runs (a step's, or a turn of a person's chat). Synchronous, and true
   * from the moment `start` is called, so a check followed by `start` cannot be overtaken. Absent in fakes that do not need it.
   */
  busy?(subject: Ref): boolean;
  /**
   * Makes sure the item has a workspace before its session is started. Returns null when it has one
   * (worktrees are made at start, so always), or the reason it must wait: no clone of the pool is free.
   * `head`: the item's newest revision, when its work is past implement. In a pool with no record of the
   * item's clone, only a clone at that commit is taken; when none has it, `WorkNotFound` is thrown. With `bring` (a review or a
   * hand-over, where work is shared) the work is then brought from the remote into the first clone that can be taken; when only a
   * person can free one, `ClonesRefused` is thrown (#618).
   */
  takeWorkspace(item: Ref, workspace: string, branch: string, head?: string, bring?: boolean): Promise<string | null>;
  /** Removes an item's worktree, or frees its clone of the pool. The branch stays. */
  releaseWorkspace(workspace: string, reason?: string): Promise<void>;
  /**
   * Removes what agents of closed Items left in Scope Soup's clone (stash entries, tags, branches) when nothing would be lost, and
   * reports the rest (`strayRefs.ts`). `live` is the work under way here, whose refs are left alone. Absent where there is no clone.
   */
  sweepLeftovers?(live: readonly LiveWork[]): Promise<void>;
  /**
   * Deletes an item's local branch (and any worktree still holding it), and the remote's branch of that name when there is one (a
   * work branch pushed while it waited for a person, #271). A branch that is not there is no error; the main branch and branches outside
   * the item prefix are refused. `localOnly`: the remote's branch is left alone (its head was never judged, #342).
   */
  deleteBranch(branch: string, only?: { localOnly?: true }): Promise<void>;
  /**
   * Commits what the workspace has not committed on its branch (tracked changes and untracked files git does not ignore), with
   * `message`, running the repository's hooks. Returns the new head, or null when there was nothing to commit (or the workspace holds
   * no worktree or clone now). Throws when the commit fails. Absent where work is never left uncommitted (fakes that do not need it).
   */
  commitWork?(workspace: string, branch: string, message: string): Promise<string | null>;
  /**
   * Pushes the item's branch to the remote under the same name, so another machine can go on with the work (#271). Never forced:
   * when the remote's branch has commits this one lacks (another machine pushed meanwhile), they are merged into it first in the job's
   * `workspace` (a merge commit as Scope Soup), and a merge that conflicts is aborted and refused. Throws when the push fails. Absent
   * where nothing is pushed.
   */
  pushBranch?(branch: string, workspace?: string): Promise<void>;
  /**
   * Where the revision `head` of the Item's work is (#344): `here` when the local branch holds it, `remote` when the remote's branch or
   * main does, `missing` when neither. With `bring` (a hand-over and the start of a review read the branch here) a local branch found lacking is made at `head` or
   * moved up to it when it is behind and not checked out, and then it is `here`; without it nothing local is made or moved. In a pool where no
   * clone has the branch none is made: `takeWorkspace` makes it in the clone it takes (#618). Throws
   * `RemoteUnread` when the remote cannot be read. Absent where nothing is pushed.
   */
  fetchWork?(branch: string, head: string, bring: boolean): Promise<"here" | "remote" | "missing">;
  /**
   * Whether this machine has work on the Item that no other can reach (#271): commits on the local branch that neither the remote's branch
   * of that name nor its main has, or, given the job's `workspace`, edits there that Scope Soup would commit. Throws when the remote cannot
   * be read; for a branch looked for in every clone of a pool only with `known`, else it counts as having some. Absent where nothing is pushed.
   */
  unpushed?(branch: string, workspace?: string, known?: true): Promise<boolean>;
  /** The commit of the remote's branch of that name, fetched now; null when the remote has none. Throws `RemoteUnread` when it cannot be read, shared work or not. */
  pushedHead?(branch: string): Promise<string | null>;
  /**
   * The local and pushed Item branches of closed Items with no job here go, unless that loses work (#271): one read of the remote's
   * Item branches for all of them, and only branches that exist are touched. A done Item's branch is kept while its local commits are not
   * on the remote's branch or main, or its pushed work is not on main. An abandoned Item's is kept while any of its heads, here or pushed,
   * is not on main (#342), and `ahead` counts that work: the most commits any head has that main does not, where they could be counted.
   * `merged` names a done Item's branch revisions that Scope Soup saw merge (the head the queue took, a head squash-merged, #352): a
   * head within one of them counts as on main. `discard` (a person said to delete it) deletes it, here and pushed, whatever it holds. `unread` says why the remote could not be read
   * (then only Items with no local branch, or to discard, are looked at, and nothing pushed is deleted). Absent where nothing is pushed.
   */
  clearBranches?(closed: readonly { branch: string; done: boolean; discard?: true; merged?: readonly string[] }[]): Promise<{ deleted: string[]; kept: string[]; unread?: string; ahead?: Record<string, number> }>;
  /** Names this runner, new at each start of Scope Soup: a hold kept by another one was cut off by a restart (#5). */
  instance?: string;
  /** Paths the branch changes against the main branch. */
  changedPaths(branch: string): Promise<string[]>;
  /** How many commits the branch has over the main branch (where it left it). Throws when the branch is not there. Without it the check is skipped. */
  commitsAhead?(branch: string): Promise<number>;
  /**
   * Null when the Item's branch and workspace hold no work at all: the branch has no commits over main, in any repository of this machine or
   * pushed, the workspace has it checked out and has no uncommitted changes, and nothing was left outside the branch (#386). Else
   * what is there, or why that cannot be told, as a sentence. Absent: never taken as nothing. `built` says what a missing workspace or
   * branch means: false, that no implement step ran on it here, so there never was one; true (the default), that its work cannot be read.
   * Throws `RemoteUnread` when nothing here holds work but the remote, which a pushed branch may be on, cannot be read (where work is shared).
   */
  workHeld?(branch: string, workspace: string, built?: boolean): Promise<string | null>;
  /** The full commit id the branch points at, for the item's log (`revision`, `review`) and to see a merge by the session. */
  head(branch: string): Promise<string>;
  /**
   * Fetches the remote's main branch in the repository that has `branch` (the project's, or the item's clone of the pool) and
   * returns that repository and the commit main points at: how Scope Soup sees a merge by the session and guards the main branch.
   */
  fetchMain(branch: string): Promise<{ repo: string; main: string }>;
  /** In the repository that has `branch`: whether `ancestor` is `descendant` or an ancestor of it; null when `ancestor` is not a commit there. */
  contains(branch: string, ancestor: string, descendant: string): Promise<boolean | null>;
  /** In the repository that has `branch`: the best common ancestor of `a` and `b` (`git merge-base`), or null when they share none. Absent: not read. */
  mergeBase?(branch: string, a: string, b: string): Promise<string | null>;
  /**
   * A squash merge by the session, in the repository that has `branch`: the full id of `commit` when it is on `tip` (the
   * remote's main), descends from `base` and is not it, and has every file the branch changed over `base` as `head` has it;
   * else null.
   */
  squashed?(branch: string, commit: string, base: string, head: string, tip: string): Promise<string | null>;
  /**
   * In the repository that has `branch`, the commits in `since..until` that touch any of `paths` (newest first, at most
   * `max`) and how many there are in all; null when `since` is not a commit there. Without it the paths are not checked.
   */
  commitsTouching?(branch: string, since: string, until: string, paths: readonly string[], max: number): Promise<{ commits: { sha: string; subject: string }[]; count: number } | null>;
}

/** Writes outside Scope Soup's own store. The caller decides what they do; `readOnlyActions` writes nothing. */
export interface Actions {
  /**
   * Marks the item as held by Scope Soup until `until`, and says whether this machine holds it after that.
   * Writing the same claim again renews it. On a host that keeps a log per item the claim is shared
   * and read back: when another machine's claim came first it is not won and the item is not started
   * here. Throws when it could not be shared: nobody else is known to have the item, and it is tried again.
   */
  claim(item: Ref, until: string, at: string): Promise<ClaimResult>;
  /** The actor id Scope Soup's claims are written as on this host (`scopesoup@laptop-a`), when claims are shared between machines. */
  claimant?: string;
  /**
   * Scope Soup claims the items it starts, with a fixed expiry (`CLAIM_EXPIRY_MINUTES`) renewed for as long as the job is here, and
   * releases them when the job closes or is dropped (#243): on a shared meta branch with writes on, and on GitHub with writes and claim
   * comments. There is no switch.
   */
  claims?: true;
  release(item: Ref, reason: string): Promise<void>;
  /** Puts the item on a person's list: a decision, an escalation, something not ready, or a change handed over to a person. */
  answerTurn(item: Ref, kind: "decision" | "escalation" | "not-ready" | "handover", reason: string): Promise<void>;
  /**
   * Adds blockers the triage found, on a host whose items are issues (GitHub, Jira, with writes on), as issue dependencies or
   * links, then a re-read that must show them and goes into the store; throws when the host refuses or did not apply it.
   * Absent where writes are off and on a host that keeps the item's log (`keepsLog`).
   */
  addBlockers?(item: Ref, blockers: Ref[]): Promise<void>;
  /**
   * The host keeps the item's own log (meta branch, with writes on): Scope Soup's own blockers are a `blocked` line there, and a line
   * this machine could not write yet is owed in its outbox (`orchestrator/outbox.ts`). `writer`: who this machine's own lines in the log
   * are by (`scopesoup@<machine>`): the outbox reads its lines back by it.
   */
  keepsLog?: { writer: string };
  /**
   * Replaces the item's description on its host with text a person accepted from the triage's rewrite, on a host whose
   * items are issues (GitHub, with writes on). Only the body changes. Throws when the host refuses; false when the item is not on
   * this host. Absent where the host cannot do it.
   */
  replaceDescription?(item: Ref, text: string): Promise<boolean>;
  /**
   * Changes the title, description, verification, state or priority of an item on a host whose items are issues (GitHub,
   * with writes on): the calls, then a re-read that must show them. Throws when the host refuses or did not apply it; false when
   * the item is not on this host.
   */
  editItem?(item: Ref, patch: WorkPatch): Promise<boolean>;
  /**
   * A person's size and paths for the item (#369), as a `scope` line in Scope Soup's records of the issue (GitHub, Jira, with writes on),
   * which every machine reads; then a re-read. `person` is who set them. Throws when the host refuses; false when the item is not on this host.
   */
  writeScope?(item: Ref, scope: { size: string; paths: string[]; person: string }): Promise<boolean>;
  /** A person's restart (To do, Triage, Start over) in the item's record, as the `edited` line of a meta branch log (#277): every machine reads it. Throws when it was not written. */
  writeRestart?(item: Ref, by: { who: string; agent: boolean }, restart: "todo" | "triage", via: string): Promise<boolean>;
  /**
   * Posts the questions an item parked on as comments on its host (GitHub, with writes on), with the needs-decision label,
   * and reads the item back into the store. The question ids in order and the host's time of the last; null when the item is not
   * on this host. Throws when the host refuses or did not apply it. Absent where writes are off.
   */
  askQuestions?(item: Ref, questions: QuestionWrite[]): Promise<{ ids: string[]; at: string; numbers?: number[] } | null>;
  /**
   * Question comments were deleted on the item's host: the host keeps them (with their numbers, never used again) so every
   * prompt names them, and withdraws the item's other open questions (with `only` "reviews", its open person's reviews). Reads the item back.
   */
  withdrawQuestions?(item: Ref, deleted: { question: string; n?: number }[], only?: "reviews"): Promise<void>;
  /** Posts the answer to question `to` (null: to none) and reads the item back. Throws `AlreadyAnswered` for a second answer. */
  answerQuestion?(item: Ref, to: string | null, answer: AnswerWrite): Promise<{ open: number } | null>;
  /** Several answers posted together in one comment, then the item read back. */
  answerQuestions?(item: Ref, answers: { to: string | null; answer: AnswerWrite }[]): Promise<{ open: number } | null>;
  /** Posts a triage round's rewrite as a comment on the item's host; null when the item is not there. Throws `TooLarge` over the limit. */
  postRewrite?(item: Ref, rewrite: RewriteWrite): Promise<{ id: string; at: string } | null>;
  /**
   * The labels the triage may propose for the item, with their descriptions: the repository's (GitHub) or, on a host
   * that keeps no list, every label its items have (meta branch). Null when the item is not on this host. Absent where writes are off.
   */
  repoLabels?(item: Ref): Promise<RepoLabel[] | null>;
  /** What the item's host allows as parents, where its issue types have a say (Jira); null when the item is not on this host. */
  hierarchy?(item: Ref): Promise<Hierarchy | null>;
  /**
   * Applies a triage rewrite's label changes on the item's host at Accept, only those that still make sense, one call per
   * label (GitHub) or in the item's file (meta branch), and reads the item back. Returns what changed; null when the item is not on
   * this host. Throws when the host refuses or did not apply it.
   */
  changeLabels?(item: Ref, change: LabelChange): Promise<{ added: string[]; removed: string[] } | null>;
  /** Throws `BodyChanged` when the item's body changed since the rewrite comment `id` was written, `AlreadyAnswered` when it has an answer. */
  checkRewrite?(item: Ref, id: string): Promise<void>;
  /**
   * Reads the item from its host into the store now, and says whether the rewrite comment `id` is there (waiting, or with its
   * decision); null when the item is not on this host, or the read was older than the store's. Throws when the read fails.
   */
  rewriteThere?(item: Ref, id: string): Promise<boolean | null>;
  /** Removes the needs-decision label once no question is open on the item (answered by a reply on the host). */
  settleQuestions?(item: Ref): Promise<void>;
  /** The work went on from the answers on the item's host (GitHub, Jira): its record keeps them, so a deleted answer comment opens nothing again (#472). */
  keepAnswers?(item: Ref): Promise<void>;
  /**
   * Adds a line to the item's own log, on a host that keeps one (meta branch). On GitHub a `session`, `revision`, `review`,
   * `check` or `edited` line goes into the item's record; a failed write there is `orchestrator.host_write_failed` and
   * does not throw. Elsewhere nothing. `at`: the line's time on the meta branch, when it is not the moment of the write (a line the
   * outbox owed since then).
   */
  appendLog(item: Ref, kind: string, fields: Record<string, unknown>, at?: string): Promise<void>;
  /** Reads the item from its host into the store now (meta branch: after a `session` line, so the tick reads past a restart, #277). */
  readBack?(item: Ref): Promise<void>;
  /**
   * Closes the item on its host after its change merged, with a comment naming the commit (and batch).
   * "by-hand": the host keeps the item but writes are off; "not-needed": the host's own log already says it merged.
   */
  closeMerged?(item: Ref, merged: { sha: string; target: string; batch?: number }): Promise<"closed" | "by-hand" | "not-needed">;
  /**
   * Closes the item as done with nothing merged (#386): its implementor committed nothing and the review agreed nothing is left.
   * `reason` says so in the close (a comment on the host, or the meta branch log's `edited` line). "by-hand": writes are off.
   */
  closeDone?(item: Ref, reason: string): Promise<"closed" | "by-hand">;
  /** True where nothing closes an item when its change merges but Scope Soup itself (meta branch, writes on): a merge by a person is looked for too. */
  closesItself?: true;
  /**
   * Closes the item on its host as a duplicate of `of`, on the answer, written through; false when the item is not
   * this host's. Only where the host keeps items as issues (GitHub); elsewhere absent, and a person closes it.
   */
  closeDuplicate?(item: Ref, of: Ref): Promise<boolean>;
  /**
   * A person's picks on decisions an implementor took itself (`id` as the item's `assumptions` name it), sent together. After one
   * fresh look that every one is still open (else it throws before anything is written), each overturn that does not go into the
   * running work gets its Item first (rework, or revert where the change merged; one filed for it before, found by its mark, is
   * reused). Then all verdicts in one write: GitHub edits the decisions' comment (and the `scopesoup:assumption` label goes once none
   * is open), meta branch one commit of `accepted` / `overturned` lines. The re-read goes into the store. An overturn that goes into
   * the running work (the change has not merged and is in the implementor's hands) comes back as `work`: the caller keeps it for the
   * cycle (`keepOverturn`) in the transaction that records the picks. Throws when the host refuses; null when the item is not this host's.
   */
  settleAssumptions?(item: Ref, picks: AssumptionPick[], by: string): Promise<AssumptionOutcome[] | null>;
  /**
   * An overturn went into the work, but the change merged before the implementor was told: the new Item an Overturn after
   * merging files, for a decision settled already. An Item filed for it before (its mark) is returned instead. Null when the
   * item is not this host's.
   */
  reworkOverturn?(item: Ref, id: string, answer: string, by: string): Promise<Ref | null>;
}

/** `won`: this machine holds the item. Otherwise `why` says who does, or why the claim did not stand. */
export type ClaimResult = { won: true } | { won: false; why: string };

/** How long a claim Scope Soup writes lasts; it is renewed once less than half is left. Fixed: there is no setting. */
export const CLAIM_EXPIRY_MINUTES = 120;

/** For a read-only host: nothing is written, and finished work stays on its local branch (the board says so). */
export const readOnlyActions: Actions = {
  async claim() {
    return { won: true };
  },
  async release() {},
  async answerTurn() {},
  async appendLog() {},
  async closeMerged() {
    return "by-hand";
  },
};
