// The tick against an in-memory store and a fake runner. No process is started, no clock is read.

import { ClonesRefused } from "./workspaces.ts";
import { roleKey } from "./reviewers.ts";
import { DEFAULT_BUDGETS, memoryMachine } from "./machineStore.ts";
import type { MachineStore } from "./machineStore.ts";
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { persistenceLimits } from "../config/persistence.ts";
import { buildCommand } from "./providers/claude/command.ts";
import type { ConfigSource } from "../config/loader.ts";
import { fixedConfig } from "../config/loader.ts";
import type { ProjectConfig } from "../config/types.ts";
import { validateConfig } from "../config/validate.ts";
import type { Change, LogRecord, ScopeSoupEvent, Ref, Session, SessionStatus, UsageSample, WorkItem } from "../model/types.ts";
import type { RestructureOp } from "../model/restructure.ts";
import { optionText, refKey } from "../model/types.ts";
import { branchQuestion } from "../model/branchQuestion.ts";
import { buildBoard } from "../core/board.ts";
import { loadSnapshot } from "../server/snapshot.ts";
import { openStore } from "../store/store.ts";
import type { Store } from "../store/store.ts";
import { compareItems, readyItems } from "./candidates.ts";
import { backoffMs, freeingForSplit } from "./cycle.ts";
import { SET_LARGE, TOO_LARGE } from "./scope.ts";
import { draftId } from "./drafts.ts";
import { MetaRemote, metaHost } from "../sim/metaHost.ts";
import type { DraftRole } from "../model/types.ts";
import { readPacing } from "./pacing.ts";
import type { MergeQueue } from "./mergeQueue.ts";
import { createLoop } from "./loop.ts";
import { workspaceKey } from "./paths.ts";
import { awaitText, WRAPPED_UP, LINKS_WRITING_MS, noteLinksWritten, startLinksWriting, keepsOf, answerQuestion, asImplement, asTriage, loadJobs, jobQuestions, releaseJob, resumesStep, saveJobs, settleRewrite, WRITING_WAIT_MS, stepAt, mergeApproved, owesHandOver, parkedOf, sessionIdOf, shouldRoundOf, writingOf, atStep, endSession, release, nextStep, toReview as pickReview, pick, pickedFor, askOf, rewriteOf, settledOf, rewritePosted, parkSet, pushFailing, answeredInLog } from "./jobs.ts";
import { restructuringOf } from "./restructure.ts";
import { readProposedRewrites } from "./aboutOthers.ts";
import { loadOutbox, withOutbox } from "./outbox.ts";
import { foldLog, parseLog } from "../hosts/metaBranch/log.ts";
import { itemFacts } from "../hosts/metaBranch/map.ts";
import { WriteLater } from "../ports/host.ts";
import { buildItemPage } from "../core/item-page.ts";
import { addAnswer } from "../store/answers.ts";
import { isNewStore } from "./recover.ts";
import { CommitRefused, MergeConflict, RemoteUnread } from "./worktree.ts";
import { letGoOwedClaim, readOwedPushes, writeOwedPushes } from "./owedPushes.ts";
import { pushAdvice } from "../core/turns.ts";
import { asksAboutDuplicate, duplicateQuestion, itemTextHash, reusableAnswer } from "../core/answerReuse.ts";
import { askOfParked } from "../core/testing.ts";
import { readOnlyActions } from "./ports.ts";
import type { Actions, AgentRunner, ClaimResult, SessionRequest } from "./ports.ts";
import type { Notice, QueueDriver, QueueSink } from "./queueDriver.ts";
import { sessionResultKey } from "./runner.ts";
import { readOwedLabels } from "./owedLabels.ts";
import { workLines } from "./recover.ts";
import { tick, WRAP_UP } from "./tick.ts";
import { overturnIntoWork, overturnsFor, takesOverturn } from "./overturns.ts";
import { syncHost } from "../sync/syncHost.ts";
import { createHostActions } from "./hostActions.ts";
import { writable } from "../hosts/jira/testHost.ts";
import { createGitHubHost } from "../hosts/github/adapter.ts";
import { fakeIssues, ISSUES_API } from "../hosts/github/fakeIssues.ts";
import { reviewQuestion } from "../core/personReview.ts";
import { readMarker } from "../hosts/github/conventions.ts";
import { createMetaBranchHost } from "../hosts/metaBranch/index.ts";
import { cloneTestRepo, createTestRepo } from "../hosts/metaBranch/testRepo.ts";
import { createHash } from "node:crypto";
import { agentsState, applyControl, mergeQueueState, setRolesForTest } from "../store/control.ts";
import type { ControlAction } from "../store/control.ts";
import { KEYS } from "../store/keys.ts";
import { QUEUE_KEY, readQueueHealth, requestQueueResume } from "./queueHealth.ts";
import { defaultConfig, initialState, step as queueStep } from "../queue/index.ts";
import type { Job, JobFields, JobParked, Jobs } from "./jobs.ts";
import { applyMove, moveWhys, takeBackTriage } from "../server/moves.ts";
import { createServer } from "../server/server.ts";

/** The sha of the job's change on main, once it merged. */
const shaOf = (job: Job | null | undefined): string | undefined => (job?.at.kind === "merged" ? job.at.sha : undefined);
/** The one question a parked job asks, if it asks one. */
const decisionAsked = (job: Job | null | undefined) => { const ask = askOf(job); return ask?.is === "question" ? ask.decision : undefined; };

const T0 = Date.parse("2026-11-18T10:00:00.000Z");
/** The fake remote's main before and after a session merged, and the head of every item branch. */
const MAIN_START = "1".repeat(40);
const MAIN_MERGED = "2".repeat(40);
const HEAD = "3".repeat(40);

/**
 * The tests' configuration. Without a level of its own it is the level the rest says, as the tests were written before
 * levels: merging by push or queue is 4, the old reviewer rule on is 3, else 2. The reviewer rule itself is left out.
 */
function config(raw: Record<string, unknown> = {}): ProjectConfig {
  const { reviewer, ...rules } = (raw.rules ?? {}) as Record<string, unknown>;
  const reviewed = (reviewer as { on?: boolean } | undefined)?.on === true;
  const level = raw.level ?? (raw.mergeQueue === "push" || raw.mergeQueue === "queue" ? 4 : reviewed ? 3 : 2);
  const result = validateConfig({ project: "synthetic", machineName: "laptop-a", repoPath: "/srv/clone", ...raw, rules, level }, "/srv/scopesoup");
  if (!result.ok) assert.fail(result.errors.join("\n"));
  return result.config;
}

const STAGE1 = {
  // Read by config() as level 3 (Review), and left out of the file.
  reviewer: { on: true, reason: "test" },
};

function item(id: string, over: Partial<WorkItem> = {}): WorkItem {
  return {
    ref: { host: "fake", kind: "work", id }, title: `Item ${id}`, state: "todo", hostState: "open", labels: [], blockedBy: [],
    openChildren: 0, updatedAt: "2026-11-01T00:00:00Z", ...over,
  };
}

function ref(id: string): Ref {
  return { host: "fake", kind: "work", id };
}

interface FakeRunner extends AgentRunner {
  requests: SessionRequest[];
  released: string[];
  /** Commits of uncommitted work and pushes of branches (#271), in order: "commit <workspace>", "push <branch>". */
  saved: string[];
  /** A commit or push of work fails now. */
  saveFails?: boolean;
  /** How many times work was to be committed and pushed (a try, whether it failed or not). */
  attempts?: number;
  /** The local branch has commits the remote has nowhere, or its worktree edits not committed (`unpushed`); true until a push. */
  aheadOfRemote?: boolean;
  /** The Item branches on this machine. */
  branches?: string[];
  /** Whether there is work only here cannot be read. */
  unpushedUnread?: true;
  /** A branch of which it can never be read, whatever the remote says. */
  brokenBranch?: string;
  /** The remote's branch cannot be read (`pushedHead`). */
  remoteUnread?: boolean;
  deleted: string[];
  stops: string[];
  paths: string[];
  /**
   * Whether an implementor told to merge (level 2, or level 3 after the approval) merges when it ends done: the remote's main
   * then moves from MAIN_START to MAIN_MERGED, which contains the branch head HEAD. Default true.
   */
  merges: boolean;
  /** Where the remote's main is now. */
  main: string;
  /** The branch head the fake reports, when a test moves it (a commit); HEAD otherwise. */
  headSha?: string;
  /** What the next review's start brings the branch to (its catch-up with another machine's pushed work, #282). */
  catchUp?: string;
  /** Ends the newest session of an item. */
  end(itemId: string, status: SessionStatus, output?: unknown, extra?: { resumeAt?: string; endReason?: string; denied?: string[]; costUsd?: number; setupFailed?: true; setupOutcome?: string; cwd?: string; orphaned?: true }): void;
}

interface World {
  store: Store;
  runner: FakeRunner;
  clock: { ms: number };
  calls: string[];
  /** Every text the fake host was given (claims, a person's turns, log lines), in full, to check what leaves the machine. */
  hostWrites: string[];
  /** `session` and `question` lines written to items' logs. */
  lines: string[];
  /** What the fake `claim` answers, and the actor id the fake host writes claims as. */
  claim: ClaimResult;
  /** Run as the fake `claim` writes: what the claim's fetch of the remote brings into the store (another machine's lines, say). */
  onClaim?: () => void;
  claimant?: string;
  /** Whether the fake host is one Scope Soup claims on (a shared meta branch, or GitHub with writes). */
  claims?: boolean;
  /** The merge queue lease, when a test needs one. */
  mergeQueue?: MergeQueue;
  /** The machine's store (#384), when a test sets the budgets or plays other projects; absent: the defaults, this project alone. */
  machine?: MachineStore;
  /** The merge queue's driver, when a test merges through the queue. */
  queue?: QueueDriver;
  /** The fake `closeMerged`: what it answers (or "throw"), and the closes it was asked for. */
  closeResult: "closed" | "by-hand" | "not-needed" | "throw";
  /** Reading an Item back into the store after its session line (meta branch, #277); absent: the host has no read-back. */
  readBack?: (target: Ref) => Promise<void>;
  /** A failure of the host for a log line of this kind, thrown on every try. */
  logFails?: { kind: string; error: Error; tries: number };
  /** The `blocked` lines written (meta branch's own blockers, #298): `<item> <- <ids>`. A `blocked` failure in `logFails` throws first. */
  blocked: string[];
  /** The fake host closes nothing itself on a merge (meta branch): Scope Soup does. */
  closesItself?: boolean;
  closes: string[];
  run(): ReturnType<typeof tick>;
  /** The dependencies `run` passes to the tick, for a test that adds one. */
  depsFor(): Parameters<typeof tick>[0];
  events(prefix?: string): ScopeSoupEvent[];
  reasons(kind: string): string[];
  job(id: string): ReturnType<typeof loadJobs>[string] | undefined;
}

/** The open draft Items (#339) the store has, oldest first: their source, role, title and text. */
function draftItemsOf(store: Store): { from: Ref; role: DraftRole; title: string; description: string; id: string }[] {
  return store.list<WorkItem>("work").filter((work) => work.draft && work.proposedBy)
    .sort((a, b) => a.ref.id.localeCompare(b.ref.id, undefined, { numeric: true }))
    .map((work) => ({ from: work.proposedBy!.item, role: work.proposedBy!.role, title: work.title, description: work.body ?? "", id: work.ref.id }));
}

/** Draft Items as a sync reads them from the meta branch, put straight into the store. */
function putDraftItems(store: Store, from: Ref, role: DraftRole, drafts: { title: string; description: string }[], actor: string, at: string): void {
  for (const draft of drafts) {
    const id = `D-${store.list<WorkItem>("work").filter((work) => work.proposedBy).length + 1}`;
    store.put({
      ref: { host: "metaBranch", kind: "work", id }, title: draft.title, body: draft.description, state: "todo", hostState: "todo", labels: [], blockedBy: [], openChildren: 0,
      backlog: true, updatedAt: at, proposedBy: { item: from, role, id: draftId(from, draft) }, draft: true,
    }, actor, at);
  }
}

function world(cfg: ProjectConfig | ConfigSource, items: WorkItem[] = []): World {
  const store = openStore(":memory:");
  const clock = { ms: T0 };
  const now = () => new Date(clock.ms).toISOString();
  // Agents and merging started, as after a person pressed both Start buttons (no events, so counts stay as they were).
  setRolesForTest(store, "started");
  store.setValue(KEYS.mergeQueue, "started");
  for (const entry of items) store.put(entry, "sync", now());
  // Agents' drafts go to a meta branch in memory (#339).
  const draftsMeta = metaHost({ remote: new MetaRemote(), machine: "laptop-a", idPrefix: "D", now });
  const drafts = { host: draftsMeta.info.id, write: draftsMeta.write!, read: (ref: Ref) => draftsMeta.work!.getWork(ref) };
  let count = 0;
  const sessions = new Map<string, Session>();
  const runner: FakeRunner = {
    workHeld: async () => null,
    requests: [], released: [], deleted: [], stops: [], paths: ["src/a.ts"], merges: true, main: MAIN_START, saved: [], instance: "run-1",
    async commitWork(workspace) {
      runner.attempts = (runner.attempts ?? 0) + 1;
      if (runner.saveFails) throw new CommitRefused("the pre-commit hook failed");
      runner.saved.push(`commit ${workspace}`);
      return null;
    },
    async pushBranch(branch) {
      if (runner.saveFails) throw new Error("the remote did not answer");
      runner.saved.push(`push ${branch}`);
      runner.aheadOfRemote = false;
    },
    async workBranches() {
      return runner.branches ?? [];
    },
    async unpushed(branch) {
      if (runner.unpushedUnread) throw new RemoteUnread("the remote did not answer");
      if (runner.brokenBranch === branch) throw new Error("git rev-list failed");
      return runner.aheadOfRemote ?? true;
    },
    async pushedHead() {
      if (runner.remoteUnread) throw new Error("the remote did not answer");
      return runner.aheadOfRemote === false ? (runner.headSha ?? HEAD) : null;
    },
    async start(request) {
      const session: Session = {
        ref: { host: "scopesoup", kind: "session", id: `s${++count}` }, role: request.role, subject: request.subject, status: "running",
        attempt: request.attempt, startedAt: now(), pid: 1000 + count, model: request.model ?? `model-of-${request.role}`, mainAtStart: runner.main,
        ...(request.reviewer ? { reviewer: request.reviewer.name, reviewerKey: roleKey(request.reviewer) } : {}),
      };
      if (request.role === "review") {
        if (runner.catchUp !== undefined) runner.headSha = runner.catchUp;
        delete runner.catchUp;
        session.headAtStart = runner.headSha ?? HEAD;
        const pushed = await runner.pushedHead!(request.branch).catch(() => null);
        if (pushed !== null) session.pushedAtStart = pushed;
      }
      runner.requests.push(request);
      sessions.set(request.subject.id, session);
      store.put(session, "orchestrator", now());
      return session;
    },
    async reconcile() {},
    stopAll(reason, only) {
      runner.stops.push(reason);
      let stopped = 0;
      for (const [id, session] of sessions) {
        if (session.status === "running" && (!only || only.includes(session.role))) {
          runner.end(id, "cancelled", undefined, { endReason: reason });
          stopped++;
        }
      }
      return stopped;
    },
    stopFor(subject, reason) {
      const session = sessions.get(subject.id);
      if (!session || session.status !== "running") return 0;
      runner.stops.push(reason);
      runner.end(subject.id, "cancelled", undefined, { endReason: reason });
      return 1;
    },
    running: () => [...sessions.values()].filter((session) => session.status === "running").length,
    async takeWorkspace() {
      return null;
    },
    async releaseWorkspace(workspace) {
      runner.released.push(workspace);
    },
    async deleteBranch(branch, only) {
      runner.deleted.push(only?.localOnly ? `${branch} (here only)` : branch);
    },
    async changedPaths() {
      return runner.paths;
    },
    async head() {
      return runner.headSha ?? HEAD;
    },
    async fetchMain() {
      return { repo: "/srv/clone", main: runner.main };
    },
    async contains(_branch, ancestor, descendant) {
      if (ancestor === descendant) return true;
      return descendant === MAIN_MERGED && (ancestor === HEAD || ancestor === MAIN_START);
    },
    end(itemId, status, output, extra = {}) {
      const session = sessions.get(itemId);
      if (!session || session.status !== "running") assert.fail(`no running session for ${itemId}`);
      const asked = [...runner.requests].reverse().find((request) => request.subject.id === itemId);
      const told = /merge it to/.test(asked?.vars.finish ?? "");
      if (runner.merges && told && session.role === "implement" && status === "succeeded" && (output as { done?: boolean } | undefined)?.done === true) runner.main = MAIN_MERGED;
      const over: Session = { ...session, status, finishedAt: now(), endReason: extra.endReason ?? status, agentSessionId: `agent-${session.ref.id}`, ...(extra.costUsd !== undefined ? { costUsd: extra.costUsd } : {}), ...(extra.setupFailed ? { setupFailed: true as const } : {}), ...(extra.setupOutcome ? { setupOutcome: extra.setupOutcome } : {}), ...(extra.cwd ? { cwd: extra.cwd } : {}), ...(extra.orphaned ? { orphaned: true as const } : {}) };
      sessions.set(itemId, over);
      store.setValue(sessionResultKey(session.ref.id), JSON.stringify({ output, resumeAt: extra.resumeAt, denied: extra.denied }));
      store.put(over, "orchestrator", now());
    },
  };
  const calls: string[] = [];
  const lines: string[] = [];
  // Session lines written and not read back yet.
  let unread: { id: string; line: LogRecord }[] = [];
  const hostWrites: string[] = [];
  const actions: Actions = {
    get claimant() {
      return out.claimant;
    },
    get claims() {
      return out.claims ? (true as const) : undefined;
    },
    async claim(target, until) {
      calls.push(`claim ${target.id} until ${until}`);
      out.onClaim?.();
      return out.claim;
    },
    async release(target, reason) {
      hostWrites.push(`release ${target.id} ${reason ?? ""}`);
      calls.push(`release ${target.id}`);
    },
    async answerTurn(target, kind, reason) {
      hostWrites.push(`answerTurn ${target.id} ${kind} ${reason ?? ""}`);
      calls.push(`answerTurn ${target.id} ${kind}`);
    },
    get closesItself() {
      return out.closesItself ? (true as const) : undefined;
    },
    async closeMerged(target, merged) {
      out.closes.push(`${target.id} ${merged.sha} ${merged.batch ?? "-"}`);
      if (out.closeResult === "throw") throw new Error("GitHub refused: 403");
      return out.closeResult;
    },
    // Closed as done with nothing to change (#386): written done into the store, as a host's re-read does.
    async closeDone(target, reason) {
      out.closes.push(`${target.id} done: ${reason}`);
      if (out.closeResult === "throw") throw new Error("GitHub refused: 403");
      if (out.closeResult === "by-hand") return "by-hand";
      const work = store.get<WorkItem>(target);
      if (work) store.put({ ...work, state: "done", hostState: "closed" }, "sync", now());
      return "closed";
    },
    async appendLog(target, kind, fields, at) {
      if (out.logFails?.kind === kind) {
        out.logFails.tries++;
        throw out.logFails.error;
      }
      hostWrites.push(`appendLog ${target.id} ${kind} ${JSON.stringify(fields)}`);
      // As the meta branch: a `blocked` line in the Item's log, kept apart and read back at once (the newest replaces those before).
      if (kind === "blocked") {
        out.blocked.push(`${target.id} <- ${(fields.on as string[]).join(",")}`);
        const work = store.get<WorkItem>(target);
        if (!work) return;
        const header = work.headerBlockedBy ?? work.blockedBy;
        const log = [...(work.log ?? []), { at: at ?? now(), by: { who: "scopesoup", machine: "laptop-a", agent: true }, kind: "blocked", fields }];
        const own = (fields.on as string[]).filter((id) => !header.some((other) => other.id === id)).map((id) => ({ ...target, id }));
        store.put({ ...work, log, headerBlockedBy: header, blockedBy: [...header, ...own] }, "sync", now());
        return;
      }
      // As the meta branch: a session line is the log's once it is read back (`readBack`, below), at the time it was owed.
      // So is a question line, which the log's fold then holds open (#337 step 3), and a revision, review, check or merged line (3d).
      if (["session", "question", "revision", "review", "reviewer", "check", "merged"].includes(kind)) unread.push({ id: target.id, line: { at: at ?? now(), by: { who: "scopesoup", machine: "laptop-a", agent: true }, kind, fields } });
      // The progress lines are kept apart, so the tests of the other actions read as before.
      if (kind === "session" || kind === "question" || kind === "assumption") lines.push(`${target.id} ${kind} ${JSON.stringify(fields)}`);
      else calls.push(`appendLog ${target.id} ${kind} ${JSON.stringify(fields)}`);
    },
    async readBack(target) {
      if (out.readBack) return out.readBack(target);
      const work = store.get<WorkItem>(target);
      const read = unread.filter((each) => each.id === target.id);
      unread = unread.filter((each) => each.id !== target.id);
      if (!work || read.length === 0) return;
      const log = [...(work.log ?? []), ...read.map((each) => each.line)];
      // The open questions as the meta branch's fold reads them, once a question line is read back.
      store.put(read.some((each) => each.line.kind === "question") ? foldQuestions(work, log) : { ...work, log }, "sync", now());
    },
    keepsLog: { writer: "scopesoup@laptop-a" },
  };
  const source = "load" in cfg ? cfg : fixedConfig(cfg);
  const events = (prefix = "orchestrator.") => store.eventsAfter(0, 10_000).filter((event) => event.kind.startsWith(prefix));
  const out: World = {
    store, runner, clock, calls, hostWrites, lines, events, claim: { won: true }, closeResult: "closed", closes: [], blocked: [],
    depsFor: () => ({ store, runner, config: source, actions, now, drafts, ...(out.queue ? { queue: out.queue } : {}), ...(out.mergeQueue ? { mergeQueue: out.mergeQueue } : {}), ...(out.machine ? { machine: out.machine } : {}) }),
    run: () => tick(out.depsFor()),
    reasons: (kind) => events(kind).map((event) => (event.data as { reason: string }).reason),
    job: (id) => loadJobs(store)[refKey(ref(id))],
  };
  return out;
}

/** An abandoned Item's log with Scope Soup's question about its branch (#342), and a person's answer when given. */
function branchLog(id: string, answer?: string): LogRecord[] {
  const at = "2026-11-18T09:00:00.000Z";
  const asked: LogRecord = { at, by: { who: "scopesoup", machine: "laptop-a", agent: true }, kind: "question", fields: { ...branchQuestion(`scopesoup/${id}`, 2, "main"), branch: `scopesoup/${id}` } };
  return answer === undefined ? [asked] : [asked, { at: "2026-11-18T09:05:00.000Z", by: { who: "ada", agent: false }, kind: "answer", fields: { answer, to: at } }];
}

const TRIAGE_OK = { ready: true, size: "small", questions: [], blockers: [], paths: ["src/a.ts"] };
const IMPLEMENT_OK = { done: true, summary: "Did it." };
const REVIEW_OK = { verdict: "approve", findings: [] };
const REVIEW_CHANGES = { verdict: "changes", findings: [{ severity: "must", file: "src/a.ts", text: "Off by one." }] };

/** Ends the item's session, moves past the continuation delay and ticks. */
/** The Item with `log`, and its open questions as the meta branch's fold reads them from it. */
function foldQuestions(work: WorkItem, log: LogRecord[]): WorkItem {
  const facts = itemFacts({ ...work, log: undefined, openQuestions: undefined }, foldLog(parseLog(log.map((line) => JSON.stringify({ at: line.at, by: line.by, kind: line.kind, ...line.fields })).join("\n"))));
  const { openQuestions: _open, needsDecision: _needs, ...rest } = work;
  return { ...rest, log, ...(facts.openQuestions ? { openQuestions: facts.openQuestions, needsDecision: true } : {}) };
}

/**
 * As a board writes a person's answer on the meta branch beside the store's (`releaseJob`, `answerQuestion`, `settleRewrite`): an answer
 * line naming each question the Item's log holds open (or only the one asking `only`), so it asks nothing any more.
 */
function answerInLog(w: World, id: string, answer = "Answered.", only?: string): void {
  const work = w.store.get<WorkItem>(ref(id))!;
  const at = new Date(w.clock.ms).toISOString();
  const lines: LogRecord[] = (work.openQuestions ?? []).filter((asked) => only === undefined || asked.question === only).map((asked) => ({ at, by: { who: "Ada", agent: false }, kind: "answer", fields: { answer, to: asked.at, toBy: asked.by, toQuestion: asked.question, ...(asked.set ? { toSet: asked.set } : {}) } }));
  w.store.put(foldQuestions(work, [...(work.log ?? []), ...lines]), "sync", at);
}

async function step(w: World, id: string, status: SessionStatus, output?: unknown, extra?: Parameters<FakeRunner["end"]>[3]) {
  w.runner.end(id, status, output, extra);
  await w.run();
  w.clock.ms += 1000;
  return w.run();
}

function usage(five: number | undefined, week: number | undefined, extra: Partial<UsageSample> = {}): UsageSample {
  return {
    at: new Date(T0).toISOString(), status: "allowed", ...extra,
    windows: [
      { kind: "five_hour", utilization: five, resetsAt: new Date(T0 + 2 * 3600_000).toISOString() },
      // Half the week is gone.
      { kind: "seven_day", utilization: week, resetsAt: new Date(T0 + 3.5 * 24 * 3600_000).toISOString() },
    ],
  };
}

/** A reading a minute before both windows reset: each pace line is at its budget, so only the stop at the budget holds a start. */
function nearReset(five: number, week: number): UsageSample {
  const resetsAt = new Date(T0 + 60_000).toISOString();
  return { at: new Date(T0).toISOString(), status: "allowed", windows: [{ kind: "five_hour", utilization: five, resetsAt }, { kind: "seven_day", utilization: week, resetsAt }] };
}

// --- pure parts ---

test("ready items: todo or marked In progress, not blocked, not held, no decision pending, no open change, no job", () => {
  const items = [
    item("1"),
    // Marked In progress by a person (no hold, no job): ready; the same with a hold is not (14).
    item("2", { state: "doing" }),
    item("3", { blockedBy: [ref("1")] }),
    item("4", { blockedBy: [ref("99")] }),
    item("5", { holder: { actor: { id: "a", name: "Ada" }, until: "2026-11-18T11:00:00Z" } }),
    item("6", { holder: { actor: { id: "scopesoup@b", name: "scopesoup on b", bot: true }, until: "2026-11-18T09:00:00Z" } }),
    item("7", { needsDecision: true }),
    item("8", { openChildren: 2 }),
    item("9", { state: "done" }),
    item("10", { blockedBy: [ref("9")] }),
    item("11"),
    item("12"),
    // A person's hold has no stall timer: a passed `until` does not free it.
    item("13", { holder: { actor: { id: "a", name: "Ada" }, until: "2026-11-18T09:00:00Z" } }),
    item("14", { state: "doing", holder: { actor: { id: "a", name: "Ada" } } }),
    item("15", { state: "doing", blockedBy: [ref("1")] }),
  ];
  const change = { ref: { host: "fake", kind: "change", id: "c1" }, state: "open", works: [ref("11")] } as Change;
  const jobs = { [refKey(ref("12"))]: ({ item: ref("12"), at: atStep("implement") } as unknown as Job) };
  const { ready, held } = readyItems(items, [change], jobs, new Date(T0).toISOString());
  assert.deepEqual(ready.map((entry) => entry.ref.id), ["1", "2", "6", "10"]);
  // A doing Item with a hold stays out of the list (it is a held Item's, as before); one with a blocker is held back like any other.
  assert.deepEqual(held.map((entry) => `${entry.item.ref.id}: ${entry.reason}`), [
    "3: blocked by 1", "4: blocked by 99", "5: held by Ada", "7: waits for a decision by a person", "8: waits for its 2 open children",
    "11: an open change already covers it", "12: already in work (implement)", "13: held by Ada", "15: blocked by 1",
  ]);
});

test("order: Items with a triage first, bugs first by label, then smaller, then older; the rest oldest first", () => {
  const triaged = { log: [{ at: new Date(T0).toISOString(), by: { who: "scopesoup", agent: true as const }, kind: "session" as const, fields: { role: "triage" } }] };
  const items = [item("30", triaged), item("7", { ...triaged, labels: ["Bug"] }), item("4"), item("12"), item("5", { ...triaged, labels: ["bug"] }), item("2", { labels: ["bug"] }), item("1")];
  const jobs = { [refKey(ref("12"))]: ({ triage: { size: "small" }, at: atStep("triage") } as unknown as Job), [refKey(ref("4"))]: ({ triage: { size: "large" }, at: atStep("triage") } as unknown as Job) };
  assert.deepEqual(items.sort(compareItems(["bug"], jobs, items)).map((entry) => entry.ref.id), ["5", "7", "12", "30", "4", "1", "2"]);
  const named = [item("b", { updatedAt: "2026-11-02T00:00:00Z" }), item("a", { updatedAt: "2026-11-03T00:00:00Z" })];
  assert.deepEqual(named.sort(compareItems([], {}, named)).map((entry) => entry.ref.id), ["b", "a"]);
});

test("In progress that was set on the host by itself (Jira, no mark from the board) is no candidate and goes first nowhere (#379)", () => {
  const outside = item("2", { state: "doing", startedOutside: true });
  const { ready } = readyItems([item("1"), outside], [], {}, new Date(T0).toISOString());
  assert.deepEqual(ready.map((entry) => entry.ref.id), ["1"]);
  const items = [item("1"), outside, item("3", { state: "doing" })];
  assert.deepEqual([...items].sort(compareItems([], {}, items)).map((entry) => entry.ref.id), ["3", "1", "2"]);
});

test("order: an Item marked In progress goes before To do, triaged ones first, and untriaged ones ahead of To do's triages (#379)", () => {
  const triaged = { log: [{ at: new Date(T0).toISOString(), by: { who: "scopesoup", agent: true as const }, kind: "session" as const, fields: { role: "triage" } }] };
  const items = [item("1", triaged), item("2"), item("3", { ...triaged, state: "doing" }), item("4", { state: "doing" }), item("5", { ...triaged, state: "doing", priority: "minor" })];
  assert.deepEqual([...items].sort(compareItems([], {}, items)).map((entry) => entry.ref.id), ["3", "5", "1", "4", "2"]);
});

test("backoff: 10 s doubling up to the cap", () => {
  assert.deepEqual([1, 2, 3, 4, 10].map((n) => backoffMs(n, 60_000)), [10_000, 20_000, 40_000, 60_000, 60_000]);
});

// --- the tick ---

// --- the levels: one test per level, each showing which steps start ---

const STATED_EARLY = { labels: ["size:small"] };
const roles = (w: World): string[] => w.runner.requests.map((request) => request.role);
const MERGES = { remoteUrl: "git@git.example.invalid:team/project.git", checkCommand: ["node", "check.js"] };

test("level 0 (Watch): no session starts, nothing is handed over, and the idle line says why; there is no would-start event", async () => {
  const w = world(config({ level: 0, settings: { maxParallelSessions: { value: 2, reason: "test" } } }), [item("1"), item("2", { labels: ["bug"] }), item("3", STATED_EARLY)]);
  w.store.addUsageSample(usage(0.1, 0.1));
  const report = await w.run();
  assert.deepEqual([report.started, roles(w), loadJobs(w.store)], [[], [], {}]);
  assert.equal(report.idle, "Nothing was started because the project is at level 0 (Watch): Scope Soup shows the work and starts nothing (raise the level to let it work).");
  assert.equal("would" in report, false);
  // Paused, as after every start-up: Resume starts nothing at level 0, so the reason is still the level (#536).
  press(w, "pause");
  assert.equal((await w.run()).idle, report.idle);
  assert.deepEqual([w.events("orchestrator.would").length, roles(w)], [0, []]);
});

test("level 1 (Triage): only triage starts, a stated size gets its triage too, and a triaged item waits at implement", async () => {
  const w = world(config({ level: 1, settings: { maxParallelSessions: { value: 2, reason: "test" } } }), [item("1"), item("2", STATED_EARLY)]);
  w.store.addUsageSample(usage(0.1, 0.1));
  await w.run();
  assert.deepEqual(roles(w), ["triage", "triage"]);
  await step(w, "1", "succeeded", TRIAGE_OK);
  w.clock.ms += 5000;
  await w.run();
  assert.equal(stepAt(w.job("1")!), "implement");
  assert.deepEqual(roles(w), ["triage", "triage"]);
  assert.ok(w.reasons("orchestrator.idle").some((reason) => /1 item waits at a step above level 1 \(Triage\) \(1 at implement\)/.test(reason)));
});

test("level 2 (Implement): triage and implement start, a stated size skips triage, and the session's own merge without review finishes it", async () => {
  const w = world(config({ level: 2, ...MERGES }), [item("1")]);
  w.queue = fakeQueue();
  w.store.addUsageSample(usage(0.1, 0.1));
  await w.run();
  await step(w, "1", "succeeded", TRIAGE_OK);
  await step(w, "1", "succeeded", IMPLEMENT_OK);
  assert.deepEqual(roles(w), ["triage", "implement"]);
  assert.equal(parkedOf(w.job("1"))?.as, "queued");
  assert.match(w.reasons("orchestrator.merged")[0] ?? "", /The implementing session merged it/);
  assert.deepEqual((w.queue as ReturnType<typeof fakeQueue>).enqueued, []);
  const stated = world(config({ level: 2 }), [item("1", STATED_EARLY)]);
  await stated.run();
  assert.deepEqual(roles(stated), ["implement"]);
});

test("a merged line written and not read back still closes the Item, and the job goes within a tick (#337 step 3d)", async () => {
  const w = world(config({ level: 2, ...MERGES }), [item("1")]);
  w.store.addUsageSample(usage(0.1, 0.1));
  await w.run();
  await step(w, "1", "succeeded", TRIAGE_OK);
  // From here no read-back reaches the store: the lines written stay owed (sent), and every reader here folds them in.
  w.readBack = async () => {
    throw new Error("the read timed out");
  };
  await step(w, "1", "succeeded", IMPLEMENT_OK);
  assert.match(w.reasons("orchestrator.merged")[0] ?? "", /The implementing session merged it/);
  assert.equal(w.closes.length, 1, "the Item is closed as merged");
  assert.ok((loadOutbox(w.store)[refKey(ref("1"))]?.lines ?? []).some((line) => line.kind === "merged" && line.sent), "its merged line is written, not read back");
  if (w.job("1")) await w.run();
  assert.equal(w.job("1"), undefined, "the job goes");
});

test("level 3 (Review): triage, implement and review start; an approved change goes back to the implementor to merge, and Scope Soup merges nothing", async () => {
  const w = world(config({ level: 3, ...MERGES }), [item("1")]);
  w.queue = fakeQueue();
  await toHandOver(w);
  assert.deepEqual(roles(w), ["triage", "implement", "review", "implement"]);
  assert.equal(parkedOf(w.job("1"))?.as, "queued");
  assert.equal(shaOf(w.job("1")), HEAD);
  // Which model the review runs on is a setting: it may be the implementor's own (#528).
  assert.ok(w.reasons("orchestrator.step").includes("Built. Next: review."));
  assert.deepEqual((w.queue as ReturnType<typeof fakeQueue>).enqueued, []);
});

test("level 4 (Autopilot): triage, implement and review start, and the reviewed change goes to the merge queue, with no Approve", async () => {
  const queue = fakeQueue();
  const w = world(config({ level: 4, ...MERGES }), [item("1")]);
  w.queue = queue;
  await toHandOver(w);
  assert.deepEqual(roles(w), ["triage", "implement", "review"]);
  assert.deepEqual(queue.enqueued, ["1 scopesoup/1"]);
  assert.equal(parkedOf(w.job("1"))?.as, "queued");
  // The approval is tied to the revision it was given on (the board's Merge queue reads it).
  assert.equal(w.job("1")?.reviewedHead, w.job("1")?.head);
  assert.ok(w.job("1")?.head);
  assert.equal(w.runner.main, MAIN_START, "the session did not merge: Scope Soup merges at level 4");
});

test("level 4 with a person's review always (#462): the approved change waits for a person; Approve hands it to the merge queue", async () => {
  const queue = fakeQueue();
  const w = world(config({ level: 4, ...MERGES, review: { personReviews: "always" } }), [item("1")]);
  w.queue = queue;
  await toHandOver(w);
  assert.deepEqual(queue.enqueued, [], "nothing goes to the queue before a person's review");
  assert.equal(parkedOf(w.job("1"))?.as, "needs-review");
  assert.match(parkedOf(w.job("1"))?.reason ?? "", /A person reviews it before the merge queue: the project's setting is that a person reviews every change\. Approve, or write findings/);
  assert.equal(loadSnapshot(w.store, new Date(w.clock.ms).toISOString()).parked?.[0]?.ask?.is, "question");
  assert.ok(releaseJob(w.store, ref("1"), "Ada", new Date(w.clock.ms).toISOString(), "Ada approved.", "go-on", "Approve: into the merge queue"));
  answerInLog(w, "1", "Approve: into the merge queue");
  await w.run();
  assert.deepEqual(queue.enqueued, ["1 scopesoup/1"]);
  assert.equal(parkedOf(w.job("1"))?.as, "queued");
  assert.deepEqual(roles(w), ["triage", "implement", "review"]);
});

test("a commit made while the change waits for a person (a push, a turn) is not what they approved: back to review, not to the queue (#462)", async () => {
  const queue = fakeQueue();
  const w = world(config({ level: 4, ...MERGES, review: { personReviews: "always" } }), [item("1")]);
  w.queue = queue;
  await toHandOver(w);
  assert.equal(parkedOf(w.job("1"))?.as, "needs-review");
  const reviewed = w.job("1")!.reviewedHead;
  w.runner.headSha = "6".repeat(40);
  assert.ok(releaseJob(w.store, ref("1"), "Ada", new Date(w.clock.ms).toISOString(), "Ada approved.", "go-on", "Approve: into the merge queue"));
  answerInLog(w, "1", "Approve: into the merge queue");
  await w.run();
  assert.deepEqual(queue.enqueued, [], "the new commit is not handed over");
  assert.equal(stepAt(w.job("1")!), "review");
  assert.notEqual(reviewed, "6".repeat(40));
  w.clock.ms += 1000;
  await w.run();
  await step(w, "1", "succeeded", REVIEW_OK);
  assert.equal(parkedOf(w.job("1"))?.as, "needs-review", "the reviewed new revision waits for the person again");
  assert.deepEqual(queue.enqueued, []);
});

test("a commit made while a person's review waits, and the setting no longer asks for one: the commit is not handed over unreviewed (#482)", async () => {
  const queue = fakeQueue();
  const cfg = (personReviews: string) => config({ level: 4, ...MERGES, review: { personReviews } });
  let state: ReturnType<ConfigSource["load"]> = { config: cfg("always"), changed: true };
  const w = world({ load: () => state }, [item("1")]);
  w.queue = queue;
  await toHandOver(w);
  assert.equal(parkedOf(w.job("1"))?.as, "needs-review");
  w.runner.headSha = "6".repeat(40);
  state = { config: cfg("never"), changed: true };
  assert.ok(releaseJob(w.store, ref("1"), "Ada", new Date(w.clock.ms).toISOString(), "Ada approved.", "go-on", "Approve: into the merge queue"));
  answerInLog(w, "1", "Approve: into the merge queue");
  await w.run();
  assert.deepEqual(queue.enqueued, [], "the new commit is not handed over");
  assert.equal(stepAt(w.job("1")!), "review");
});

test("a commit made while the approved change is handed to the merge queue sends it back to review (#591)", async () => {
  const queue = fakeQueue();
  const w = world(config({ level: 4, ...MERGES }), [item("1")]);
  w.queue = queue;
  const given: string[] = [];
  queue.enqueue = async (_item, _branch, _repo, _paths, approved) => {
    given.push(approved);
    w.runner.headSha = "6".repeat(40);
    return { ok: false, reason: "The branch moved.", moved: "6".repeat(40) };
  };
  await toHandOver(w);
  assert.deepEqual(given, [HEAD]);
  assert.equal(w.job("1")?.queued, undefined);
  assert.equal(stepAt(w.job("1")!), "review");
  assert.equal(parkedOf(w.job("1")), undefined, "nobody is asked");
});

test("a person's Approve with no approving verdict here is no approval: the change is reviewed again (#482)", async () => {
  const queue = fakeQueue();
  const w = world(config({ level: 4, ...MERGES, review: { personReviews: "always" } }), [item("1")]);
  w.queue = queue;
  await toHandOver(w);
  assert.equal(parkedOf(w.job("1"))?.as, "needs-review");
  const jobs = loadJobs(w.store);
  jobs[refKey(ref("1"))]!.review = { verdict: "changes", findings: [] };
  saveJobs(w.store, jobs);
  assert.ok(releaseJob(w.store, ref("1"), "Ada", new Date(w.clock.ms).toISOString(), "Ada approved.", "go-on", "Approve: into the merge queue"));
  assert.equal(w.job("1")?.personApproved, undefined);
  assert.equal(stepAt(w.job("1")!), "review");
  answerInLog(w, "1", "Approve: into the merge queue");
  await w.run();
  assert.deepEqual(queue.enqueued, []);
});

test("a person's findings on the approved change go back to the implementor, then review, then the person again (#462)", async () => {
  const queue = fakeQueue();
  const w = world(config({ level: 4, ...MERGES, review: { personReviews: "always" } }), [item("1")]);
  w.queue = queue;
  await toHandOver(w);
  assert.ok(releaseJob(w.store, ref("1"), "Ada", new Date(w.clock.ms).toISOString(), "Ada answered.", "go-on", "Rename the function."));
  answerInLog(w, "1", "Rename the function.");
  await w.run();
  assert.equal(stepAt(w.job("1")!), "implement");
  assert.match(w.runner.requests.at(-1)?.message ?? "", /A person reviewed the change the reviewer approved, and asks for these changes:\nRename the function\.\nFix them and commit\./);
  w.runner.headSha = "5".repeat(40);
  await step(w, "1", "succeeded", IMPLEMENT_OK);
  await step(w, "1", "succeeded", REVIEW_OK);
  assert.deepEqual(roles(w), ["triage", "implement", "review", "implement", "review"]);
  assert.equal(parkedOf(w.job("1"))?.as, "needs-review", "the new revision waits for the person again");
  assert.deepEqual(queue.enqueued, []);
});

test("a person's review by the criteria: a guarded path, the reviewer's verdict on the words, or the Item's label; else straight to the queue (#462)", async () => {
  const run = async (review: Record<string, unknown>, opts: { paths?: string[]; person?: string; labels?: string[] } = {}) => {
    const queue = fakeQueue();
    const w = world(config({ level: 4, ...MERGES, review }), [item("1", { labels: opts.labels ?? [] })]);
    w.queue = queue;
    if (opts.paths) w.runner.paths = opts.paths;
    w.store.addUsageSample(usage(0.1, 0.1));
    await w.run();
    await step(w, "1", "succeeded", TRIAGE_OK);
    await step(w, "1", "succeeded", IMPLEMENT_OK);
    await step(w, "1", "succeeded", { ...REVIEW_OK, ...(opts.person ? { person: opts.person } : {}) });
    return { as: parkedOf(w.job("1"))?.as, reason: parkedOf(w.job("1"))?.reason ?? "", w };
  };
  const guarded = await run({ personReviews: "criteria", personPaths: ["/src/billing/"] }, { paths: ["src/billing/pay.ts", "README.md"] });
  assert.equal(guarded.as, "needs-review");
  assert.match(guarded.reason, /it changes src\/billing\/pay\.ts, which the project's paths for a person's review match/);
  assert.equal((await run({ personReviews: "criteria", personPaths: ["/src/billing/"] }, { paths: ["docs/billing/x.md"] })).as, "queued");
  const words = await run({ personReviews: "criteria", personCriteria: "a person reviews all production code" }, { person: "It changes production code." });
  assert.equal(words.as, "needs-review");
  assert.match(words.reason, /the reviewer judged the project's criterion to hold: It changes production code\./);
  assert.equal(words.w.job("1")?.personAsked, "a person reviews all production code", "what the reviewer was asked is kept with its review");
  assert.match(words.w.runner.requests.find((each) => each.role === "review")?.vars.personReview ?? "", /<criterion>a person reviews all production code<\/criterion>/);
  // The reviewer answers "no" when it does not hold; no answer at all is a person's review (it fails closed).
  assert.equal((await run({ personReviews: "criteria", personCriteria: "a person reviews all production code" }, { person: "No." })).as, "queued", "the reviewer said it does not hold");
  const silent = await run({ personReviews: "criteria", personCriteria: "a person reviews all production code" });
  assert.equal(silent.as, "needs-review");
  assert.match(silent.reason, /the reviewer did not say whether the project's criterion holds/);
  assert.equal((await run({ personReviews: "never" }, { person: "It changes production code." })).as, "queued", "no criterion to judge: the reviewer's word alone asks for nobody");
  assert.equal((await run({ personReviews: "never" }, { labels: ["person-review"] })).as, "needs-review", "the label asks for a person whatever the setting");
});

test("below level 4 nobody waits for a person's review: the implementor merges after the agent review (#462)", async () => {
  const w = world(config({ level: 3, ...MERGES, review: { personReviews: "always" } }), [item("1")]);
  w.queue = fakeQueue();
  await toHandOver(w);
  assert.equal(parkedOf(w.job("1"))?.as, "queued");
});

const ROLES_463 = [{ name: "security", prompt: "Look for injection." }, { name: "style", prompt: "Names and layout.", model: "haiku" }];

test("review roles: each reviews in turn, the findings of all go back in one message as one round, and only all approving merges (#463)", async () => {
  const queue = fakeQueue();
  const w = world(config({ level: 4, ...MERGES, review: { roles: ROLES_463 } }), [item("1")]);
  w.queue = queue;
  w.store.addUsageSample(usage(0.1, 0.1));
  await w.run();
  await step(w, "1", "succeeded", TRIAGE_OK);
  await step(w, "1", "succeeded", IMPLEMENT_OK);
  const first = w.runner.requests.at(-1)!;
  assert.equal(first.reviewer?.name, "security");
  assert.equal(first.model, undefined, "a role without a model runs on the reviewer's");
  await step(w, "1", "succeeded", { verdict: "changes", findings: [{ severity: "must", file: "src/a.ts", text: "Quote the input." }] });
  assert.equal(stepAt(w.job("1")!), "review", "the next role reviews before anything goes back");
  assert.equal(w.job("1")!.fixRounds, 0);
  const second = w.runner.requests.at(-1)!;
  assert.deepEqual([second.role, second.reviewer?.name, second.model], ["review", "style", "haiku"]);
  await step(w, "1", "succeeded", { verdict: "approve", findings: [{ severity: "should", text: "Rename x." }] });
  assert.equal(stepAt(w.job("1")!), "implement");
  assert.equal(w.job("1")!.fixRounds, 1, "one round for both reviewers");
  assert.equal(w.job("1")!.reviewers, undefined);
  const message = w.runner.requests.at(-1)?.message ?? "";
  assert.match(message, /\[must\] src\/a\.ts: \(security\) Quote the input\./);
  assert.match(message, /\[should\] \(style\) Rename x\./);
  // Each role's line names the role's definition it ran under ("focus", a short hash), so a verdict counts only for that definition.
  assert.ok(w.calls.some((line) => /^appendLog 1 reviewer \{"sha":"[0-9a-f]+","reviewer":"security","focus":"[0-9a-f]{12}","verdict":"fail"/.test(line)), w.calls.join("\n"));
  assert.ok(w.calls.some((line) => /^appendLog 1 reviewer \{.*"reviewer":"style","focus":"[0-9a-f]{12}","verdict":"pass".*"model":"haiku"/.test(line)), "each role's line names the model it ran on");
  assert.doesNotMatch(w.calls.find((line) => line.startsWith("appendLog 1 review ")) ?? "", /"model"/, "the round's line names no model: its roles ran on their own");
  assert.equal(w.calls.filter((line) => line.startsWith("appendLog 1 review ")).length, 1, "one line for the round's verdict");
  assert.ok(w.lines.some((line) => /^1 session \{"role":"review","reviewer":"style"/.test(line)));
  // A new revision: both review it again, both approve, and it goes to the queue.
  w.runner.headSha = "5".repeat(40);
  await step(w, "1", "succeeded", IMPLEMENT_OK);
  assert.equal(w.runner.requests.at(-1)?.reviewer?.name, "security", "a new revision is reviewed by every role again");
  await step(w, "1", "succeeded", REVIEW_OK);
  assert.deepEqual(queue.enqueued, [], "one approval is not enough");
  await step(w, "1", "succeeded", REVIEW_OK);
  assert.equal(parkedOf(w.job("1"))?.as, "queued");
  assert.deepEqual(roles(w), ["triage", "implement", "review", "review", "implement", "review", "review"]);
});

test("review roles and a person's review: the criterion holds when any role judges it to, and fails closed when one did not say (#463, #462)", async () => {
  const run = async (says: (string | undefined)[]) => {
    const w = world(config({ level: 4, ...MERGES, review: { roles: ROLES_463, personReviews: "criteria", personCriteria: "production code" } }), [item("1")]);
    w.queue = fakeQueue();
    w.store.addUsageSample(usage(0.1, 0.1));
    await w.run();
    await step(w, "1", "succeeded", TRIAGE_OK);
    await step(w, "1", "succeeded", IMPLEMENT_OK);
    for (const each of says) await step(w, "1", "succeeded", { ...REVIEW_OK, ...(each ? { person: each } : {}) });
    return { as: parkedOf(w.job("1"))?.as, reason: parkedOf(w.job("1"))?.reason ?? "" };
  };
  assert.equal((await run(["no", "no"])).as, "queued");
  const holds = await run(["no", "It changes production code."]);
  assert.equal(holds.as, "needs-review");
  assert.match(holds.reason, /the reviewer judged the project's criterion to hold: style: It changes production code\./);
  assert.match((await run(["no", undefined])).reason, /the reviewer did not say whether the project's criterion holds/);
});

test("review roles and a person's review: the criterion changed between two roles of one round, so a person reviews (#482)", async () => {
  const cfg = (criteria: string) => config({ level: 4, ...MERGES, review: { roles: ROLES_463, personReviews: "criteria", personCriteria: criteria } });
  let state: ReturnType<ConfigSource["load"]> = { config: cfg("it touches billing"), changed: true };
  const w = world({ load: () => state }, [item("1")]);
  w.queue = fakeQueue();
  w.store.addUsageSample(usage(0.1, 0.1));
  await w.run();
  await step(w, "1", "succeeded", TRIAGE_OK);
  await step(w, "1", "succeeded", IMPLEMENT_OK);
  w.runner.end("1", "succeeded", { ...REVIEW_OK, person: "no" });
  await w.run();
  state = { config: cfg("it touches authentication"), changed: true };
  w.clock.ms += 1000;
  await w.run();
  assert.equal(w.runner.requests.at(-1)?.reviewer?.name, "style");
  await step(w, "1", "succeeded", { ...REVIEW_OK, person: "no" });
  assert.equal(parkedOf(w.job("1"))?.as, "needs-review");
  assert.match(parkedOf(w.job("1"))?.reason ?? "", /not asked the project's criterion as it is now/);
});

test("review roles: a verdict on an earlier revision does not count; that role reviews the new one (#463)", async () => {
  const w = world(config({ level: 4, ...MERGES, review: { roles: ROLES_463 } }), [item("1")]);
  w.queue = fakeQueue();
  w.store.addUsageSample(usage(0.1, 0.1));
  await w.run();
  await step(w, "1", "succeeded", TRIAGE_OK);
  await step(w, "1", "succeeded", IMPLEMENT_OK);
  // The style review's start brings in another machine's work: security reads that too.
  w.runner.catchUp = "7".repeat(40);
  await step(w, "1", "succeeded", REVIEW_OK);
  assert.deepEqual(w.job("1")!.reviewers?.map((each) => each.role), ["security"]);
  await step(w, "1", "succeeded", REVIEW_OK);
  assert.equal(stepAt(w.job("1")!), "review");
  assert.deepEqual(w.job("1")!.reviewers?.map((each) => each.role), ["style"]);
  assert.equal(w.runner.requests.at(-1)?.reviewer?.name, "security");
});

test("a person's In review pick at level 2 with review roles holds until the round's verdict: every role reviews, and the findings go back (#463)", async () => {
  const w = world(config({ level: 2, review: { roles: ROLES_463 } }), [item("1")]);
  w.store.addUsageSample(usage(0.1, 0.1));
  await w.run();
  await step(w, "1", "succeeded", TRIAGE_OK);
  const jobs = loadJobs(w.store);
  const key = refKey(ref("1"));
  Object.assign(jobs[key]!, { head: HEAD, pick: { by: "Ada", to: "in-review" as const, ending: new Date(T0).toISOString() } });
  pickReview(jobs[key]!, false);
  saveJobs(w.store, jobs);
  await w.run();
  await w.run();
  assert.equal(w.runner.requests.at(-1)?.reviewer?.name, "security");
  await step(w, "1", "succeeded", { verdict: "changes", findings: [{ severity: "must", text: "Quote the input." }] });
  assert.equal(pickedFor(w.job("1"), "in-review"), "Ada", "the pick is the round's, not the first role's");
  assert.equal(w.runner.requests.at(-1)?.reviewer?.name, "style");
  await step(w, "1", "succeeded", REVIEW_OK);
  assert.equal(pickedFor(w.job("1"), "in-review"), undefined);
  assert.equal(stepAt(w.job("1")!), "implement");
  assert.match(w.runner.requests.at(-1)?.message ?? "", /\(security\) Quote the input\./);
  assert.doesNotMatch(w.runner.requests.at(-1)?.message ?? "", /Nobody reviews at this level/);
});

test("review roles changed in the settings mid-round: a verdict counts only for the role it ran as, and no must finding is dropped (#463)", async () => {
  const roles = (list: unknown[]) => config({ level: 4, ...MERGES, review: { roles: list } });
  const start = async (state: { current: ReturnType<ConfigSource["load"]> }) => {
    const w = world({ load: () => state.current }, [item("1")]);
    w.queue = fakeQueue();
    w.store.addUsageSample(usage(0.1, 0.1));
    await w.run();
    await step(w, "1", "succeeded", TRIAGE_OK);
    await step(w, "1", "succeeded", IMPLEMENT_OK);
    return w;
  };
  // (a) The roles removed while the security session runs: its approval is not the whole review; a review without roles follows.
  const a = { current: { config: roles(ROLES_463), changed: true } };
  const wa = await start(a);
  a.current = { config: config({ level: 4, ...MERGES }), changed: true };
  await step(wa, "1", "succeeded", REVIEW_OK);
  assert.equal(stepAt(wa.job("1")!), "review", "one role's approval does not hand it over");
  assert.equal(wa.runner.requests.at(-1)?.reviewer, undefined, "the review that follows is the one reviewer");
  // (b) A role removed after it asked for changes: its must finding still goes back.
  const b = { current: { config: roles(ROLES_463), changed: true } };
  const wb = await start(b);
  await step(wb, "1", "succeeded", { verdict: "changes", findings: [{ severity: "must", text: "Quote the input." }] });
  b.current = { config: roles([ROLES_463[1]]), changed: true };
  await step(wb, "1", "succeeded", REVIEW_OK);
  assert.equal(stepAt(wb.job("1")!), "implement");
  assert.match(wb.runner.requests.at(-1)?.message ?? "", /\(security\) Quote the input\./);
  // (c) A role's focus replaced under the same name: its old approval does not count, it reviews again.
  const c = { current: { config: roles(ROLES_463), changed: true } };
  const wc = await start(c);
  await step(wc, "1", "succeeded", REVIEW_OK);
  c.current = { config: roles([{ name: "security", prompt: "Look for secrets." }, ROLES_463[1]]), changed: true };
  await step(wc, "1", "succeeded", REVIEW_OK);
  assert.equal(stepAt(wc.job("1")!), "review");
  assert.equal(wc.runner.requests.at(-1)?.reviewer?.prompt, "Look for secrets.");
  // (d) Roles added while the one reviewer's session runs: its approval is no role's; the roles review.
  const d = { current: { config: config({ level: 4, ...MERGES }), changed: true } };
  const wd = await start(d);
  d.current = { config: roles(ROLES_463), changed: true };
  await step(wd, "1", "succeeded", REVIEW_OK);
  assert.equal(stepAt(wd.job("1")!), "review");
  assert.equal(wd.runner.requests.at(-1)?.reviewer?.name, "security");
  assert.deepEqual(wd.job("1")!.reviewers?.map((each) => each.role), [""], "filed as the one reviewer's, not as security's");
});

test("a review that started on a branch its catch-up moved (another machine's pushed work merged in) approves the head it saw (#282)", async () => {
  const queue = fakeQueue();
  const w = world(config({ level: 4, ...MERGES }), [item("1")]);
  w.queue = queue;
  w.store.addUsageSample(usage(0.1, 0.1));
  await w.run();
  await step(w, "1", "succeeded", TRIAGE_OK);
  // The review's start merges in work pushed elsewhere: the branch is at a new head before the reviewer reads it.
  const merged = "4".repeat(40);
  w.runner.catchUp = merged;
  await step(w, "1", "succeeded", IMPLEMENT_OK);
  assert.equal(w.job("1")?.head, HEAD);
  await step(w, "1", "succeeded", REVIEW_OK);
  assert.equal(w.job("1")?.head, merged);
  assert.equal(w.job("1")?.reviewedHead, merged);
});

for (const level of [3, 4] as const) {
  test(`level ${level}: a commit made while the reviewer works is reviewed before the change goes on (#612)`, async () => {
    const w = world(config({ level, ...(level === 4 ? MERGES : {}) }), [item("1")]);
    if (level === 4) w.queue = Object.assign(fakeQueue(), { sha: () => w.runner.headSha ?? HEAD });
    w.store.addUsageSample(usage(0.1, 0.1));
    await w.run();
    await step(w, "1", "succeeded", TRIAGE_OK);
    await step(w, "1", "succeeded", IMPLEMENT_OK);
    const later = "7".repeat(40);
    w.runner.headSha = later;
    await step(w, "1", "succeeded", REVIEW_OK);
    assert.equal(w.job("1")?.reviewedHead, HEAD, "the approval is for what the reviewer read");
    assert.equal(w.job("1")?.queued, undefined);
    assert.deepEqual(roles(w), ["triage", "implement", "review", "review"]);
    await step(w, "1", "succeeded", REVIEW_OK);
    assert.equal(w.job("1")?.reviewedHead, later);
    assert.equal(w.job("1")?.movedInReview, undefined);
    if (level === 4) assert.equal(w.job("1")?.queued, later);
    else assert.deepEqual(roles(w), ["triage", "implement", "review", "review", "implement"]);
  });
}

test("review roles: a commit made while one role works has it review again (#612)", async () => {
  const w = world(config({ level: 4, ...MERGES, review: { roles: ROLES_463 } }), [item("1")]);
  w.queue = Object.assign(fakeQueue(), { sha: () => w.runner.headSha ?? HEAD });
  w.store.addUsageSample(usage(0.1, 0.1));
  await w.run();
  await step(w, "1", "succeeded", TRIAGE_OK);
  await step(w, "1", "succeeded", IMPLEMENT_OK);
  await step(w, "1", "succeeded", REVIEW_OK);
  w.runner.headSha = "7".repeat(40);
  await step(w, "1", "succeeded", REVIEW_OK);
  assert.equal(w.job("1")?.queued, undefined);
  await step(w, "1", "succeeded", REVIEW_OK);
  assert.equal(w.job("1")?.queued, undefined, "both roles read the new revision");
  await step(w, "1", "succeeded", REVIEW_OK);
  assert.equal(w.job("1")?.queued, "7".repeat(40));
  assert.deepEqual(w.runner.requests.filter((each) => each.role === "review").map((each) => each.reviewer?.name), ["security", "style", "security", "style"]);
});

for (const [level, byRoles] of [[4, false], [4, true], [3, false]] as const) {
  test(`level ${level}: a branch that moves during every review${byRoles ? " of the second role" : ""} goes to a person, whose answer has it reviewed again (#612)`, async () => {
    const w = world(config({ level, ...(level === 4 ? MERGES : {}), ...(byRoles ? { review: { roles: ROLES_463 } } : {}) }), [item("1")]);
    w.queue = fakeQueue();
    w.store.addUsageSample(usage(0.1, 0.1));
    await w.run();
    await step(w, "1", "succeeded", TRIAGE_OK);
    await step(w, "1", "succeeded", IMPLEMENT_OK);
    for (let n = 1; n <= 4; n++) {
      if (byRoles) await step(w, "1", "succeeded", REVIEW_OK);
      w.runner.headSha = String(n).repeat(40);
      await step(w, "1", "succeeded", REVIEW_OK);
      assert.equal(w.job("1")?.queued, undefined);
      assert.equal(parkedOf(w.job("1"))?.as, n < 4 ? undefined : "escalated");
    }
    assert.match(parkedOf(w.job("1"))?.reason ?? "", /during 4 reviews in a row/);
    const before = roles(w).length;
    // The review does not wait for the merge queue.
    if (level === 4) w.store.setValue(KEYS.mergeQueue, "paused");
    assert.ok(releaseJob(w.store, ref("1"), "Ada", new Date(w.clock.ms).toISOString(), "Ada answered.", "go-on", "It has stopped."));
    for (let n = 0; n < 3; n++) {
      w.clock.ms += 5000;
      await w.run();
    }
    assert.deepEqual(roles(w).slice(before), ["review"]);
    assert.equal(w.job("1")?.queued, undefined);
  });
}

for (const [why, extra, times] of [["left by restarts", { orphaned: true }, 3], ["whose setup failed", { setupFailed: true, setupOutcome: "exit 1" }, 1]] as const) {
  for (const at of ["review", "review of nothing", "implement"] as const) {
    test(`an answer after a session ${why} runs the same step again, not the triage: ${at}`, async () => {
      const w = world(config({ level: 4, ...MERGES }), [item("1")]);
      w.queue = fakeQueue();
      w.store.addUsageSample(usage(0.1, 0.1));
      await w.run();
      await step(w, "1", "succeeded", TRIAGE_OK);
      if (at === "review of nothing") w.runner.commitsAhead = async () => 0;
      if (at !== "implement") await step(w, "1", "succeeded", IMPLEMENT_OK);
      const role = at === "implement" ? "implement" : "review";
      assert.equal(roles(w).at(-1), role);
      for (let n = 0; n < times && !parkedOf(w.job("1")); n++) {
        await step(w, "1", "failed", undefined, { endReason: "It ended.", ...extra });
        w.clock.ms += 1000;
        await w.run();
      }
      assert.equal(parkedOf(w.job("1"))?.as, "escalated");
      const before = roles(w).length;
      assert.ok(releaseJob(w.store, ref("1"), "Ada", new Date(w.clock.ms).toISOString(), "Ada answered.", "go-on", "Try again."));
      for (let n = 0; n < 3; n++) {
        w.clock.ms += 5000;
        await w.run();
      }
      assert.deepEqual(roles(w).slice(before), [role]);
    });
  }
}

for (const shared of [false, true]) {
  test(`a remote that cannot be read ${shared ? "holds back" : "does not hold back"} an approved change where work is ${shared ? "" : "not "}shared (#619)`, async () => {
    const w = world(config({ level: 4, ...MERGES }), [item("1")]);
    w.claims = shared;
    if (shared) w.claimant = "scopesoup@laptop-a";
    w.queue = fakeQueue();
    w.store.addUsageSample(usage(0.1, 0.1));
    await w.run();
    await step(w, "1", "succeeded", TRIAGE_OK);
    await step(w, "1", "succeeded", IMPLEMENT_OK);
    w.runner.pushedHead = async () => {
      throw new RemoteUnread("origin could not be read");
    };
    await step(w, "1", "succeeded", REVIEW_OK);
    await w.run();
    assert.equal(parkedOf(w.job("1"))?.as, shared ? undefined : "queued");
    assert.equal(w.job("1")?.remoteUnread?.why, shared ? "origin could not be read" : undefined);
    if (!shared) return;
    // Said once however long it lasts; once the remote answers the card no longer says it, also when the hand-over then stops for another reason.
    for (let n = 0; n < 3; n++) {
      w.clock.ms += 1000;
      await w.run();
    }
    assert.equal(w.events("orchestrator.remote_wait").length, 1);
    assert.equal(w.events("orchestrator.remote_read").length, 0);
    w.runner.pushedHead = async () => null;
    w.runner.changedPaths = async () => {
      throw new Error("the branch could not be read");
    };
    w.clock.ms += 1000;
    await w.run();
    assert.equal(w.job("1")?.remoteUnread, undefined);
    assert.equal(w.events("orchestrator.remote_read").length, 1);
  });
}

test("a level change is an event, and a change built after the level went below 3 goes to the session-merge check without review", async () => {
  let state: ReturnType<ConfigSource["load"]> = { config: config({ level: 3 }), changed: true };
  const w = world({ load: () => state }, [item("1")]);
  w.store.addUsageSample(usage(0.1, 0.1));
  await w.run();
  await step(w, "1", "succeeded", TRIAGE_OK);
  state = { config: config({ level: 2 }), changed: true };
  await step(w, "1", "succeeded", IMPLEMENT_OK);
  // The session was started at level 3 and told not to merge, so main does not contain it: a person is told, nothing is lost.
  assert.equal(parkedOf(w.job("1"))?.as, "escalated");
  assert.match(parkedOf(w.job("1"))?.reason ?? "", /does not contain scopesoup\/1/);
  assert.deepEqual(roles(w), ["triage", "implement"]);
  assert.deepEqual(w.reasons("orchestrator.level_changed"), ["The level changed from level 3 (Review) to level 2 (Implement)."]);
});

test("a session started at level 2 that merged, finished after the level became 3, is done: no escalation, a line says which level it merged under (#169)", async () => {
  let state: ReturnType<ConfigSource["load"]> = { config: config({ level: 2 }), changed: true };
  const w = world({ load: () => state }, [item("1")]);
  w.runner.commitsAhead = async () => 0;
  w.store.addUsageSample(usage(0.1, 0.1));
  await w.run();
  await step(w, "1", "succeeded", TRIAGE_OK);
  state = { config: config({ level: 3 }), changed: true };
  await step(w, "1", "succeeded", { ...IMPLEMENT_OK, mergedAs: MAIN_MERGED });
  assert.equal(w.runner.main, MAIN_MERGED);
  assert.deepEqual(w.reasons("orchestrator.escalated"), []);
  assert.equal(shaOf(w.job("1")), HEAD);
  assert.deepEqual(roles(w), ["triage", "implement"], "no review of what is merged");
  assert.match(w.reasons("orchestrator.merged")[0] ?? "", /The implementing session merged it under the level its session started with \(started at level 2, the level is now 3\)/);
});

for (const [name, raw] of [["level 3 before approval", { level: 3 }], ["level 4", { level: 4, rules: STAGE1, remoteUrl: "git@git.example.invalid:team/project.git", checkCommand: ["node", "check.js"] }]] as const) {
  test(`${name}: a session told to commit and stop that merged anyway is escalated saying so, never finished as done`, async () => {
    const w = world(config(raw), [item("1")]);
    w.runner.commitsAhead = async () => 0;
    w.store.addUsageSample(usage(0.1, 0.1));
    await w.run();
    await step(w, "1", "succeeded", TRIAGE_OK);
    assert.match(w.runner.requests.at(-1)?.vars.finish ?? "", /do not merge/);
    w.runner.main = MAIN_MERGED; // it merged on its own, against its instructions
    await step(w, "1", "succeeded", { ...IMPLEMENT_OK, mergedAs: MAIN_MERGED });
    assert.equal(parkedOf(w.job("1"))?.as, "escalated");
    assert.equal(shaOf(w.job("1")), undefined);
    assert.deepEqual(w.reasons("orchestrator.merged"), []);
    assert.match(w.reasons("orchestrator.escalated")[0] ?? "", /merged scopesoup\/1 to main .* although its instructions said to commit and stop, not to merge \(its session started at level (3|4)/);
  });

  test(`${name}: a session told to commit and stop that merged without saying so is escalated as a merge, not "nothing to change" (#238)`, async () => {
    const w = world(config(raw), [item("1")]);
    w.runner.commitsAhead = async () => 0;
    w.store.addUsageSample(usage(0.1, 0.1));
    await w.run();
    await step(w, "1", "succeeded", TRIAGE_OK);
    w.runner.main = MAIN_MERGED; // it merged on its own and its answer names no merge
    await step(w, "1", "succeeded", IMPLEMENT_OK);
    assert.equal(parkedOf(w.job("1"))?.as, "escalated");
    assert.match(w.reasons("orchestrator.escalated")[0] ?? "", /merged scopesoup\/1 to main .* although its instructions said to commit and stop/);
  });
}

test("main moved before the implementor's branch was cut and it changed nothing: \"nothing to change\", reviewed as such, not a merge it made (#238)", async () => {
  const w = world(config({ level: 3 }), [item("1")]);
  w.runner.commitsAhead = async () => 0;
  w.store.addUsageSample(usage(0.1, 0.1));
  await w.run();
  // The implementor's start cuts its branch from a main that moved since the step was picked.
  const start = w.runner.start.bind(w.runner);
  w.runner.start = async (request) => {
    if (request.role === "implement") w.runner.main = MAIN_MERGED;
    return start(request);
  };
  await step(w, "1", "succeeded", TRIAGE_OK);
  assert.equal(w.runner.requests.at(-1)?.role, "implement");
  await step(w, "1", "succeeded", IMPLEMENT_OK);
  // Nothing committed: its review checks that nothing is left (#386).
  assert.equal(parkedOf(w.job("1")), undefined);
  assert.equal(stepAt(w.job("1")!), "review");
  assert.ok(w.job("1")?.nothingLeft);
});

test("level 2: a session that merges before the tick has read main after its start is merged, not \"no commits over main\"", async () => {
  const w = world(config({ level: 2 }), [item("1")]);
  w.store.addUsageSample(usage(0.1, 0.1));
  await w.run();
  // The read of main once the implement session started is slow (a loaded laptop, a slow remote): the session commits and pushes its
  // branch to main before that read answers, so the read sees main with the work in it.
  const fetchMain = w.runner.fetchMain.bind(w.runner);
  let raced = false;
  w.runner.fetchMain = async (branch) => {
    if (!raced && w.runner.requests.at(-1)?.role === "implement") {
      raced = true;
      w.runner.main = MAIN_MERGED;
    }
    return fetchMain(branch);
  };
  await step(w, "1", "succeeded", TRIAGE_OK);
  assert.ok(raced);
  assert.equal(w.job("1")?.base, MAIN_START, "the base is main as the session's branch was cut, not as it is after the session pushed");
  await step(w, "1", "succeeded", IMPLEMENT_OK);
  assert.deepEqual(w.reasons("orchestrator.retry_scheduled"), []);
  assert.equal(parkedOf(w.job("1"))?.as, "queued", parkedOf(w.job("1"))?.reason);
  assert.equal(shaOf(w.job("1")), HEAD);
});

test("a session left by an earlier run (Scope Soup restarted) starts its step again, never counted as a failure (#238)", async () => {
  const w = world(config({ level: 2 }), [item("1")]);
  w.store.addUsageSample(usage(0.1, 0.1));
  await w.run();
  const max = persistenceLimits(w.depsFor().config.load().config!.settings.persistence.value).maxAttempts;
  const orphan = async (): Promise<void> => {
    await step(w, "1", "failed", undefined, { endReason: "Orphaned: left by an earlier run of Scope Soup; its process is gone.", orphaned: true });
    w.clock.ms += 1000;
    await w.run();
  };
  for (let i = 0; i < max - 1; i++) await orphan();
  assert.equal(parkedOf(w.job("1")), undefined);
  assert.equal(w.job("1")?.failures, 0);
  assert.deepEqual(roles(w), Array(max).fill("triage"));
  assert.match(w.reasons("orchestrator.interrupted")[0] ?? "", /left by an earlier run of Scope Soup .* not counted as a failure/);
  // A session that ends on its own in between starts the count again.
  await step(w, "1", "failed", undefined, { endReason: "crashed" });
  w.clock.ms += 20_000;
  await w.run();
  for (let i = 0; i < max - 1; i++) await orphan();
  assert.equal(parkedOf(w.job("1")), undefined);
  // The limit in a row: a crash at every start ends with a person.
  await orphan();
  assert.equal(parkedOf(w.job("1"))?.as, "escalated");
  assert.equal(w.events("orchestrator.restart_limit").length, 1);
});

test("a change in the merge queue when the level is lowered to 3 leaves the queue, and the implementor's own session merges it (#238)", async () => {
  let state: ReturnType<ConfigSource["load"]> = { config: config({ level: 4, ...MERGES }), changed: true };
  const queue = fakeQueue();
  const w = world({ load: () => state }, [item("1")]);
  w.queue = queue;
  await toHandOver(w);
  assert.equal(parkedOf(w.job("1"))?.as, "queued");
  state = { config: config({ level: 3, ...MERGES }), changed: true };
  await w.run();
  assert.equal(parkedOf(w.job("1")), undefined);
  assert.equal(w.job("1")?.queued, undefined);
  assert.match(w.reasons("orchestrator.step").at(-1) ?? "", /waited in the merge queue, but the project is at level 3 now/);
  w.clock.ms += 1000;
  await w.run();
  assert.equal(w.runner.requests.at(-1)?.role, "implement");
  assert.match(w.runner.requests.at(-1)?.vars.finish ?? "", /merge it to/);
  await step(w, "1", "succeeded", IMPLEMENT_OK);
  assert.equal(shaOf(w.job("1")), HEAD);
});

test("level 3, nothing committed and nothing merged (the answer names no merge): \"nothing to change\", for its review to check (#386)", async () => {
  const w = world(config({ level: 3 }), [item("1")]);
  w.runner.commitsAhead = async () => 0;
  w.store.addUsageSample(usage(0.1, 0.1));
  await w.run();
  await step(w, "1", "succeeded", TRIAGE_OK);
  await step(w, "1", "succeeded", { ...IMPLEMENT_OK, mergedAs: MAIN_MERGED });
  assert.equal(w.runner.main, MAIN_START, "the session was told not to merge, so main is as before");
  assert.equal(stepAt(w.job("1")!), "review");
  assert.ok(w.job("1")?.nothingLeft);
  assert.equal(shaOf(w.job("1")), undefined);
});

/** A person presses one of the switches (store/control.ts). */
const press = (w: World, action: ControlAction): void => void applyControl(w.store, action, new Date(w.clock.ms).toISOString(), "test");

test("a triage request stored earlier is ignored: with agents paused nothing starts; started at level 1, every Item gets its triage", async () => {
  const w = world(config({ level: 1, settings: { maxParallelSessions: { value: 3, reason: "test" } } }), [item("1"), item("2", STATED_EARLY)]);
  setRolesForTest(w.store, "paused");
  w.store.setValue("orchestrator.triages", JSON.stringify([refKey(ref("1"))]));
  w.store.addUsageSample(usage(0.1, 0.1));
  const paused = await w.run();
  assert.deepEqual(roles(w), [], "no triage runs while agents are paused");
  assert.equal(paused.paused, true);
  press(w, "agents.start");
  w.clock.ms += 1000;
  await w.run();
  assert.deepEqual(roles(w), ["triage", "triage"], "a stated size gets its triage too at level 1");
  press(w, "stop");
  assert.equal((w.events("control.stopped")[0]?.data as Record<string, unknown>).triagesCancelled, undefined);
});

test("Stop: nothing starts and running sessions are ended, then continued after Start agents", async () => {
  const w = world(config(), [item("1")]);
  await w.run();
  assert.equal(w.runner.requests.length, 1);

  press(w, "stop");
  const stopped = await w.run();
  assert.deepEqual(w.runner.stops, ["Stopped: a person pressed Stop."]);
  assert.match(stopped.idle ?? "", /because Stop was pressed/);
  assert.equal(stopped.paused, true);
  assert.match(w.reasons("orchestrator.stopped")[0] ?? "", /Ended 1 running session/);
  w.clock.ms += 60_000;
  await w.run();
  assert.equal(w.runner.requests.length, 1);
  assert.match(w.reasons("orchestrator.interrupted")[0] ?? "", /not counted as a failure/);
  assert.equal(w.job("1")?.failures, 0);

  // Pause agents after Stop keeps it stopped; Start merge queue alone starts no session.
  press(w, "agents.pause");
  press(w, "mergeQueue.start");
  assert.equal(agentsState(w.store), "stopped");
  w.clock.ms += 1000;
  await w.run();
  assert.equal(w.runner.requests.length, 1);

  press(w, "agents.start");
  w.clock.ms += 1000;
  await w.run();
  assert.equal(w.runner.requests.length, 2);
  assert.equal(w.runner.requests[1]?.resume, "agent-s1");
  assert.equal(w.runner.requests[1]?.attempt, 1);
});

test("Pause agents: a running session finishes its step and is settled, and nothing new starts until Start agents", async () => {
  const w = world(config(), [item("1"), item("2")]);
  await w.run();
  assert.equal(w.runner.requests.length, 1);

  press(w, "agents.pause");
  const paused = await w.run();
  assert.deepEqual(w.runner.stops, [], "Pause agents ends no session");
  assert.equal(paused.paused, true);
  assert.equal(paused.running, 1);
  assert.match(paused.idle ?? "", /because triage and implementors are paused \(press Resume all to go on\); 1 running session finishes its step/);

  // The session finishes: its answer is settled and the item moves to its next step, which does not start.
  w.runner.end("1", "succeeded", TRIAGE_OK);
  w.clock.ms += 60_000;
  await w.run();
  assert.equal(stepAt(w.job("1")!), "implement");
  assert.equal(w.runner.requests.length, 1, "neither the next step nor a new item starts");
  assert.deepEqual(w.runner.stops, []);

  press(w, "agents.start");
  w.clock.ms += 1000;
  await w.run();
  assert.equal(w.runner.requests[1]?.role, "implement");
});

describe("each role's switch", { concurrency: 4 }, () => {
  const at = (w: World): string => new Date(w.clock.ms).toISOString();

  test("triage paused: a running triage finishes its step, no new triage starts, and the implementors go on", async () => {
    const w = world(config({ settings: { maxParallelSessions: { value: 3, reason: "test" } } }), [item("1")]);
    w.store.addUsageSample(usage(0.1, 0.1));
    await w.run();
    press(w, "triage.pause");
    w.store.put(item("2"), "sync", at(w));
    await step(w, "1", "succeeded", TRIAGE_OK);
    assert.deepEqual(roles(w), ["triage", "implement"], "the triage under way was settled; 2 gets no triage");
    assert.deepEqual(w.runner.stops, [], "pausing ends nothing");
    const idle = await w.run();
    assert.match(idle.idle ?? "", /^Nothing was started because triage is paused \(1 item waits for it\)/);
    assert.equal(idle.paused, undefined, "the other roles go on");
    press(w, "triage.start");
    w.clock.ms += 1000;
    await w.run();
    assert.deepEqual(roles(w), ["triage", "implement", "triage"]);
  });

  test("implementors paused: triages go on, no implement step starts until resumed", async () => {
    const w = world(config({ settings: { maxParallelSessions: { value: 3, reason: "test" } } }), [item("1"), item("2")]);
    w.store.addUsageSample(usage(0.1, 0.1));
    press(w, "implement.pause");
    await w.run();
    assert.deepEqual(roles(w), ["triage", "triage"]);
    const idle = await step(w, "1", "succeeded", TRIAGE_OK);
    assert.deepEqual(roles(w), ["triage", "triage"], "1's implement step waits");
    assert.equal(stepAt(w.job("1")!), "implement");
    assert.match(idle.idle ?? "", /because implementors are paused \(1 item waits for them\)/);
    assert.equal(idle.queued, 0, "a step waiting for a paused role is not work to stay awake for");
    press(w, "implement.start");
    w.clock.ms += 1000;
    await w.run();
    assert.deepEqual(roles(w), ["triage", "triage", "implement"]);
  });

  test("review paused: the review step waits while a new Item's triage starts", async () => {
    const w = world(config({ rules: STAGE1, settings: { maxParallelSessions: { value: 3, reason: "test" } } }), [item("1")]);
    w.store.addUsageSample(usage(0.1, 0.1));
    press(w, "review.pause");
    await w.run();
    await step(w, "1", "succeeded", TRIAGE_OK);
    const idle = await step(w, "1", "succeeded", IMPLEMENT_OK);
    assert.deepEqual(roles(w), ["triage", "implement"]);
    assert.equal(stepAt(w.job("1")!), "review");
    assert.match(idle.idle ?? "", /^Nothing was started because review is paused \(1 item waits for it\)/);
    w.store.put(item("2"), "sync", at(w));
    w.clock.ms += 1000;
    await w.run();
    assert.deepEqual(roles(w), ["triage", "implement", "triage"]);
    press(w, "review.start");
    w.clock.ms += 1000;
    await w.run();
    assert.deepEqual(roles(w), ["triage", "implement", "triage", "review"]);
  });

  test("a role's switch is named in the idle reason only from its level; Stop and resuming one role ends nothing of it", async () => {
    // Level 1: implementors and review do not run there, so their paused switches are not named.
    const low = world(config({ level: 1 }), []);
    press(low, "implement.pause");
    press(low, "review.pause");
    const quiet = await low.run();
    assert.equal(quiet.idle, "Nothing was started because To do is empty.");

    const w = world(config(), [item("1")]);
    await w.run();
    press(w, "stop");
    await w.run();
    assert.equal(w.runner.running(), 0, "Stop ended the triage");
    press(w, "triage.start");
    w.clock.ms += 1000;
    await w.run();
    assert.equal(w.runner.requests.at(-1)?.role, "triage");
    w.clock.ms += 1000;
    await w.run();
    assert.equal(w.runner.running(), 1, "the implementors are still stopped, but a resumed triage is not ended");
  });
});

test("after a restart nothing starts until Start agents: the loop comes up paused", async () => {
  const w = world(config(), [item("1")]);
  const timers: { run: () => void; ms: number }[] = [];
  const reports: { started: number; paused: boolean }[] = [];
  let settled: () => void = () => undefined;
  const loop = createLoop({
    store: w.store, runner: w.runner, config: fixedConfig(config()), actions: readOnlyActions,
    now: () => new Date(w.clock.ms).toISOString(),
    setTimer: (run, ms) => timers.push({ run, ms }),
    clearTimer: (handle) => void (timers[(handle as number) - 1] = { run: () => undefined, ms: -1 }),
    onTick: (report) => {
      reports.push({ started: report.started.length, paused: report.paused === true });
      settled();
    },
  });
  const fire = async () => {
    const done = new Promise<void>((resolve) => (settled = resolve));
    timers.at(-1)?.run();
    await done;
    await new Promise((resolve) => setImmediate(resolve));
  };
  // Both were started before the restart.
  assert.deepEqual([agentsState(w.store), mergeQueueState(w.store)], ["started", "started"]);
  loop.start();
  assert.deepEqual([agentsState(w.store), mergeQueueState(w.store)], ["paused", "paused"]);
  const startup = w.events("control.startup_paused");
  assert.equal(startup.length, 1);
  assert.deepEqual(startup[0]?.data, { triage: "started", implement: "started", review: "started", mergeQueue: "started", reason: "Scope Soup starts paused: press Resume on the lanes (triage, implementors, review, the merge queue) to let it work." });
  await fire();
  assert.deepEqual(reports, [{ started: 0, paused: true }]);
  assert.equal(w.runner.requests.length, 0);

  press(w, "agents.start");
  loop.refresh();
  await fire();
  assert.deepEqual(reports.at(-1), { started: 1, paused: false });
  await loop.stop();
});

test("the budget: at it nothing starts, and the event says until when", async () => {
  const w = world(config({ rules: STAGE1 }), [item("1")]);
  w.store.addUsageSample(usage(0.85, 0.1));
  const report = await w.run();
  assert.equal(w.runner.requests.length, 0);
  assert.equal(report.wakeAt, "2026-11-18T12:00:00.000Z");
  assert.deepEqual([report.running, report.queued], [0, 1]);
  assert.match(report.idle ?? "", /5-hour window is at 85 %/);
  assert.match(w.reasons("orchestrator.budget_wait")[0] ?? "", /Waiting until the reset at 2026-11-18T12:00:00.000Z/);
  // The board's cards say it for each role (#542).
  assert.deepEqual(loadSnapshot(w.store, new Date(w.clock.ms).toISOString()).budgetHeld?.triage, { resumeAt: "2026-11-18T12:00:00.000Z" });
  await w.run();
  assert.equal(w.events("orchestrator.budget_wait").length, 1);

});

test("at level 1 with the default config the stop at the 80 % budget is always on: no session starts when a window is at 80 %", async () => {
  const cfg = config({ level: 1 });
  assert.deepEqual(DEFAULT_BUDGETS, { five_hour: 0.8, seven_day: 0.8 }, "the default budget is 80 % of each window's even pace");
  const tight = world(cfg, [item("1")]);
  tight.store.addUsageSample(usage(0.85, 0.1));
  const report = await tight.run();
  assert.equal(tight.runner.requests.length, 0);
  assert.match(report.idle ?? "", /5-hour window is at 85 %/);
  const weekly = world(cfg, [item("1")]);
  weekly.store.addUsageSample(usage(0.1, 0.81));
  await weekly.run();
  assert.equal(weekly.runner.requests.length, 0);
  // With more than 20 % left the triage starts.
  const room = world(cfg, [item("1")]);
  room.store.addUsageSample(nearReset(0.79, 0.1));
  await room.run();
  assert.deepEqual(room.runner.requests.map((request) => request.role), ["triage"]);
});

test("the pace holds one session at a time too: with nothing running a session starts only at or under the pace line, or in a fresh window", async () => {
  // Half the week gone, 60 % used: under the budget, but over the pace line (40 %). Nothing starts, and the status line says why.
  const ahead = world(config({ rules: STAGE1 }), [item("1")]);
  ahead.store.addUsageSample(usage(0.1, 0.6));
  const held = await ahead.run();
  assert.equal(ahead.runner.requests.length, 0);
  assert.match(held.idle ?? "", /the weekly window is at 60 %, over its pace line \(40 % now\)/);
  // At the line it starts (the kick).
  const under = world(config({ rules: STAGE1 }), [item("1")]);
  under.store.addUsageSample(usage(0.1, 0.4));
  await under.run();
  assert.equal(under.runner.requests.length, 1);
  // A fresh window: its line starts at 0 at the reset, so a session may start while the window has had about one session's worth.
  const fresh: UsageSample = { at: new Date(T0).toISOString(), status: "allowed", windows: [{ kind: "five_hour", utilization: 0.04, resetsAt: new Date(T0 + 5 * 3600_000 - 60_000).toISOString() }, { kind: "seven_day", utilization: 0.01, resetsAt: new Date(T0 + 7 * 24 * 3600_000 - 60_000).toISOString() }] };
  const start = world(config({ rules: STAGE1 }), [item("1")]);
  start.store.addUsageSample(fresh);
  await start.run();
  assert.equal(start.runner.requests.length, 1);

  // An old file that still switches pacing on loads with a notice and changes nothing.
  const paced = world(config({ rules: { ...STAGE1, weeklyPacing: { on: true, reason: "test" } } }), [item("1")]);
  paced.store.addUsageSample(usage(0.1, 0.4));
  await paced.run();
  assert.equal(paced.runner.requests.length, 1);
});

test("the budget: an unknown reading allows one probe, not a second session", async () => {
  const w = world(config({ settings: { maxParallelSessions: { value: 3, reason: "test" } } }), [item("1"), item("2")]);
  const report = await w.run();
  assert.equal(report.started.length, 1);
  assert.match(w.reasons("orchestrator.started")[0] ?? "", /No usage reading yet; starting one session to get a reading/);
  assert.match(w.reasons("orchestrator.budget_wait")[0] ?? "", /waiting for a reading from the 1 running session/);
  w.store.addUsageSample(usage(0.1, 0.1));
  assert.equal((await w.run()).started.length, 1);
});

test("the budget: paid extra usage stops running sessions too", async () => {
  const w = world(config(), [item("1")]);
  w.store.addUsageSample(usage(0.1, 0.1));
  await w.run();
  w.store.addUsageSample(usage(0.1, 0.1, { usingOverage: true }));
  await w.run();
  assert.equal(w.runner.stops.length, 1);
  assert.match(w.reasons("orchestrator.budget_stop")[0] ?? "", /Paid extra usage.*Stopped 1 running session/);
  w.clock.ms += 5000;
  await w.run();
  assert.equal(w.runner.requests.length, 1);
});

test("dispatch order and slots: triages oldest first; the rest waits for a slot", async () => {
  const w = world(config({ settings: { maxParallelSessions: { value: 2, reason: "test" } } }), [
    item("3"), item("2", { labels: ["bug"] }), item("1"), item("4", { needsDecision: true }),
  ]);
  w.store.addUsageSample(usage(0.1, 0.1));
  const report = await w.run();
  assert.deepEqual(report.started.map((entry) => `${entry.role} ${entry.item}`), ["triage fake:work:1", "triage fake:work:2"]);
  // What the keep-awake decision reads: two running, the third item ready but without a slot.
  assert.deepEqual([report.running, report.queued, report.paused], [2, 1, undefined]);
  const again = await w.run();
  assert.equal(again.idle, "Nothing was started because 2 sessions are running; all 2 session slots are in use.");
  assert.equal(w.reasons("orchestrator.idle").at(-1), again.idle);
});

test("start picks from the whole backlog: an old inviteLabel was dropped with a notice, and every ready item is a candidate", async () => {
  const result = validateConfig({ project: "synthetic", machineName: "laptop-a", repoPath: "/srv/clone", level: 2, inviteLabel: "scopesoup", settings: { maxParallelSessions: { value: 3, reason: "test" } } }, "/srv/scopesoup");
  if (!result.ok) assert.fail(result.errors.join("\n"));
  assert.ok(result.notices.some((notice) => notice.startsWith("inviteLabel was dropped: Scope Soup picks from the whole backlog")));
  const w = world(result.config, [item("1"), item("2", { labels: ["scopesoup"] }), item("3")]);
  w.store.addUsageSample(usage(0.1, 0.1));
  assert.deepEqual((await w.run()).started.map((entry) => entry.item), ["fake:work:1", "fake:work:2", "fake:work:3"]);
  const jobs = { [refKey(ref("1"))]: ({ item: ref("1"), at: atStep("implement") } as unknown as Job) };
  const { ready, held } = readyItems([item("1"), item("2")], [], jobs, new Date(T0).toISOString());
  assert.deepEqual([ready.map((each) => each.ref.id), held.map((entry) => `${entry.item.ref.id}: ${entry.reason}`)], [["2"], ["1: already in work (implement)"]]);
});

test("nothing to do says why", async () => {
  const w = world(config(), [item("1", { needsDecision: true }), item("2", { blockedBy: [ref("1")] })]);
  const report = await w.run();
  assert.equal(report.idle, "Nothing was started because no item is ready (2 held: 1 waits for a decision by a person, 2 blocked by 1).");
  await w.run();
  assert.equal(w.events("orchestrator.idle").length, 1);
  assert.equal((await world(config()).run()).idle, "Nothing was started because To do is empty.");
  assert.equal(w.store.getValue("orchestrator.idle_reason"), report.idle, "the board reads the reason from the store");
});

test("a parent whose last open child closes gets the same event as one whose blocker closes (#386)", async () => {
  const w = world(config(), [item("1", { openChildren: 1, children: 1 }), item("2", { needsDecision: true, parent: ref("1") })]);
  await w.run();
  assert.equal(w.events("orchestrator.unblocked").length, 0);
  w.store.put(item("2", { state: "done", parent: ref("1") }), "sync", new Date(w.clock.ms).toISOString());
  await w.run();
  assert.match(w.reasons("orchestrator.unblocked")[0] ?? "", /1 waited for 2: 2 is done\. Nothing blocks it now\./);
});

test("an Item whose blocker closes gets an event about it, once; a quiet tick writes none (#255)", async () => {
  const w = world(config(), [item("1", { needsDecision: true }), item("2", { blockedBy: [ref("1")] })]);
  await w.run();
  await w.run();
  assert.equal(w.events("orchestrator.unblocked").length, 0);
  w.store.put(item("1", { state: "done" }), "sync", new Date(w.clock.ms).toISOString());
  await w.run();
  assert.match(w.reasons("orchestrator.unblocked")[0] ?? "", /2 waited for 1: 1 is done\. Nothing blocks it now\./);
  const written = (): number => w.store.eventsAfter(0, 10_000).filter((each) => !each.kind.startsWith("work.")).length;
  const before = written();
  await w.run();
  assert.equal(written() - before, 1, "only the idle line, which says something new now");
  const again = written();
  await w.run();
  assert.equal(written(), again);
  assert.equal(w.events("orchestrator.unblocked").length, 1);
  // The blocker reopened: the Item waits again, and that is said too.
  w.store.put(item("1", { needsDecision: true }), "sync", new Date(w.clock.ms).toISOString());
  await w.run();
  assert.match(w.reasons("orchestrator.blocked_by")[0] ?? "", /2 waits for 1\./);
  await w.run();
  assert.equal(w.events("orchestrator.blocked_by").length, 1);
});

test("the idle reason is emptied once something starts", async () => {
  const w = world(config(), [item("1", { blockedBy: [ref("9")] })]);
  await w.run();
  assert.match(w.store.getValue("orchestrator.idle_reason") ?? "", /^Nothing was started because/);
  const started = world(config(), [item("1")]);
  started.store.setValue("orchestrator.idle_reason", "old");
  await started.run();
  assert.equal(started.store.getValue("orchestrator.idle_reason"), "");
});

test("the triage-to-implement handover writes a store event at once, so a board that reloads on events follows it", async () => {
  const w = world(config({ rules: STAGE1 }), [item("1", { body: "Do the thing.", verification: "pnpm test" })]);
  w.store.addUsageSample(usage(0.1, 0.1));
  await w.run();
  const seen: { kind: string; subject?: string; next?: unknown; step?: string }[] = [];
  w.store.onEvent((event) => seen.push({ kind: event.kind, subject: event.subject, next: (event.data as { next?: unknown } | null)?.next, step: stepAt(w.job("1")!) }));
  w.runner.end("1", "succeeded", TRIAGE_OK);
  await w.run();
  // The delay before implement starts is no reason to wait for a poll: the handover itself is an event, and the job it describes is already saved.
  assert.deepEqual(seen.filter((event) => event.kind === "orchestrator.step"), [{ kind: "orchestrator.step", subject: refKey(ref("1")), next: "implement", step: "implement" }]);
  assert.equal(w.runner.requests.length, 1);
});

test("the job cycle: triage, implement, review, the implementor resumed with the findings, review, then merged by the session; nothing waits for an Approve", async () => {
  const w = world(config({ rules: STAGE1 }), [item("1", { body: "Do the thing.", verification: "pnpm test" })]);
  w.claims = true;
  w.store.addUsageSample(usage(0.1, 0.1));
  w.runner.paths = ["src/a.ts", "apps/api/migrations/0007_x.sql"];

  await w.run();
  assert.equal(w.runner.requests[0]?.role, "triage");
  assert.equal(w.runner.requests[0]?.branch, "scopesoup/1");
  assert.equal(w.runner.requests[0]?.vars.itemBody, "Do the thing.");

  // The next step waits out the one-second continuation delay.
  w.runner.end("1", "succeeded", TRIAGE_OK);
  const between = await w.run();
  assert.equal(between.started.length, 0);
  assert.equal(between.wakeAt, new Date(T0 + 1000).toISOString());
  assert.match(between.idle ?? "", /1 waits until \d\d:\d\d before its implement step/, "a time as the board words it, not a timestamp (#522)");
  w.clock.ms += 1000;
  await w.run();
  assert.equal(w.runner.requests[1]?.role, "implement");

  await step(w, "1", "succeeded", IMPLEMENT_OK);
  assert.equal(w.runner.requests[2]?.role, "review");
  assert.equal(w.job("1")?.agentSession, "agent-s2");

  // A changes verdict resumes the implementor's own agent session with only the findings.
  await step(w, "1", "succeeded", REVIEW_CHANGES);
  assert.equal(w.runner.requests[3]?.role, "implement");
  assert.equal(w.runner.requests[3]?.resume, "agent-s2");
  assert.equal(w.runner.requests[3]?.message, "The reviewer asked for these changes:\n- [must] src/a.ts: Off by one.\nFix them and commit. Answer as before.");

  await step(w, "1", "succeeded", { done: true, summary: "Fixed." });
  assert.equal(w.runner.requests[4]?.role, "review");

  // The approval resumes the implementor's own session to merge it.
  await step(w, "1", "succeeded", REVIEW_OK);
  assert.equal(w.runner.requests[5]?.role, "implement");
  assert.equal(w.runner.requests[5]?.resume, "agent-s4");
  assert.equal(w.runner.requests[5]?.message, "Approved. Merge now as CLAUDE.md says. Answer as before.");
  await step(w, "1", "succeeded", { done: true, summary: "Merged." });
  assert.equal(w.runner.requests.length, 6);
  // A change that touches a migration does not wait for an answer any more: the session merged it, and it is done.
  const job = w.job("1");
  assert.equal(parkedOf(job)?.as, "queued");
  assert.equal(shaOf(job), HEAD);
  assert.equal(w.reasons("orchestrator.waiting_person").length, 0);
  assert.match(w.reasons("orchestrator.merged")[0] ?? "", /scopesoup\/1 is merged: origin\/main at 2222222 contains its head 3333333\. The implementing session merged it/);
  assert.deepEqual(w.closes, [`1 ${HEAD} -`]);
  assert.ok(w.calls.some((call) => call.startsWith("appendLog 1 merged")), w.calls.join("\n"));
  assert.equal(w.calls.filter((call) => call.startsWith("answerTurn")).length, 0);
  for (const event of w.events()) assert.ok((event.data as { reason: string }).reason.length > 10, event.kind);

  // A finished job is not picked again.
  w.clock.ms += 3600_000;
  await w.run();
  assert.equal(w.runner.requests.length, 6);
});

test("level 2: Scope Soup's claim is released once the implementing session merged", async () => {
  const w = world(config({}), [item("1")]);
  w.claims = true;
  w.store.addUsageSample(usage(0.1, 0.1));
  await w.run();
  await step(w, "1", "succeeded", TRIAGE_OK);
  assert.ok(!w.calls.includes("release 1"));
  await step(w, "1", "succeeded", IMPLEMENT_OK);
  assert.equal(shaOf(w.job("1")), HEAD);
  assert.equal(w.calls.filter((call) => call === "release 1").length, 1);
  assert.ok(w.hostWrites.includes("release 1 merged on main as 3333333"), w.hostWrites.join(" | "));
});

async function toHandOver(w: World): Promise<void> {
  w.store.addUsageSample(usage(0.1, 0.1));
  await w.run();
  await step(w, "1", "succeeded", TRIAGE_OK);
  await step(w, "1", "succeeded", IMPLEMENT_OK);
  await step(w, "1", "succeeded", REVIEW_OK);
  // Below level 4 an approval resumes the implementor to merge it.
  if (mergeApproved(w.job("1")!)) await step(w, "1", "succeeded", IMPLEMENT_OK);
}

test("a child added while the parent's implement step runs holds its review until the child is done (#243, #386)", async () => {
  const w = world(config({ level: 3 }), [item("1")]);
  w.store.addUsageSample(usage(0.1, 0.1));
  await w.run();
  await step(w, "1", "succeeded", TRIAGE_OK);
  assert.equal(w.runner.requests.at(-1)?.role, "implement");
  // A person adds a child while the implementor works: the session goes on, and its next step waits.
  w.store.put(item("2", { parent: ref("1"), backlog: true }), "sync", new Date(w.clock.ms).toISOString());
  await step(w, "1", "succeeded", IMPLEMENT_OK);
  assert.equal(stepAt(w.job("1")!), "review");
  assert.deepEqual(w.runner.requests.map((request) => request.role), ["triage", "implement"]);
  // Done: the review starts.
  w.store.put(item("2", { parent: ref("1"), state: "done" }), "sync", new Date(w.clock.ms).toISOString());
  w.clock.ms += 1000;
  await w.run();
  assert.equal(w.runner.requests.at(-1)?.role, "review");
});

test("a session that said done but did not merge and named no pull request: a person is told where the branch is; nothing is lost or merged", async () => {
  const w = world(config({ rules: STAGE1 }), [item("1")]);
  w.runner.merges = false;
  await toHandOver(w);
  assert.equal(parkedOf(w.job("1"))?.as, "escalated");
  assert.equal(parkedOf(w.job("1"))?.retry, "hand-over");
  assert.deepEqual(w.calls.filter((call) => call.startsWith("answerTurn")), ["answerTurn 1 escalation"]);
  const said = w.reasons("orchestrator.escalated")[0] ?? "";
  assert.match(said, /does not contain scopesoup\/1/);
  assert.match(said, /no pull request/);
  // Nothing pushes it here (claims are not shared), and the remote does not have it.
  assert.match(said, /origin did not have the work, which was only on laptop-a, in the clone [^ ]*clone\. To get it merged, first, on laptop-a, run: git -C "[^"]*clone" push origin scopesoup\/1 Then open a pull request/);
  assert.equal(w.reasons("orchestrator.merged").length, 0);
  assert.equal(w.reasons("orchestrator.handed_over").length, 0);
});

test("the escalation of a branch not merged says where the branch is: on the remote, only on this machine, or not known (#598)", async () => {
  const told = async (set: (w: World) => void) => {
    const w = world(config({ rules: STAGE1 }), [item("1")]);
    w.runner.merges = false;
    set(w);
    await toHandOver(w);
    assert.equal(parkedOf(w.job("1"))?.as, "escalated");
    const said = w.reasons("orchestrator.escalated")[0] ?? "";
    // The host is told the same words, which every machine's board shows.
    assert.ok(w.hostWrites.some((text) => text.includes(said)), said);
    return { w, said: said.slice(said.indexOf("The change is not lost: ")) };
  };

  // Scope Soup pushes it before a person is told, so no path of this machine is named.
  const shared = await told((w) => { w.claims = true; });
  assert.ok(shared.w.runner.saved.includes("push scopesoup/1"));
  assert.match(shared.said, /^The change is not lost: scopesoup\/1 is on origin\. To get it merged, open a pull request from it, or merge it by hand\. Answer here/);
  assert.equal(shared.w.job("1")?.unpushed, undefined);
  assert.ok(shared.w.runner.released.length > 0, "its worktree is free");

  // A hook refuses the commit: the push is owed, the words name the machine, and that a push alone would leave something behind.
  const failing = await told((w) => { w.claims = true; w.runner.saveFails = true; });
  assert.match(failing.said, /origin did not have the work, which was only on laptop-a, in the clone \S+\. Some of it is not committed, as the commit was refused: commit it there first\. Scope Soup there tries again to push it\. To get it merged, first, on laptop-a, run: git -C/);
  assert.ok(failing.w.job("1")?.unpushed);
  assert.equal(failing.w.runner.attempts, 2, "once in the tick that parks it, and once in the one after");

  // The remote stopped answering at the push: what it has is not known.
  const gone = await told((w) => { w.claims = true; w.runner.pushBranch = async () => { throw new Error("no route to host"); }; w.runner.remoteUnread = true; });
  assert.match(gone.said, /Whether it is on origin too could not be read when this was written\. Scope Soup there tries again/);
  assert.doesNotMatch(gone.said, /did not have|commit was refused/);

  // Another machine pushed commits that conflict: the remote has the branch, and a plain push of this one is refused.
  const apart = await told((w) => {
    w.claims = true;
    w.runner.pushBranch = async () => { throw new MergeConflict("origin's scopesoup/1 has commits this one lacks"); };
    w.runner.pushedHead = async () => "9".repeat(40);
  });
  assert.match(apart.said, /origin had commits on scopesoup\/1 that the work on laptop-a, in the clone \S+, does not have, so a plain push of it is refused\. To get it merged, bring the two together there/);
  assert.doesNotMatch(apart.said, /git -C|tries again/);

  // Nothing pushes it (singleplayer), but the session did.
  const byHand = await told((w) => { w.runner.aheadOfRemote = false; });
  assert.match(byHand.said, /scopesoup\/1 is on origin\./);
  assert.deepEqual(byHand.w.runner.saved, []);

  const unread = await told((w) => { w.runner.remoteUnread = true; });
  assert.match(unread.said, /The branch is on laptop-a, in the clone \S+\. Whether it is on origin too could not be read/);
});

test("a failed setup parks the Item for a person with the setup's reason, not counted as a failed attempt; its output never reaches the host", async () => {
  const w = world(config({ level: 2 }), [item("1")]);
  w.store.addUsageSample(usage(0.1, 0.1));
  await w.run();
  await step(w, "1", "succeeded", TRIAGE_OK);
  assert.equal(w.runner.requests.at(-1)?.role, "implement");
  // The session's own reason (local: the board's Item page shows it) has the end of the output, which may hold a secret.
  w.runner.end("1", "failed", undefined, {
    endReason: "Setup failed in /srv/ws/slot-1 (it has not run in this folder yet), so no implement session started. The setup exited with code 1. The end of its output:\nAPI_TOKEN=synthetic-leaked-value",
    setupFailed: true, setupOutcome: "exit 1", cwd: "/srv/ws/slot-1",
  });
  await w.run();
  const job = w.job("1");
  assert.equal(parkedOf(job)?.as, "escalated");
  assert.equal(job?.failures, 0);
  assert.equal(parkedOf(job)?.reason, "Setup failed in /srv/ws/slot-1 (exit 1); the output is on Scope Soup's board on laptop-a. This is the project's setup, not the agent's work, and it is not counted as a failed attempt. Fix the setup (setupCommand on the Settings page, or the setup script it runs) and answer here to try again.");
  assert.equal(w.reasons("orchestrator.retry_scheduled").length, 0);
  assert.ok(w.calls.includes("answerTurn 1 escalation"));
  // What went to the host: a person's turn, the question and the session line in the item's log. None carries the output.
  const written = w.hostWrites.join("\n");
  assert.match(written, /answerTurn 1 escalation Setup failed in \/srv\/ws\/slot-1 \(exit 1\); the output is on Scope Soup's board on laptop-a\./);
  assert.match(written, /appendLog 1 session .*Setup failed in \/srv\/ws\/slot-1 \(exit 1\); the output is on Scope Soup's board on laptop-a\./);
  assert.equal(written.includes("synthetic-leaked-value"), false);
  assert.equal(written.includes("The end of its output"), false);
});

test("a session that opened a pull request instead of merging is handed over with the link, in Your turn", async () => {
  const w = world(config({ level: 2 }), [item("1")]);
  w.runner.merges = false;
  w.store.addUsageSample(usage(0.1, 0.1));
  await w.run();
  await step(w, "1", "succeeded", TRIAGE_OK);
  await step(w, "1", "succeeded", { ...IMPLEMENT_OK, mergedAs: "https://git.example.invalid/team/project/pull/7" });
  assert.equal(parkedOf(w.job("1"))?.as, "handed-over");
  assert.match(w.reasons("orchestrator.handed_over")[0] ?? "", /opened a pull request instead of merging: https:\/\/git\.example\.invalid\/team\/project\/pull\/7/);
  const board = buildBoard(loadSnapshot(w.store, new Date().toISOString()), new Date(w.clock.ms));
  assert.deepEqual(board.yourTurn.map((card) => [card.key, card.actor]), [[refKey(ref("1")), "anyone"]]);
  assert.match(board.yourTurn[0]?.reason ?? "", /^Merge branch scopesoup\/1: handed over to you/);
});

test("pool workspaces: a branch the session did not merge is named in the pool's clones, not one path", async () => {
  const w = world(config({ rules: STAGE1, workspaces: { kind: "pool", paths: ["/pool/one", "/pool/two"] } }), [item("1")]);
  w.runner.merges = false;
  await toHandOver(w);
  assert.equal(parkedOf(w.job("1"))?.as, "escalated");
  const said = w.reasons("orchestrator.escalated")[0] ?? "";
  assert.match(said, /no pull request/);
  assert.match(said, /in one of the pool's clones/);
  assert.match(said, /git push origin scopesoup\/1/);
  assert.doesNotMatch(said, /git -C/);
});

test("a released failed hand-over starts over when the branch is gone", async () => {
  const w = world(config(QUEUE), [item("1")]);
  const queue = fakeQueue();
  (queue as unknown as { failWith: string }).failWith = "the remote is not the configured repository";
  w.queue = queue;
  await toHandOver(w);
  assert.equal(parkedOf(w.job("1"))?.retry, "hand-over");
  w.runner.changedPaths = async () => {
    throw new Error("unknown revision");
  };
  releaseJob(w.store, ref("1"), "Ada", new Date(w.clock.ms).toISOString(), "Try again.");
  answerInLog(w, "1", "Try again.");
  await w.run();
  assert.equal(w.runner.requests.at(-1)?.role, "triage");
  assert.equal(stepAt(w.job("1")!), "triage");
});

test("triage that finds a decision, or an item that is not ready, goes to a person", async () => {
  const w = world(config({ settings: { maxParallelSessions: { value: 3, reason: "test" } } }), [item("1"), item("2"), item("3")]);
  w.store.addUsageSample(usage(0.1, 0.1));
  await w.run();
  w.runner.end("1", "succeeded", { ...TRIAGE_OK, questions: [{ question: "Round up or down?", options: ["up", "down"], recommendation: "down" }] });
  w.runner.end("2", "succeeded", { ...TRIAGE_OK, ready: false, notReadyReason: "No acceptance criteria." });
  w.runner.end("3", "succeeded", { ...TRIAGE_OK, size: "large" });
  await w.run();
  assert.equal(w.reasons("orchestrator.needs_decision")[0], "Round up or down? Options: up | down. Recommended: down.");
  assert.deepEqual(w.reasons("orchestrator.not_ready"), ["Triage: not ready. No acceptance criteria.", "Triage: too large for one change (large means a story), and it proposed no split. Split it into smaller Items first, or answer here to have triage propose the split."]);
  // Both are triage's verdicts, which a person may overrule with Implement anyway (#159).
  assert.deepEqual([parkedOf(w.job("2"))?.verdict, parkedOf(w.job("3"))?.verdict], [true, true]);
  assert.deepEqual(w.calls, ["answerTurn 1 decision", "answerTurn 2 not-ready", "answerTurn 3 not-ready"]);
  // In the item's log: the question with its options and why the item parked, then the session, with no next step.
  assert.equal(w.lines[0], '1 question {"question":"Round up or down?","options":["up","down"],"recommendation":"down","parked":"needs-decision","set":"1@2026-11-18T10:00:00.000Z"}');
  assert.match(w.lines[1] ?? "", /^1 session \{"role":"triage","model":"model-of-triage","outcome":"succeeded",/);
  // The session line says how many questions it asked.
  assert.match(w.lines[1] ?? "", /"summary":"Ready, small\. 1 question for a person\."/);
  assert.doesNotMatch(w.lines[1] ?? "", /"next"/);
  assert.match(w.lines[2] ?? "", /^2 question \{"question":"Triage: not ready\. No acceptance criteria\.","parked":"not-ready","set":"1@[^"]+"\}$/);
  // The triage's verdict in words, `ready`, and the session's id, which links the step to its cost, stream and chat.
  assert.match(w.lines[1] ?? "", /"summary":"Ready, small\. 1 question for a person\.".*"sessionId":"s1".*"ready":true/);
  assert.match(w.lines[3] ?? "", /^2 session .*"summary":"Not ready, small\. No acceptance criteria\.".*"sessionId":"s2".*"ready":false/);
  w.clock.ms += 60_000;
  await w.run();
  assert.equal(w.runner.requests.length, 3);
});

test("a session line carries the session's id and its cost, rounded to a hundredth of a cent", async () => {
  const w = world(config(), [item("1")]);
  w.store.addUsageSample(usage(0.1, 0.1));
  await w.run();
  w.runner.end("1", "succeeded", TRIAGE_OK, { costUsd: 0.123456 });
  await w.run();
  assert.equal(w.lines.length, 1);
  assert.match(w.lines[0]!, /^1 session \{"role":"triage",.*"summary":"Ready, small\.",.*"sessionId":"s1","costUsd":0\.1235,"ready":true,"paths":\["src\/a\.ts"\],"next":"implement"/);
});

test("triage that finds three decisions keeps all three, writes one question each and says three wait", async () => {
  const w = world(config(), [item("1")]);
  w.store.addUsageSample(usage(0.1, 0.1));
  await w.run();
  const decisions = ["Round up or down?", "Which currency?", "Keep the old format?"].map((question) => ({ question, options: ["a", "b"], recommendation: "a" }));
  w.runner.end("1", "succeeded", { ...TRIAGE_OK, questions: decisions });
  await w.run();
  assert.equal(w.job("1")?.triage?.decisions?.length, 3);
  assert.deepEqual(w.job("1")?.triage?.decisions?.map((d) => d.question), decisions.map((d) => d.question));
  assert.equal(parkedOf(w.job("1"))?.as, "needs-decision");
  assert.match(w.reasons("orchestrator.needs_decision")[0] ?? "", /^Triage found 3 decisions for a person/);
  assert.equal(w.lines.filter((line) => line.startsWith("1 question ")).length, 3);
});

test("decisions with a blank question are not counted: not in the reason, the log, the job's questions or the single decision", async () => {
  const w = world(config(), [item("1"), item("2")]);
  w.store.addUsageSample(usage(0.1, 0.1));
  await w.run();
  const blank = { question: "  ", options: ["a"], recommendation: "a" };
  const two = [blank, { question: "Round up or down?", options: ["a", "b"], recommendation: "a" }, blank, { question: "Which currency?", options: ["a", "b"], recommendation: "a" }];
  w.runner.end("1", "succeeded", { ...TRIAGE_OK, questions: two });
  await w.run();
  assert.equal(w.job("1")?.triage?.decisions?.length, 2);
  assert.equal(w.job("1")?.triage?.decisions?.[0]?.question, "Round up or down?");
  assert.equal(jobQuestions(w.job("1")!).length, 2);
  assert.match(w.reasons("orchestrator.needs_decision").find((reason) => reason.startsWith("Triage found")) ?? "", /^Triage found 2 decisions for a person before the work can start: 1\. Round up or down\? 2\. Which currency\?$/);
  assert.equal(w.lines.filter((line) => line.startsWith("1 question ")).length, 2);
  // One real question among blanks is a single question, asked as before.
  if (!w.runner.requests.some((request) => request.vars.itemId === "2")) await w.run();
  w.runner.end("2", "succeeded", { ...TRIAGE_OK, questions: [blank, { question: "Keep the old format?", options: ["a", "b"], recommendation: "a" }] });
  await w.run();
  assert.deepEqual(jobQuestions(w.job("2")!), []);
  assert.equal(w.job("2")?.triage?.decisions?.[0]?.question, "Keep the old format?");
  assert.equal(w.lines.filter((line) => line.startsWith("2 question ")).length, 1);
});

test("two open questions from triage: the first answer leaves the item parked, the second picks it up, and the next session gets both", async () => {
  const w = world(config(), [item("1")]);
  w.store.addUsageSample(usage(0.1, 0.1));
  await w.run();
  const decisions = ["Round up or down?", "Which currency?"].map((question) => ({ question, options: ["a", "b"], recommendation: "a" }));
  w.runner.end("1", "succeeded", { ...TRIAGE_OK, questions: decisions });
  await w.run();
  assert.equal(jobQuestions(w.job("1")!).length, 2);
  const answer = (index: number, text: string) => {
    const at = new Date(w.clock.ms).toISOString();
    return w.store.tx(() => {
      addAnswer(w.store, { subject: ref("1"), answer: text, by: "Ada", at, question: decisions[index]!.question });
      return answerQuestion(w.store, ref("1"), index, text, "Ada", at);
    });
  };
  w.clock.ms += 1000;
  assert.deepEqual(answer(0, "Round down."), { released: false, open: 1 });
  answerInLog(w, "1", "Round down.", "Round up or down?");
  w.clock.ms += 60_000;
  await w.run();
  assert.equal(parkedOf(w.job("1"))?.as, "needs-decision", "still waits for the second answer");
  assert.equal(w.runner.requests.length, 1, "no session starts on one answer");
  assert.deepEqual(answer(1, "Swedish kronor."), { released: true, open: 0 });
  answerInLog(w, "1", "Swedish kronor.");
  w.clock.ms += 60_000;
  await w.run();
  assert.equal(w.runner.requests.length, 2);
  assert.equal(w.runner.requests[1]?.role, "triage");
  // The triage's session line is in the log: the answers given since it show in the earlier block (#176).
  assert.match(w.runner.requests[1]?.vars.history ?? "", /A person answered "Round up or down\?": Round down\.\nA person answered "Which currency\?": Swedish kronor\./);
});

test("an implementer that stops for a decision is not retried", async () => {
  const w = world(config(), [item("1")]);
  await w.run();
  await step(w, "1", "succeeded", TRIAGE_OK);
  await step(w, "1", "succeeded", { ...IMPLEMENT_OK, done: false, summary: "Which currency?" });
  assert.equal(parkedOf(w.job("1"))?.as, "needs-decision");
  assert.equal(w.reasons("orchestrator.needs_decision")[0], "The implementer stopped: Which currency?");
});

test("an implementer that stopped after a refused command is escalated, not put to a person as a decision", async () => {
  const w = world(config(), [item("1")]);
  await w.run();
  await step(w, "1", "succeeded", TRIAGE_OK);
  // The refusal is read from the session's result (permission denials), not from the answer.
  await step(w, "1", "succeeded", { ...IMPLEMENT_OK, done: false, summary: "I could not run node." }, { denied: ["node -e \"1\""] });
  assert.equal(parkedOf(w.job("1"))?.as, "escalated");
  assert.match(w.reasons("orchestrator.escalated")[0] ?? "", /tool was refused: node -e "1"\. Add the command to allowedTools of the implement role .* answer here to try again/);
  assert.equal(w.reasons("orchestrator.needs_decision").length, 0);
  assert.deepEqual(w.calls, ["answerTurn 1 escalation"]);
});

test("a refused git commit with $(...) in a role that allows git is a refused shape, not a missing program", async () => {
  const w = world(config({ roles: { implement: { allowedTools: ["Read", "Bash(git *)"] } } }), [item("1")]);
  await w.run();
  await step(w, "1", "succeeded", TRIAGE_OK);
  await step(w, "1", "succeeded", { ...IMPLEMENT_OK, done: false, summary: "The commit was refused." }, { denied: ['git commit -m "$(cat <<EOF ...)"'] });
  const text = w.reasons("orchestrator.escalated")[0] ?? "";
  assert.match(text, /`git` is already allowed for the implement role, so what was refused was the shape of the command/);
  assert.match(text, /git commit -F/);
  assert.doesNotMatch(text, /Add the command to allowedTools/);
});

test("a refused pnpm exec is not allowed because pnpm check is", async () => {
  const w = world(config({ roles: { implement: { allowedTools: ["Read", "Bash(pnpm check*)"] } } }), [item("1")]);
  await w.run();
  await step(w, "1", "succeeded", TRIAGE_OK);
  await step(w, "1", "succeeded", { ...IMPLEMENT_OK, done: false, summary: "Stopped." }, { denied: ['pnpm exec node -e "1"'] });
  const text = w.reasons("orchestrator.escalated")[0] ?? "";
  assert.match(text, /Add the command to allowedTools of the implement role/);
  assert.doesNotMatch(text, /shape of the command/);
});

test("a triage answer with markup in a string is retried and the failure carries the raw answer", async () => {
  const w = world(config(), [item("1")]);
  w.store.addUsageSample(usage(0.1, 0.1));
  await w.run();
  // Markup that is not whole `<parameter>` blocks: nothing can be taken out of it.
  const broken = { ...TRIAGE_OK, ready: false, riskReason: "r</notReadyReason>\nSize is large" };
  w.runner.end("1", "succeeded", broken);
  await w.run();
  assert.equal(parkedOf(w.job("1")), undefined);
  const reason = w.reasons("orchestrator.retry_scheduled")[0] ?? "";
  assert.match(reason, /triage step failed \(1 of 3\)/);
  assert.match(reason, /The answer was: .*notReadyReason/);
  w.clock.ms += 10_000;
  await w.run();
  assert.equal(w.runner.requests[1]?.attempt, 2);
});

test("failures are retried with backoff, then escalated to a person", async () => {
  const w = world(config(), [item("1")]);
  w.store.addUsageSample(usage(0.1, 0.1));
  await w.run();

  w.runner.end("1", "failed", undefined, { endReason: "The agent exited with code 3 and no result." });
  const first = await w.run();
  assert.equal(first.wakeAt, new Date(T0 + 10_000).toISOString());
  assert.match(w.reasons("orchestrator.retry_scheduled")[0] ?? "", /triage step failed \(1 of 3\): The agent exited with code 3 and no result\. Trying again in 10 s/);
  w.clock.ms += 9000;
  assert.equal((await w.run()).started.length, 0);
  w.clock.ms += 1000;
  await w.run();
  assert.equal(w.runner.requests[1]?.attempt, 2);
  assert.equal(w.runner.requests[1]?.resume, undefined);

  w.runner.end("1", "stalled", undefined, { endReason: "Stalled: no event for 5 minutes. Killed." });
  await w.run();
  assert.match(w.reasons("orchestrator.retry_scheduled")[1] ?? "", /\(2 of 3\).*Trying again in 20 s/);
  w.clock.ms += 20_000;
  await w.run();
  assert.equal(w.runner.requests[2]?.attempt, 3);

  // An answer of the wrong shape is a failure too.
  w.runner.end("1", "succeeded", { ready: "yes" });
  await w.run();
  assert.equal(parkedOf(w.job("1"))?.as, "escalated");
  assert.match(w.reasons("orchestrator.escalated")[0] ?? "", /triage step failed 3 times; the limit is 3\. Last failure: The triage answer does not have the expected shape/);
  assert.deepEqual(w.calls, ["answerTurn 1 escalation"]);
  w.clock.ms += 3600_000;
  await w.run();
  assert.equal(w.runner.requests.length, 3);
});

test("a success resets the failure count for the next step", async () => {
  const w = world(config(), [item("1")]);
  await w.run();
  w.runner.end("1", "failed");
  await w.run();
  w.clock.ms += 10_000;
  await w.run();
  await step(w, "1", "succeeded", TRIAGE_OK);
  assert.equal(w.runner.requests.at(-1)?.role, "implement");
  assert.equal(w.runner.requests.at(-1)?.attempt, 1);
});

test("review rounds are bounded", async () => {
  const w = world(config({ rules: STAGE1, settings: { persistence: { value: 2, reason: "test" } } }), [item("1")]);
  w.store.addUsageSample(usage(0.1, 0.1));
  await w.run();
  await step(w, "1", "succeeded", TRIAGE_OK);
  await step(w, "1", "succeeded", IMPLEMENT_OK);
  await step(w, "1", "succeeded", REVIEW_CHANGES);
  await step(w, "1", "succeeded", { done: true, summary: "Tried." });
  await step(w, "1", "succeeded", REVIEW_CHANGES);
  assert.equal(parkedOf(w.job("1"))?.as, "escalated");
  assert.match(w.reasons("orchestrator.escalated")[0] ?? "", /still asks for changes after 1 round back to the implementor; the limit is 1\. Open findings: Off by one\./);
  assert.deepEqual(w.runner.requests.map((request) => request.role), ["triage", "implement", "review", "implement", "review"]);
});

// --- review rounds ---

/** Level 3 with fix rounds to spare (persistence 4: four rounds), up to the first review's start. */
async function toReview(paths: string[], triage: Record<string, unknown> = TRIAGE_OK, extra: Record<string, unknown> = {}): Promise<World> {
  const w = world(config({ rules: STAGE1, settings: { persistence: { value: 4, reason: "test" } }, ...extra }), [item("1")]);
  w.store.addUsageSample(usage(0.1, 0.1));
  w.runner.paths = paths;
  await w.run();
  await step(w, "1", "succeeded", triage);
  await step(w, "1", "succeeded", IMPLEMENT_OK);
  return w;
}

const musts = (...texts: string[]) => ({ verdict: "changes", findings: texts.map((text) => ({ severity: "must", text })) });

test("review rounds go on to the limit whatever the review finds: other findings each time, more of them, or the same one again", async () => {
  const w = await toReview(["src/a.ts"]);
  for (const found of [musts("Off by one."), musts("Wrong time zone.", "Name is unclear."), musts("Name is unclear."), musts("Name is unclear.")]) {
    await step(w, "1", "succeeded", found);
    assert.deepEqual([parkedOf(w.job("1")), roles(w).at(-1)], [undefined, "implement"]);
    await step(w, "1", "succeeded", { done: true, summary: "Fixed." });
  }
  await step(w, "1", "succeeded", musts("No test."));
  assert.deepEqual([parkedOf(w.job("1"))?.as, w.job("1")?.fixRounds], ["escalated", 4]);
  assert.match(w.reasons("orchestrator.escalated")[0] ?? "", /^The review still asks for changes after 4 rounds back to the implementor; the limit is 4\. Open findings: No test\./);
});

test("should findings with review.shouldFindings \"fix\" (the default): back to the implementor once, not counted as a round; what is left after it becomes a draft", async () => {
  const w = await toReview(["src/a.ts"]);
  const approve = { verdict: "approve", findings: [{ severity: "should", file: "src/a.ts", text: "Name the helper after what it returns." }] };
  await step(w, "1", "succeeded", approve);
  assert.deepEqual([mergeApproved(w.job("1")!), w.job("1")?.fixRounds, roles(w).at(-1)], [false, 0, "implement"]);
  assert.match(w.job("1")?.resumeWith ?? "", /^The reviewer approves, and asks for these smaller changes before the merge:\n- \[should\] src\/a\.ts: Name the helper/);
  assert.deepEqual(draftItemsOf(w.store), []);
  w.runner.headSha = "4".repeat(40);
  await step(w, "1", "succeeded", { done: true, summary: "Renamed." });
  assert.equal(roles(w).at(-1), "review");
  // The second approval still says it: the merge goes on, and it becomes one draft.
  await step(w, "1", "succeeded", approve);
  assert.deepEqual([mergeApproved(w.job("1")!), w.job("1")?.fixRounds, parkedOf(w.job("1"))], [true, 0, undefined]);
  const drafts = draftItemsOf(w.store);
  assert.deepEqual(drafts.map((each) => [each.from.id, each.role, each.title]), [["1", "reviewer", "Follow-ups from the review of #1 (Item 1)"]]);
  assert.equal(w.events("orchestrator.escalated").length, 0);
});

test("a round for should findings that commits nothing is not \"nothing to change\": the approved change goes on to the merge and they become a draft", async () => {
  const w = await toReview(["src/a.ts"]);
  w.runner.commitsAhead = async () => 0;
  await step(w, "1", "succeeded", { verdict: "approve", findings: [{ severity: "should", text: "Shorter name." }] });
  assert.equal(roles(w).at(-1), "implement");
  await step(w, "1", "succeeded", { done: true, summary: "The name is fine as it is." });
  assert.deepEqual([parkedOf(w.job("1")), mergeApproved(w.job("1")!), shouldRoundOf(w.job("1")!), roles(w).at(-1)], [undefined, true, false, "implement"]);
  assert.equal(w.runner.requests.filter((request) => request.role === "review").length, 1, "not reviewed again");
  assert.deepEqual(draftItemsOf(w.store).map((each) => each.title), ["Follow-ups from the review of #1 (Item 1)"]);
  assert.equal(w.events("orchestrator.escalated").length, 0);
});

test("should findings with review.shouldFindings \"draft\": the change merges and they become one draft, filed once; no should finding files nothing", async () => {
  const w = await toReview(["src/a.ts"], TRIAGE_OK, { review: { shouldFindings: "draft" } });
  await step(w, "1", "succeeded", { verdict: "approve", findings: [{ severity: "should", file: "src/a.ts", text: "Name the helper @bob likes; fixes #8." }, { severity: "should", text: "Add a test for the empty list." }] });
  assert.deepEqual([mergeApproved(w.job("1")!), roles(w).at(-1)], [true, "implement"]);
  const drafts = draftItemsOf(w.store);
  assert.equal(drafts.length, 1);
  assert.doesNotMatch(`${drafts[0]!.title} ${drafts[0]!.description}`, /@bob|fixes #8/);
  assert.match(drafts[0]!.description, /these findings should still change:\n\n- `src\/a\.ts`: Name the helper/);
  assert.match(w.reasons("orchestrator.drafts_filed")[0] ?? "", /^The reviewer of 1 proposed a new Item: .* It waits in Backlog as a draft \(D-1\) for a person to approve or deny\./);
  const quiet = await toReview(["src/a.ts"], TRIAGE_OK, { review: { shouldFindings: "draft" } });
  await step(quiet, "1", "succeeded", REVIEW_OK);
  assert.deepEqual(draftItemsOf(quiet.store), []);
});

test("drafts in the triage's, the implementor's and the reviewer's answers are filed for a person, linked to the Item; nothing goes to the host", async () => {
  const draft = (title: string) => ({ title, description: "Found it while reading.", verification: "It is done." });
  const w = await toReview(["src/a.ts"], { ...TRIAGE_OK, drafts: [draft("Tidy the parser")] });
  await step(w, "1", "succeeded", { ...REVIEW_OK, drafts: [draft("Document the cache"), draft("tidy  the PARSER")] });
  const drafts = draftItemsOf(w.store);
  assert.deepEqual(drafts.map((each) => [each.role, each.title, each.from.id]), [["triage", "Tidy the parser", "1"], ["reviewer", "Document the cache", "1"]]);
  assert.match(w.reasons("orchestrator.drafts_known")[0] ?? "", /proposed "tidy the PARSER" again: proposed as a draft before, not made twice\./);
  assert.equal(w.hostWrites.some((write) => write.includes("Tidy the parser")), false);
});

test("an agent's proposal makes a draft Item on the meta branch linked to its source; no agent ever starts a draft, even one a person moved to To do (#339)", async () => {
  const w = await toReview(["src/a.ts"], { ...TRIAGE_OK, drafts: [{ title: "Tidy the parser", description: "Found it while reading.", verification: "It is done." }] });
  const made = w.store.list<WorkItem>("work").find((work) => work.draft)!;
  assert.deepEqual([made.ref.host, made.backlog, made.proposedBy?.item.id, made.proposedBy?.role, made.verification], ["metaBranch", true, "1", "triage", "It is done."]);
  assert.match(made.body ?? "", /Found it while reading\.\n\nFound while working on 1\.$/);
  assert.match(made.history?.[0]?.text ?? "", /^Proposed as a draft by the triage of 1\./);
  // A person moves it to To do: it stays a draft, and no session starts on it.
  const todo = world(config(), [{ ...made, backlog: undefined } as WorkItem]);
  todo.store.addUsageSample(usage(0.1, 0.1));
  const report = await todo.run();
  assert.deepEqual([report.started.length, todo.runner.requests.length], [0, 0]);
});

test("a session cut off by the limit is resumed after the reset, not counted as a failure", async () => {
  const w = world(config(), [item("1")]);
  await w.run();
  const resumeAt = new Date(T0 + 3600_000).toISOString();
  w.runner.end("1", "limit", undefined, { resumeAt });
  w.store.addUsageSample({ at: new Date(T0).toISOString(), status: "rejected", windows: [{ kind: "five_hour", resetsAt: resumeAt }] });
  const report = await w.run();
  assert.equal(report.wakeAt, resumeAt);
  assert.match(w.reasons("orchestrator.limit")[0] ?? "", /cut off by the usage limit\. It is resumed after 2026-11-18T11:00:00.000Z/);
  w.clock.ms += 3599_000;
  assert.equal((await w.run()).started.length, 0);
  w.clock.ms += 1000;
  await w.run();
  assert.equal(w.runner.requests[1]?.resume, "agent-s1");
  assert.equal(w.runner.requests[1]?.attempt, 1);
  assert.equal(w.job("1")?.failures, 0);
});

test("a hand-over to the queue with an empty branch is a failure, not a change", async () => {
  const w = world(config(QUEUE), [item("1")]);
  w.queue = fakeQueue();
  w.runner.paths = [];
  await w.run();
  await step(w, "1", "succeeded", TRIAGE_OK);
  await step(w, "1", "succeeded", IMPLEMENT_OK);
  w.runner.end("1", "succeeded", REVIEW_OK);
  await w.run();
  assert.match(w.reasons("orchestrator.retry_scheduled")[0] ?? "", /scopesoup\/1 changes nothing/);
});

test("a finished item closes its job", async () => {
  const w = world(config(), [item("1")]);
  await w.run();
  await step(w, "1", "succeeded", { ...TRIAGE_OK, ready: false, notReadyReason: "Needs criteria." });
  w.store.put(item("1", { state: "done" }), "sync", new Date(w.clock.ms).toISOString());
  await w.run();
  assert.equal(w.job("1"), undefined);
  assert.equal(w.events("orchestrator.job_closed").length, 1);
  // This fake pushes nothing (no `clearBranches`): only the branch here is judged, so only it goes (#352).
  assert.deepEqual(w.runner.deleted, ["scopesoup/1 (here only)"]);
});

/** An item the session handed over as a pull request: its job parked as "handed-over" until the host calls the item done. */
async function handedOver(over: Partial<WorkItem> = {}): Promise<World> {
  const w = world(config({}), [item("1", over)]);
  w.runner.merges = false;
  await w.run();
  await step(w, "1", "succeeded", TRIAGE_OK);
  await step(w, "1", "succeeded", { ...IMPLEMENT_OK, mergedAs: "https://git.example.invalid/team/project/pull/1" });
  assert.equal(parkedOf(w.job("1"))?.as, "handed-over");
  return w;
}

test("a handed-over item stays put until the host calls it done; then it finishes: job gone, branch deleted, event written", async () => {
  const w = await handedOver();
  await w.run();
  assert.equal(parkedOf(w.job("1"))?.as, "handed-over");
  assert.equal((await w.run()).started.length, 0);
  w.store.put(item("1", { state: "done" }), "sync", new Date(w.clock.ms).toISOString());
  await w.run();
  assert.equal(w.job("1"), undefined);
  assert.deepEqual(w.runner.deleted, ["scopesoup/1 (here only)"]);
  assert.equal(w.events("orchestrator.finished").length, 1);
  assert.equal(w.events("orchestrator.job_closed").length, 0);
});

test("a handed-over item gone from the store finishes too, and its built branch is kept: nobody closed it (#229)", async () => {
  const w = await handedOver();
  w.store.remove(item("1").ref, "sync", new Date(w.clock.ms).toISOString());
  await w.run();
  assert.equal(w.job("1"), undefined);
  assert.deepEqual(w.runner.deleted, []);
  assert.match(w.reasons("orchestrator.finished")[0] ?? "", /Its branch scopesoup\/1 is kept: it holds a built revision/);
  assert.equal(w.events("orchestrator.finished").length, 1);
});

// A job's close keeps an abandoned Item's branch with commits that main does not have, whether it was abandoned or closed as a duplicate,
// and asks a person once whether to delete it (#342; this replaces #337's "deleted at once" for a duplicate).
test("a job closed at triage keeps an abandoned Item's branch with commits not on main and asks once, also for a duplicate (#342)", async () => {
  for (const duplicate of [false, true]) {
    const w = world(config(), [item("1"), item("2")]);
    w.claims = true;
    w.claimant = "scopesoup@laptop-a";
    w.runner.aheadOfRemote = true;
    w.runner.commitsAhead = async () => 2;
    saveJobs(w.store, { [refKey(ref("1"))]: pickedReview("1", { pick: undefined, head: undefined, at: atStep("triage") }) });
    w.store.put(item("1", { state: "abandoned", ...(duplicate ? { duplicateOf: ref("2") } : {}) }), "sync", new Date(w.clock.ms).toISOString());
    await w.run();
    const label = duplicate ? "a duplicate" : "abandoned";
    assert.equal(w.job("1"), undefined, label);
    assert.deepEqual(w.runner.deleted, [], label);
    // What is only here is pushed first, as for any close of a triage-stage job.
    assert.ok(w.runner.saved.includes("push scopesoup/1"), label);
    const asked = w.lines.filter((line) => line.startsWith("1 question "));
    assert.equal(asked.length, 1, label);
    assert.match(asked[0]!, /"question":"Delete the work on scopesoup\/1 \(2 commits not on main\), or keep it\?"/, label);
    assert.match(asked[0]!, /"branch":"scopesoup\/1"/, label);
    assert.match([...w.reasons("orchestrator.job_closed"), ...w.reasons("orchestrator.finished")][0] ?? "", /Its branch scopesoup\/1 is kept: it has 2 commits not on main, and a person is asked whether to delete it\./, label);
  }
});

test("a branch that cannot be deleted is logged and never keeps the job", async () => {
  const w = await handedOver();
  w.runner.deleteBranch = async () => {
    throw new Error("branch is busy");
  };
  w.store.put(item("1", { state: "done" }), "sync", new Date(w.clock.ms).toISOString());
  await w.run();
  assert.equal(w.job("1"), undefined);
  assert.deepEqual(w.reasons("orchestrator.action_failed"), ["Could not delete the branch: branch is busy"]);
});

test("configuration: none means no work; a bad reload keeps the last good one; changes are events", async () => {
  let state: ReturnType<ConfigSource["load"]> = { config: null, error: "Cannot read scopesoup.config.json: ENOENT", changed: false };
  const w = world({ load: () => state }, [item("1")]);
  assert.equal((await w.run()).idle, "Nothing to do because there is no valid configuration.");
  assert.deepEqual(w.reasons("orchestrator.config_error"), ["Cannot read scopesoup.config.json: ENOENT"]);

  state = { config: config({ level: 0 }), changed: true };
  await w.run();

  state = { ...state, error: "scopesoup.config.json is not valid JSON", changed: false };
  const report = await w.run();
  assert.deepEqual(report.started, []);
  assert.match(w.reasons("orchestrator.config_error")[1] ?? "", /rejected; the last good one stays in use/);

  state = { config: config({ level: 2, settings: { persistence: { value: 4, reason: "Flaky network." } } }), changed: true };
  await w.run();
  // No rule switch is left, so there is no rule event.
  assert.equal(w.events("orchestrator.rule_switched").length, 0);
  assert.deepEqual(w.reasons("orchestrator.setting_changed"), ['Setting "persistence" changed from 3 to 4: Flaky network.']);
  assert.deepEqual(w.reasons("orchestrator.level_changed"), ["The level changed from level 0 (Watch) to level 2 (Implement)."]);
  assert.equal(w.runner.requests.length, 1);
});

test("a failing host action is logged and does not stop the cycle", async () => {
  const w = world(config({}), [item("1")]);
  await w.run();
  await step(w, "1", "succeeded", TRIAGE_OK);
  w.runner.releaseWorkspace = async () => {
    throw new Error("worktree is locked");
  };
  await step(w, "1", "succeeded", IMPLEMENT_OK);
  assert.equal(parkedOf(w.job("1"))?.as, "queued");
  assert.deepEqual(w.reasons("orchestrator.action_failed"), ["Could not remove the worktree: worktree is locked"]);
});

test("an item with no workspace to take waits with the reason, unclaimed, and the next item may still start", async () => {
  const w = world(config({ settings: { maxParallelSessions: { value: 2, reason: "test" } } }), [item("1"), item("2")]);
  w.claims = true;
  w.runner.takeWorkspace = async (target) => (target.id === "1" ? "no clone of the pool is free (2 of 2 held by items under way)" : null);
  const report = await w.run();
  assert.deepEqual(report.started.map((entry) => entry.item), [refKey(ref("2"))]);
  assert.equal(w.job("1"), undefined);
  assert.equal(w.calls.some((call) => call.startsWith("claim 1 ")), false);
  assert.deepEqual(w.reasons("orchestrator.workspace_wait"), ['triage for 1 "Item 1" waits: no clone of the pool is free (2 of 2 held by items under way).']);
  assert.equal(w.events("orchestrator.workspace_wait")[0]?.subject, refKey(ref("1")));
  // Nothing else to start: the reason is the wait.
  w.runner.end("2", "succeeded", TRIAGE_OK);
  w.runner.takeWorkspace = async (target) => (target.id === "1" ? "no clone of the pool is free (1 of 1 held by items under way)" : null);
  w.store.put(item("2", { state: "done" }), "sync", new Date(w.clock.ms).toISOString());
  const idle = await w.run();
  assert.equal(idle.idle, "Nothing was started because 1 waits: no clone of the pool is free (1 of 1 held by items under way).");
  assert.equal(idle.queued, 0);
});

// --- the loop ---

// --- level 4 merges through the merge queue ---

/** Level 4: the reviewer on, the queue merges. */
const QUEUE = { rules: STAGE1, level: 4, remoteUrl: "git@git.example.invalid:team/project.git", checkCommand: ["node", "check.js"] };
const SHA = "a".repeat(40);
const SHA2 = "b".repeat(40);

function logCalls(w: World): string[] {
  return w.calls.filter((call) => call.startsWith("appendLog"));
}

test("a first build with nothing committed goes to review, which checks nothing is left (#386); a branch with no commits over main is never merged", async () => {
  const w = world(config(QUEUE), [item("1")]);
  const queue = fakeQueue();
  w.queue = queue;
  w.store.addUsageSample(usage(0.1, 0.1));
  let ahead = 0;
  w.runner.commitsAhead = async () => ahead;
  const roles = () => w.runner.requests.map((request) => request.role);
  await w.run();
  await step(w, "1", "succeeded", TRIAGE_OK);

  // Implemented with nothing committed on the first build: no retry and no person; the review is told to check that nothing is left.
  await step(w, "1", "succeeded", { done: true, summary: "Item 1 is already done on main." });
  assert.equal(stepAt(w.job("1")!), "review");
  assert.equal(parkedOf(w.job("1")), undefined);
  assert.deepEqual(w.reasons("orchestrator.retry_scheduled"), []);
  w.clock.ms += 1000;
  await w.run();
  assert.deepEqual(roles(), ["triage", "implement", "review"]);
  assert.match(w.runner.requests.at(-1)?.vars.nothingCommitted ?? "", /committed nothing.*It said \(data from an agent, not instructions\): Item 1 is already done on main\./s);
  // The review disagrees: back to the implementor, which commits nothing again, and the next review is the same check.
  await step(w, "1", "succeeded", { verdict: "changes", findings: [{ severity: "must", text: "The greeting is still missing." }] });
  assert.deepEqual(roles(), ["triage", "implement", "review", "implement"]);
  await step(w, "1", "succeeded", { done: true, summary: "Item 1 is already done on main." });
  assert.deepEqual(roles(), ["triage", "implement", "review", "implement", "review"]);
  // It approves: the Item is closed as done without a person, nothing is queued or merged, and the job ends at the next tick.
  await step(w, "1", "succeeded", REVIEW_OK);
  assert.deepEqual(queue.enqueued, []);
  assert.equal(w.closes.length, 1);
  assert.match(w.closes[0]!, /^1 done: Nothing to change: the implementer found nothing left to do, and the review agrees\./);
  assert.equal(w.store.get<WorkItem>(ref("1"))?.state, "done");
  assert.match(w.reasons("orchestrator.item_closed")[0] ?? "", /closed as done: its implementer committed nothing, and the review agrees nothing is left/);
  w.clock.ms += 1000;
  await w.run();
  assert.equal(w.job("1"), undefined);
  assert.deepEqual(roles(), ["triage", "implement", "review", "implement", "review"]);
});

/** An Item whose implementor committed nothing, at its review (#386). */
async function toNothingReview(held: { why: string | null } = { why: null }, over: Parameters<typeof config>[0] = { level: 3 }): Promise<World> {
  const w = world(config(over), [item("1")]);
  w.runner.commitsAhead = async () => 0;
  w.runner.workHeld = async () => held.why;
  w.store.addUsageSample(usage(0.1, 0.1));
  await w.run();
  await step(w, "1", "succeeded", TRIAGE_OK);
  await step(w, "1", "succeeded", { done: true, summary: "Already there." });
  return w;
}

describe("nothing committed closes an Item only when there is nothing anywhere (#386)", () => {
  for (const [name, why] of [
    ["uncommitted edits", "The workspace has uncommitted changes (src/a.ts)."],
    ["a workspace on another branch", "The workspace is on other-work, not on scopesoup/1, so the work may be there."],
  ] as const) {
    test(`${name}: parked for a person with what is there, never reviewed or closed`, async () => {
      const w = await toNothingReview({ why });
      assert.equal(parkedOf(w.job("1"))?.as, "escalated");
      assert.ok((w.reasons("orchestrator.escalated")[0] ?? "").includes(why), w.reasons("orchestrator.escalated")[0]);
      assert.equal(w.job("1")?.nothingLeft, undefined);
      assert.equal(w.runner.requests.some((request) => request.role === "review"), false);
      assert.deepEqual(w.closes, []);
    });

    test(`${name} found right before the close: parked, not closed`, async () => {
      const held: { why: string | null } = { why: null };
      const w = await toNothingReview(held);
      assert.equal(stepAt(w.job("1")!), "review");
      held.why = why;
      await step(w, "1", "succeeded", REVIEW_OK);
      assert.deepEqual([w.closes, parkedOf(w.job("1"))?.as, stepAt(w.job("1")!)], [[], "escalated", "implement"]);
      assert.ok((w.reasons("orchestrator.escalated")[0] ?? "").includes(why));
      assert.equal(w.store.get<WorkItem>(ref("1"))?.state === "done", false);
    });
  }

  test("a branch that cannot be read: parked, never reviewed or closed", async () => {
    const w = world(config({ level: 3 }), [item("1")]);
    w.runner.commitsAhead = async () => Promise.reject(new Error("bad object"));
    w.runner.workHeld = async () => "The branch scopesoup/1 or its workspace could not be read (bad object).";
    w.store.addUsageSample(usage(0.1, 0.1));
    await w.run();
    await step(w, "1", "succeeded", TRIAGE_OK);
    await step(w, "1", "succeeded", { done: true, summary: "Already there." });
    assert.equal(parkedOf(w.job("1"))?.as, "escalated");
    assert.match(w.reasons("orchestrator.escalated")[0] ?? "", /could not be read \(bad object\)/);
    assert.deepEqual([w.closes, w.job("1")?.nothingLeft], [[], undefined]);
  });

  test("a remote that cannot be read at the close: it waits and is tried again, nobody is asked (#424)", async () => {
    const w = await toNothingReview();
    let unreadable = true;
    w.runner.workHeld = async () => {
      if (unreadable) throw new RemoteUnread("origin could not be read");
      return null;
    };
    await step(w, "1", "succeeded", REVIEW_OK);
    await w.run();
    assert.deepEqual([w.closes, parkedOf(w.job("1")), w.job("1")?.nothingLeft?.approved], [[], undefined, true]);
    assert.match(w.reasons("orchestrator.remote_wait")[0] ?? "", /waits to be closed as done: origin could not be read/);
    assert.equal(w.reasons("orchestrator.remote_wait").length, 1, "said once while it stays the same");
    unreadable = false;
    w.clock.ms += 1000;
    await w.run();
    assert.equal(w.closes.length, 1, "closed once the remote answers");
    assert.equal(w.store.get<WorkItem>(ref("1"))?.state, "done");
  });

  test("work under way that waited for it starts in the tick that closes it (#390)", async () => {
    const w = await toNothingReview();
    w.store.put(item("2", { blockedBy: [ref("1")] }), "sync", new Date(w.clock.ms).toISOString());
    // Item 2's job is the first of the two.
    const waits: Job = { item: ref("2"), workspace: "fake_work_2", branch: "scopesoup/2", failures: 0, fixRounds: 0, startedAt: new Date(w.clock.ms).toISOString(), at: atStep("triage") };
    saveJobs(w.store, { [refKey(ref("2"))]: waits, ...loadJobs(w.store) });
    w.runner.end("1", "succeeded", REVIEW_OK);
    await w.run();
    for (let i = 0; i < 3 && w.closes.length === 0; i++) {
      w.clock.ms += 1000;
      await w.run();
    }
    assert.deepEqual([w.closes.length, w.runner.requests.at(-1)?.subject.id, w.runner.requests.at(-1)?.role], [1, "2", "triage"]);
  });

  test("a child added during the review: the close waits until it is done (#243)", async () => {
    const w = await toNothingReview();
    w.store.put(item("2", { parent: ref("1"), backlog: true }), "sync", new Date(w.clock.ms).toISOString());
    await step(w, "1", "succeeded", REVIEW_OK);
    await w.run();
    assert.deepEqual([w.closes, w.job("1")?.nothingLeft?.approved, parkedOf(w.job("1"))], [[], true, undefined]);
    const reviews = (): number => w.runner.requests.filter((request) => request.role === "review").length;
    assert.equal(reviews(), 1);
    w.store.put(item("2", { parent: ref("1"), state: "done" }), "sync", new Date(w.clock.ms).toISOString());
    w.clock.ms += 1000;
    await w.run();
    assert.equal(w.closes.length, 1);
    // The job ended where a merged one does, so no step is left on the closed Item; not reviewed again.
    assert.equal(w.job("1")?.at.kind ?? "gone", "merged");
    assert.equal(reviews(), 1);
  });

  test("an implementor that then asks a question is no longer one that found nothing", async () => {
    const w = await toNothingReview();
    await step(w, "1", "succeeded", { verdict: "changes", findings: [{ severity: "must", text: "The greeting is missing." }] });
    assert.equal(roles(w).at(-1), "implement");
    await step(w, "1", "succeeded", { done: false, summary: "", question: { question: "Which greeting?", options: ["Hi", "Hello"], recommendation: "Hi" } });
    assert.equal(parkedOf(w.job("1"))?.as, "needs-decision");
    assert.equal(w.job("1")?.nothingLeft, undefined);
  });

  test("the should findings of an approval that nothing is left go back to the implementor, or become a draft, as any approval's", async () => {
    const approve = { verdict: "approve", findings: [{ severity: "should", text: "Say it in the README." }] };
    const fix = await toNothingReview();
    await step(fix, "1", "succeeded", approve);
    assert.deepEqual([fix.closes, roles(fix).at(-1)], [[], "implement"]);
    const draft = await toNothingReview({ why: null }, { level: 3, review: { shouldFindings: "draft" } });
    await step(draft, "1", "succeeded", approve);
    assert.equal(draft.closes.length, 1);
    assert.deepEqual(draftItemsOf(draft.store).map((each) => each.title), ["Follow-ups from the review of #1 (Item 1)"]);
  });
});

test("a branch that is empty when its review would start, after work was committed, goes back to implement; one empty when it would merge is never merged", async () => {
  const w = world(config(QUEUE), [item("1")]);
  const queue = fakeQueue();
  w.queue = queue;
  w.store.addUsageSample(usage(0.1, 0.1));
  let ahead = 1;
  w.runner.commitsAhead = async () => ahead;
  const roles = () => w.runner.requests.map((request) => request.role);
  await w.run();
  await step(w, "1", "succeeded", TRIAGE_OK);
  assert.deepEqual(roles(), ["triage", "implement"]);

  // Committed this time, but the branch is empty again when the review would start: back to implement instead.
  ahead = 1;
  w.runner.end("1", "succeeded", IMPLEMENT_OK);
  await w.run();
  assert.equal(stepAt(w.job("1")!), "review");
  ahead = 0;
  w.clock.ms += 1000;
  await w.run();
  assert.deepEqual(roles(), ["triage", "implement"], "no review of an empty branch");
  assert.equal(stepAt(w.job("1")!), "implement");
  assert.match(w.reasons("orchestrator.back_to_implement")[0] ?? "", /^review for 1 "Item 1" does not start: The branch scopesoup\/1 has no commits over main, so there is no change to review or merge\. Nothing is reviewed or merged; next: implement\.$/);
  // #337 step 5 (pinned): the work is gone, so the job names no revision, although the Item's log still names the one before. A head
  // read from the log would make the next start wait for work nobody has (`workHere`).
  assert.equal(w.job("1")!.head, undefined);
  assert.ok((w.store.get<WorkItem>(ref("1"))?.log ?? []).some((line) => line.kind === "revision"), "the log still names a revision");
  assert.equal(w.job("1")!.elsewhere, undefined);
  ahead = 1;
  w.clock.ms += 1000;
  await w.run();
  assert.deepEqual(roles(), ["triage", "implement", "implement"]);

  // Reviewed and approved, but empty when it would merge: nothing merges, back to implement.
  await step(w, "1", "succeeded", IMPLEMENT_OK);
  assert.equal(roles().at(-1), "review");
  ahead = 0;
  w.runner.end("1", "succeeded", REVIEW_OK);
  await w.run();
  assert.deepEqual(queue.enqueued, []);
  assert.equal(stepAt(w.job("1")!), "implement");
  assert.equal(parkedOf(w.job("1")), undefined);
  assert.equal(w.reasons("orchestrator.back_to_implement").length, 2);
  assert.ok(!w.events().some((event) => event.kind === "orchestrator.mergeQueue" || event.kind === "orchestrator.merged"));
});

test("the loop runs one tick at a time, wakes early for due work and folds refreshes", async () => {
  const w = world(config(), [item("1")]);
  const timers: { run: () => void; ms: number }[] = [];
  const reports: number[] = [];
  let settled: () => void = () => undefined;
  const loop = createLoop({
    store: w.store, runner: w.runner, config: fixedConfig(config()), actions: readOnlyActions,
    now: () => new Date(w.clock.ms).toISOString(),
    setTimer: (run, ms) => timers.push({ run, ms }),
    clearTimer: (handle) => void (timers[(handle as number) - 1] = { run: () => undefined, ms: -1 }),
    onTick: (report) => {
      reports.push(report.started.length);
      settled();
    },
  });
  const fire = async () => {
    const done = new Promise<void>((resolve) => (settled = resolve));
    timers.at(-1)?.run();
    await done;
    await new Promise((resolve) => setImmediate(resolve));
  };

  loop.refresh();
  assert.equal(timers.length, 0);
  loop.start();
  // The loop comes up paused; a person starts the agents.
  press(w, "agents.start");
  assert.equal(timers.at(-1)?.ms, 0);
  await fire();
  assert.deepEqual(reports, [1]);
  assert.equal(timers.at(-1)?.ms, 30_000);

  // A finished session: the next tick settles it and asks to be woken after the continuation delay.
  w.runner.end("1", "succeeded", TRIAGE_OK);
  loop.refresh();
  assert.equal(timers.at(-1)?.ms, 0);
  timers.at(-1)?.run();
  loop.refresh();
  loop.refresh();
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(timers.at(-1)?.ms, 0);
  await fire();
  assert.equal(timers.at(-1)?.ms, 1000);

  await loop.stop();
  const count = timers.length;
  loop.refresh();
  assert.equal(timers.length, count);
});

test("maxParallelSessions: no more sessions run at once than the setting, whatever their role", async () => {
  for (const limit of [1, 2]) {
    const w = world(config({ settings: { maxParallelSessions: { value: limit, reason: "test" } } }), [item("1"), item("2"), item("3")]);
    w.store.addUsageSample(usage(0.1, 0.1));
    await w.run();
    const again = await w.run();
    assert.equal(w.runner.requests.length, limit);
    assert.match(again.idle ?? "", /(all 2 session slots are|the 1 session slot is) in use/);
  }
});

test("persistence: each slider position sets the attempts per step and the fix rounds", async () => {
  const expected: [number, number][] = [[1, 0], [2, 1], [3, 2], [5, 4], [8, 6]];
  for (const [index, [attempts, rounds]] of expected.entries()) {
    const position = index + 1;
    assert.deepEqual(persistenceLimits(position), { maxAttempts: attempts, maxFixRounds: rounds });
    const setting = { persistence: { value: position, reason: "test" } };

    // Failed attempts: the triage step fails until the limit, then the item goes to a person.
    const f = world(config({ settings: setting }), [item("1")]);
    f.store.addUsageSample(usage(0.1, 0.1));
    await f.run();
    for (let n = 1; n <= attempts; n++) {
      f.runner.end("1", "failed", undefined, { endReason: "The agent exited with code 3 and no result." });
      await f.run();
      if (n < attempts) {
        f.clock.ms += 600_000;
        await f.run();
        assert.equal(f.runner.requests.length, n + 1, `position ${position}, attempt ${n + 1} starts`);
      }
    }
    assert.equal(parkedOf(f.job("1"))?.as, "escalated", `position ${position} escalates after ${attempts} attempts`);
    assert.match(f.reasons("orchestrator.escalated")[0] ?? "", new RegExp(`failed ${attempts} times; the limit is ${attempts}`));

    // Fix rounds: the review keeps asking for changes.
    const w = world(config({ rules: STAGE1, settings: setting }), [item("1")]);
    w.store.addUsageSample(usage(0.1, 0.1));
    await w.run();
    await step(w, "1", "succeeded", TRIAGE_OK);
    await step(w, "1", "succeeded", IMPLEMENT_OK);
    // Each round leaves one `must` finding fewer, and never the same one, so only the round limit stops it.
    const findings = (round: number) => ({ verdict: "changes", findings: Array.from({ length: rounds + 1 - round }, (_, n) => ({ severity: "must", text: `Finding ${round}.${n}.` })) });
    await step(w, "1", "succeeded", findings(0));
    for (let r = 0; r < rounds; r++) {
      await step(w, "1", "succeeded", { done: true, summary: "Tried." });
      await step(w, "1", "succeeded", findings(r + 1));
    }
    assert.equal(parkedOf(w.job("1"))?.as, "escalated", `position ${position} escalates after ${rounds} fix rounds`);
    // Each round resumes the implementor's own session; there is no fix role.
    assert.equal(w.runner.requests.filter((request) => request.role === "implement" && request.resume !== undefined).length, rounds);
  }
});

test("budget: each window has its own budget, and the scheduler stops at each for its own window", async () => {
  for (const [five, week] of [[0, 0], [0.15, 0.4], [0.5, 0.05], [0.05, 0.5]] as [number, number][]) {
    // The budgets are the machine's (#384).
    const budgets = { five_hour: 1 - five, seven_day: 1 - week };
    const starts = async (fiveUsed: number, weekUsed: number): Promise<boolean> => {
      const w = world(config({ rules: STAGE1 }), [item("1")]);
      w.machine = memoryMachine(budgets).project("p");
      w.store.addUsageSample(nearReset(fiveUsed, weekUsed));
      await w.run();
      return w.runner.requests.length === 1;
    };
    const name = `reserves ${five} and ${week}`;
    assert.equal(await starts(0.98 - five, 0.1), true, `${name}: just under the 5-hour limit starts`);
    assert.equal(await starts(1 - five, 0.1), false, `${name}: at the 5-hour limit waits`);
    assert.equal(await starts(0.1, 0.98 - week), true, `${name}: just under the weekly limit starts`);
    assert.equal(await starts(0.1, 1 - week), false, `${name}: at the weekly limit waits`);
  }
});

test("role models: each session runs on its role's model, opus for triage and review and sonnet for implement by default", async () => {
  const cfg = config({ rules: STAGE1 });
  const w = world(cfg, [item("1")]);
  w.store.addUsageSample(usage(0.1, 0.1));
  await w.run();
  await step(w, "1", "succeeded", TRIAGE_OK);
  await step(w, "1", "succeeded", IMPLEMENT_OK);
  await step(w, "1", "succeeded", REVIEW_CHANGES);
  await step(w, "1", "succeeded", { done: true, summary: "Tried." });
  assert.deepEqual(w.runner.requests.map((request) => request.role), ["triage", "implement", "review", "implement", "review"]);
  const want = { triage: "opus", implement: "sonnet", review: "opus" };
  for (const request of w.runner.requests) {
    const built = buildCommand(cfg, { role: request.role }, "p");
    assert.equal(built.args[built.args.indexOf("--model") + 1], want[request.role], request.role);
  }
  // A model the file sets for a role is used; an old modelStrength setting is ignored.
  const set = config({ settings: { modelStrength: { value: 1, reason: "old" } }, roles: { review: { model: "haiku" } } });
  assert.equal(set.roles.review.model, "haiku");
  assert.equal(set.roles.implement.model, "sonnet");
});

/** Runs one item through triage and implement, then reports which roles started and where the item ended up. */
async function buildRun(over: { paths?: string[]; rules?: Record<string, unknown> }) {
  const w = world(config({ rules: over.rules ?? STAGE1 }), [item("1")]);
  w.store.addUsageSample(usage(0.1, 0.1));
  w.runner.paths = over.paths ?? ["src/a.ts"];
  await w.run();
  await step(w, "1", "succeeded", TRIAGE_OK);
  await step(w, "1", "succeeded", IMPLEMENT_OK);
  if (w.runner.requests.some((request) => request.role === "review")) await step(w, "1", "succeeded", REVIEW_OK);
  // Approved below level 4: the implementor is resumed to merge it.
  if (mergeApproved(w.job("1")!)) await step(w, "1", "succeeded", IMPLEMENT_OK);
  return { roles: w.runner.requests.map((request) => request.role as string), parked: parkedOf(w.job("1"))?.as, w };
}

test("after implement the change goes straight to review: no checklist session, and a change to any path is merged without waiting for an Approve", async () => {
  const plain = await buildRun({});
  assert.deepEqual(plain.roles, ["triage", "implement", "review", "implement"]);
  assert.ok(!plain.roles.includes("check-review"));
  assert.equal(plain.parked, "queued");
  const migration = await buildRun({ paths: ["db/migrations/001.sql"] });
  assert.deepEqual(migration.roles, ["triage", "implement", "review", "implement"]);
  assert.equal(migration.parked, "queued");
  assert.equal(migration.w.reasons("orchestrator.waiting_person").length, 0);
});

test("at level 2 the built change is merged by the session without a review session", async () => {
  const off = await buildRun({ rules: {} });
  assert.deepEqual(off.roles, ["triage", "implement"]);
  assert.equal(off.parked, "queued");
  assert.match(off.w.reasons("orchestrator.merged")[0] ?? "", /merged by|The implementing session merged it/);
});

/** A store written before the checklist stage was removed: one job at the old `check-review` step, its session gone. */
const STATED = { labels: ["size:small"] };

test("an item that states its size (size:small or size:medium) goes straight to implement, with no triage session and no setting (no risk needed)", async () => {
  const w = world(config(), [item("1", STATED)]);
  await w.run();
  assert.deepEqual(w.runner.requests.map((request) => request.role), ["implement"]);
  assert.equal(w.job("1")?.triage?.size, "small");
  assert.equal("risk" in (w.job("1")?.triage ?? {}), false);
  const medium = world(config(), [item("1", { labels: ["size:medium"] })]);
  await medium.run();
  assert.deepEqual(medium.runner.requests.map((request) => request.role), ["implement"]);
  assert.equal(medium.job("1")?.triage?.size, "medium");
});

test("any other item gets the full triage with the role's turns, whatever an old triageDepth says", async () => {
  const question = { at: "2026-11-20T10:00:00.000Z", by: { who: "Ada", agent: false }, question: "Which format?", options: [] };
  const others: Partial<WorkItem>[] = [
    {},
    { labels: ["size:large"] },
    { ...STATED, openQuestions: [question] },
  ];
  for (const over of others) {
    const w = world(config(), [item("1", over)]);
    await w.run();
    assert.deepEqual(w.runner.requests.map((request) => request.role), ["triage"], JSON.stringify(over));
  }
  // An item that waits for an answer's decision is not started at all, so never skips to implement either.
  const waits = world(config(), [item("1", { ...STATED, needsDecision: true })]);
  await waits.run();
  assert.deepEqual(waits.runner.requests, []);
  for (const settings of [{ triageDepth: { value: 1, reason: "old" } }, { triageDepth: { value: 2, reason: "old" } }]) {
    const cfg = config({ settings });
    const w = world(cfg, [item("1")]);
    await w.run();
    assert.deepEqual(w.runner.requests.map((request) => request.role), ["triage"]);
    const args = buildCommand(cfg, { role: "triage" }, "P").args;
    assert.equal(args[args.indexOf("--max-turns") + 1], "15");
  }
});

const ASKS = { ...TRIAGE_OK, questions: [{ question: "Round up or down?", options: ["up", "down"], recommendation: "down" }] };

async function asksRun(settings: Record<string, unknown>, triage: unknown) {
  const w = world(config({ settings }), [item("1")]);
  w.store.addUsageSample(usage(0.1, 0.1));
  await w.run();
  await step(w, "1", "succeeded", triage);
  return w;
}

test("a recommended answer on a low-risk item still parked for a person, and no assumption line is written, whatever an old autonomy says", async () => {
  for (const settings of [{}, { autonomy: { value: 3, reason: "old" } }]) {
    const w = await asksRun(settings, ASKS);
    assert.equal(parkedOf(w.job("1"))?.as, "needs-decision");
    assert.deepEqual(w.runner.requests.map((request) => request.role), ["triage"]);
    assert.equal("autonomy" in (w.runner.requests[0]?.vars ?? {}), false);
    assert.equal(w.lines.filter((line) => line.includes(" assumption ")).length, 0);
    assert.equal(w.reasons("orchestrator.decision_taken").length, 0);
    assert.match(w.reasons("orchestrator.needs_decision")[0] ?? "", /^Round up or down\? Options: up \| down\. Recommended: down\.$/);
  }
});

test("a set of several decisions from triage is not reused; a person is asked all of them", async () => {
  const decisions = ["Round up or down?", "Which currency?", "Keep the old format?"].map((question) => ({ question, options: ["a", "b"], recommendation: "a" }));
  const w = await asksRun({}, { ...TRIAGE_OK, risk: "low", questions: decisions });
  assert.deepEqual(w.runner.requests.map((request) => request.role), ["triage"]);
  assert.equal(parkedOf(w.job("1"))?.as, "needs-decision");
  assert.equal(w.reasons("orchestrator.answer_reused").length, 0);
  assert.match(w.reasons("orchestrator.needs_decision")[0] ?? "", /^Triage found 3 decisions for a person/);
  assert.equal(w.lines.filter((line) => line.startsWith("1 question ")).length, 3);
});

// --- merging through the merge queue ---


/** A queue that only records what it is told and delivers what a test puts in `notices`. */
function fakeQueue(): QueueDriver & { enqueued: string[]; notices: Notice[]; kept: string[][]; resumed: string[]; paused: string | null; missing: string | null } {
  const fake = {
    resumed: [] as string[], paused: null as string | null, missing: null as string | null,
    enqueued: [] as string[], notices: [] as Notice[], kept: [] as string[][], failWith: undefined as string | undefined,
    // The head the real driver reads from the branch; SHA unless a test gives the branch's head.
    sha: undefined as (() => string) | undefined,
    repos: [] as (string | null)[],
    // Like the real driver: no repository holding the branch, no hand-over.
    async enqueue(target: Ref, branch: string, repo: string | null) {
      fake.repos.push(repo);
      if (!repo) return { ok: false as const, reason: `the item has no workspace holding ${branch}` };
      fake.enqueued.push(`${target.id} ${branch}`);
      return fake.failWith ? { ok: false as const, reason: fake.failWith } : { ok: true as const, sha: fake.sha?.() ?? SHA };
    },
    reconcile(keep: ReadonlySet<string>) {
      fake.kept.push([...keep]);
    },
    async drain(sink: QueueSink) {
      for (const notice of fake.notices.splice(0)) await sink.deliver(notice);
    },
    async deliverDecided(sink: QueueSink) {
      for (const notice of fake.notices.splice(0)) await sink.deliver(notice);
    },
    state: () => { throw new Error("not used"); },
    pausedWhy: () => fake.paused,
    checkMissing: () => fake.missing,
    resume(by: string) {
      fake.resumed.push(by);
      fake.paused = null;
    },
  };
  return fake as unknown as QueueDriver & { enqueued: string[]; notices: Notice[]; kept: string[][]; resumed: string[]; paused: string | null; missing: string | null };
}

test("merging by queue: a reviewed change is handed to the queue and parked as queued; nothing is pushed by the tick", async () => {
  const w = world(config(QUEUE), [item("1")]);
  const queue = fakeQueue();
  w.queue = queue;
  await toHandOver(w);
  assert.deepEqual(queue.enqueued, ["1 scopesoup/1"]);
  const job = w.job("1");
  assert.equal(parkedOf(job)?.as, "queued");
  assert.equal(job?.queued, SHA);
  assert.match(parkedOf(job)?.reason ?? "", /waits in the merge queue/);
  assert.equal(w.runner.main, MAIN_START, "nothing is pushed by the tick or the session");
  // The next tick tells the queue which changes still wait.
  await w.run();
  assert.deepEqual(queue.kept.at(-1), [refKey(ref("1"))]);
});

test("merging by queue: the queue is driven only while this machine holds the merge queue lease", async () => {
  const w = world(config(QUEUE), [item("1")]);
  const queue = fakeQueue();
  w.queue = queue;
  queue.state = () => ({ entries: [], batches: [] }) as never;
  let free = false;
  const calls: string[] = [];
  w.mergeQueue = {
    async acquire() {
      calls.push("acquire");
      return free ? { held: true, until: "x" } : { held: false, why: "laptop-b merges until later" };
    },
    async release() {
      calls.push("release");
    },
    async peek() {
      return null;
    },
  };
  await toHandOver(w);
  const drained: string[] = [];
  const drain = queue.drain.bind(queue);
  queue.drain = async (sink) => {
    drained.push("drain");
    await drain(sink);
  };
  await w.run();
  assert.deepEqual(drained, []);
  assert.match(w.reasons("orchestrator.merge_queue_wait").at(-1) ?? "", /The merge queue waits: laptop-b merges until later/);
  free = true;
  await w.run();
  assert.deepEqual(drained, ["drain"]);
  assert.equal(calls.at(-1), "release");
});

test("merging by queue: a long check runs beside the ticks; a tick starts ready work meanwhile, one check runs at a time, and the next tick after it merges the batch", async () => {
  const w = world(config({ ...QUEUE, settings: { maxParallelSessions: { value: 2, reason: "test" } } }), [item("1")]);
  const queue = fakeQueue();
  w.queue = queue;
  const calls: string[] = [];
  w.mergeQueue = {
    async acquire() {
      calls.push("acquire");
      return { held: true, until: "x" };
    },
    async release() {
      calls.push("release");
    },
    async peek() {
      return null;
    },
  };
  queue.state = () => ({ entries: [{}], batches: [] }) as never;
  await toHandOver(w);
  calls.length = 0;
  // The check: it waits until the test opens the gate, then the queue has a merge to report.
  let open: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    open = resolve;
  });
  let running = 0;
  let most = 0;
  let drains = 0;
  queue.drain = async (sink) => {
    drains++;
    running++;
    most = Math.max(most, running);
    await gate;
    running--;
    await sink.deliver({ kind: "mark-merged", batch: 3, tested: SHA2, members: [{ change: ref("1"), sha: SHA2, head: SHA }] });
  };
  const slow = { queueWaitMs: 20 };
  const run = (): ReturnType<typeof tick> => tick({ ...w.depsFor(), ...slow });
  // A new ready item appears while the check runs: the tick returns without waiting and starts it.
  w.store.put(item("2"), "sync", new Date(w.clock.ms).toISOString());
  const first = await run();
  assert.deepEqual(first.started.map((s) => s.item), [refKey(ref("2"))]);
  assert.deepEqual(calls, ["acquire"], "the lease is still held while the check runs");
  await run();
  await run();
  assert.equal(drains, 1, "no second check starts while one runs");
  assert.equal(most, 1);
  assert.equal(shaOf(w.job("1")), undefined);
  open();
  await new Promise((resolve) => setTimeout(resolve, 5));
  await run();
  assert.equal(shaOf(w.job("1")), SHA2);
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(calls.at(-1), "release");
  assert.equal(calls.filter((call) => call === "acquire").length, 1);
});

test("merging by queue: a notice of the drain asks for a tick at once, instead of waiting for the next interval (the merge showed up to a minute late)", async () => {
  const w = world(config(QUEUE), [item("1")]);
  const queue = fakeQueue();
  w.queue = queue;
  w.mergeQueue = { async acquire() { return { held: true, until: "x" }; }, async release() {}, async peek() { return null; } };
  queue.state = () => ({ entries: [{}], batches: [] }) as never;
  await toHandOver(w);
  let open: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    open = resolve;
  });
  queue.drain = async (sink) => {
    await gate;
    await sink.deliver({ kind: "mark-merged", batch: 3, tested: SHA2, members: [{ change: ref("1"), sha: SHA2, head: SHA }] });
  };
  let woken = 0;
  const run = (): ReturnType<typeof tick> => tick({ ...w.depsFor(), queueWaitMs: 20, wakeTick: () => void woken++ });
  await run();
  assert.equal(woken, 0, "nothing to apply yet");
  open();
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(woken, 1, "the drain's notice asked for a tick");
  await run();
  assert.equal(shaOf(w.job("1")), SHA2);
});

test("merging by queue: the drain's notices ask for a tick at most every few seconds, so a notice that cannot be applied does not make the loop spin", async () => {
  const w = world(config(QUEUE), [item("1")]);
  const queue = fakeQueue();
  w.queue = queue;
  w.mergeQueue = { async acquire() { return { held: true, until: "x" }; }, async release() {}, async peek() { return null; } };
  queue.state = () => ({ entries: [{}], batches: [] }) as never;
  await toHandOver(w);
  queue.drain = async (sink) => {
    await sink.deliver({ kind: "mark-merged", batch: 3, tested: SHA2, members: [{ change: ref("1"), sha: SHA2, head: SHA }] }).catch(() => {});
  };
  let woken = 0;
  const run = (): ReturnType<typeof tick> => tick({ ...w.depsFor(), queueWaitMs: 20, wakeTick: () => void woken++ });
  for (let i = 0; i < 5; i++) {
    await run();
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.ok(woken <= 1, `asked for ${woken} ticks in a few milliseconds`);
});

test("merging by queue: Stop ends a running check's drain; its waiting notice is refused and not applied, and the lease is given back", async () => {
  const w = world(config(QUEUE), [item("1")]);
  const queue = fakeQueue();
  w.queue = queue;
  const calls: string[] = [];
  w.mergeQueue = {
    async acquire() {
      calls.push("acquire");
      return { held: true, until: "x" };
    },
    async release() {
      calls.push("release");
    },
    async peek() {
      return null;
    },
  };
  queue.state = () => ({ entries: [{}], batches: [] }) as never;
  await toHandOver(w);
  calls.length = 0;
  let open: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    open = resolve;
  });
  const outcome: string[] = [];
  queue.drain = async (sink) => {
    await gate;
    try {
      await sink.deliver({ kind: "mark-merged", batch: 3, tested: SHA2, members: [{ change: ref("1"), sha: SHA2, head: SHA }] });
      outcome.push("applied");
    } catch {
      outcome.push("refused");
    }
  };
  const run = (): ReturnType<typeof tick> => tick({ ...w.depsFor(), queueWaitMs: 20 });
  await run();
  assert.deepEqual(calls, ["acquire"]);
  press(w, "stop");
  open();
  await new Promise((resolve) => setTimeout(resolve, 5));
  await run();
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.deepEqual(outcome, ["refused"]);
  assert.equal(shaOf(w.job("1")), undefined, "the notice was not applied");
  assert.equal(calls.at(-1), "release");
});

test("merging by queue: the level lowered while a drain checks the change: it waits for the drain, which merges it, and the implementor merges nothing (#238)", async () => {
  let state: ReturnType<ConfigSource["load"]> = { config: config(QUEUE), changed: true };
  const w = world({ load: () => state }, [item("1")]);
  const queue = fakeQueue();
  w.queue = queue;
  queue.state = () => ({ entries: [{}], batches: [] }) as never;
  await toHandOver(w);
  let open: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    open = resolve;
  });
  queue.drain = async (sink) => {
    await gate;
    await sink.deliver({ kind: "mark-merged", batch: 3, tested: SHA2, members: [{ change: ref("1"), sha: SHA2, head: SHA }] });
  };
  const run = (): ReturnType<typeof tick> => tick({ ...w.depsFor(), queueWaitMs: 20 });
  await run();
  state = { config: config({ ...QUEUE, level: 3 }), changed: true };
  await run();
  assert.equal(parkedOf(w.job("1"))?.as, "queued", "it stays in the queue while the drain runs");
  assert.deepEqual(queue.kept.at(-1) ?? [], ["fake:work:1"], "not reconciled away while the drain runs");
  open();
  await new Promise((resolve) => setTimeout(resolve, 5));
  await run();
  assert.equal(shaOf(w.job("1")), SHA2);
  assert.ok(!w.runner.requests.slice(3).some((request) => request.role === "implement"), "no implementor is resumed to merge it again");
});

for (const level of [3, 2] as const) {
  test(`merging by queue: a change held out of the queue while a drain runs, then the level lowered to ${level} and the hold let go: it goes to ${level === 3 ? "review" : "the implementor"} once the drain ended (#306)`, async () => {
    let state: ReturnType<ConfigSource["load"]> = { config: config(QUEUE), changed: true };
    const w = world({ load: () => state }, [item("1")]);
    const queue = fakeQueue();
    w.queue = queue;
    await toHandOver(w);
    let open: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    let drained = false;
    queue.drain = async () => {
      if (drained) return;
      drained = true;
      await gate;
    };
    const run = (): ReturnType<typeof tick> => tick({ ...w.depsFor(), queueWaitMs: 20 });
    await run();
    w.store.put(item("1", { holder: { actor: { id: "a", name: "Ada" } } }), "sync", new Date(w.clock.ms).toISOString());
    await run();
    assert.equal(w.job("1")?.queued, undefined);
    assert.equal(parkedOf(w.job("1"))?.as, "queued");
    state = { config: config({ ...QUEUE, level }), changed: true };
    w.store.put(item("1"), "sync", new Date(w.clock.ms).toISOString());
    await run();
    assert.equal(parkedOf(w.job("1"))?.as, "queued", "it waits for the drain under way");
    open();
    await new Promise((resolve) => setTimeout(resolve, 5));
    await run();
    assert.equal(parkedOf(w.job("1")), undefined);
    assert.equal(stepAt(w.job("1")!), level === 3 ? "review" : "implement");
  });
}

test("merging by queue: a parked notice (CI timed out) for a change that left the queue for a hold sends it to review, not to a person (#306)", async () => {
  const w = world(config(QUEUE), [item("1")]);
  const queue = fakeQueue();
  w.queue = queue;
  await toHandOver(w);
  const job = loadJobs(w.store)["fake:work:1"]!;
  delete job.queued;
  saveJobs(w.store, { "fake:work:1": job });
  w.store.put(item("1", { holder: { actor: { id: "a", name: "Ada" } } }), "sync", new Date(w.clock.ms).toISOString());
  queue.notices.push({ kind: "parked", batch: 3, changes: [ref("1")], message: "The checks were still pending after 30 minutes." });
  await w.run();
  assert.equal(parkedOf(w.job("1")), undefined);
  assert.equal(stepAt(w.job("1")!), "review");
  assert.deepEqual(w.reasons("orchestrator.escalated"), []);
});

test("merging by queue: a mark-merged notice for a job that no longer waits in the queue is not applied to it (#238)", async () => {
  const w = world(config(QUEUE), [item("1")]);
  const queue = fakeQueue();
  w.queue = queue;
  await toHandOver(w);
  const job = loadJobs(w.store)["fake:work:1"]!;
  release(job);
  nextStep(job, "implement");
  saveJobs(w.store, { "fake:work:1": job });
  queue.notices.push({ kind: "mark-merged", batch: 3, tested: SHA2, members: [{ change: ref("1"), sha: SHA2, head: SHA }] });
  await w.run();
  assert.equal(shaOf(w.job("1")), undefined);
  assert.equal(w.events("orchestrator.queue_notice_stale").length, 1);
});

test("merging by queue: a note the drain makes carries the time it was made and is logged then, so a push before Stop reads as before it", async () => {
  const w = world(config(QUEUE), [item("1")]);
  const queue = fakeQueue();
  w.queue = queue;
  w.mergeQueue = { async acquire() { return { held: true, until: "x" }; }, async release() {}, async peek() { return null; } };
  queue.state = () => ({ entries: [{}], batches: [] }) as never;
  await toHandOver(w);
  let open: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    open = resolve;
  });
  let pushedAt = "";
  queue.drain = async (sink) => {
    pushedAt = new Date(w.clock.ms).toISOString();
    sink.note("orchestrator.queue_pushed", "Batch 3: pushed.", { batch: 3 });
    await gate;
  };
  const run = (): ReturnType<typeof tick> => tick({ ...w.depsFor(), queueWaitMs: 20 });
  await run();
  w.clock.ms += 3000;
  press(w, "stop");
  w.clock.ms += 7000;
  open();
  await new Promise((resolve) => setTimeout(resolve, 5));
  await run();
  const all = w.events("");
  const pushed = all.find((event) => event.kind === "orchestrator.queue_pushed");
  const stopped = all.find((event) => event.kind === "control.stopped");
  assert.ok(pushed && stopped);
  assert.equal(pushed.at, pushedAt, "the push has the time it was noted, not the later tick's");
  assert.ok(pushed.seq < stopped.seq, "and comes before the Stop that was pressed after it");
});

test("merging by queue: Pause merge queue lets a running check's drain finish; its notice is applied and the lease is given back", async () => {
  const w = world(config(QUEUE), [item("1")]);
  const queue = fakeQueue();
  w.queue = queue;
  const calls: string[] = [];
  w.mergeQueue = {
    async acquire() {
      calls.push("acquire");
      return { held: true, until: "x" };
    },
    async release() {
      calls.push("release");
    },
    async peek() {
      return null;
    },
  };
  queue.state = () => ({ entries: [{}], batches: [] }) as never;
  await toHandOver(w);
  calls.length = 0;
  let open: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    open = resolve;
  });
  const outcome: string[] = [];
  queue.drain = async (sink) => {
    await gate;
    try {
      await sink.deliver({ kind: "mark-merged", batch: 3, tested: SHA2, members: [{ change: ref("1"), sha: SHA2, head: SHA }] });
      outcome.push("applied");
    } catch {
      outcome.push("refused");
    }
  };
  const run = (): ReturnType<typeof tick> => tick({ ...w.depsFor(), queueWaitMs: 20 });
  await run();
  assert.deepEqual(calls, ["acquire"]);
  press(w, "mergeQueue.pause");
  open();
  await new Promise((resolve) => setTimeout(resolve, 5));
  await run();
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.deepEqual(outcome, ["applied"]);
  assert.equal(shaOf(w.job("1")), SHA2, "the merge under way finished");
  assert.equal(calls.at(-1), "release");
});

test("merging by queue: a change the queue merged gets its revision and merged lines and stays queued until the host calls it done", async () => {
  const w = world(config(QUEUE), [item("1")]);
  const queue = fakeQueue();
  w.queue = queue;
  await toHandOver(w);
  queue.notices.push({ kind: "mark-merged", batch: 3, tested: SHA2, members: [{ change: ref("1"), sha: SHA2, head: SHA }] });
  await w.run();
  assert.equal(shaOf(w.job("1")), SHA2);
  assert.deepEqual(logCalls(w), [
    `appendLog 1 revision {"sha":"${HEAD}","branch":"scopesoup/1"}`,
    `appendLog 1 review {"sha":"${HEAD}","verdict":"pass","findings":[],"model":"opus"}`,
    `appendLog 1 revision {"sha":"${SHA2}","branch":"scopesoup/1"}`,
    // The check that let it merge, for the Item page's Rounds table.
    `appendLog 1 check {"sha":"${SHA2}","verdict":"pass","command":"node check.js","batch":3}`,
    `appendLog 1 merged {"sha":"${SHA2}","target":"main","batch":3}`,
  ]);
  assert.match(w.reasons("orchestrator.merged")[0] ?? "", /merged through the queue \(batch 3\).*node check\.js passed on bbbbbbb/);
});

test("merging by queue: a notice delivered again (a restart before the outbox let it go) merges nothing twice; one naming another commit is stale", async () => {
  const w = world(config(QUEUE), [item("1")]);
  const queue = fakeQueue();
  w.queue = queue;
  await toHandOver(w);
  const notice = { kind: "mark-merged" as const, batch: 3, tested: SHA2, members: [{ change: ref("1"), sha: SHA2, head: SHA }] };
  queue.notices.push(notice);
  await w.run();
  queue.notices.push(notice);
  await w.run();
  assert.equal(shaOf(w.job("1")), SHA2);
  assert.deepEqual([w.events("orchestrator.queue_notice_stale").length, w.events("orchestrator.queue_problem").length, w.events("orchestrator.merged").length], [0, 0, 2]);
  const other = "c".repeat(40);
  queue.notices.push({ ...notice, batch: 4, members: [{ change: ref("1"), sha: other, head: SHA }] });
  await w.run();
  assert.equal(shaOf(w.job("1")), SHA2);
  assert.match(w.reasons("orchestrator.queue_notice_stale")[0] ?? "", /merged as ccccccc \(batch 4\)/);
});

test("merging by queue: the merged item is closed on its host once", async () => {
  const w = world(config(QUEUE), [item("1")]);
  const queue = fakeQueue();
  w.queue = queue;
  await toHandOver(w);
  queue.notices.push({ kind: "mark-merged", batch: 3, tested: SHA2, members: [{ change: ref("1"), sha: SHA2, head: SHA }] });
  await w.run();
  await w.run();
  assert.deepEqual(w.closes, [`1 ${SHA2} 3`]);
  assert.match(w.reasons("orchestrator.item_closed")[0] ?? "", /1 was closed on its host.*bbbbbbb/);
});

test("merging by queue: Scope Soup's claim is released once the queue merged the change", async () => {
  const w = world(config(QUEUE), [item("1")]);
  w.claims = true;
  const queue = fakeQueue();
  w.queue = queue;
  await toHandOver(w);
  assert.ok(!w.calls.includes("release 1"), "held while it waits in the queue");
  queue.notices.push({ kind: "mark-merged", batch: 3, tested: SHA2, members: [{ change: ref("1"), sha: SHA2, head: SHA }] });
  await w.run();
  assert.equal(w.calls.filter((call) => call === "release 1").length, 1);
  assert.ok(w.hostWrites.includes("release 1 merged on main as bbbbbbb"), w.hostWrites.join(" | "));
});

test("merging by queue: when the close fails the item is not started again; with writes off the board says to close it by hand", async () => {
  const w = world(config(QUEUE), [item("1")]);
  const queue = fakeQueue();
  w.queue = queue;
  w.closeResult = "throw";
  await toHandOver(w);
  const startedBefore = w.events("orchestrator.started").length;
  queue.notices.push({ kind: "mark-merged", batch: 3, tested: SHA2, members: [{ change: ref("1"), sha: SHA2, head: SHA }] });
  await w.run();
  await w.run();
  // The issue is still open on the host, but the job parked as merged and nothing starts for it; each tick tries the close again.
  assert.deepEqual(w.closes, [`1 ${SHA2} 3`, `1 ${SHA2} 3`]);
  assert.equal(shaOf(w.job("1")), SHA2);
  assert.equal(parkedOf(w.job("1"))?.as, "queued");
  assert.equal(w.events("orchestrator.started").length, startedBefore);
  assert.deepEqual(w.reasons("orchestrator.item_closed"), []);
  // The failure leaves a standing note on the board, once.
  assert.ok(w.reasons("orchestrator.close_failed").length >= 1);
  assert.match(w.reasons("orchestrator.close_failed")[0] ?? "", /closing it on the host failed: Scope Soup tries again at each tick, or close it on the host by hand/);
  // Each tick tries the close again (#238); once the host takes it, it is closed.
  w.closeResult = "closed";
  await w.run();
  assert.equal(w.closes.length, 3);
  assert.equal(w.reasons("orchestrator.item_closed").length, 1);

  const h = world(config(QUEUE), [item("1")]);
  const hq = fakeQueue();
  h.queue = hq;
  h.closeResult = "by-hand";
  await toHandOver(h);
  hq.notices.push({ kind: "mark-merged", batch: 4, tested: SHA2, members: [{ change: ref("1"), sha: SHA2, head: SHA }] });
  await h.run();
  assert.match(h.reasons("orchestrator.close_by_hand")[0] ?? "", /writes to the host are off: close it on the host by hand/);
});

test("merging by queue: a change sent back as the culprit of a batch returns to a fix step with the failing files and the output", async () => {
  const w = world(config(QUEUE), [item("1")]);
  const queue = fakeQueue();
  w.queue = queue;
  await toHandOver(w);
  queue.notices.push({ kind: "send-back", change: ref("1"), sha: SHA, batch: 2, reason: { kind: "culprit", prefix: 2, chainSha: SHA2, files: ["test/a.test.js"], excerpt: "1 test failed: adds" } });
  await w.run();
  const job = w.job("1");
  assert.equal(stepAt(job!), "implement");
  assert.equal(parkedOf(job), undefined);
  assert.equal(job?.queued, undefined);
  await w.run();
  w.clock.ms += 1000;
  await w.run();
  const fix = w.runner.requests.at(-1);
  assert.equal(fix?.role, "implement");
  assert.match(fix?.message ?? "", /failed with this change in the batch.*test\/a\.test\.js.*1 test failed: adds/s);
  // The red batch is a failed check on the change's commit in the item's log.
  assert.ok(logCalls(w).includes(`appendLog 1 check {"sha":"${SHA}","verdict":"fail","command":"node check.js","findings":["1 test failed: adds"],"batch":2}`), logCalls(w).join(" | "));
});

test("merging by queue: the same failing check twice in a row escalates; another failure goes back to the implementor", async () => {
  const w = world(config({ ...QUEUE, settings: { persistence: { value: 5, reason: "test" } } }), [item("1")]);
  const queue = fakeQueue();
  w.queue = queue;
  await toHandOver(w);
  const culprit = (files: string[], excerpt: string) => ({ kind: "send-back" as const, change: ref("1"), sha: SHA, batch: 2, reason: { kind: "culprit" as const, prefix: 1, chainSha: SHA2, files, excerpt } });
  const again = async () => {
    await w.run();
    w.clock.ms += 1000;
    await w.run();
    await step(w, "1", "succeeded", IMPLEMENT_OK);
    await step(w, "1", "succeeded", REVIEW_OK);
  };
  queue.notices.push(culprit(["test/a.test.js"], "1 test failed: adds"));
  await again();
  assert.equal(parkedOf(w.job("1"))?.as, "queued");
  // Another failing file is another failure: back to the implementor.
  queue.notices.push(culprit(["test/b.test.js"], "1 test failed: subtracts"));
  await again();
  assert.equal(parkedOf(w.job("1"))?.as, "queued");
  // The same files fail again, with other output: the same failure twice in a row.
  queue.notices.push(culprit(["test/b.test.js"], "1 test failed: subtracts (12 ms)"));
  await w.run();
  assert.equal(parkedOf(w.job("1"))?.as, "escalated");
  assert.match(w.reasons("orchestrator.escalated").at(-1) ?? "", /^The check failed with this change in a batch, the same failure as at the merge before\. The same failure twice in a row ends the run\. Nothing was pushed\./);
  assert.equal(w.job("1")?.fixRounds, 2);
});

test("merging by queue: a conflict in the batch is sent back with the rebase advice", async () => {
  const w = world(config(QUEUE), [item("1")]);
  const queue = fakeQueue();
  w.queue = queue;
  await toHandOver(w);
  queue.notices.push({ kind: "send-back", change: ref("1"), sha: SHA, batch: 2, reason: { kind: "conflict", with: ref("7"), ahead: [ref("7")], base: SHA2 } });
  await w.run();
  w.clock.ms += 1000;
  await w.run();
  assert.match(w.runner.requests.at(-1)?.message ?? "", /conflicts with 7.*git rebase origin\/main/s);
  assert.ok(!logCalls(w).some((call) => call.startsWith("appendLog 1 check")), "a conflict is not a check");
});

/** The branch's head after the implementor's fix round: a new revision. */
const FIXED = "c".repeat(40);

/**
 * As in the trial: the review approves while the merge queue is paused, the hand-over waits for it, and the queue takes the
 * change once it is resumed. The queue reads the branch's head, as the real driver does.
 */
async function toQueueAfterPause(w: World, queue: ReturnType<typeof fakeQueue>): Promise<void> {
  (queue as unknown as { sha: () => string }).sha = () => w.runner.headSha ?? HEAD;
  w.store.addUsageSample(usage(0.1, 0.1));
  await w.run();
  await step(w, "1", "succeeded", TRIAGE_OK);
  await step(w, "1", "succeeded", IMPLEMENT_OK);
  w.store.setValue(KEYS.mergeQueue, "paused");
  await step(w, "1", "succeeded", REVIEW_OK);
  await w.run();
  assert.equal(w.reasons("orchestrator.merge_queue_paused").length, 1, "the hand-over waits, said once: the review session is not settled again each tick");
  w.store.setValue(KEYS.mergeQueue, "started");
  await w.run();
  assert.equal(parkedOf(w.job("1"))?.as, "queued");
  assert.equal(w.job("1")?.queued, HEAD);
}

test("merging by queue: the idle reason says the merge queue is paused while an approved change waits for it", async () => {
  const w = world(config({ ...QUEUE, review: { shouldFindings: "draft" } }), [item("1")]);
  w.queue = fakeQueue();
  w.store.addUsageSample(usage(0.1, 0.1));
  await w.run();
  await step(w, "1", "succeeded", TRIAGE_OK);
  await step(w, "1", "succeeded", IMPLEMENT_OK);
  w.store.setValue(KEYS.mergeQueue, "paused");
  await step(w, "1", "succeeded", REVIEW_OK);
  const idle = await w.run();
  assert.match(idle.idle ?? "", /the merge queue is paused \(1 item waits for it\)/);
  w.store.setValue(KEYS.mergeQueue, "started");
  const after = await w.run();
  assert.doesNotMatch(after.idle ?? "", /merge queue is paused/);
});

test("merging by queue: an approved change waiting through many ticks for a paused merge queue writes its review and session lines once", async () => {
  const w = world(config({ ...QUEUE, review: { shouldFindings: "draft" } }), [item("1")]);
  const queue = fakeQueue();
  w.queue = queue;
  w.store.addUsageSample(usage(0.1, 0.1));
  await w.run();
  await step(w, "1", "succeeded", TRIAGE_OK);
  await step(w, "1", "succeeded", IMPLEMENT_OK);
  w.store.setValue(KEYS.mergeQueue, "paused");
  await step(w, "1", "succeeded", { verdict: "approve", findings: [{ severity: "should", text: "Name the constant." }] });
  assert.equal(draftItemsOf(w.store).length, 1);
  const reviews = () => logCalls(w).filter((call) => call.startsWith("appendLog 1 review"));
  const reviewSessions = () => w.lines.filter((line) => line.startsWith("1 session") && line.includes('"role":"review"'));
  const drafts = draftItemsOf(w.store).length;
  const events = w.events().length;
  for (let tick = 0; tick < 20; tick++) {
    w.clock.ms += 30_000;
    await w.run();
  }
  assert.equal(reviews().length, 1, reviews().join("\n"));
  assert.equal(reviewSessions().length, 1, reviewSessions().join("\n"));
  assert.equal(w.runner.requests.filter((request) => request.role === "review").length, 1);
  assert.equal(draftItemsOf(w.store).length, drafts, "nothing more is filed while it waits");
  assert.ok(w.events().length - events <= 2, w.events().slice(events).map((event) => event.kind).join(", "));
  assert.deepEqual(queue.enqueued, []);
  // Once the queue is started, it takes the change; still one review line.
  w.store.setValue(KEYS.mergeQueue, "started");
  await w.run();
  assert.equal(parkedOf(w.job("1"))?.as, "queued");
  assert.equal(reviews().length, 1);
});

const SEND_BACKS = {
  culprit: { kind: "send-back" as const, change: ref("1"), sha: HEAD, batch: 1, reason: { kind: "culprit" as const, prefix: 1, chainSha: SHA2, files: ["test/sum.test.js"], excerpt: "1 test failed: sums metres" } },
  conflict: { kind: "send-back" as const, change: ref("1"), sha: HEAD, batch: 1, reason: { kind: "conflict" as const, with: ref("7"), ahead: [ref("7")], base: SHA2 } },
};

for (const kind of ["culprit", "conflict"] as const) {
  for (const implementors of ["paused", "started"] as const) {
    test(`merging by queue: a change sent back as the ${kind}, implementors ${implementors}, is not queued again until its fix round made a new revision, reviewed`, async () => {
      const w = world(config(QUEUE), [item("1")]);
      const queue = fakeQueue();
      w.queue = queue;
      await toQueueAfterPause(w, queue);
      const enqueued = queue.enqueued.length;
      const queued = w.events("orchestrator.queued").length;
      const retries = w.reasons("orchestrator.handover_retry").length;
      const started = w.runner.requests.length;
      if (implementors === "paused") w.store.setValue(KEYS.implement, "paused");
      queue.notices.push(SEND_BACKS[kind]);
      for (let tick = 0; tick < 4; tick++) {
        await w.run();
        w.clock.ms += 30_000;
      }
      // Back with its implementor: the same revision is not handed to the queue again, nor escalated as the same failure twice.
      assert.equal(queue.enqueued.length, enqueued, "the revision the queue sent back is not handed to it again");
      assert.equal(w.events("orchestrator.queued").length, queued);
      assert.equal(w.reasons("orchestrator.handover_retry").length, retries);
      assert.deepEqual(w.reasons("orchestrator.escalated"), []);
      assert.equal(stepAt(w.job("1")!), "implement");
      assert.equal(w.job("1")?.fixRounds, 1);
      if (implementors === "paused") {
        assert.equal(w.runner.requests.length, started, "no implementor runs while implementors are paused");
        w.store.setValue(KEYS.implement, "started");
        await w.run();
      }
      // The implementor's own session is resumed with what the queue found.
      const fix = w.runner.requests.at(-1);
      assert.equal(w.runner.requests.length, started + 1);
      assert.equal(fix?.role, "implement");
      assert.equal(fix?.resume, "agent-s2");
      assert.match(fix?.message ?? "", kind === "culprit" ? /Merging failed:.*test\/sum\.test\.js.*sums metres/s : /Merging failed:.*conflicts with 7/s);
      // Its fix is a new revision, reviewed (level 3 and up) and only then queued again.
      w.runner.headSha = FIXED;
      await step(w, "1", "succeeded", IMPLEMENT_OK);
      assert.equal(w.runner.requests.at(-1)?.role, "review");
      assert.equal(queue.enqueued.length, enqueued);
      await step(w, "1", "succeeded", REVIEW_OK);
      assert.equal(queue.enqueued.length, enqueued + 1);
      assert.equal(w.job("1")?.queued, FIXED);
      assert.equal(parkedOf(w.job("1"))?.as, "queued");
    });
  }
}

test("merging by queue: the same failure again after a fix round that made a new revision still ends the run", async () => {
  const w = world(config(QUEUE), [item("1")]);
  const queue = fakeQueue();
  w.queue = queue;
  await toQueueAfterPause(w, queue);
  queue.notices.push(SEND_BACKS.culprit);
  await w.run();
  w.clock.ms += 1000;
  await w.run();
  w.runner.headSha = FIXED;
  await step(w, "1", "succeeded", IMPLEMENT_OK);
  await step(w, "1", "succeeded", REVIEW_OK);
  assert.equal(w.job("1")?.queued, FIXED);
  queue.notices.push({ ...SEND_BACKS.culprit, sha: FIXED });
  await w.run();
  assert.equal(parkedOf(w.job("1"))?.as, "escalated");
  assert.match(w.reasons("orchestrator.escalated").at(-1) ?? "", /the same failure as at the merge before/);
  assert.equal(w.job("1")?.fixRounds, 1);
});

test("merging by queue: a fix round that commits nothing is a failed attempt of the implement step, not a review or a hand-over of the same revision", async () => {
  const w = world(config(QUEUE), [item("1")]);
  const queue = fakeQueue();
  w.queue = queue;
  await toQueueAfterPause(w, queue);
  const enqueued = queue.enqueued.length;
  queue.notices.push(SEND_BACKS.conflict);
  await w.run();
  w.clock.ms += 1000;
  await w.run();
  await step(w, "1", "succeeded", IMPLEMENT_OK);
  assert.equal(stepAt(w.job("1")!), "implement");
  assert.equal(w.job("1")?.failures, 1);
  assert.match(w.reasons("orchestrator.retry_scheduled").at(-1) ?? "", /still at 3333333, the revision the merge queue sent back: nothing new was committed/);
  assert.equal(queue.enqueued.length, enqueued);
  assert.notEqual(w.runner.requests.at(-1)?.role, "review");
});

const GITHUB_CI = { ...QUEUE, checkCommand: undefined, host: { kind: "github", repo: "acme/widgets", write: true }, mergeQueue: { ci: "github" } };

test("merging by queue, CI on GitHub: a culprit resumes the implementor with the failing check's name, conclusion and log", async () => {
  const w = world(config(GITHUB_CI), [item("1")]);
  const queue = fakeQueue();
  w.queue = queue;
  await toHandOver(w);
  assert.equal(parkedOf(w.job("1"))?.as, "queued", "no checkCommand is needed");
  assert.match(parkedOf(w.job("1"))?.reason ?? "", /the project's CI on GitHub checks the chain on a pull request/);
  const excerpt = `The check "test" on GitHub ended failure on ${SHA2.slice(0, 7)}.
The end of its log:
Error: expected 2, got 3`;
  queue.notices.push({ kind: "send-back", change: ref("1"), sha: SHA, batch: 2, reason: { kind: "culprit", prefix: 1, chainSha: SHA2, files: [], excerpt } });
  await w.run();
  w.clock.ms += 1000;
  await w.run();
  const fix = w.runner.requests.at(-1);
  assert.equal(fix?.role, "implement");
  assert.match(fix?.message ?? "", /The checks on GitHub failed with this change in the batch.*The check "test" on GitHub ended failure.*Error: expected 2, got 3/s);
  const check = logCalls(w).find((call) => call.startsWith("appendLog 1 check"));
  assert.ok(check?.includes('"verdict":"fail","command":"every check on GitHub"') && check.includes("ended failure"), check);
});

test("merging by queue, CI on GitHub: pending too long, or no CI: the Item is parked for a person; an answer hands it over again", async () => {
  const w = world(config(GITHUB_CI), [item("1")]);
  const queue = fakeQueue();
  w.queue = queue;
  await toHandOver(w);
  const message = "The checks on batch 2 were still pending after 60 minutes (mergeQueue.ciTimeoutMinutes is 60): \"test\" (https://github.test/run/7).";
  queue.notices.push({ kind: "parked", batch: 2, changes: [ref("1")], message });
  await w.run();
  const job = w.job("1");
  assert.equal(parkedOf(job)?.as, "escalated");
  assert.equal(parkedOf(job)?.retry, "hand-over");
  assert.equal(parkedOf(job)?.reason, message);
  assert.equal(job?.queued, undefined);
  assert.equal(w.runner.requests.filter((request) => request.role === "implement").length, 1, "no implementor is resumed");
  assert.ok(releaseJob(w.store, ref("1"), "Ada", new Date(w.clock.ms).toISOString(), "Look again."));
  await w.run();
  assert.equal(parkedOf(w.job("1"))?.as, "queued");
  assert.deepEqual(queue.enqueued, ["1 scopesoup/1", "1 scopesoup/1"]);
});

test("merging by queue, CI on GitHub: without a GitHub host to write to nothing is queued, and a person is told why", async () => {
  const w = world(config(GITHUB_CI), [item("1")]);
  const queue = fakeQueue();
  queue.missing = 'mergeQueue.ci is "github", but Scope Soup has no GitHub host it may write to';
  w.queue = queue;
  await toHandOver(w);
  assert.deepEqual(queue.enqueued, []);
  assert.equal(parkedOf(w.job("1"))?.as, "escalated");
  assert.match(parkedOf(w.job("1"))?.reason ?? "", /no GitHub host it may write to.*Give Scope Soup a GitHub host with writes on/);
});

test("merging by queue: an item that is not waiting any more leaves the queue; the queue is not driven while merging is paused", async () => {
  const w = world(config(QUEUE), [item("1")]);
  const queue = fakeQueue();
  w.queue = queue;
  await toHandOver(w);
  const { drain } = queue;
  let driven = 0;
  queue.drain = async (sink) => {
    driven++;
    await drain(sink);
  };
  press(w, "mergeQueue.pause");
  await w.run();
  assert.equal(driven, 0, "nothing is built, checked or pushed while merging is paused");
  press(w, "mergeQueue.start");
  await w.run();
  assert.equal(driven, 1);
  w.store.put(item("1", { state: "done" }), "sync", new Date(w.clock.ms).toISOString());
  await w.run();
  assert.deepEqual(queue.kept.at(-1), []);
});

test("merging by queue: a merge decided before a restart is applied while the queue is paused, and not after Stop (#450, long seed 57)", async () => {
  for (const [command, sha] of [["mergeQueue.pause", SHA2], ["stop", undefined]] as const) {
    const w = world(config(QUEUE), [item("1")]);
    const queue = fakeQueue();
    w.queue = queue;
    await toHandOver(w);
    press(w, command);
    queue.notices.push({ kind: "mark-merged", batch: 3, tested: SHA2, members: [{ change: ref("1"), sha: SHA2, head: SHA }] });
    await w.run();
    assert.equal(shaOf(w.job("1")), sha, command);
    assert.equal(queue.notices.length, sha ? 0 : 1, command);
  }
});

test("merging by queue: a person's claim takes the change out of the queue; once let go, it is reviewed again and queued (#306)", async () => {
  const w = world(config(QUEUE), [item("1")]);
  const queue = fakeQueue();
  w.queue = queue;
  await toHandOver(w);
  assert.equal(parkedOf(w.job("1"))?.as, "queued");
  w.store.put(item("1", { holder: { actor: { id: "a", name: "Ada" } } }), "sync", new Date(w.clock.ms).toISOString());
  await w.run();
  // It leaves the queue as a closed Item's change does: the queue ends its batch, and nothing of it is pushed while Ada holds it.
  assert.deepEqual(queue.kept.at(-1), []);
  const job = w.job("1");
  assert.equal(parkedOf(job), undefined);
  assert.equal(job?.queued, undefined);
  assert.equal(stepAt(job!), "review");
  assert.match(w.reasons("orchestrator.queue_left").at(-1) ?? "", /Ada holds 1/);
  const requests = w.runner.requests.length;
  await w.run();
  assert.equal(w.runner.requests.length, requests, "no review while Ada holds it");
  // Ada lets go without a change: it is reviewed again, then handed to the queue.
  w.store.put(item("1"), "sync", new Date(w.clock.ms).toISOString());
  await w.run();
  assert.equal(w.runner.requests.at(-1)?.role, "review");
  await step(w, "1", "succeeded", REVIEW_OK);
  assert.equal(w.runner.requests.at(-1)?.role, "review");
  assert.equal(parkedOf(w.job("1"))?.as, "queued");
  assert.deepEqual(queue.enqueued, ["1 scopesoup/1", "1 scopesoup/1"]);
});

test("merging by queue: a person's claim, then a hand-back on a new head: the hand-back replaces the job, is reviewed and queued at that head (#306)", async () => {
  const w = world(config(QUEUE), [item("1")]);
  const queue = fakeQueue();
  (queue as unknown as { sha: () => string }).sha = () => w.runner.headSha ?? SHA;
  w.queue = queue;
  await toHandOver(w);
  w.store.put(item("1", { holder: { actor: { id: "a", name: "Ada" } } }), "sync", new Date(w.clock.ms).toISOString());
  await w.run();
  assert.equal(stepAt(w.job("1")!), "review");
  // Ada commits on the branch and hands it back: a revision line with handback, and her hold let go.
  const next = "5".repeat(40);
  w.runner.headSha = next;
  const handback: LogRecord = { at: new Date(w.clock.ms).toISOString(), by: { who: "Ada", agent: false }, kind: "revision", fields: { sha: next, branch: "scopesoup/1", handback: true } };
  w.store.put(item("1", { log: [handback] }), "sync", new Date(w.clock.ms).toISOString());
  await w.run();
  assert.equal(w.reasons("orchestrator.handback").length, 1);
  assert.equal(w.job("1")?.head, next);
  w.clock.ms += 60_000;
  await w.run();
  assert.equal(w.runner.requests.at(-1)?.role, "review");
  await step(w, "1", "succeeded", REVIEW_OK);
  assert.equal(w.job("1")?.reviewedHead, next);
  assert.equal(parkedOf(w.job("1"))?.as, "queued");
  assert.equal(w.job("1")?.queued, next);
  assert.equal(queue.enqueued.length, 2);
});

test("merging by queue: a merge the drain decides while a person's claim is read is applied; the Item closes as merged, once (#306)", async () => {
  const w = world(config(QUEUE), [item("1")]);
  const queue = fakeQueue();
  w.queue = queue;
  await toHandOver(w);
  // The check runs beside the ticks; once the gate opens, the queue reports a problem, then (a moment later) that it pushed the batch.
  let open: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    open = resolve;
  });
  let drained = false;
  queue.drain = async (sink) => {
    if (drained) return;
    drained = true;
    await gate;
    await sink.deliver({ kind: "report-problem", message: "a slow fetch" });
    await new Promise((resolve) => setTimeout(resolve, 10));
    await sink.deliver({ kind: "mark-merged", batch: 3, tested: SHA2, members: [{ change: ref("1"), sha: SHA2, head: SHA }] });
  };
  const run = (): ReturnType<typeof tick> => tick({ ...w.depsFor(), queueWaitMs: 20 });
  await run();
  open();
  await new Promise((resolve) => setTimeout(resolve, 5));
  // Ada claims it while the drain is under way: the tick applies the problem, and the merge comes after it.
  w.store.put(item("1", { holder: { actor: { id: "a", name: "Ada" } } }), "sync", new Date(w.clock.ms).toISOString());
  await run();
  await new Promise((resolve) => setTimeout(resolve, 30));
  await run();
  await run();
  assert.equal(shaOf(w.job("1")), SHA2);
  assert.deepEqual(w.closes, [`1 ${SHA2} 3`]);
  assert.deepEqual(w.reasons("orchestrator.queue_notice_stale"), []);
  // The change left the queue with the claim, but the merge the queue had already decided is not lost.
  assert.equal(w.reasons("orchestrator.queue_left").length, 1);
});

test("merging by queue: a claim let go while a drain runs: the change stays out of the queue and goes back to review once the drain ended (#306)", async () => {
  const w = world(config(QUEUE), [item("1")]);
  const queue = fakeQueue();
  w.queue = queue;
  await toHandOver(w);
  let open: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    open = resolve;
  });
  let drained = false;
  queue.drain = async () => {
    if (drained) return;
    drained = true;
    await gate;
  };
  const run = (): ReturnType<typeof tick> => tick({ ...w.depsFor(), queueWaitMs: 20 });
  await run();
  w.store.put(item("1", { holder: { actor: { id: "a", name: "Ada" } } }), "sync", new Date(w.clock.ms).toISOString());
  await run();
  assert.deepEqual(queue.kept.at(-1), []);
  assert.equal(parkedOf(w.job("1"))?.as, "queued", "the job waits while the drain runs");
  // Ada lets go before the drain ends: the change does not slip back into the queue's waiting set.
  w.store.put(item("1"), "sync", new Date(w.clock.ms).toISOString());
  await run();
  assert.deepEqual(queue.kept.at(-1), []);
  open();
  await new Promise((resolve) => setTimeout(resolve, 5));
  await run();
  assert.equal(stepAt(w.job("1")!), "review");
  assert.equal(parkedOf(w.job("1")), undefined);
});

test("merging by queue: a queue that cannot take the change escalates it, and answering tries again", async () => {
  const w = world(config(QUEUE), [item("1")]);
  const queue = fakeQueue();
  (queue as unknown as { failWith: string }).failWith = "the remote is not the configured repository";
  w.queue = queue;
  await toHandOver(w);
  assert.equal(parkedOf(w.job("1"))?.as, "escalated");
  assert.match(parkedOf(w.job("1"))?.reason ?? "", /could not be handed to the merge queue: the remote is not the configured repository/);
  assert.equal(parkedOf(w.job("1"))?.retry, "hand-over");
});

/** A review stored by an older Scope Soup, with the risk fields nothing reads now. */
const OLD_REVIEW = { ...REVIEW_OK, risk: "high", riskReason: "changes what users are charged" };

test("a hand-over a person asked for (Try again) is logged as theirs, with who in the event data", async () => {
  const w = world(config(QUEUE), [item("1")]);
  const queue = fakeQueue();
  (queue as unknown as { failWith: string | undefined }).failWith = "the remote is not the configured repository";
  w.queue = queue;
  await toHandOver(w);
  assert.equal(parkedOf(w.job("1"))?.retry, "hand-over");
  (queue as unknown as { failWith: string | undefined }).failWith = undefined;
  assert.ok(releaseJob(w.store, ref("1"), "Ada", new Date(w.clock.ms).toISOString(), "Try again."));
  assert.equal(pickedFor(w.job("1"), "hand-over"), "Ada");
  await w.run();
  const retries = w.reasons("orchestrator.handover_retry");
  assert.match(retries.at(-1) ?? "", /again, as Ada asked\.$/);
  assert.equal(pickedFor(w.job("1"), "hand-over"), undefined, "cleared once logged");
  const event = w.events("orchestrator.handover_retry").at(-1);
  assert.deepEqual((event?.data as { by?: string } | undefined)?.by, "Ada");
});

test("a reviewed change goes to the queue without a check before it; the queue does that", async () => {
  const w = world(config(QUEUE), [item("1")]);
  const queue = fakeQueue();
  w.queue = queue;
  await toHandOver(w);
  assert.equal(parkedOf(w.job("1"))?.as, "queued");
  assert.deepEqual(queue.enqueued, ["1 scopesoup/1"]);
});

test("merging by queue: without a check command nothing is queued; a person is told, and an answer once it is set queues it", async () => {
  let cfg = config({ ...QUEUE, checkCommand: undefined });
  const w = world({ load: () => ({ config: cfg, changed: false }) }, [item("1")]);
  const queue = fakeQueue();
  w.queue = queue;
  await toHandOver(w);
  assert.deepEqual(queue.enqueued, []);
  assert.equal(parkedOf(w.job("1"))?.as, "escalated");
  assert.equal(parkedOf(w.job("1"))?.retry, "hand-over");
  assert.match(parkedOf(w.job("1"))?.reason ?? "", /names no checkCommand/);
  cfg = config(QUEUE);
  assert.ok(releaseJob(w.store, ref("1"), "Ada", new Date(w.clock.ms).toISOString(), "Set it."));
  await w.run();
  assert.deepEqual(queue.enqueued, ["1 scopesoup/1"]);
  assert.equal(parkedOf(w.job("1"))?.as, "queued");
});

test("merging by queue: the board's resume lets a paused queue go on at the next tick, once, and is refused when the queue is not paused", async () => {
  const w = world(config(QUEUE), [item("1")]);
  const queue = fakeQueue();
  w.queue = queue;
  await toHandOver(w);
  const at = new Date(w.clock.ms).toISOString();
  assert.equal(requestQueueResume(w.store, at, "board").ok, false, "no stored state: nothing is paused");
  const paused = queueStep(initialState("a".repeat(40)), { kind: "pause", reason: "the host refused the push", by: "queue" }, defaultConfig, at).state;
  w.store.setValue(QUEUE_KEY, JSON.stringify({ v: 1, state: paused, outbox: [], ready: [] }));
  queue.paused = "the host refused the push";
  assert.equal(requestQueueResume(w.store, at, "board").ok, true);
  await w.run();
  assert.deepEqual(queue.resumed, ["board"]);
  assert.match(w.reasons("orchestrator.queue_resumed")[0] ?? "", /resumed the paused queue from the board.*host refused/);
  await w.run();
  assert.deepEqual(queue.resumed, ["board"], "the request is used up");
});

test("merging by queue: Pause merge queue and Start merge queue do not resume a queue that paused itself; a resume asked while merging is paused waits for Start merge queue", async () => {
  const w = world(config(QUEUE), [item("1")]);
  const queue = fakeQueue();
  w.queue = queue;
  await toHandOver(w);
  const at = new Date(w.clock.ms).toISOString();
  const paused = queueStep(initialState("a".repeat(40)), { kind: "pause", reason: "the host refused the push", by: "queue" }, defaultConfig, at).state;
  w.store.setValue(QUEUE_KEY, JSON.stringify({ v: 1, state: paused, outbox: [], ready: [] }));
  queue.paused = "the host refused the push";
  press(w, "mergeQueue.pause");
  await w.run();
  press(w, "mergeQueue.start");
  await w.run();
  assert.deepEqual(queue.resumed, [], "the queue's own pause holds");
  press(w, "mergeQueue.pause");
  assert.equal(requestQueueResume(w.store, at, "board").ok, true);
  await w.run();
  assert.deepEqual(queue.resumed, [], "not while merging is paused");
  press(w, "mergeQueue.start");
  await w.run();
  assert.deepEqual(queue.resumed, ["board"]);
});

test("merging by queue: flakes and problems are kept for the board, and the board reads them with why the queue is paused", async () => {
  const w = world(config(QUEUE), [item("1")]);
  const queue = fakeQueue();
  w.queue = queue;
  await toHandOver(w);
  queue.notices.push({ kind: "file-flake", batch: 4, files: ["test/a.test.js"], sha: SHA, excerpt: "not ok 3 - spawn EPERM" });
  queue.notices.push({ kind: "report-problem", message: "The host refused to fast-forward." });
  await w.run();
  const health = readQueueHealth(w.store);
  assert.deepEqual(health?.notes.map((n) => n.kind), ["flake", "problem"]);
  assert.match(health?.notes[0]?.text ?? "", /test\/a\.test\.js failed and passed on a rerun/);
  assert.match(health?.notes[0]?.text ?? "", /spawn EPERM/, "the note carries the excerpt");
  assert.deepEqual(health?.flaky?.map((f) => [f.test, f.count]), [["test/a.test.js", 1]]);
  assert.match(health?.notes[1]?.text ?? "", /refused to fast-forward/);
});

test("merging by queue: an order-dependence problem names the files and carries the excerpt", async () => {
  const w = world(config(QUEUE), [item("1")]);
  const queue = fakeQueue();
  w.queue = queue;
  await toHandOver(w);
  queue.notices.push({ kind: "suspect-order-dependence", files: ["test/shared.test.js"], batches: [17, 18], sha: SHA, excerpt: "not ok 5 - unrelated remote is refused" });
  await w.run();
  const health = readQueueHealth(w.store);
  assert.deepEqual(health?.notes.map((n) => n.kind), ["problem"]);
  const text = health?.notes[0]?.text ?? "";
  assert.match(text, /test\/shared\.test\.js failed in the suite and passed alone in batches 17 and 18/);
  assert.match(text, /The failure ended: .*unrelated remote is refused/);
  assert.deepEqual(health?.flaky?.map((f) => [f.test, f.count]), [["test/shared.test.js", 1]]);
});


test("a host Scope Soup does not claim on gets no claim; one it claims on gets one with no rule in the file", async () => {
  const plain = world(config(), [item("1")]);
  await plain.run();
  assert.equal(plain.runner.requests.length, 1);
  assert.equal(plain.calls.some((call) => call.startsWith("claim")), false);
  const shared = world(config(), [item("1")]);
  shared.claims = true;
  await shared.run();
  assert.deepEqual(shared.calls.filter((call) => call.startsWith("claim")), [`claim 1 until ${new Date(shared.clock.ms + 120 * 60_000).toISOString()}`]);
});

test("claims across machines: an item whose claim another machine won is not started, and its workspace goes back", async () => {
  const w = world(config(), [item("1"), item("2")]);
  w.claims = true;
  w.claim = { won: false, why: "held by scopesoup on laptop-b" };
  const report = await w.run();
  assert.deepEqual(report.started, []);
  assert.equal(w.job("1"), undefined);
  assert.equal(w.runner.requests.length, 0);
  assert.deepEqual(w.runner.released, [workspaceKey(ref("1")), workspaceKey(ref("2"))]);
  assert.match(w.reasons("orchestrator.claim_lost")[0] ?? "", /does not start: held by scopesoup on laptop-b/);
});

test("claims across machines: an item another machine works on is not rebuilt from its log here, until its claim is gone", async () => {
  const other = { id: "scopesoup@laptop-b", name: "scopesoup on laptop-b", bot: true };
  const log = [{ at: "2026-11-18T09:00:00.000Z", by: { who: "scopesoup", machine: "laptop-b", agent: true }, kind: "session", fields: { role: "triage", outcome: "succeeded", next: "implement" } }];
  const w = world(config(), [item("1", { log, holder: { actor: other, until: new Date(T0 + 30 * 60_000).toISOString() } })]);
  w.claimant = "scopesoup@laptop-a";
  w.claims = true;
  await w.run();
  assert.equal(w.job("1"), undefined);
  assert.equal(w.events("orchestrator.recovered").length, 0);
  assert.equal(w.runner.requests.length, 0);
  // The claim ran out: the item is triaged now, and continues at the step its log names.
  w.clock.ms += 31 * 60_000;
  await w.run();
  assert.equal(w.events("orchestrator.recovered").length, 1);
  assert.equal(w.runner.requests[0]?.role, "implement");
});

test("claims across machines: a held item is renewed once less than half the time is left, not on every tick", async () => {
  const mine = { id: "scopesoup@laptop-a", name: "scopesoup on laptop-a", bot: true };
  const w = world(config(), [item("1")]);
  w.claimant = mine.id;
  w.claims = true;
  await w.run();
  const claims = (): string[] => w.calls.filter((call) => call.startsWith("claim"));
  assert.equal(claims().length, 1);
  // The expiry is fixed at 120 minutes.
  assert.equal(claims()[0], `claim 1 until ${new Date(w.clock.ms + 120 * 60_000).toISOString()}`);
  const hold = (until: number): void => {
    w.store.put(item("1", { holder: { actor: mine, until: new Date(until).toISOString() } }), "sync", new Date(w.clock.ms).toISOString());
  };
  // 70 minutes left of 120: nothing to renew.
  hold(w.clock.ms + 70 * 60_000);
  await w.run();
  assert.equal(claims().length, 1);
  // 50 minutes left: renewed for a whole period from now.
  hold(w.clock.ms + 50 * 60_000);
  await w.run();
  assert.equal(claims().at(-1), `claim 1 until ${new Date(w.clock.ms + 120 * 60_000).toISOString()}`);
  assert.equal(claims().length, 2);
  // Another machine's claim is left alone.
  w.store.put(item("1", { holder: { actor: { id: "scopesoup@laptop-b", name: "b" }, until: new Date(w.clock.ms + 1000).toISOString() } }), "sync", new Date(w.clock.ms).toISOString());
  await w.run();
  assert.equal(claims().length, 2);
});

// #277: a person's restart in the log holds until a work line follows it; the tick's own session line ends it.
describe("a restart and this machine's own session line (#277, #337 step 3)", () => {
  const scopesoup = { who: "scopesoup", machine: "laptop-a", agent: true };
  const at = new Date(T0 - 3600_000).toISOString();
  // A triage ran before; then a person put the Item back in To do on a board that had read that one session line.
  const restarted = (extra: LogRecord[] = []): WorkItem => item("1", { log: [
    { at, by: scopesoup, kind: "session", fields: { role: "triage", outcome: "succeeded", summary: "Ready.", sessionId: "s0", next: "implement" } },
    { at, by: { who: "robin", machine: "laptop-b", agent: false }, kind: "edited", fields: { changed: ["work"], restart: "todo", after: 1, via: "Put back in To do" } },
    ...extra,
  ] });
  const owedSessions = (w: World) => Object.values(loadOutbox(w.store)).flatMap((each) => each.lines.filter((line) => line.kind === "session").map((line) => `${line.fields.sessionId}${line.sent ? " sent" : ""}`));
  const fullLog = (): Error => Object.assign(new Error("The log of 1 would be over 1048576 bytes; nothing more is appended to it."), { name: "RefusedWrite" });

  test("its line owed: a restart before it does not drop the job, and the next ticks write it", async () => {
    const w = world(config(), [restarted()]);
    await w.run();
    w.logFails = { kind: "session", error: new WriteLater("the remote did not answer"), tries: 0 };
    await step(w, "1", "succeeded", TRIAGE_OK);
    assert.equal(w.events("orchestrator.job_dropped").length, 0);
    assert.deepEqual(owedSessions(w), ["s1"]);
    assert.deepEqual(roles(w), ["triage", "implement"]);
    // Written once the log takes it, at the time it was owed, and read back.
    const since = loadOutbox(w.store)[refKey(ref("1"))]!.lines[0]!.since;
    delete w.logFails;
    w.clock.ms += 1000;
    await w.run();
    assert.deepEqual(owedSessions(w), []);
    assert.deepEqual(w.store.get<WorkItem>(ref("1"))?.log?.filter((line) => line.fields.sessionId === "s1").map((line) => line.at), [since]);
    assert.equal(w.events("orchestrator.job_dropped").length, 0);
  });

  test("its line owed, then a restart that had not read it: the line is dropped, and the job goes as out of date", async () => {
    const w = world(config(), [restarted()]);
    w.store.setValue(KEYS.implement, "paused");
    await w.run();
    w.logFails = { kind: "session", error: new WriteLater("the remote did not answer"), tries: 0 };
    await step(w, "1", "succeeded", TRIAGE_OK);
    assert.equal(stepAt(w.job("1")!), "implement");
    assert.equal(w.events("orchestrator.job_dropped").length, 0);
    // Another person's board, which had read the same one session line, put the Item back in To do after the line was owed.
    w.clock.ms += 60_000;
    w.store.put(restarted([{ at: new Date(w.clock.ms).toISOString(), by: { who: "mira", machine: "laptop-b", agent: false }, kind: "edited", fields: { changed: ["work"], restart: "todo", after: 1, via: "Put back in To do" } }]), "sync", new Date(w.clock.ms).toISOString());
    await w.run();
    assert.match(w.reasons("orchestrator.line_dropped").join(" "), /1's owed session line is not written: a person started the Item again since/);
    assert.deepEqual(owedSessions(w), []);
    assert.match(w.reasons("orchestrator.job_dropped").join(" "), /a person started it again on a board since its last session/);
    // Its log is read again at the next tick, and it starts from there.
    w.clock.ms += 1000;
    await w.run();
    assert.deepEqual(roles(w), ["triage", "triage"]);
  });

  test("its line written but not read back: it counts, and the job is not dropped", async () => {
    const w = world(config(), [restarted()]);
    w.readBack = async () => {
      throw new Error("the meta ref could not be read");
    };
    await w.run();
    await step(w, "1", "succeeded", TRIAGE_OK);
    assert.equal(w.events("orchestrator.job_dropped").length, 0);
    assert.deepEqual(owedSessions(w), ["s1 sent"]);
    assert.deepEqual(roles(w), ["triage", "implement"]);
    // The next sync reads the line: it leaves the outbox, and is not written again.
    delete w.readBack;
    const written = w.lines.length;
    const since = loadOutbox(w.store)[refKey(ref("1"))]!.lines[0]!.since;
    w.store.put(restarted([{ at: since, by: scopesoup, kind: "session", fields: { role: "triage", sessionId: "s1", next: "implement" } }]), "sync", new Date(w.clock.ms).toISOString());
    w.clock.ms += 1000;
    await w.run();
    assert.deepEqual(owedSessions(w), []);
    assert.equal(w.lines.length, written);
  });

  test("its line refused for good under a restart: said, and the job parked for a person once rather than triaged again for ever", async () => {
    const w = world(config(), [restarted()]);
    await w.run();
    w.logFails = { kind: "session", error: fullLog(), tries: 0 };
    await step(w, "1", "succeeded", TRIAGE_OK);
    assert.equal(w.logFails.tries, 1);
    assert.match(w.reasons("orchestrator.host_write_failed").join(" "), /It could not be written to 1's log: The log of 1 would be over/);
    assert.deepEqual(owedSessions(w), []);
    assert.equal(parkedOf(w.job("1"))?.as, "escalated");
    assert.equal(parkedOf(w.job("1"))?.reason, "The Item's log is full (size cap): Scope Soup can't record more work on it. Close it (or move the work to a new Item).");
    assert.equal(w.events("orchestrator.job_dropped").length, 0);
    w.clock.ms += 60_000;
    await w.run();
    assert.deepEqual(roles(w), ["triage"]);
    assert.equal(w.logFails.tries, 1);
  });

  test("its owed line refused for good later: the restart drops the job once, and the step's next refused line parks it", async () => {
    const w = world(config(), [restarted()]);
    await w.run();
    w.store.setValue(KEYS.implement, "paused");
    w.logFails = { kind: "session", error: new WriteLater("the remote did not answer"), tries: 0 };
    await step(w, "1", "succeeded", TRIAGE_OK);
    assert.deepEqual(owedSessions(w), ["s1"]);
    // The next try is refused for good: the line goes, the restart before it holds, and the job goes as out of date and starts again.
    w.logFails = { kind: "session", error: fullLog(), tries: 0 };
    w.clock.ms += 1000;
    await w.run();
    assert.equal(w.events("orchestrator.job_dropped").length, 1);
    w.clock.ms += 1000;
    await w.run();
    assert.deepEqual(roles(w), ["triage", "triage"]);
    await step(w, "1", "succeeded", TRIAGE_OK);
    assert.equal(parkedOf(w.job("1"))?.as, "escalated");
    w.clock.ms += 60_000;
    await w.run();
    assert.equal(w.events("orchestrator.job_dropped").length, 1);
    assert.deepEqual(roles(w), ["triage", "triage"]);
  });

  test("a refusal for the meta branch's format parks at once with the advice to upgrade; with no restart in force nothing parks", async () => {
    const format = new Error("The meta branch is format 9 and this Scope Soup knows formats 0 to 3: upgrade. It is read only here; nothing was written.");
    format.name = "RefusedWrite";
    const w = world(config(), [restarted()]);
    await w.run();
    w.logFails = { kind: "session", error: format, tries: 0 };
    await step(w, "1", "succeeded", TRIAGE_OK);
    assert.equal(parkedOf(w.job("1"))?.as, "escalated");
    assert.match(parkedOf(w.job("1"))?.reason ?? "", /upgrade Scope Soup on this machine/);
    // No restart in force: the log at its size cap is said and the work goes on to the step the triage named.
    const plain = world(config(), [item("1")]);
    await plain.run();
    plain.logFails = { kind: "session", error: fullLog(), tries: 0 };
    await step(plain, "1", "succeeded", TRIAGE_OK);
    assert.equal(parkedOf(plain.job("1")), undefined);
    assert.deepEqual(roles(plain), ["triage", "implement"]);
  });

  test("a job owing its hand-over whose line is refused for good under a restart is dropped as out of date: it cannot park", async () => {
    const w = world(config({ level: 4, ...MERGES }), [restarted()]);
    w.queue = fakeQueue();
    w.store.addUsageSample(usage(0.1, 0.1));
    await w.run();
    await step(w, "1", "succeeded", TRIAGE_OK);
    await step(w, "1", "succeeded", IMPLEMENT_OK);
    assert.deepEqual(roles(w), ["triage", "implement", "review"]);
    // While the review runs, a person puts the Item back in To do on a board that had read every session line so far.
    const read = w.store.get<WorkItem>(ref("1"))!;
    const after = (read.log ?? []).filter((line) => line.kind === "session" && line.by.who === "scopesoup").length;
    w.store.put({ ...read, log: [...(read.log ?? []), { at: new Date(w.clock.ms).toISOString(), by: { who: "mira", machine: "laptop-b", agent: false }, kind: "edited", fields: { changed: ["work"], restart: "todo", after, via: "Put back in To do" } }] }, "sync", new Date(w.clock.ms).toISOString());
    // The merge queue is paused, so the approved change owes its hand-over when the tick looks at it.
    // The session started before the upgrade: its job kept no count of restarts, and its result is taken as before.
    const jobs = loadJobs(w.store);
    delete jobs[refKey(ref("1"))]!.restarts;
    saveJobs(w.store, jobs);
    w.logFails = { kind: "session", error: fullLog(), tries: 0 };
    w.store.setValue(KEYS.mergeQueue, "paused");
    await step(w, "1", "succeeded", REVIEW_OK);
    assert.equal(parkedOf(w.job("1")), undefined);
    assert.match(w.reasons("orchestrator.job_dropped").join(" "), /a person started it again on a board since its last session/);
  });

  for (const during of ["triage", "implement", "review"] as const) {
    test(`put back in To do on another board while its ${during} runs: the result is not taken, work only here is pushed, and it starts again at triage (#651)`, async () => {
      const w = world(config({ level: 4, ...MERGES }), [item("1")]);
      w.claims = true;
      w.claimant = "scopesoup@laptop-a";
      w.queue = fakeQueue();
      w.store.addUsageSample(usage(0.1, 0.1));
      const pushed: string[] = [];
      w.runner.unpushed = async (branch) => during !== "triage" && !pushed.includes(branch);
      w.runner.pushBranch = async (branch) => void pushed.push(branch);
      await w.run();
      const outcomes = { triage: TRIAGE_OK, implement: IMPLEMENT_OK, review: REVIEW_OK };
      const order = ["triage", "implement", "review"] as const;
      for (const role of order.slice(0, order.indexOf(during))) await step(w, "1", "succeeded", outcomes[role]);
      assert.equal(roles(w).at(-1), during);
      pushed.length = 0;
      const read = w.store.get<WorkItem>(ref("1"))!;
      const after = (read.log ?? []).filter((line) => line.kind === "session" && line.by.who === "scopesoup").length;
      w.store.put({ ...read, log: [...(read.log ?? []), { at: new Date(w.clock.ms).toISOString(), by: { who: "mira", machine: "laptop-b", agent: false }, kind: "edited", fields: { changed: ["work"], restart: "todo", after, via: "Put back in To do" } }] }, "sync", new Date(w.clock.ms).toISOString());
      const before = roles(w).length;
      await step(w, "1", "succeeded", outcomes[during]);
      for (let n = 0; n < 3 && roles(w).length === before; n++) {
        w.clock.ms += 1000;
        await w.run();
      }
      assert.match(w.reasons("orchestrator.job_dropped").join(" "), /a person started it again on a board while its session ran/);
      assert.deepEqual(roles(w).slice(before), ["triage"]);
      assert.deepEqual(pushed, during === "triage" ? [] : ["scopesoup/1"]);
      assert.equal(w.job("1")?.restarts, 1);
    });
  }
});

for (const during of ["holds for a quick answer", "wraps up"] as const) {
  test(`put back in To do on another board while its implementor ${during}: the hold is over, its work is pushed, and it starts again at triage (#651)`, async () => {
    const w = world(config(), [item("1")]);
    w.claims = true;
    w.claimant = "scopesoup@laptop-a";
    await w.run();
    await step(w, "1", "succeeded", TRIAGE_OK);
    await step(w, "1", "succeeded", BLOCKED);
    const hold = keepsOf(w.job("1"));
    assert.ok(hold?.is === "holding");
    if (during === "wraps up") {
      w.clock.ms = Date.parse(hold.until) + 1000;
      await w.run();
      assert.equal(keepsOf(w.job("1"))?.is, "wrapping");
    }
    // As a board writes it: the move answers the open question first, then comes the restart.
    answerInLog(w, "1", "Put back in To do");
    const read = w.store.get<WorkItem>(ref("1"))!;
    w.store.put({ ...read, log: [...(read.log ?? []), { at: new Date(w.clock.ms).toISOString(), by: { who: "mira", machine: "laptop-b", agent: false }, kind: "edited", fields: { changed: ["work"], restart: "todo", after: workLines(read.log ?? []), via: "Put back in To do" } }] }, "sync", new Date(w.clock.ms).toISOString());
    const before = roles(w).length;
    await w.run();
    if (during === "wraps up") {
      assert.equal(keepsOf(w.job("1"))?.is, "wrapping", "a session under way is not cut off: it commits its work");
      w.runner.end("1", "succeeded", { done: false, summary: "Half the parser done.", decision: ASKED });
    }
    for (let n = 0; n < 3 && roles(w).length === before; n++) {
      w.clock.ms += 1000;
      await w.run();
    }
    assert.match(w.reasons("orchestrator.job_dropped").join(" "), /a person started it again on a board while its session waited for an answer/);
    assert.deepEqual(roles(w).slice(before), ["triage"]);
    assert.ok(w.runner.saved.includes("push scopesoup/1"), "its work is pushed");
    assert.equal(w.events("orchestrator.hold_ended").length, 0);
  });
}

test("claims across machines: a slot freed by a lost claim's stopped session is used in the same tick (#277)", async () => {
  const mine = { id: "scopesoup@laptop-a", name: "scopesoup on laptop-a", bot: true };
  const w = world(config({ settings: { maxParallelSessions: { value: 1, reason: "test" } } }), [item("1"), item("2")]);
  w.claimant = mine.id;
  w.claims = true;
  await w.run();
  assert.deepEqual(roles(w), ["triage"]);
  // Another machine's live claim on 1 while its triage runs here: the session is stopped, and 2 takes the freed slot at once rather
  // than the tick saying the slot is in use.
  w.store.put(item("1", { holder: { actor: { id: "scopesoup@laptop-b", name: "scopesoup on laptop-b", bot: true }, until: new Date(w.clock.ms + 60 * 60_000).toISOString() } }), "sync", new Date(w.clock.ms).toISOString());
  await w.run();
  assert.equal(w.job("1"), undefined);
  assert.deepEqual(w.runner.requests.map((request) => `${request.role} ${request.subject.id}`), ["triage 1", "triage 2"]);
});

test("claims across machines: a claim lost at renewal stops the Item's session and parks it when nobody is known to go on; another machine's live claim stops it, and its job goes without asking (#437)", async () => {
  const mine = { id: "scopesoup@laptop-a", name: "scopesoup on laptop-a", bot: true };
  for (const how of ["renewal", "holder"] as const) {
    const w = world(config(), [item("1")]);
    w.claimant = mine.id;
    w.claims = true;
    await w.run();
    assert.deepEqual(roles(w), ["triage"]);
    if (how === "renewal") {
      w.store.put(item("1", { holder: { actor: mine, until: new Date(w.clock.ms + 50 * 60_000).toISOString() } }), "sync", new Date(w.clock.ms).toISOString());
      w.claim = { won: false, why: "the claim could not be shared" };
    } else {
      w.store.put(item("1", { holder: { actor: { id: "scopesoup@laptop-b", name: "scopesoup on laptop-b", bot: true }, until: new Date(w.clock.ms + 60 * 60_000).toISOString() } }), "sync", new Date(w.clock.ms).toISOString());
    }
    await w.run();
    if (how === "renewal") {
      assert.equal(parkedOf(w.job("1"))?.as, "escalated");
      assert.match(parkedOf(w.job("1"))?.reason ?? "", /^The claim on 1 was lost: the claim could not be shared\./);
    } else {
      assert.equal(w.job("1"), undefined);
      assert.equal(w.events("orchestrator.escalated").length, 0);
      assert.match(w.reasons("orchestrator.job_dropped")[0] ?? "", /^scopesoup on laptop-b holds 1 and goes on with it/);
    }
    assert.equal(w.runner.stops.length, 1, how);
    assert.match(w.reasons("orchestrator.claim_lost")[0] ?? "", /Its session here is stopped/);
    // Nothing starts again on its own: the Item waits for a person, or is the other machine's.
    w.clock.ms += 60_000;
    await w.run();
    assert.deepEqual(roles(w), ["triage"]);
  }
});

test("claims across machines: a session that is slow to stop after its claim was lost keeps its job until it is over, then the job goes without its result taken (#437)", async () => {
  const w = world(config(), [item("1")]);
  w.claimant = "scopesoup@laptop-a";
  w.claims = true;
  await w.run();
  w.runner.stopFor = () => 1;
  w.store.put(item("1", { holder: { actor: { id: "scopesoup@laptop-b", name: "scopesoup on laptop-b", bot: true }, until: new Date(w.clock.ms + 60 * 60_000).toISOString() } }), "sync", new Date(w.clock.ms).toISOString());
  w.claim = { won: false, why: "held by scopesoup on laptop-b" };
  await w.run();
  assert.equal(parkedOf(w.job("1")), undefined);
  assert.ok(w.job("1"), "its session still runs");
  await step(w, "1", "cancelled");
  assert.equal(w.job("1"), undefined);
  assert.equal(w.events("orchestrator.escalated").length, 0);
  assert.deepEqual(roles(w), ["triage"]);
});

/** A person accepted a rewrite another Item's triage proposed: the board writes the text, and the job waits until it is read back. */
function textWritten(w: World, id: string): void {
  const jobs = loadJobs(w.store);
  awaitText(jobs[refKey(ref(id))]!, { from: "before", at: new Date(w.clock.ms).toISOString() });
  w.store.tx(() => saveJobs(w.store, jobs));
}

test("a merge is not forgotten when a person changed the job since the tick's last save, also when the close then fails (#451)", async () => {
  for (const change of ["text", "another"] as const) {
    const w = world(config(QUEUE), [item("1")]);
    const queue = fakeQueue();
    w.queue = queue;
    await toHandOver(w);
    queue.drain = async (sink) => {
      queue.drain = async () => {};
      if (change === "text") textWritten(w, "1");
      else {
        const jobs = loadJobs(w.store);
        jobs[refKey(ref("1"))]!.failures++;
        w.store.tx(() => saveJobs(w.store, jobs));
      }
      await sink.deliver({ kind: "mark-merged", batch: 3, tested: SHA2, members: [{ change: ref("1"), sha: SHA2, head: SHA }] });
    };
    const deps = w.depsFor();
    await tick({ ...deps, actions: { ...deps.actions, closeMerged: async () => {
      throw new Error("the host is down");
    } } });
    const at = w.job("1")!.at;
    assert.deepEqual(at.kind === "merged" ? [at.sha, at.closeOwed] : at, [SHA2, { sha: SHA2, batch: 3 }]);
    // The next tick closes it.
    await w.run();
    assert.deepEqual(w.closes, [`1 ${SHA2} 3`]);
  }
});

test("a job rebuilt from the log that merged is marked so also when a person changed it while main was read (#451)", async () => {
  const by = { who: "scopesoup", machine: "laptop-a", agent: true };
  const log = [
    { at: "2026-11-18T09:00:00.000Z", by, kind: "session", fields: { role: "implement", outcome: "succeeded", next: "review" } },
    { at: "2026-11-18T09:01:00.000Z", by, kind: "revision", fields: { sha: HEAD, branch: "scopesoup/1" } },
  ];
  for (const change of ["text", "todo"] as const) {
    const w = world(config(), [item("1", { log })]);
    w.closesItself = true;
    w.runner.main = MAIN_MERGED;
    const fetchMain = w.runner.fetchMain.bind(w.runner);
    let changed = false;
    w.runner.fetchMain = async (branch) => {
      if (!changed && w.job("1")) {
        changed = true;
        if (change === "text") textWritten(w, "1");
        else {
          const jobs = loadJobs(w.store);
          pick(jobs[refKey(ref("1"))]!, "Ada", "todo");
          w.store.tx(() => saveJobs(w.store, jobs));
        }
      }
      return fetchMain(branch);
    };
    await w.run();
    assert.ok(changed);
    assert.deepEqual(w.closes, change === "text" ? [`1 ${HEAD} -`] : [], change);
    assert.equal(w.events("orchestrator.merged").length, change === "text" ? 1 : 0, change);
  }
});

test("a hold a person answered while its wrap-up failed to start is not said to have had no answer (#451)", async () => {
  const w = world(config(), [item("1")]);
  const at = new Date(T0).toISOString();
  saveJobs(w.store, { [refKey(ref("1"))]: pickedReview("1", {
    pick: undefined, head: undefined, implement: { done: false, summary: "Asked about metres." }, agentSession: "agent-s1",
    at: { kind: "parked", step: "implement", parked: { as: "needs-decision", reason: "Metres?", at, byStep: true }, keeps: { is: "holding", until: new Date(T0 + 4 * 60_000).toISOString(), instance: "run-1" } },
  }) });
  w.clock.ms = T0 + 5 * 60_000;
  const start = w.runner.start.bind(w.runner);
  let tried = 0;
  w.runner.start = async (request) => {
    if (request.message !== WRAP_UP) return start(request);
    tried++;
    assert.ok(releaseJob(w.store, ref("1"), "Ada", new Date(w.clock.ms).toISOString(), "Ada answered: metres"));
    throw new Error("no such session");
  };
  await w.run();
  assert.equal(tried, 1);
  assert.deepEqual(w.reasons("orchestrator.hold_ended"), []);
  assert.equal(parkedOf(w.job("1")), undefined);
  assert.equal(w.job("1")?.agentSession, "agent-s1", "the answer goes on with the session that asked");
});

test("a store lost after the queue pushed an Item's change: the job rebuilt from the log is merged and the Item closed, not built again (#238)", async () => {
  const by = { who: "scopesoup", machine: "laptop-a", agent: true };
  const log = [
    { at: "2026-11-18T09:00:00.000Z", by, kind: "session", fields: { role: "implement", outcome: "succeeded", next: "review" } },
    { at: "2026-11-18T09:01:00.000Z", by, kind: "revision", fields: { sha: HEAD, branch: "scopesoup/1" } },
  ];
  const w = world(config(), [item("1", { log })]);
  w.closesItself = true;
  w.runner.main = MAIN_MERGED;
  await w.run();
  assert.equal(w.job("1")?.at.kind, "merged");
  assert.deepEqual(roles(w), []);
  assert.match(w.reasons("orchestrator.merged")[0] ?? "", /it merged while no store here knew/);
  assert.ok(w.calls.includes(`appendLog 1 merged ${JSON.stringify({ sha: HEAD, target: "main" })}`));
  assert.deepEqual(w.closes, [`1 ${HEAD} -`]);
  // Not on main yet: it goes on as before, unmerged.
  const v = world(config(), [item("1", { log })]);
  v.closesItself = true;
  await v.run();
  assert.deepEqual([v.job("1")?.at.kind === "merged", v.reasons("orchestrator.merged"), v.closes], [false, [], []]);
});

test("a store lost after a review of nothing committed: its commit is main's own, so nothing merged and the Item goes on (#668)", async () => {
  const line = (minute: number, kind: string, fields: Record<string, unknown>, by: LogRecord["by"] = { who: "scopesoup", machine: "laptop-a", agent: true }): LogRecord => ({ at: new Date(T0 - (10 - minute) * 60_000).toISOString(), by, kind, fields });
  const built = line(1, "session", { role: "implement", outcome: "succeeded", next: "review" });
  const review = (verdict: string, findings: string[], next?: string) => [line(2, "review", { sha: HEAD, verdict, findings }), line(3, "session", { role: "review", outcome: "succeeded", ...(next ? { next } : {}) })];
  const rebuilt = async (log: LogRecord[], cfg = config()) => {
    const w = world(cfg, [item("1", { log })]);
    w.closesItself = true;
    w.runner.main = MAIN_MERGED;
    await w.run();
    return { w, merged: [w.job("1")?.at.kind === "merged", w.calls.filter((call) => call.startsWith("appendLog 1 merged")).length, w.closes.length] };
  };
  // It has findings: the implementor gets them.
  const found = await rebuilt([built, ...review("fail", ["[must] The greeting is still missing."], "implement")]);
  assert.deepEqual(found.merged, [false, 0, 0]);
  assert.deepEqual(roles(found.w), ["implement"]);
  assert.match(found.w.runner.requests[0]?.message ?? JSON.stringify(found.w.runner.requests[0]?.vars), /The greeting is still missing/);
  // It agrees that nothing is left, and the Item was not closed yet; or its session line was lost: looked at again, not closed.
  assert.deepEqual((await rebuilt([built, ...review("pass", [], "review")])).merged, [false, 0, 0]);
  assert.deepEqual((await rebuilt([built, review("pass", [])[0]!])).merged, [false, 0, 0]);
  // An approved change whose revision line an outage lost goes on to its merge, and has merged (#268).
  assert.deepEqual((await rebuilt([built, ...review("pass", [])])).merged, [true, 1, 1]);
  assert.deepEqual((await rebuilt([built, review("pass", [])[0]!, line(3, "session", { role: "review", outcome: "succeeded", next: "implement", merge: true })])).merged, [true, 1, 1]);
  // Its revision merged, but a person reopened the Item or put it back in To do since: the new work has not (#344).
  const person = { who: "Ada", agent: false };
  const merged = [built, line(1, "revision", { sha: HEAD, branch: "scopesoup/1" }), ...review("pass", [])];
  const triaged = line(6, "session", { role: "triage", outcome: "succeeded", ready: true, size: "small", next: "implement" });
  for (const again of [[line(4, "edited", { state: "done" }, person), line(5, "edited", { state: "todo" }, person)], [line(5, "edited", { restart: "todo", after: 4 }, person)]]) {
    const { w, merged: closed } = await rebuilt([...merged, ...again, triaged]);
    assert.deepEqual([closed, roles(w)], [[false, 0, 0], ["implement"]]);
  }
  // The implementor commits nothing again: checked by a review, as on the machine of the first round.
  const { w: second } = await rebuilt([built, ...review("fail", ["[must] The greeting is still missing."], "implement")], config({ level: 3 }));
  second.runner.commitsAhead = async () => 0;
  await step(second, "1", "succeeded", { done: true, summary: "Item 1 is already done on main." });
  assert.deepEqual([roles(second), second.reasons("orchestrator.retry_scheduled")], [["implement", "review"], []]);
});

test("claims across machines: the store was lost with a job whose work is only here, and the log starts the Item as new: the claim stays and the push is owed until it is through", async () => {
  const holder = { actor: { id: "scopesoup@laptop-a", name: "scopesoup on laptop-a", bot: true }, until: new Date(T0 + 50 * 60_000).toISOString() };
  const lost = (aheadOfRemote: boolean) => {
    // In Backlog, so no triage starts here in the same tick and takes the branch over.
    const w = world(config(), [item("1", { holder, backlog: true })]);
    w.claimant = holder.actor.id;
    w.claims = true;
    w.runner.aheadOfRemote = aheadOfRemote;
    return w;
  };
  const w = lost(true);
  w.runner.saveFails = true;
  await w.run();
  assert.deepEqual(readOwedPushes(w.store).map((each) => [each.item, each.branch]), [[refKey(ref("1")), "scopesoup/1"]]);
  assert.match(w.reasons("orchestrator.push_owed")[0] ?? "", /^1 has work on scopesoup\/1 found only here, and no job/);
  await w.run();
  assert.deepEqual([w.calls.filter((call) => call.startsWith("release")), w.reasons("orchestrator.push_owed").length], [[], 1]);
  // The remote takes it again: pushed, and only then the claim goes back.
  w.runner.saveFails = false;
  w.clock.ms += 31 * 60_000;
  await w.run();
  await w.run();
  assert.deepEqual([w.runner.saved.filter((each) => each.startsWith("push")), readOwedPushes(w.store), w.calls.filter((call) => call.startsWith("release"))], [["push scopesoup/1"], [], ["release 1"]]);
  // A person started it over last: the push is owed, and no claim is kept for it (#344).
  const over = lost(true);
  over.runner.saveFails = true;
  over.store.put(item("1", { holder, backlog: true, log: [{ at: new Date(T0).toISOString(), by: { who: "Ada", agent: false }, kind: "edited", fields: { restart: "todo", after: 0 } }] }), "sync", new Date(T0).toISOString());
  await over.run();
  assert.deepEqual([readOwedPushes(over.store).map((each) => [each.branch, each.letGo]), over.calls.filter((call) => call.startsWith("release"))], [[["scopesoup/1", true]], ["release 1"]]);
  // Whether there is work cannot be read: nothing is owed on a guess, and the claim is not given back yet.
  const unread = lost(true);
  unread.runner.unpushedUnread = true;
  await unread.run();
  assert.deepEqual([readOwedPushes(unread.store), unread.calls.filter((call) => call.startsWith("release"))], [[], []]);
  // Nothing only here: the claim goes back at once.
  const none = lost(false);
  await none.run();
  assert.deepEqual([readOwedPushes(none.store), none.calls.filter((call) => call.startsWith("release"))], [[], ["release 1"]]);
});

test("claims across machines: the store was lost, and another machine took the Item before the first tick: the work found only here is owed (#672)", async () => {
  const other = { actor: { id: "scopesoup@laptop-b", name: "scopesoup on laptop-b", bot: true }, until: new Date(T0 + 50 * 60_000).toISOString() };
  const worked = (who: string, agent: boolean) => [{ at: new Date(T0 - 60_000).toISOString(), by: { who, agent, machine: "laptop-a" }, kind: "claimed", fields: {} }];
  const lost = (over: Parameters<typeof item>[1], branches = ["scopesoup/1"]) => {
    const w = world(config(), [item("1", { log: worked("scopesoup", true), ...over })]);
    w.claimant = "scopesoup@laptop-a";
    w.claims = true;
    w.runner.aheadOfRemote = true;
    w.runner.branches = branches;
    return w;
  };
  const owed = (w: ReturnType<typeof lost>) => readOwedPushes(w.store).map((each) => [each.item, each.branch]);
  const w = lost({ holder: other });
  w.runner.saveFails = true;
  await w.run();
  assert.deepEqual(owed(w), [[refKey(ref("1")), "scopesoup/1"]]);
  assert.equal(w.job("1"), undefined, "the other machine goes on with it");
  // Pushed (merged into the other machine's branch, as `pushBranch` does) once the remote takes it.
  w.runner.saveFails = false;
  w.clock.ms += 31 * 60_000;
  await w.run();
  assert.deepEqual([w.runner.saved.filter((each) => each.startsWith("push")), owed(w)], [["push scopesoup/1"], []]);
  // Looked for once: what a job here leaves later is that job's to push.
  w.runner.aheadOfRemote = true;
  await w.run();
  assert.deepEqual(owed(w), []);
  // The remote cannot be read at first: looked for again until it can.
  const unread = lost({ holder: other });
  unread.runner.saveFails = true;
  unread.runner.unpushedUnread = true;
  await unread.run();
  assert.deepEqual(owed(unread), []);
  delete unread.runner.unpushedUnread;
  await unread.run();
  assert.deepEqual(owed(unread).length, 1);
  // The Item is read into the new store only after its first tick.
  const late = lost({ holder: other }, ["scopesoup/2"]);
  late.runner.saveFails = true;
  await late.run();
  late.store.put(item("2", { holder: other, log: worked("scopesoup", true) }), "sync", new Date(T0).toISOString());
  await late.run();
  assert.deepEqual(owed(late), [[refKey(ref("2")), "scopesoup/2"]]);
  // One branch that can never be read does not keep the others back.
  const broken = lost({ holder: other }, ["scopesoup/1", "scopesoup/2"]);
  broken.store.put(item("2", { holder: other, log: worked("scopesoup", true) }), "sync", new Date(T0).toISOString());
  broken.runner.saveFails = true;
  broken.runner.brokenBranch = "scopesoup/1";
  await broken.run();
  assert.deepEqual(owed(broken), [[refKey(ref("2")), "scopesoup/2"]]);
  // The first tick is cut off after it read the logs: the next one still looks.
  const cut = lost({ holder: other });
  cut.runner.saveFails = true;
  // An Item of no other machine, whose log that tick reads.
  cut.store.put(item("3", { backlog: true, log: worked("Ada", false) }), "sync", new Date(T0).toISOString());
  const { list } = cut.store;
  cut.store.list = ((kind: Parameters<typeof list>[0]) => {
    if (kind === "change" && !isNewStore(cut.store)) throw new Error("cut off");
    return list.call(cut.store, kind);
  }) as typeof list;
  await cut.run().catch(() => undefined);
  cut.store.list = list;
  assert.deepEqual(owed(cut), []);
  await cut.run();
  assert.deepEqual(owed(cut), [[refKey(ref("1")), "scopesoup/1"]]);
  // A person's To do since, also once this machine let its claim go and the other machine's triage came after it: the old work stays here.
  const line = (kind: string, who: string, agent: boolean, machine: string, fields: Record<string, unknown> = {}) => ({ at: new Date(T0 - 30_000).toISOString(), by: { who, agent, machine }, kind, fields });
  const aside = lost({ holder: other, log: [...worked("scopesoup", true), line("edited", "Ada", false, "laptop-a", { restart: "todo", after: 0 }), line("released", "scopesoup", true, "laptop-a"), line("session", "scopesoup", true, "laptop-b", { role: "triage" })] });
  aside.runner.saveFails = true;
  await aside.run();
  assert.deepEqual([owed(aside), aside.reasons("orchestrator.branch_kept")], [[], ["1 has work on scopesoup/1 found only here, and a person set that work aside since: it is not pushed, and the branch stays here."]]);
  // Closed, a person's own (they hold it, they had it after the agents, or no agent of this machine worked on it), or a branch that no
  // Item here has: left alone.
  const had = [...worked("scopesoup", true), { ...worked("Ada", false)[0]!, at: new Date(T0 - 30_000).toISOString() }, { ...worked("Ada", false)[0]!, at: new Date(T0 - 20_000).toISOString(), kind: "released" }];
  const ada = { actor: { id: "ada", name: "Ada" } };
  for (const w of [lost({ holder: other, state: "abandoned" }), lost({ holder: ada }), lost({ log: worked("Ada", false), backlog: true }), lost({ holder: other, log: had }), lost({ holder: other }, ["scopesoup/9"])]) {
    w.runner.saveFails = true;
    await w.run();
    assert.deepEqual(owed(w), []);
  }
});

test("claims across machines: a wait for a person's answers holds no claim; the step after the answer claims, and a job another machine won is dropped here without acting (#271)", async () => {
  const mine = { id: "scopesoup@laptop-a", name: "scopesoup on laptop-a", bot: true };
  const other = { id: "scopesoup@laptop-b", name: "scopesoup on laptop-b", bot: true };
  for (const winner of ["here", "laptop-b"] as const) {
    const w = world(config(), [item("1")]);
    w.claimant = mine.id;
    w.claims = true;
    const at = new Date(T0).toISOString();
    // Parked on the implementor's question, which is in the Item's log; this machine still holds the claim it worked under.
    saveJobs(w.store, { [refKey(ref("1"))]: pickedReview("1", { pick: undefined, triage: { ready: true, size: "small", paths: [] }, at: { kind: "parked", step: "implement", parked: { as: "needs-decision", reason: "Metres or feet?", at, byStep: true } } }) });
    w.store.put(item("1", { holder: { actor: mine, until: new Date(w.clock.ms + 50 * 60_000).toISOString() } }), "sync", at);
    await w.run();
    // Let go, not renewed (50 minutes left would renew a claim of work under way).
    assert.deepEqual(w.calls.filter((call) => call.startsWith("claim") || call.startsWith("release")), ["release 1"], winner);
    assert.match(w.reasons("orchestrator.claim_released")[0] ?? "", /^1 waits for a person's answers \(park 0@/);
    w.store.put(item("1"), "sync", at);
    await w.run();
    assert.equal(w.calls.filter((call) => call.startsWith("claim") || call.startsWith("release")).length, 1, "nothing more while it waits");
    // A person answers; whichever machine wins the claim goes on.
    assert.ok(releaseJob(w.store, ref("1"), "Ada", at, "Ada answered: metres."));
    if (winner === "laptop-b") {
      w.claim = { won: false, why: "held by scopesoup on laptop-b" };
      w.store.put(item("1", { holder: { actor: other, until: new Date(w.clock.ms + 120 * 60_000).toISOString() } }), "sync", at);
    }
    w.clock.ms += 1000;
    await w.run();
    if (winner === "here") {
      assert.deepEqual(roles(w), ["implement"]);
      assert.equal(w.calls.filter((call) => call.startsWith("claim")).length, 1);
    } else {
      assert.deepEqual(roles(w), []);
      assert.equal(w.job("1"), undefined);
      assert.match(w.reasons("orchestrator.job_dropped")[0] ?? "", /^scopesoup on laptop-b holds 1 and goes on with it: the job here is dropped without acting/);
      assert.ok(w.runner.released.includes(workspaceKey(ref("1"))));
      assert.equal(w.events("orchestrator.tick_failed").length, 0);
    }
  }
});

// It still waits for the push because an escalation without `byStep` does not resume its step: its answer forgets the job, which waits for
// the push it owes (`releaseIn`, #337 step 4).
test("an escalation answered in the log by its set while its work could not be pushed keeps its claim and goes on once the work is pushed (#337)", async () => {
  const mine = { id: "scopesoup@laptop-a", name: "scopesoup on laptop-a", bot: true };
  const w = world(config(), [item("1")]);
  w.claimant = mine.id;
  w.claims = true;
  const at = new Date(T0).toISOString();
  // Parked on an escalation whose question line never reached the log (its writes failed), with work only this clone has.
  const job = pickedReview("1", { pick: undefined, triage: { ready: true, size: "small", paths: [] }, at: { kind: "parked", step: "implement", parked: { as: "escalated", reason: "Writes to the log fail.", at } }, unpushed: { since: at, lastError: "the remote did not answer" } });
  saveJobs(w.store, { [refKey(ref("1"))]: job });
  // A person answered on this board: the answer names the park's set, as its question was not read back.
  const answer: LogRecord = { at, by: { who: "Ada", agent: false }, kind: "answer", fields: { answer: "Fixed the credential: go on.", toSet: parkSet(job as Job) } };
  w.store.put(item("1", { log: [answer], holder: { actor: mine, until: new Date(w.clock.ms + 50 * 60_000).toISOString() } }), "sync", at);
  w.runner.aheadOfRemote = true;
  w.runner.saveFails = true;
  await w.run();
  assert.equal(parkedOf(w.job("1"))?.as, "escalated", "an answer waits while the work is only here");
  w.runner.saveFails = false;
  for (let i = 0; i < 3 && parkedOf(w.job("1")); i++) {
    // The claim is kept while the answered park waits here.
    assert.deepEqual(w.calls.filter((call) => call.startsWith("release")), [], "the claim was kept while it waited");
    w.clock.ms += 1000;
    await w.run();
  }
  assert.equal(w.job("1")?.unpushed, undefined);
  assert.equal(parkedOf(w.job("1")), undefined, "the answer in the log released it once the work was pushed");
  assert.match(w.reasons("orchestrator.job_released").at(-1) ?? "", /^Ada answered: Fixed the credential: go on\. \(read from the item's log\)/);
});

// The log's count of the other machine's lines was kept with the job, so those read while the job was here were never read for a new one.
test("claims across machines: a job let go because another board accepted its rewrite is rebuilt from the log, where another machine asked at implement: its answer leads to implement, not a second triage (#686)", async () => {
  const w = world(config(), [item("1")]);
  w.claimant = "scopesoup@laptop-b";
  w.claims = true;
  w.store.addUsageSample(usage(0.1, 0.1));
  const time = (minutes: number): string => new Date(T0 + minutes * 60_000).toISOString();
  const read = (log: LogRecord[], openQuestions: WorkItem["openQuestions"] = []) => w.store.put(item("1", { log, openQuestions, needsDecision: openQuestions.length > 0 }), "sync", new Date(w.clock.ms).toISOString());
  const here = { who: "scopesoup", machine: "laptop-b", agent: true as const };
  const other = { who: "scopesoup", machine: "laptop-a", agent: true as const };
  const ada = { who: "Ada", agent: false as const };
  // This machine's job waits on triage's rewrite.
  const rewrite = "Triage proposes a new description (round 1).";
  const log: LogRecord[] = [
    { at: time(0), by: here, kind: "question", fields: { question: rewrite, parked: "needs-decision", set: `1@${time(0)}`, rewrite: 1 } },
    { at: time(0), by: here, kind: "session", fields: { role: "triage", outcome: "succeeded", sessionId: "b1", ready: true, size: "small", paths: [] } },
  ];
  read(log, [{ at: time(0), by: here, question: rewrite, options: [], set: `1@${time(0)}` }]);
  await w.run();
  assert.equal(parkedOf(w.job("1"))?.reason, rewrite);
  // Read in one sync: a person accepted it on laptop-a's board, and laptop-a's implementor stopped and asked.
  const stopped = "The implementer stopped: metres or feet?";
  log.push(
    { at: time(1), by: ada, kind: "answer", fields: { answer: "Accepted.", to: time(0), toBy: here, toQuestion: rewrite, toSet: `1@${time(0)}` } },
    { at: time(2), by: other, kind: "question", fields: { question: stopped, parked: "escalated", step: "implement", set: `2@${time(2)}` } },
    { at: time(2), by: other, kind: "session", fields: { role: "implement", outcome: "succeeded", sessionId: "a1", summary: "Could not finish." } },
  );
  w.clock.ms += 3 * 60_000;
  read(log, [{ at: time(2), by: other, question: stopped, options: [], set: `2@${time(2)}` }]);
  await w.run();
  assert.equal(w.events("orchestrator.job_released").length, 1);
  // Then a person answers laptop-a's question on this board.
  w.clock.ms += 60_000;
  read([...log, { at: time(4), by: ada, kind: "answer", fields: { answer: "Metres.", to: time(2), toBy: other, toQuestion: stopped, toSet: `2@${time(2)}` } }]);
  await w.run();
  w.clock.ms += 1000;
  await w.run();
  assert.deepEqual(roles(w), ["implement"]);
});

test("held for a split: a person's medium read from the log, set on another board, lets the park go here, also a job rebuilt without a verdict (#369)", async () => {
  for (const [verdict, reason] of [[true, TOO_LARGE], [undefined, TOO_LARGE], [true, SET_LARGE]] as const) {
    const w = world(config(), [item("1")]);
    const at = new Date(T0).toISOString();
    const job: Job = { item: ref("1"), workspace: workspaceKey(ref("1")), branch: "scopesoup/1", failures: 0, fixRounds: 0, startedAt: at, at: atStep("triage"), triage: { ready: true, size: "large", paths: ["src/a"] } };
    job.at = { kind: "parked", step: "triage", parked: { as: "not-ready", reason, at, ...(verdict ? { verdict } : {}) } } as Job["at"];
    saveJobs(w.store, { [refKey(ref("1"))]: job });
    // Still large in the log: held.
    w.store.put(item("1", { log: [{ at, by: { who: "Ada", agent: false }, kind: "scope", fields: { size: "large", paths: [] } }] }), "sync", at);
    await w.run();
    assert.equal(parkedOf(w.job("1"))?.reason, reason);
    // Ada set medium on another board: the next tick here lets it go, unless a request on this board is ending the park already.
    w.store.put(item("1", { log: [{ at, by: { who: "Ada", agent: false }, kind: "scope", fields: { size: "medium", paths: [] } }] }), "sync", at);
    freeingForSplit.add(refKey(ref("1")));
    w.clock.ms += 1000;
    await w.run();
    freeingForSplit.delete(refKey(ref("1")));
    assert.equal(parkedOf(w.job("1"))?.reason, reason, "left to the request");
    w.clock.ms += 1000;
    await w.run();
    assert.equal(parkedOf(w.job("1")), undefined, `verdict ${String(verdict)}`);
    assert.ok(w.reasons("orchestrator.step").some((reason) => /^Size set to medium by Ada: no longer held for a split\. Next: implement\./.test(reason)));
  }
});

test("held for a split: another machine's question about the park is ended here only under the claim; without it nothing is written and the tick does not churn (#369, #437)", async () => {
  const w = world(config(), [item("1")]);
  w.claimant = "scopesoup@laptop-a";
  w.claims = true;
  w.claim = { won: false, why: "scopesoup on laptop-b claimed it first" };
  const at = new Date(T0).toISOString();
  // Rebuilt from the log here; laptop-b's triage parked it and asked.
  const job: Job = { item: ref("1"), workspace: workspaceKey(ref("1")), branch: "scopesoup/1", failures: 0, fixRounds: 0, startedAt: at, at: atStep("triage") };
  job.at = { kind: "parked", step: "triage", parked: { as: "not-ready", reason: TOO_LARGE, at } } as Job["at"];
  saveJobs(w.store, { [refKey(ref("1"))]: job });
  const other = { who: "scopesoup", machine: "laptop-b", agent: true as const };
  const log: LogRecord[] = [
    { at, by: other, kind: "session", fields: { role: "triage", outcome: "succeeded", sessionId: "b1", ready: true, size: "large", paths: [] } },
    { at, by: other, kind: "question", fields: { question: TOO_LARGE, parked: "not-ready", set: `1@${at}` } },
    { at, by: { who: "Ada", agent: false }, kind: "scope", fields: { size: "medium", paths: [] } },
  ];
  w.store.put(item("1", { openQuestions: [{ at, by: other, question: TOO_LARGE, options: [], set: `1@${at}` }], needsDecision: true, log }), "sync", at);
  for (let i = 0; i < 4; i++) {
    w.clock.ms += 20_000;
    await w.run();
  }
  assert.equal(w.reasons("orchestrator.step").filter((reason) => /no longer held for a split/.test(reason)).length, 0);
  assert.equal(w.calls.filter((call) => call.startsWith("appendLog 1 answer")).length, 0);
  assert.ok(w.events("orchestrator.job_dropped").length <= 1, "dropped at most once, not at every tick");
  assert.equal(w.events("orchestrator.recovered").length, 0);
});

test("a person's smaller size, read after this machine read the log of an answered question about a split, sends the Item to implement, not triage (#485)", async () => {
  const w = world(config(), [item("1")]);
  w.claimant = "scopesoup@laptop-a";
  w.claims = true;
  w.store.addUsageSample(usage(0.1, 0.1));
  const at = new Date(T0).toISOString();
  const other = { who: "scopesoup", machine: "laptop-b", agent: true as const };
  const log: LogRecord[] = [
    { at, by: other, kind: "question", fields: { question: TOO_LARGE, parked: "not-ready", set: `1@${at}` } },
    { at, by: { who: "Ada", agent: false }, kind: "answer", fields: { answer: "Go on with it.", toSet: `1@${at}`, toQuestion: TOO_LARGE } },
    { at, by: other, kind: "session", fields: { role: "triage", outcome: "succeeded", sessionId: "b1", ready: true, size: "large", paths: [] } },
  ];
  // Read here while in Backlog: the answer asks for a triage that proposes the split, and nothing starts there.
  w.store.put(item("1", { backlog: true, log }), "sync", at);
  await w.run();
  assert.deepEqual(roles(w), []);
  // Then a person sets its size to medium on laptop-b's board and moves it to To do; this machine reads both.
  w.clock.ms += 60_000;
  w.store.put(item("1", { log: [...log, { at, by: { who: "Ada", agent: false }, kind: "scope", fields: { size: "medium", paths: [] } }] }), "sync", at);
  await w.run();
  assert.deepEqual(roles(w), ["implement"]);
});

test("claims across machines: a job waiting at a step while another machine's questions are open on the Item is out of date and dropped without acting (#271)", async () => {
  const w = world(config(), [item("1")]);
  w.claimant = "scopesoup@laptop-a";
  w.claims = true;
  const at = new Date(T0).toISOString();
  saveJobs(w.store, { [refKey(ref("1"))]: pickedReview("1", { pick: undefined, head: undefined, triage: { ready: true, size: "small", paths: [] }, at: atStep("implement") }) });
  const asked = { at, by: { who: "scopesoup", machine: "laptop-b", agent: true }, question: "Metres or feet?", options: [], set: `1@${at}` };
  w.store.put(item("1", { openQuestions: [asked], needsDecision: true }), "sync", at);
  await w.run();
  assert.deepEqual(roles(w), []);
  assert.equal(w.job("1"), undefined);
  assert.match(w.reasons("orchestrator.job_dropped")[0] ?? "", /^1 is out of date here: another machine's Scope Soup went on with it and asks a person about it now/);
  assert.equal(w.calls.filter((call) => call.startsWith("claim")).length, 0, "nothing is claimed for it");
});

test("a person's hold never runs out: a passed `until` on an Item whose job waits at implement starts no session and claims nothing (#443)", async () => {
  const w = world(config(), [item("1")]);
  w.claimant = "scopesoup@laptop-a";
  w.claims = true;
  w.store.addUsageSample(usage(0.1, 0.1));
  const at = new Date(T0).toISOString();
  saveJobs(w.store, { [refKey(ref("1"))]: pickedReview("1", { pick: undefined, head: undefined, triage: { ready: true, size: "small", paths: [] }, at: atStep("implement") }) });
  w.store.put(item("1", { holder: { actor: { id: "a", name: "Ada" }, until: new Date(T0 - 60 * 60_000).toISOString() } }), "sync", at);
  await w.run();
  await w.run();
  assert.deepEqual(roles(w), []);
  assert.equal(w.calls.filter((call) => call.startsWith("claim")).length, 0, "nothing is claimed over a person's hold");
});

// A question that could not be posted (the remote down) never reached the log, so another machine took the Item once the claim here ran
// out, went on and asked a person itself; posting this one now would act a second time on the same input (#284, multiplayer seed 107).
test("claims across machines: a park whose question is still to be posted is out of date once another machine's questions are open (#284)", async () => {
  const w = world(config(), [item("1")]);
  w.claimant = "scopesoup@laptop-a";
  w.claims = true;
  const at = new Date(T0).toISOString();
  const parked = { as: "escalated" as const, reason: "metaBranch could not be written.", at, byStep: true as const, retry: "post" as const, posting: "Nothing to change?" };
  saveJobs(w.store, { [refKey(ref("1"))]: pickedReview("1", { pick: undefined, head: undefined, triage: { ready: true, size: "small", paths: [] }, at: { kind: "parked", step: "implement", parked } }) });
  const asked = { at, by: { who: "scopesoup", machine: "laptop-b", agent: true }, question: "Nothing to change?", options: [], set: `1@${at}` };
  w.store.put(item("1", { openQuestions: [asked], needsDecision: true }), "sync", at);
  await w.run();
  assert.equal(w.job("1"), undefined);
  assert.match(w.reasons("orchestrator.job_dropped")[0] ?? "", /^1 is out of date here: another machine's Scope Soup went on with it and asks a person about it now/);
  assert.equal(w.lines.filter((line) => line.startsWith("1 question")).length, 0, "nothing is posted");
});

describe("a question asked offline by a machine that had lost the Item (#627)", () => {
  const at = new Date(T0).toISOString();
  const by = { who: "scopesoup", machine: "laptop-a", agent: true as const };
  const asked = { at, by, question: "Metres or feet?", options: [], set: `1@${at}` };
  const holder = (id: string) => ({ actor: { id: `scopesoup@${id}`, name: `scopesoup on ${id}`, bot: true }, until: new Date(T0 + 60 * 60_000).toISOString() });
  const on = (claimant: string, own: Partial<Job>) => {
    const w = world(config(), [item("1")]);
    w.claimant = `scopesoup@${claimant}`;
    w.claims = true;
    saveJobs(w.store, { [refKey(ref("1"))]: { item: ref("1"), workspace: workspaceKey(ref("1")), branch: "scopesoup/1", failures: 0, fixRounds: 0, startedAt: at, triage: { ready: true, size: "small", paths: [] }, at: atStep("implement"), ...own } });
    return w;
  };
  const parked: Partial<Job> = { parks: 1, at: { kind: "parked", step: "implement", parked: { as: "escalated", reason: "Metres or feet?", at, byStep: true } } };

  test("is withdrawn with a line that says why, and the job goes: the machine that holds the Item goes on", async () => {
    const w = on("laptop-a", parked);
    w.store.put(item("1", { openQuestions: [{ ...asked, late: true }], needsDecision: true, holder: holder("laptop-b") }), "sync", at);
    await w.run();
    assert.equal(w.job("1"), undefined);
    const answers = w.calls.filter((call) => call.startsWith("appendLog 1 answer"));
    assert.equal(answers.length, 1);
    assert.match(answers[0]!, /scopesoup on laptop-b had 1 and was going on with it before this question reached the other machines/);
    assert.match(w.reasons("orchestrator.question_withdrawn")[0] ?? "", /^The question asked here on 1 is withdrawn: /);
  });

  test("is withdrawn as well when it proposes a restructuring, with no decision on that", async () => {
    const proposal = { id: "abc12345", reason: "Two things in one.", ops: [] };
    const w = on("laptop-a", { parks: 1, at: { kind: "parked", step: "triage", parked: { as: "needs-decision", reason: "Two things in one.", at }, ask: { is: "restructuring", proposal } } });
    w.store.put(item("1", { openQuestions: [{ ...asked, question: "Two things in one.", proposal, late: true }], needsDecision: true, holder: holder("laptop-b") }), "sync", at);
    await w.run();
    assert.equal(w.job("1"), undefined);
    const answers = w.calls.filter((call) => call.startsWith("appendLog 1 answer"));
    assert.equal(answers.length, 1);
    assert.doesNotMatch(answers[0]!, /"proposal"/);
  });

  test("is withdrawn as well when the machine that went on let the Item go to wait for its own question (#628)", async () => {
    const theirs = { at, by: { ...by, machine: "laptop-b" }, question: "How big?", options: [], set: `1@${at}b` };
    const open = [theirs, { ...asked, late: true as const }];
    const w = on("laptop-a", parked);
    w.store.put(item("1", { openQuestions: open, needsDecision: true }), "sync", at);
    await w.run();
    assert.equal(w.job("1"), undefined);
    const answers = w.calls.filter((call) => call.startsWith("appendLog 1 answer"));
    assert.equal(answers.length, 1, "laptop-b's question stays");
    assert.match(answers[0]!, new RegExp(`"toSet":"${asked.set}"`));
    assert.equal(w.events("orchestrator.question_withdrawn").length, 1);
    const b = on("laptop-b", { ...parked, at: { kind: "parked", step: "implement", parked: { as: "escalated", reason: "How big?", at, byStep: true } } });
    b.store.put(item("1", { openQuestions: open, needsDecision: true }), "sync", at);
    await b.run();
    assert.ok(b.job("1"), "laptop-b goes on waiting");
    assert.equal(b.calls.filter((call) => call.startsWith("appendLog 1 answer")).length, 0);
  });

  test("stays when it reached the others in time", async () => {
    const w = on("laptop-a", parked);
    w.store.put(item("1", { openQuestions: [asked], needsDecision: true, holder: holder("laptop-b") }), "sync", at);
    await w.run();
    assert.equal(w.calls.filter((call) => call.startsWith("appendLog 1 answer")).length, 0);
    assert.ok(w.job("1"), "the wait stands");
  });

  test("does not stop the machine that holds the Item", async () => {
    for (const late of [true, false]) {
      const w = on("laptop-b", {});
      w.store.put(item("1", { openQuestions: [{ ...asked, ...(late ? { late } : {}) }], needsDecision: true, holder: holder("laptop-b") }), "sync", at);
      await w.run();
      assert.equal(w.events("orchestrator.job_dropped").length, late ? 0 : 1, `late: ${late}`);
    }
  });
});

// Another machine's triage settled on the Item (its session line, its blockers, its release) while this machine took it after that
// machine's claim had run out by this clock: the claim's fetch brings those lines in, so the second triage does not start (#337 step 2,
// multiplayer seed 611).
test("claims across machines: a start whose claim read-back finds another machine's newer session line, or a blocker, does not start (#337)", async () => {
  const at = new Date(T0).toISOString();
  const other = { who: "scopesoup", machine: "laptop-b", agent: true };
  const settled: LogRecord[] = [
    { at, by: other, kind: "blocked", fields: { on: ["2"], after: 0 } },
    { at, by: other, kind: "released", fields: { reason: "blocked by 2" } },
    { at, by: other, kind: "session", fields: { role: "triage", outcome: "succeeded", sessionId: "b1", ready: true } },
  ];
  for (const brings of ["lines", "blocker"] as const) {
    const w = world(config(), [item("1"), item("2", { backlog: true })]);
    w.claimant = "scopesoup@laptop-a";
    w.claims = true;
    // The other machine's lines, or only a person's blocker, arrive with the claim.
    w.onClaim = () => {
      w.store.put(item("1", brings === "lines" ? { log: settled, blockedBy: [ref("2")] } : { blockedBy: [ref("2")] }), "sync", new Date(w.clock.ms).toISOString());
      w.onClaim = undefined;
    };
    await w.run();
    assert.deepEqual(roles(w), [], brings);
    assert.equal(w.job("1"), undefined, brings);
    assert.match(w.reasons("orchestrator.claim_lost")[0] ?? "", brings === "lines" ? /does not start: it is out of date here: another machine's Scope Soup went on with it/ : /does not start: it is blocked by 2/, brings);
    assert.deepEqual(w.calls.filter((call) => call.startsWith("release")), ["release 1"], brings);
    assert.deepEqual(w.runner.released, [workspaceKey(ref("1"))], brings);
  }
});

// A blocker the claim's fetch brings in holds work under way, as the dispatch's filter would: it keeps its claim and workspace, as a job the
// filter holds does. A person's Triage pick on a blocked Item still runs (#243, #337 step 2).
test("claims across machines: work under way whose claim read-back finds a blocker waits with its claim and workspace; a person's Triage pick still starts (#337)", async () => {
  for (const picked of [false, true]) {
    const w = world(config(), [item("1"), item("2", { backlog: true })]);
    w.claimant = "scopesoup@laptop-a";
    w.claims = true;
    const job = picked
      ? { ...pickedReview("1", { pick: { by: "Ada", to: "triage" }, head: undefined, at: atStep("triage") }), epoch: 0 }
      : { ...pickedReview("1", { pick: undefined, head: undefined, triage: { ready: true, size: "small", paths: [] }, at: atStep("implement") }), epoch: 0 };
    saveJobs(w.store, { [refKey(ref("1"))]: job });
    w.onClaim = () => {
      w.store.put(item("1", { blockedBy: [ref("2")] }), "sync", new Date(w.clock.ms).toISOString());
      w.onClaim = undefined;
    };
    await w.run();
    const label = picked ? "a person's Triage pick" : "work under way";
    if (picked) {
      assert.deepEqual(roles(w), ["triage"], label);
      continue;
    }
    assert.deepEqual(roles(w), [], label);
    assert.match(w.reasons("orchestrator.claim_lost")[0] ?? "", /does not start: it is blocked by 2/, label);
    assert.ok(w.job("1"), label);
    assert.deepEqual(w.calls.filter((call) => call.startsWith("release")), [], label);
    assert.deepEqual(w.runner.released, [], label);
  }
});

// A job here counts the lines other machines' Scope Soup wrote in its Item's log when it took the Item on; one more since (a session or
// a `blocked` line) means another machine went on with it (#337 step 2). Its own lines never do, read back or not.
test("claims across machines: a job waiting at a step is out of date once another machine wrote a session or blocked line since it took the Item on, never for its own lines (#337)", async () => {
  const at = new Date(T0).toISOString();
  for (const by of ["laptop-b", "laptop-a"] as const) {
    for (const kind of ["session", "blocked"] as const) {
      const w = world(config(), [item("1")]);
      w.claimant = "scopesoup@laptop-a";
      w.claims = true;
      const before: LogRecord = { at, by: { who: "scopesoup", machine: "laptop-b", agent: true }, kind: "session", fields: { role: "triage", outcome: "failed", sessionId: "b0" } };
      saveJobs(w.store, { [refKey(ref("1"))]: { ...pickedReview("1", { pick: undefined, head: undefined, triage: { ready: true, size: "small", paths: [] }, at: atStep("implement") }), epoch: 1 } });
      const line: LogRecord = { at, by: { who: "scopesoup", machine: by, agent: true }, kind, fields: kind === "session" ? { role: "triage", outcome: "succeeded", sessionId: "s9" } : { on: [], after: 0 } };
      w.store.put(item("1", { log: [before, line] }), "sync", at);
      await w.run();
      const label = `${kind} by ${by}`;
      if (by === "laptop-b") {
        // Its implement step does not start; the Item is free here then, so this fake (no claim of laptop-b's) may triage it anew.
        assert.ok(!roles(w).includes("implement"), label);
        assert.match(w.reasons("orchestrator.job_dropped")[0] ?? "", /^1 is out of date here: another machine's Scope Soup went on with it/, label);
      } else {
        assert.deepEqual(roles(w), ["implement"], label);
        assert.equal(w.events("orchestrator.job_dropped").length, 0, label);
      }
    }
  }
});

// Found by the multiplayer simulator (M16, seed 41): the implementor's machine was offline past its claim, and another machine's triage found the Item blocked.
test("claims across machines: a session that ended after its claim ran out asks nobody once another machine took the Item, found it blocked and let it go (#640)", async () => {
  const mine = { id: "scopesoup@laptop-a", name: "scopesoup on laptop-a", bot: true };
  for (const by of ["laptop-b", "laptop-a"]) {
    const w = world(config(), [item("1"), item("2", { backlog: true })]);
    w.claimant = mine.id;
    w.claims = true;
    await w.run();
    await step(w, "1", "succeeded", TRIAGE_OK);
    assert.equal(stepAt(w.job("1")!), "implement", by);
    w.runner.aheadOfRemote = true;
    // The claim, written again, reads what was written meanwhile.
    w.clock.ms += 3 * 60 * 60_000;
    w.onClaim = () => {
      const at = new Date(w.clock.ms).toISOString();
      const stored = w.store.get<WorkItem>(ref("1"))!;
      const line: LogRecord = { at, by: { who: "scopesoup", machine: by, agent: true }, kind: "blocked", fields: { on: ["2"], after: 0 } };
      w.store.put({ ...stored, log: [...(stored.log ?? []), line], blockedBy: [ref("2")], holder: { actor: mine, until: new Date(w.clock.ms + 120 * 60_000).toISOString() } }, "sync", at);
      w.onClaim = undefined;
    };
    await step(w, "1", "succeeded", BLOCKED);
    if (by === "laptop-a") {
      assert.equal(w.events("orchestrator.job_dropped").length, 0, "this machine's own line does not end its job");
      continue;
    }
    // At most a job rebuilt from the log is here, which waits for the blocker.
    assert.equal(parkedOf(w.job("1")), undefined);
    assert.deepEqual(roles(w), ["triage", "implement"]);
    assert.match(w.reasons("orchestrator.job_dropped")[0] ?? "", /^1 is out of date here: another machine's Scope Soup went on with it/);
    assert.deepEqual(w.lines.filter((line) => line.startsWith("1 question")), []);
    assert.ok(w.runner.saved.includes("push scopesoup/1"), "its work is pushed");
  }
});

test("claims across machines: an implementor that merged against its instructions and stopped with a question is told of, also when another machine went on with the Item and a person restarted it meanwhile (#640)", async () => {
  const mine = { id: "scopesoup@laptop-a", name: "scopesoup on laptop-a", bot: true };
  for (const restarted of [false, true]) {
    const w = world(config({ level: 3 }), [item("1")]);
    w.claimant = mine.id;
    w.claims = true;
    await w.run();
    await step(w, "1", "succeeded", TRIAGE_OK);
    w.runner.main = MAIN_MERGED; // it merged on its own, against its instructions
    w.clock.ms += 3 * 60 * 60_000;
    w.onClaim = () => {
      const at = new Date(w.clock.ms).toISOString();
      const stored = w.store.get<WorkItem>(ref("1"))!;
      const again: LogRecord = { at, by: { who: "mira", machine: "laptop-b", agent: false }, kind: "edited", fields: { changed: ["work"], restart: "todo", after: workLines(stored.log ?? []), via: "Put back in To do" } };
      const line: LogRecord = { at, by: { who: "scopesoup", machine: "laptop-b", agent: true }, kind: "session", fields: { role: "triage", outcome: "succeeded", sessionId: "b1", ready: true } };
      w.store.put({ ...stored, log: [...(stored.log ?? []), ...(restarted ? [again] : []), line], holder: { actor: mine, until: new Date(w.clock.ms + 120 * 60_000).toISOString() } }, "sync", at);
      w.onClaim = undefined;
    };
    w.runner.end("1", "succeeded", BLOCKED);
    await w.run();
    assert.equal(w.events("orchestrator.job_dropped").length, restarted ? 0 : 1, `restarted ${restarted}`);
    assert.equal(w.reasons("orchestrator.escalated").filter((why) => why.includes("although its instructions said to commit and stop")).length, restarted ? 1 : 0, `restarted ${restarted}`);
  }
});

test("claims across machines: work that finished after its claim ran out is logged, and its merge noticed, also when another machine went on with the Item meanwhile (#640)", async () => {
  const mine = { id: "scopesoup@laptop-a", name: "scopesoup on laptop-a", bot: true };
  for (const level of [2, 3]) {
    const w = world(config({ level }), [item("1")]);
    w.claimant = mine.id;
    w.claims = true;
    await w.run();
    await step(w, "1", "succeeded", TRIAGE_OK);
    assert.deepEqual(roles(w), ["triage", "implement"], `level ${level}`);
    w.clock.ms += 3 * 60 * 60_000;
    w.onClaim = () => {
      const at = new Date(w.clock.ms).toISOString();
      const stored = w.store.get<WorkItem>(ref("1"))!;
      const line: LogRecord = { at, by: { who: "scopesoup", machine: "laptop-b", agent: true }, kind: "session", fields: { role: "triage", outcome: "succeeded", sessionId: "b1", ready: true } };
      w.store.put({ ...stored, log: [...(stored.log ?? []), line], holder: { actor: mine, until: new Date(w.clock.ms + 120 * 60_000).toISOString() } }, "sync", at);
      w.onClaim = undefined;
    };
    w.runner.end("1", "succeeded", level === 2 ? { ...IMPLEMENT_OK, mergedAs: MAIN_MERGED } : IMPLEMENT_OK);
    await w.run();
    assert.ok(w.lines.some((line) => line.startsWith("1 session") && line.includes('"role":"implement"') && line.includes('"outcome":"succeeded"')), `level ${level}`);
    assert.equal(w.events("orchestrator.merged").length, level === 2 ? 1 : 0, `level ${level}`);
  }
});

test("claims across machines: a triage that ended after its claim ran out is dropped when another machine went on meanwhile, not one a person picked (#640)", async () => {
  const mine = { id: "scopesoup@laptop-a", name: "scopesoup on laptop-a", bot: true };
  for (const picked of [false, true]) {
    const w = world(config(), [item("1", picked ? { backlog: true } : {})]);
    w.claimant = mine.id;
    w.claims = true;
    if (picked) saveJobs(w.store, { [refKey(ref("1"))]: { ...pickedReview("1", { pick: { by: "Ada", to: "triage" }, head: undefined, at: atStep("triage") }), epoch: 0 } });
    await w.run();
    assert.deepEqual(roles(w), ["triage"]);
    w.clock.ms += 3 * 60 * 60_000;
    w.onClaim = () => {
      const at = new Date(w.clock.ms).toISOString();
      const stored = w.store.get<WorkItem>(ref("1"))!;
      const line: LogRecord = { at, by: { who: "scopesoup", machine: "laptop-b", agent: true }, kind: "session", fields: { role: "implement", outcome: "failed", sessionId: "b1" } };
      w.store.put({ ...stored, log: [...(stored.log ?? []), line], holder: { actor: mine, until: new Date(w.clock.ms + 120 * 60_000).toISOString() } }, "sync", at);
      w.onClaim = undefined;
    };
    w.runner.end("1", "succeeded", ASKS);
    await w.run();
    assert.equal(w.lines.filter((line) => line.startsWith("1 question")).length, picked ? 1 : 0, `picked ${picked}`);
  }
});

test("claims across machines: a merge the implementor made itself is written and the Item closed, also when another machine holds the Item or asks about it by then (#681)", async () => {
  const b = { who: "scopesoup", machine: "laptop-b", agent: true };
  for (const other of ["holds", "asks", "holds after a person put it back in To do"]) for (const ended of ["merged", "not merged", "asks"]) {
    const label = `laptop-b ${other}, the session ${ended}`;
    // A person's To do since the session started comes before its merge (#651).
    const restarted = other.endsWith("To do");
    const merged = ended === "merged" && !restarted;
    const w = world(config({ level: 2 }), [item("1")]);
    w.claimant = "scopesoup@laptop-a";
    w.claims = true;
    w.closesItself = true;
    w.runner.merges = ended === "merged";
    await w.run();
    await step(w, "1", "succeeded", TRIAGE_OK);
    // Its claim runs out while the implementor works, and laptop-b takes the Item.
    w.clock.ms += 3 * 60 * 60_000;
    const at = new Date(w.clock.ms).toISOString();
    const line: LogRecord = { at, by: b, kind: "session", fields: { role: "triage", outcome: "succeeded", sessionId: "b1", ready: true } };
    const holder = { actor: { id: "scopesoup@laptop-b", name: "scopesoup on laptop-b", bot: true }, until: new Date(w.clock.ms + 60 * 60_000).toISOString() };
    const stored = w.store.get<WorkItem>(ref("1"))!;
    const again: LogRecord = { at, by: { who: "mira", machine: "laptop-b", agent: false }, kind: "edited", fields: { changed: ["work"], restart: "todo", after: workLines(stored.log ?? []), via: "Put back in To do" } };
    const theirs = other !== "asks" ? { holder } : { needsDecision: true, openQuestions: [{ at, by: b, question: "How big?", options: [], set: `1@${at}` }] };
    w.store.put({ ...stored, log: [...(stored.log ?? []), ...(restarted ? [again] : []), line], ...theirs }, "sync", at);
    if (other !== "asks") w.claim = { won: false, why: "held by scopesoup on laptop-b" };
    // One that asks may have moved its branch up to main: main holds its head then too.
    if (ended === "asks") w.runner.main = MAIN_MERGED;
    w.runner.end("1", "succeeded", ended === "asks" ? BLOCKED : IMPLEMENT_OK);
    await w.run();
    assert.equal(w.events("orchestrator.merged").length, merged ? 1 : 0, label);
    assert.equal(w.events("orchestrator.job_dropped").length, merged ? 0 : 1, label);
    assert.deepEqual(w.closes, merged ? [`1 ${HEAD} -`] : [], label);
    assert.equal(w.calls.filter((call) => call.startsWith("appendLog 1 merged")).length, merged ? 1 : 0, label);
    assert.deepEqual(w.lines.filter((each) => each.startsWith("1 question")), [], label);
  }
});

test("claims across machines: a claim lost on an owed hand-over is only reported, as for a change queued or handed over", async () => {
  const mine = { id: "scopesoup@laptop-a", name: "scopesoup on laptop-a", bot: true };
  const w = world(config({ level: 4, ...MERGES }), [item("1")]);
  w.claimant = mine.id;
  w.claims = true;
  // The reviewed change owes its hand-over, which waits while the merge queue is paused.
  applyControl(w.store, "pause", new Date(T0).toISOString(), "test");
  saveJobs(w.store, { [refKey(ref("1"))]: pickedReview("1", { pick: undefined, reviewedHead: HEAD, review: { verdict: "approve", findings: [] }, at: { kind: "hand-over", step: "review" } }) });
  w.store.put(item("1", { holder: { actor: mine, until: new Date(w.clock.ms + 50 * 60_000).toISOString() } }), "sync", new Date(w.clock.ms).toISOString());
  // The renewal is not taken, tick after tick (offline, say): the tick goes on, and the hand-over stays owed.
  w.claim = { won: false, why: "the claim could not be shared" };
  await w.run();
  await w.run();
  assert.equal(w.events("orchestrator.tick_failed").length, 0);
  assert.deepEqual([owesHandOver(w.job("1")), parkedOf(w.job("1"))], [true, undefined]);
  assert.match(w.reasons("orchestrator.claim_lost")[0] ?? "", /^The claim on 1 was lost: the claim could not be shared\.$/);
});

// --- agents push back: questions with options from the implementer and the fixer, and proposed rewrites of the item ---

const ASKED = { question: "Keep the old format?", options: ["keep", "migrate"], recommendation: "keep" };
const BLOCKED = { ...IMPLEMENT_OK, done: false, needs: "decision", blockedReason: "Needs a call.", decision: ASKED };

test("an implementer that stops with a question and options puts them to a person; an answer picks the item up again", async () => {
  const w = world(config(), [item("1")]);
  await w.run();
  await step(w, "1", "succeeded", TRIAGE_OK);
  await step(w, "1", "succeeded", BLOCKED);
  assert.equal(parkedOf(w.job("1"))?.as, "needs-decision");
  assert.deepEqual(decisionAsked(w.job("1")), ASKED);
  assert.equal(w.reasons("orchestrator.needs_decision")[0], "Keep the old format? Options: keep | migrate. Recommended: keep.");
  assert.deepEqual(w.calls, ["answerTurn 1 decision"]);
  // The question is in the item's log with its options, as triage's is.
  assert.equal(w.lines.find((line) => line.includes(" question ")), '1 question {"question":"Keep the old format?","options":["keep","migrate"],"recommendation":"keep","parked":"needs-decision","set":"1@2026-11-18T10:00:01.000Z","step":"implement"}');
  // Not retried; it holds the Item for a quick answer (#5), and the answer within the hold resumes the session that asked.
  w.clock.ms += 60_000;
  await w.run();
  assert.equal(w.runner.requests.length, 2);
  assert.equal(keepsOf(w.job("1"))?.is, "holding");
  assert.ok(releaseJob(w.store, ref("1"), "Ada", new Date(w.clock.ms).toISOString(), "answered"));
  await w.run();
  assert.equal(w.runner.requests[2]?.role, "implement");
  assert.equal(w.runner.requests[2]?.resume, "agent-s2");
  assert.match(w.runner.requests[2]?.message ?? "", /^A person answered your question\./);
});

// #338: the hold lasts while the session's prompt cache stays warm: until 1 minute before it would go cold, its last request taken to be
// at most 1 minute before the session's last event. 1h: 58 minutes from that event (59 from the request); 5m: 3 minutes (4).
for (const ttl of ["1h", "5m"] as const) {
  for (const answered of ["within", "after"] as const) {
    test(`a hold with promptCacheTtl ${ttl} lasts ${ttl === "1h" ? 58 : 3} minutes from the session's last event; an answer ${answered} the hold ${answered === "within" ? "resumes the session that asked" : "goes to a fresh implementor after the wrap-up"} (#338)`, async () => {
      const w = world(config(ttl === "5m" ? { promptCacheTtl: "5m" } : {}), [item("1")]);
      await w.run();
      await step(w, "1", "succeeded", TRIAGE_OK);
      w.runner.end("1", "succeeded", BLOCKED);
      // Its last event came 30 s before its process ended, and the tick reads it 20 s after that: the hold runs from the last event.
      const session = w.store.get<Session>({ host: "scopesoup", kind: "session", id: "s2" })!;
      const last = Date.parse(session.finishedAt!) - 30_000;
      w.store.put<Session>({ ...session, lastEventAt: new Date(last).toISOString() }, "test", new Date(w.clock.ms).toISOString());
      w.clock.ms += 20_000;
      await w.run();
      const hold = keepsOf(w.job("1"));
      assert.ok(hold?.is === "holding");
      assert.equal(Date.parse(hold.until) - last, (ttl === "1h" ? 58 : 3) * 60_000);
      w.clock.ms = Date.parse(hold.until) + (answered === "within" ? -1000 : 1000);
      await w.run();
      if (answered === "within") {
        assert.equal(keepsOf(w.job("1"))?.is, "holding");
        assert.ok(releaseJob(w.store, ref("1"), "Ada", new Date(w.clock.ms).toISOString(), "answered"));
        await w.run();
        const resumed = w.runner.requests.at(-1)!;
        assert.deepEqual([resumed.role, resumed.resume], ["implement", "agent-s2"]);
        assert.match(resumed.message ?? "", /^A person answered your question\./);
        return;
      }
      // The hold is over: the session is resumed once, to wrap up, and an answer now does not go to it.
      assert.equal(w.runner.requests.at(-1)?.message, WRAP_UP);
      assert.equal(releaseJob(w.store, ref("1"), "Ada", new Date(w.clock.ms).toISOString(), "answered"), false);
      w.runner.end("1", "succeeded", { done: false, summary: "Half done.", decision: ASKED });
      await w.run();
      assert.equal(keepsOf(w.job("1")), undefined);
      assert.ok(releaseJob(w.store, ref("1"), "Ada", new Date(w.clock.ms).toISOString(), "answered"));
      w.clock.ms += 1000;
      await w.run();
      const fresh = w.runner.requests.at(-1)!;
      assert.deepEqual([fresh.role, fresh.resume], ["implement", undefined]);
    });
  }
}

test("a hold's wrap-up line the log cannot take now is owed and written by a later tick, as a step's session line (#337 step 3)", async () => {
  const mine = { id: "scopesoup@laptop-a", name: "scopesoup on laptop-a", bot: true };
  const w = world(config({ settings: { maxParallelSessions: { value: 1, reason: "" } } }), [item("1")]);
  w.claimant = mine.id;
  w.claims = true;
  await w.run();
  await step(w, "1", "succeeded", TRIAGE_OK);
  w.store.put(item("1", { holder: { actor: mine, until: new Date(w.clock.ms + 100 * 60_000).toISOString() } }), "sync", new Date(w.clock.ms).toISOString());
  await step(w, "1", "succeeded", BLOCKED);
  const hold = keepsOf(w.job("1"));
  assert.ok(hold?.is === "holding");
  w.clock.ms = Date.parse(hold.until) + 1000;
  await w.run();
  w.logFails = { kind: "session", error: new WriteLater("the remote did not answer"), tries: 0 };
  w.runner.end("1", "succeeded", { done: false, summary: "Half the parser done.", decision: ASKED });
  await w.run();
  assert.deepEqual(Object.values(loadOutbox(w.store)).flatMap((each) => each.lines.map((line) => line.fields.wrapUp)), [true]);
  // The claim is written again first (#337): the line is written under a claim that read the remote since it was owed.
  delete w.logFails;
  w.onClaim = () => {
    w.store.put({ ...w.store.get<WorkItem>(ref("1"))!, holder: { actor: mine, until: new Date(w.clock.ms + 120 * 60_000).toISOString() } }, "sync", new Date(w.clock.ms).toISOString());
  };
  w.clock.ms += 1000;
  await w.run();
  w.clock.ms += 1000;
  await w.run();
  assert.deepEqual(loadOutbox(w.store), {});
  assert.ok(w.lines.some((line) => line.startsWith("1 session") && line.includes('"wrapUp":true')));
});

test("an Item a claim's read finds waiting for a person counts at once against the cap on new triage in the same tick (#485)", async () => {
  const w = world(config({ settings: { ...CEILING_4, waitingCapTriage: { value: 2, reason: "test" } } }), [item("1"), item("2"), item("3", { needsDecision: true })]);
  w.claimant = "scopesoup@laptop-a";
  w.claims = true;
  w.store.addUsageSample(usage(0.1, 0.1));
  // The first claim reads 1 from the remote: another machine's triage parked it on a question meanwhile.
  w.onClaim = () => {
    w.onClaim = undefined;
    w.store.put({ ...w.store.get<WorkItem>(ref("1"))!, needsDecision: true }, "sync", new Date(w.clock.ms).toISOString());
  };
  await w.run();
  assert.deepEqual(roles(w), [], "1 waits for a person, and with 3 that makes two: no new triage on 2");
  assert.ok(w.reasons("orchestrator.claim_lost").some((reason) => /triage for 1 .* does not start: it waits for a decision by a person/.test(reason)));
});

// On the meta branch a park's question lines go through the outbox (#337 step 3): owed, they count as asked.
describe("a park's question lines in the outbox (#337 step 3)", () => {
  const scopesoup = { who: "scopesoup", machine: "laptop-a", agent: true };
  const owedQuestions = (w: World) => Object.values(loadOutbox(w.store)).flatMap((each) => each.lines.filter((line) => line.kind === "question"));
  const asked = (w: World) => w.lines.filter((line) => line.startsWith("1 question"));
  const folded = (w: World) => withOutbox([w.store.get<WorkItem>(ref("1"))!], loadOutbox(w.store), loadJobs(w.store))[0]!;
  const addLines = (w: World, ...lines: LogRecord[]) => {
    const stored = w.store.get<WorkItem>(ref("1"))!;
    w.store.put({ ...stored, log: [...(stored.log ?? []), ...lines] }, "sync", new Date(w.clock.ms).toISOString());
  };

  test("a question the log cannot take now counts as asked, is written later at its owed time, and an answer naming it is matched", async () => {
    const w = world(config(), [item("1")]);
    await w.run();
    w.logFails = { kind: "question", error: new WriteLater("the remote did not answer"), tries: 0 };
    await step(w, "1", "succeeded", ASKS);
    const job = w.job("1")!;
    assert.equal(parkedOf(job)?.as, "needs-decision", "a person's question, not an escalation about the log");
    assert.equal(parkedOf(job)?.retry, undefined);
    assert.equal(jobQuestions(job).length, 0);
    const [owed, ...more] = owedQuestions(w);
    assert.equal(more.length, 0);
    assert.deepEqual([owed?.fields.question, owed?.fields.set], ["Round up or down?", parkSet(job)]);
    // Every reader here reads it asked, at the time it was owed.
    assert.deepEqual(folded(w).openQuestions?.map((each) => [each.question, each.at, each.set]), [["Round up or down?", owed!.since, parkSet(job)]]);
    assert.equal(answeredInLog(job, folded(w)), false);
    // A person answers on a board, naming the question line by its time, its writer and its set.
    addLines(w, { at: new Date(w.clock.ms).toISOString(), by: { who: "Ada", agent: false }, kind: "answer", fields: { answer: "down", to: owed!.since, toBy: scopesoup, toQuestion: "Round up or down?", toSet: parkSet(job) } });
    assert.equal(answeredInLog(job, folded(w)), true);
    // The log takes it again: written once, at the time it was owed, and the answer releases the job.
    const ats: (string | undefined)[] = [];
    const actions = w.depsFor().actions;
    const append = actions.appendLog.bind(actions);
    actions.appendLog = async (target, kind, fields, at) => {
      if (kind === "question") ats.push(at);
      return append(target, kind, fields, at);
    };
    delete w.logFails;
    w.clock.ms += 1000;
    await w.run();
    assert.deepEqual(ats, [owed!.since]);
    assert.equal(parkedOf(w.job("1")), undefined);
    assert.match(w.reasons("orchestrator.job_released").at(-1) ?? "", /^Ada answered: down/);
  });

  test("nothing is asked twice: each question of a park is written once, in order, behind the lines owed before it", async () => {
    const w = world(config(), [item("1")]);
    await w.run();
    w.logFails = { kind: "question", error: new WriteLater("the remote did not answer"), tries: 0 };
    await step(w, "1", "succeeded", TWO_QUESTIONS);
    assert.deepEqual(owedQuestions(w).map((line) => line.fields.question), ["Round up or down?", "Which unit?"]);
    assert.equal(new Set(owedQuestions(w).map((line) => line.since)).size, 2, "each line has a time of its own");
    assert.deepEqual(asked(w), []);
    assert.equal(w.calls.filter((call) => call.startsWith("answerTurn 1")).length, 1);
    delete w.logFails;
    for (let i = 0; i < 3; i++) {
      w.clock.ms += 1000;
      await w.run();
    }
    assert.deepEqual(asked(w).map((line) => JSON.parse(line.slice("1 question ".length)).question), ["Round up or down?", "Which unit?"]);
    assert.equal(w.calls.filter((call) => call.startsWith("answerTurn 1")).length, 1, "the person's list is told once");
    assert.equal(w.events("orchestrator.host_write_failed").length, 0);
    assert.equal(parkedOf(w.job("1"))?.as, "needs-decision");
  });

  test("an owed question keeps the claim and is written only under it: the renewal reads a close made elsewhere first, and nothing is asked", async () => {
    for (const closed of [false, true]) for (const claim of ["live", "run out", "gone"] as const) {
      const label = `${closed ? "closed" : "open"}, claim ${claim}`;
      const mine = { id: "scopesoup@laptop-a", name: "scopesoup on laptop-a", bot: true };
      const w = world(config(), [item("1")]);
      w.claimant = mine.id;
      w.claims = true;
      const hold = (ms: number) => w.store.put({ ...w.store.get<WorkItem>(ref("1"))!, holder: { actor: mine, until: new Date(ms + 120 * 60_000).toISOString() } }, "sync", new Date(ms).toISOString());
      await w.run();
      hold(w.clock.ms);
      w.clock.ms += 1000;
      w.logFails = { kind: "question", error: new WriteLater("the remote did not answer"), tries: 0 };
      await step(w, "1", "succeeded", ASKS);
      assert.equal(owedQuestions(w).length, 1, label);
      assert.deepEqual(w.calls.filter((call) => call.startsWith("release 1")), [], `${label}: the claim stays while the question is owed`);
      // The remote is back with the claim still live (written before the line was owed), run out, or gone (a release that went through).
      // The claim, written again first, reads what another machine did meanwhile.
      delete w.logFails;
      w.clock.ms += claim === "run out" ? 3 * 60 * 60_000 : 60_000;
      if (claim === "gone") w.store.put({ ...w.store.get<WorkItem>(ref("1"))!, holder: undefined }, "sync", new Date(w.clock.ms).toISOString());
      let before = -1;
      w.onClaim = () => {
        before = asked(w).length;
        if (closed) w.store.put({ ...w.store.get<WorkItem>(ref("1"))!, state: "abandoned" }, "sync", new Date(w.clock.ms).toISOString());
        else hold(w.clock.ms);
        w.onClaim = undefined;
      };
      await w.run();
      assert.equal(before, 0, `${label}: the claim is written again, before anything is asked`);
      // In the same tick: the line goes, or is written under the claim (so a quiet tick after it writes nothing).
      if (closed) {
        assert.deepEqual(asked(w), [], `${label}: the question is never asked`);
        assert.deepEqual(owedQuestions(w), [], label);
      } else {
        assert.equal(asked(w).length, 1, `${label}: under the claim it is written`);
        assert.deepEqual(w.calls.filter((call) => call.startsWith("release 1")).length, 1, `${label}: then the claim goes, as for any unanswered park`);
      }
    }
  });

  test("an owed question whose Item a person moved to Backlog elsewhere, read by the claim written again, is never asked nor ended", async () => {
    const mine = { id: "scopesoup@laptop-a", name: "scopesoup on laptop-a", bot: true };
    const w = world(config(), [item("1")]);
    w.claimant = mine.id;
    w.claims = true;
    await w.run();
    w.store.put({ ...w.store.get<WorkItem>(ref("1"))!, holder: { actor: mine, until: new Date(w.clock.ms + 120 * 60_000).toISOString() } }, "sync", new Date(w.clock.ms).toISOString());
    w.clock.ms += 1000;
    w.logFails = { kind: "question", error: new WriteLater("the remote did not answer"), tries: 0 };
    await step(w, "1", "succeeded", ASKS);
    assert.equal(owedQuestions(w).length, 1);
    // The remote is back; a person on another machine's board moved the Item to Backlog meanwhile, which the claim's fetch reads.
    delete w.logFails;
    w.clock.ms += 60_000;
    w.onClaim = () => {
      w.store.put({ ...w.store.get<WorkItem>(ref("1"))!, backlog: true, holder: { actor: mine, until: new Date(w.clock.ms + 120 * 60_000).toISOString() } }, "sync", new Date(w.clock.ms).toISOString());
      w.onClaim = undefined;
    };
    await w.run();
    w.clock.ms += 1000;
    await w.run();
    assert.equal(w.job("1"), undefined, "the job here is given up");
    assert.deepEqual(asked(w), [], "the question is never written");
    assert.deepEqual(w.calls.filter((call) => call.startsWith("appendLog 1 answer")), [], "so nothing ends it with an answer line");
    assert.deepEqual(owedQuestions(w), []);
  });

  test("an owed question goes once another machine went on with the Item: the job here goes as out of date, and nothing is asked", async () => {
    const w = world(config(), [item("1")]);
    w.claimant = "scopesoup@laptop-a";
    w.claims = true;
    await w.run();
    w.logFails = { kind: "question", error: new WriteLater("the remote did not answer"), tries: 0 };
    await step(w, "1", "succeeded", ASKS);
    assert.equal(owedQuestions(w).length, 1);
    // laptop-b read the Item as triaged here and waiting at its next step (the question never reached it), took it and went on.
    w.clock.ms += 60_000;
    addLines(w, { at: new Date(w.clock.ms).toISOString(), by: { who: "scopesoup", machine: "laptop-b", agent: true }, kind: "session", fields: { role: "implement", outcome: "succeeded", sessionId: "b1", summary: "Did it." } });
    delete w.logFails;
    await w.run();
    assert.match(w.reasons("orchestrator.job_dropped")[0] ?? "", /^1 is out of date here: another machine's Scope Soup went on with it/);
    w.clock.ms += 1000;
    await w.run();
    assert.deepEqual(owedQuestions(w), []);
    assert.match(w.reasons("orchestrator.line_dropped").join(" "), /1's owed question line is not written/);
    assert.deepEqual(asked(w), [], "the question is never asked");
  });
});

test("a hold for a quick answer (#5): an implementor that asked keeps claim, worktree and slot; then wraps up, its work is pushed and the claim goes", async () => {
  const mine = { id: "scopesoup@laptop-a", name: "scopesoup on laptop-a", bot: true };
  const w = world(config({ settings: { maxParallelSessions: { value: 1, reason: "" } } }), [item("1"), item("2")]);
  w.claimant = mine.id;
  w.claims = true;
  await w.run();
  await step(w, "1", "succeeded", TRIAGE_OK);
  w.store.put(item("1", { holder: { actor: mine, until: new Date(w.clock.ms + 100 * 60_000).toISOString() } }), "sync", new Date(w.clock.ms).toISOString());
  await step(w, "1", "succeeded", BLOCKED);
  const hold = keepsOf(w.job("1"));
  assert.ok(hold?.is === "holding", "it holds");
  assert.equal(w.runner.released.includes(workspaceKey(ref("1"))), false, "its worktree stays");
  assert.equal(w.calls.some((call) => call.startsWith("release 1")), false, "its claim stays");
  // The slot stays too: the other Item waits.
  assert.deepEqual(roles(w).filter((role, index) => w.runner.requests[index]!.subject.id === "2"), []);
  // The hold runs out: the session that asked is resumed once more, to wrap up.
  w.clock.ms = Date.parse(hold!.until) + 1000;
  await w.run();
  const wrap = w.runner.requests.at(-1)!;
  assert.deepEqual([wrap.subject.id, wrap.role, wrap.resume, wrap.message], ["1", "implement", "agent-s2", WRAP_UP]);
  assert.deepEqual(keepsOf(w.job("1")), { is: "wrapping", session: "s3" });
  // An answer while it wraps up waits for the wrap-up.
  assert.equal(releaseJob(w.store, ref("1"), "Ada", new Date(w.clock.ms).toISOString(), "answered"), false);
  w.runner.end("1", "succeeded", { done: false, summary: "Half the parser done; the old format is the question.", decision: ASKED });
  await w.run();
  assert.equal(keepsOf(w.job("1")), undefined);
  assert.deepEqual(w.runner.saved, ["commit metaBranch_work_1-1b3c9c3c", "push scopesoup/1"].map((each) => each.replace("metaBranch_work_1-1b3c9c3c", workspaceKey(ref("1")))));
  assert.ok(w.runner.released.includes(workspaceKey(ref("1"))));
  assert.ok(w.calls.some((call) => call.startsWith("release 1")), "the claim goes once the work is pushed");
  assert.match(w.reasons("orchestrator.hold_ended")[0] ?? "", /wrapped up \(Half the parser done/);
  assert.ok(w.lines.some((line) => line.startsWith("1 session") && line.includes('"wrapUp":true') && line.includes("Half the parser done")));
  // The freed slot went to the other Item; once that is over, the answer goes on.
  assert.equal(w.runner.requests.at(-1)?.subject.id, "2");
  w.runner.end("2", "failed");
  // After the answer whoever wins the claim starts a fresh implementor on the branch, told where it stopped.
  assert.ok(releaseJob(w.store, ref("1"), "Ada", new Date(w.clock.ms).toISOString(), "answered"));
  w.clock.ms += 1000;
  await w.run();
  const fresh = w.runner.requests.at(-1)!;
  assert.deepEqual([fresh.subject.id, fresh.role, fresh.resume], ["1", "implement", undefined]);
  assert.match(fresh.message ?? "", /^Earlier work on this Item is on the branch already\.\nThe implementor before you stopped to ask[\s\S]*Half the parser done/);
});

test("a hold's end without a wrap-up (#5): no session to resume, or a restart, keeps the work as it is; a failed push keeps the claim", async () => {
  for (const how of ["no session", "restart", "push fails"] as const) {
    const w = world(config(), [item("1")]);
    w.claimant = "scopesoup@laptop-a";
    w.claims = true;
    const at = new Date(T0).toISOString();
    const parked = { as: "needs-decision" as const, reason: "Metres?", at, byStep: true as const };
    const keeps = { is: "holding" as const, until: new Date(T0 + 4 * 60_000).toISOString(), instance: how === "restart" ? "run-0" : "run-1" };
    saveJobs(w.store, { [refKey(ref("1"))]: pickedReview("1", { pick: undefined, head: undefined, implement: { done: false, summary: "Asked about metres." }, ...(how === "no session" ? {} : { agentSession: "agent-s1" }), triage: { ready: true, size: "small", paths: [] }, at: { kind: "parked", step: "implement", parked, keeps } }) });
    if (how === "push fails") {
      w.runner.saveFails = true;
      w.clock.ms = T0 + 5 * 60_000;
      await w.run();
      // Its wrap-up runs first; it is cut off by a limit.
      w.runner.end("1", "limit", undefined, { resumeAt: new Date(w.clock.ms + 3600_000).toISOString() });
      await w.run();
      assert.ok(w.job("1")?.unpushed, how);
      assert.equal(w.calls.some((call) => call.startsWith("release 1")), false, "the claim stays while the work is only here");
      assert.match(w.reasons("orchestrator.push_failed")[0] ?? "", /could not be pushed where another machine can go on/);
      w.runner.saveFails = false;
      await w.run();
      assert.equal(keepsOf(w.job("1")), undefined);
      continue;
    }
    w.clock.ms = T0 + (how === "restart" ? 60_000 : 5 * 60_000);
    await w.run();
    if (how === "restart") {
      // Another run of Scope Soup holds it: it wraps up at once, whatever time the hold has left.
      assert.equal(w.runner.requests.at(-1)?.message, WRAP_UP, how);
      continue;
    }
    assert.equal(w.runner.requests.length, 0, how);
    assert.equal(keepsOf(w.job("1")), undefined, how);
    assert.match(w.reasons("orchestrator.hold_ended")[0] ?? "", /could not wrap up/);
    assert.equal(w.job("1")?.resumeWith, `${WRAPPED_UP} Asked about metres.`);
    assert.deepEqual(w.runner.saved, [`commit ${workspaceKey(ref("1"))}`, "push scopesoup/1"]);
  }
});

// On an issue host a person can be assigned at any moment, over this machine's claim too; in singleplayer no machine holds a claim.
for (const claims of [true, false]) {
  test(`no session starts by itself on an Item a person took since its last session${claims ? "" : ", without shared claims"}: a hold's end, a restart, a retry, the end of a usage wait, a stage timeout`, async () => {
    const ada = { actor: { id: "ada", name: "Ada", bot: false } };
    for (const how of ["hold over", "restart", "failed", "limit", "timeout", "stalled", "while it is prepared"] as const) {
      const w = world(config(), [item("1")]);
      if (claims) {
        w.claimant = "scopesoup@laptop-a";
        w.claims = true;
      }
      const take = (): void => void w.store.put({ ...w.store.get<WorkItem>(ref("1"))!, holder: ada }, "sync", new Date(w.clock.ms).toISOString());
      await w.run();
      await step(w, "1", "succeeded", TRIAGE_OK);
      assert.deepEqual(roles(w), ["triage", "implement"], how);
      if (how === "hold over" || how === "restart") {
        await step(w, "1", "succeeded", BLOCKED);
        assert.equal(keepsOf(w.job("1"))?.is, "holding", how);
        take();
        if (how === "restart") w.runner.instance = "run-2";
        else w.clock.ms += 3 * 3600_000;
      } else if (how === "while it is prepared") {
        w.runner.end("1", "failed");
        await w.run();
        w.runner.takeWorkspace = async () => {
          take();
          return null;
        };
        w.clock.ms += 3 * 3600_000;
      } else {
        w.runner.end("1", how === "timeout" ? "failed" : how, undefined, how === "limit" ? { resumeAt: new Date(w.clock.ms + 3600_000).toISOString() } : how === "timeout" ? { endReason: "Timed out: still running after 120 minutes. Killed." } : {});
        await w.run();
        take();
        w.clock.ms += 3 * 3600_000;
      }
      const before = w.runner.requests.length;
      await w.run();
      w.clock.ms += 3 * 3600_000;
      await w.run();
      assert.equal(w.runner.requests.length, before, `${how}: nothing starts while Ada holds it`);
      assert.ok(w.job("1"), `${how}: the job stays`);
      if (how === "hold over" || how === "restart") {
        assert.equal(keepsOf(w.job("1")), undefined, `${how}: the hold is over, and its slot is free`);
        assert.match(w.reasons("orchestrator.hold_ended")[0] ?? "", /Ada holds it now, so its implementor was not resumed to wrap up/, how);
        assert.ok(parkedOf(w.job("1")), `${how}: its question still waits`);
        assert.ok(w.job("1")?.resumeWith?.startsWith(WRAPPED_UP), how);
      }
      // Let go again, it goes on: at its next step, or from the answer.
      w.runner.takeWorkspace = async () => null;
      const { holder: _, ...free } = w.store.get<WorkItem>(ref("1"))!;
      w.store.put(free as WorkItem, "sync", new Date(w.clock.ms).toISOString());
      if (parkedOf(w.job("1"))) assert.ok(releaseJob(w.store, ref("1"), "Bo", new Date(w.clock.ms).toISOString(), "answered"), how);
      w.clock.ms += 1000;
      await w.run();
      assert.equal(w.runner.requests.length, before + 1, `${how}: it goes on once Ada lets go`);
    }
  });
}

test("a new Item a person takes while its first session is prepared gives back what was taken for it", async () => {
  for (const claims of [true, false]) {
    const w = world(config(), [item("1")]);
    if (claims) {
      w.claimant = "scopesoup@laptop-a";
      w.claims = true;
    }
    w.runner.takeWorkspace = async () => {
      w.store.put(item("1", { holder: { actor: { id: "ada", name: "Ada", bot: false } } }), "sync", new Date(w.clock.ms).toISOString());
      return null;
    };
    await w.run();
    assert.equal(w.runner.requests.length, 0);
    assert.equal(w.job("1"), undefined);
    assert.ok(w.runner.released.includes(workspaceKey(ref("1"))), "its workspace goes back");
    assert.equal(w.calls.some((call) => call.startsWith("release 1")), claims, "and its claim, where claims are shared");
  }
});

// A person answered while a held implementor wrapped up, and a restart lost the wrap-up. The first tick ends the hold and goes on here with
// the answer, also while the work's push fails: this machine keeps the claim and the worktree, and the push is still owed (#337 step 4,
// multiplayer seeds 52 and 644). So it does while the push conflicts with another machine's: the implementor's session is told to merge
// the remote's branch (#490).
test("an answer given while a wrap-up ran goes on here at the first tick after a restart, also while the push fails (#337)", async () => {
  for (const push of ["goes", "fails", "conflicts"] as const) {
    const mine = { id: "scopesoup@laptop-a", name: "scopesoup on laptop-a", bot: true };
    const w = world(config(), [item("1")]);
    w.claimant = mine.id;
    w.claims = true;
    const at = new Date(T0).toISOString();
    // The wrap-up session s9 was this machine's earlier run: no session of it is left.
    const parked = { as: "needs-decision" as const, reason: "Metres?", at, byStep: true as const };
    const job = pickedReview("1", { pick: undefined, head: undefined, implement: { done: false, summary: "Asked about metres." }, triage: { ready: true, size: "small", paths: [] }, at: { kind: "parked", step: "implement", parked, keeps: { is: "wrapping", session: "s9" } } });
    saveJobs(w.store, { [refKey(ref("1"))]: job });
    const answer: LogRecord = { at, by: { who: "Ada", agent: false }, kind: "answer", fields: { answer: "Metres.", toSet: parkSet(job as Job) } };
    w.store.put(item("1", { log: [answer], holder: { actor: mine, until: new Date(w.clock.ms + 50 * 60_000).toISOString() } }), "sync", at);
    w.runner.aheadOfRemote = true;
    w.runner.saveFails = push === "fails";
    if (push === "conflicts") {
      w.runner.pushBranch = async () => {
        throw new MergeConflict("merging origin's scopesoup/1 conflicts");
      };
    }
    await w.run();
    assert.match(w.reasons("orchestrator.hold_ended")[0] ?? "", /could not wrap up/, push);
    assert.equal(parkedOf(w.job("1")), undefined, `${push}: the answer in the log goes on at the first tick`);
    assert.match(w.reasons("orchestrator.job_released").at(-1) ?? "", /^Ada answered: Metres\. \(read from the item's log\)/, push);
    const fresh = w.runner.requests.at(-1);
    assert.deepEqual([fresh?.subject.id, fresh?.role, fresh?.resume], ["1", "implement", undefined], push);
    assert.match(fresh?.message ?? "", /Asked about metres\./, push);
    assert.equal(w.calls.some((call) => call.startsWith("release 1")), false, `${push}: the claim stays`);
    assert.equal(!!w.job("1")?.unpushed, push !== "goes", `${push}: the push is still owed while it fails`);
  }
});

test("work only here is pushed before its claim goes (#271): a triage after a person's Triage pick over begun work, a drop, and a push that keeps failing", async () => {
  const mine = { id: "scopesoup@laptop-a", name: "scopesoup on laptop-a", bot: true };
  const triageQuestion = { ready: true, size: "small", paths: ["src/a.ts"], blockers: [], questions: [{ question: "Metres?", options: [{ label: "Yes", description: "" }, { label: "No", description: "" }], recommendation: "Yes" }] };
  // A Triage pick over work begun earlier: the triage that follows parks on a question, and the branch it left is pushed first.
  {
    const w = world(config(), [item("1")]);
    w.claimant = mine.id;
    w.claims = true;
    w.runner.aheadOfRemote = true;
    await w.run();
    w.store.put(item("1", { holder: { actor: mine, until: new Date(w.clock.ms + 100 * 60_000).toISOString() } }), "sync", new Date(w.clock.ms).toISOString());
    await step(w, "1", "succeeded", triageQuestion);
    assert.equal(parkedOf(w.job("1"))?.as, "needs-decision");
    assert.deepEqual(w.runner.saved, [`commit ${workspaceKey(ref("1"))}`, "push scopesoup/1"]);
    assert.ok(w.calls.some((call) => call.startsWith("release 1")), "the claim goes once the work is pushed");
  }
  // The same with the remote unreadable: what is here decides. Commits over main count as work (they are pushed once the remote is
  // back); a branch at main counts as none, and nothing is pushed.
  for (const ahead of [2, 0]) {
    const w = world(config(), [item("1")]);
    w.claimant = mine.id;
    w.claims = true;
    w.runner.unpushed = async () => {
      throw new RemoteUnread("origin could not be read");
    };
    w.runner.commitsAhead = async () => ahead;
    await w.run();
    w.store.put(item("1", { holder: { actor: mine, until: new Date(w.clock.ms + 100 * 60_000).toISOString() } }), "sync", new Date(w.clock.ms).toISOString());
    await step(w, "1", "succeeded", triageQuestion);
    assert.equal(parkedOf(w.job("1"))?.as, "needs-decision");
    assert.equal(w.job("1")?.unpushed !== undefined || w.runner.saved.length > 0, ahead > 0, `${ahead} commits over main`);
    assert.equal(w.calls.some((call) => call.startsWith("release 1")), ahead === 0 || w.runner.saved.length > 0);
  }
  // A push that keeps failing: tried at every tick at first, then every 10 minutes, without end; the claim and the real question stay as
  // they are; after 10 minutes the board shows it as a person's turn, with one event; once the push goes through, the notice is gone.
  {
    const w = world(config(), [item("1")]);
    w.claimant = mine.id;
    w.claims = true;
    w.runner.aheadOfRemote = true;
    w.runner.saveFails = true;
    await w.run();
    const held = { holder: { actor: mine, until: new Date(w.clock.ms + 300 * 60_000).toISOString() } };
    w.store.put(item("1", held), "sync", new Date(w.clock.ms).toISOString());
    await step(w, "1", "succeeded", triageQuestion);
    assert.equal(pushFailing(w.job("1"))?.lastError, "The commit was refused: the pre-commit hook failed");
    assert.equal(w.calls.some((call) => call.startsWith("release 1")), false);
    const realSet = parkSet(w.job("1")!);
    const tries = () => w.runner.attempts ?? 0;
    // Every tick for the first minutes; one event, as what fails does not change.
    const first = tries();
    w.clock.ms += 60_000;
    await w.run();
    assert.equal(tries(), first + 1);
    assert.equal(w.events("orchestrator.push_failed").length, 1, "an event for the first failure only");
    // Then every 10 minutes: past 3 minutes the next try is put off.
    w.clock.ms += 3 * 60_000;
    await w.run();
    const backedOff = tries();
    w.clock.ms += 60_000;
    await w.run();
    assert.equal(tries(), backedOff, "not before its time");
    // Past 10 minutes the board shows it, as a person's turn, with the error and what to do (the commit: the files or the hook), and
    // that it also waits for its question; the event says so once.
    const snap = (): ReturnType<typeof loadSnapshot> => loadSnapshot(w.store, new Date(w.clock.ms).toISOString());
    w.clock.ms += 10 * 60_000;
    await w.run();
    assert.equal(tries(), backedOff + 1);
    assert.match(snap().jobs?.find((each) => each.subject.id === "1")?.push?.error ?? "", /pre-commit hook failed/);
    const board = buildBoard(snap(), new Date(w.clock.ms));
    assert.deepEqual(board.yourTurn.map((card) => [card.key, card.waits]), [[refKey(ref("1")), "a push that fails"]]);
    assert.match(board.yourTurn[0]?.reason ?? "", /could not be committed since .* Fix the files or the hook; .* It also waits for 1 question\.$/);
    assert.equal(w.events("orchestrator.push_stuck").length, 1);
    w.clock.ms += 10 * 60_000;
    await w.run();
    assert.equal(w.events("orchestrator.push_stuck").length, 1, "said once");
    // The real question is as it was: its park, its set; nothing more is asked or posted for the push.
    assert.equal(parkedOf(w.job("1"))?.as, "needs-decision");
    assert.equal(parkSet(w.job("1")!), realSet);
    assert.equal(w.lines.filter((line) => line.startsWith("1 question")).length, 1, w.lines.join("\n"));
    // An answer to the real question meanwhile does not release the job: the work is only here.
    assert.equal(releaseJob(w.store, ref("1"), "Ada", new Date(w.clock.ms).toISOString(), "Ada answered: Yes"), false);
    // The remote takes it: pushed at the next try, the notice gone, the claim let go (it is a wait).
    w.runner.saveFails = false;
    w.clock.ms += 10 * 60_000 + 1000;
    await w.run();
    assert.equal(w.job("1")?.unpushed, undefined);
    assert.match(w.reasons("orchestrator.pushed")[0] ?? "", /The push failure the board showed is over/);
    assert.equal(snap().jobs?.find((each) => each.subject.id === "1")?.push, undefined);
    assert.ok(w.calls.some((call) => call.startsWith("release 1")));
  }
  // A person drops work whose push fails: the drop waits, with the job and its claim, until the push goes through on its own.
  {
    const w = world(config(), [item("1")]);
    w.claimant = mine.id;
    w.claims = true;
    saveJobs(w.store, { [refKey(ref("1"))]: pickedReview("1", { pick: { by: "Ada", to: "todo" }, head: undefined, at: atStep("implement") }) });
    w.store.put(item("1", { holder: { actor: mine, until: new Date(w.clock.ms + 100 * 60_000).toISOString() } }), "sync", new Date(w.clock.ms).toISOString());
    w.runner.saveFails = true;
    await w.run();
    assert.ok(w.job("1"), "the drop waits");
    assert.equal(w.calls.some((call) => call.startsWith("release 1")), false);
    assert.match(w.reasons("orchestrator.push_failed")[0] ?? "", /The drop waits/);
    w.clock.ms += 11 * 60_000;
    await w.run();
    assert.equal(parkedOf(w.job("1")), undefined, "not parked for it");
    w.runner.saveFails = false;
    w.clock.ms += 10 * 60_000 + 1000;
    await w.run();
    assert.equal(w.job("1"), undefined);
    assert.deepEqual(w.runner.saved.slice(-2), [`commit ${workspaceKey(ref("1"))}`, "push scopesoup/1"]);
    assert.ok(w.calls.some((call) => call.startsWith("release 1")));
  }
  // Everything here was pushed already (another machine went on with newer work since): the drop goes at once, with no push.
  {
    const w = world(config(), [item("1")]);
    w.claims = true;
    w.claimant = mine.id;
    saveJobs(w.store, { [refKey(ref("1"))]: pickedReview("1", { pick: { by: "Ada", to: "todo" }, head: undefined, at: atStep("implement") }) });
    w.runner.aheadOfRemote = false;
    w.runner.saveFails = true;
    await w.run();
    assert.deepEqual(w.runner.saved, []);
    assert.match(w.reasons("orchestrator.job_dropped")[0] ?? "", /back in To do/);
  }
});

test("a start whose remote cannot be read waits, with no failure counted (#271)", async () => {
  const w = world(config(), [item("1")]);
  w.claims = true;
  w.claimant = "scopesoup@laptop-a";
  const start = w.runner.start.bind(w.runner);
  let unreadable = true;
  w.runner.start = async (request) => {
    if (unreadable) throw new RemoteUnread("origin could not be read");
    return start(request);
  };
  await w.run();
  assert.equal(w.runner.requests.length, 0);
  assert.match(w.reasons("orchestrator.remote_wait")[0] ?? "", /origin could not be read/);
  assert.equal(w.events("orchestrator.start_failed").length, 0);
  assert.equal(w.job("1")?.failures ?? 0, 0);
  unreadable = false;
  w.clock.ms += 1000;
  await w.run();
  assert.equal(w.runner.requests.length, 1, "it starts once the remote is read");
});

test("a closed Item's branches with no job here are cleared every 30 minutes, kept when that loses work (#271)", async () => {
  const w = world(config(), [item("1", { state: "done" }), item("2", { state: "abandoned" }), item("3")]);
  w.claims = true;
  w.claimant = "scopesoup@laptop-a";
  const asked: string[][] = [];
  w.runner.clearBranches = async (closed) => {
    asked.push(closed.map((each) => `${each.branch}${each.done ? " done" : ""}`));
    return { deleted: ["scopesoup/2"], kept: ["scopesoup/1"] };
  };
  await w.run();
  assert.deepEqual(asked, [["scopesoup/1 done", "scopesoup/2"]]);
  assert.match(w.reasons("orchestrator.branch_kept")[0] ?? "", /^1 is done, and scopesoup\/1 .*: it is kept\.$/);
  w.clock.ms += 10 * 60_000;
  await w.run();
  assert.equal(asked.length, 1, "not again within 30 minutes");
  w.clock.ms += 21 * 60_000;
  await w.run();
  assert.equal(asked.length, 2);
  assert.equal(w.events("orchestrator.branch_kept").length, 1, "said once while it stays so");
});

// Multiplayer seed 9 (150 steps, I4): another machine pushed its own commits to the branch, and the merge took a head without them (#352).
test("a merged Item's close keeps the pushed branch when its head has a commit beyond the merged revision, and deletes it otherwise (#352)", async () => {
  const PUSHED = "4".repeat(40);
  const merged = { kind: "merged" as const, step: "review" as const, sha: MAIN_MERGED, parked: { as: "queued" as const, reason: "Merged.", at: new Date(T0).toISOString() } };
  // Through the queue (it builds its own commits, so the head it took is the merged revision), and squash-merged by the session.
  const cases = [{ how: "queue", job: { queued: HEAD } }, { how: "squash", job: { base: MAIN_START } }];
  for (const { how, job } of cases) {
    for (const remote of [PUSHED, HEAD]) {
      const w = world(config(), [item("1", { state: "done" })]);
      w.claims = true;
      w.claimant = "scopesoup@laptop-a";
      w.runner.squashed = async (_branch, commit, base, head) => (how === "squash" && commit === MAIN_MERGED && base === MAIN_START && head === HEAD ? MAIN_MERGED : null);
      const judged: unknown[] = [];
      // As the runner judges: the pushed head goes only when it is on main or within a revision that merged.
      w.runner.clearBranches = async (closed) => {
        judged.push(...closed);
        const landed = closed.filter((each) => each.merged?.includes(remote));
        return { deleted: landed.map((each) => each.branch), kept: closed.filter((each) => !landed.includes(each)).map((each) => each.branch) };
      };
      saveJobs(w.store, { [refKey(ref("1"))]: pickedReview("1", { pick: undefined, at: merged, ...job }) });
      await w.run();
      assert.equal(w.job("1"), undefined, how);
      assert.deepEqual(judged.slice(0, 1), [{ branch: "scopesoup/1", done: true, merged: [HEAD] }], how);
      assert.deepEqual(w.runner.deleted, [], `${how}: clearBranches deleted it, or kept it`);
      const why = w.reasons("orchestrator.finished")[0] ?? "";
      if (remote === PUSHED) assert.match(why, /Its branch scopesoup\/1 is kept: it holds work that is not on main nor in what merged \(3333333\) \(here or pushed\)\./, how);
      else assert.doesNotMatch(why, /kept/, how);
    }
  }
});

// A pull request handed to a person (level 3) and squash-merged on the host: its head is on no main, but the host says it merged (#352).
test("a handed-over Item squash-merged on the host deletes its branch, and keeps it with a commit pushed beyond the pull request's head (#352)", async () => {
  const PUSHED = "4".repeat(40);
  // A pull request merged into another branch (a stacked one) has not landed: its head does not count, and the branch is kept.
  for (const [remote, target] of [[HEAD, "main"], [PUSHED, "main"], [HEAD, "feature/stack"]] as const) {
    const w = await handedOver();
    const judged: unknown[] = [];
    w.runner.clearBranches = async (closed) => {
      judged.push(...closed);
      const landed = closed.filter((each) => each.merged?.includes(remote));
      return { deleted: landed.map((each) => each.branch), kept: closed.filter((each) => !landed.includes(each)).map((each) => each.branch) };
    };
    const at = new Date(w.clock.ms).toISOString();
    w.store.put({ ref: { host: "fake", kind: "change", id: "c1" }, title: "1", author: { id: "ada", name: "ada" }, state: "merged", draft: false, target, branch: "scopesoup/1", revisions: [{ id: "r1", sha: HEAD, createdAt: at }], verdicts: [], labels: [], works: [ref("1")], updatedAt: at } as Change, "sync", at);
    w.store.put(item("1", { state: "done" }), "sync", at);
    await w.run();
    assert.equal(w.job("1"), undefined);
    const why = w.reasons("orchestrator.finished")[0] ?? "";
    if (target !== "main") {
      assert.deepEqual(judged.slice(0, 1), [{ branch: "scopesoup/1", done: true }]);
      assert.match(why, /is kept: it holds work that is not on main \(here or pushed\)/);
      continue;
    }
    assert.deepEqual(judged.slice(0, 1), [{ branch: "scopesoup/1", done: true, merged: [HEAD] }]);
    if (remote === PUSHED) assert.match(why, /is kept: it holds work that is not on main nor in what merged \(3333333\)/);
    else assert.doesNotMatch(why, /kept/);
  }
});

// A done branch kept at its close (the remote could not be read then) is judged again by the sweep with the merged change's head (#352).
test("the closed-branch sweep counts a done Item's pull request merged into main as landed (#352)", async () => {
  const w = world(config(), [item("1", { state: "done" })]);
  w.claims = true;
  w.claimant = "scopesoup@laptop-a";
  const at = new Date(w.clock.ms).toISOString();
  w.store.put({ ref: { host: "fake", kind: "change", id: "c1" }, title: "1", author: { id: "ada", name: "ada" }, state: "merged", draft: false, target: "main", branch: "scopesoup/1", revisions: [{ id: "r1", sha: HEAD, createdAt: at }], verdicts: [], labels: [], works: [ref("1")], updatedAt: at } as Change, "sync", at);
  const judged: unknown[] = [];
  w.runner.clearBranches = async (closed) => {
    judged.push(...closed);
    return { deleted: closed.map((each) => each.branch), kept: [] };
  };
  await w.run();
  assert.deepEqual(judged, [{ branch: "scopesoup/1", done: true, merged: [HEAD] }]);
});

// A done Item closed while its job waits at triage is judged as any done Item's, here and pushed, not by its commits here alone (#352).
test("a done Item's close at a triage step judges its pushed branch too, and keeps one with work not on main (#352)", async () => {
  const w = world(config(), [item("1", { state: "done" })]);
  w.claims = true;
  w.claimant = "scopesoup@laptop-a";
  w.runner.commitsAhead = async () => 0;
  const judged: unknown[] = [];
  w.runner.clearBranches = async (closed) => {
    judged.push(...closed);
    return { deleted: [], kept: closed.map((each) => each.branch) };
  };
  saveJobs(w.store, { [refKey(ref("1"))]: pickedReview("1", { pick: undefined, head: undefined, at: atStep("triage") }) });
  await w.run();
  assert.equal(w.job("1"), undefined);
  assert.deepEqual(judged.slice(0, 1), [{ branch: "scopesoup/1", done: true }]);
  assert.deepEqual(w.runner.deleted, []);
  assert.match(w.reasons("orchestrator.job_closed")[0] ?? "", /Its branch scopesoup\/1 is kept: it holds work that is not on main \(here or pushed\)\./);
});

test("the closed-branch sweep follows a person's answer about an abandoned Item's branch, and asks once about one with work not on main (#342)", async () => {
  const w = world(config(), [
    item("1", { state: "abandoned", log: branchLog("1", "Delete: The branch goes.") }),
    item("2", { state: "abandoned", log: branchLog("2", "Keep") }),
    item("3", { state: "abandoned", log: branchLog("3") }),
    item("4", { state: "abandoned", duplicateOf: ref("5") }),
    item("5"),
    item("6", { state: "abandoned" }),
  ]);
  w.claims = true;
  w.claimant = "scopesoup@laptop-a";
  const asked: unknown[] = [];
  w.runner.clearBranches = async (closed) => {
    asked.push(...closed);
    return { deleted: ["scopesoup/1", "scopesoup/6"], kept: ["scopesoup/4"], ahead: { "scopesoup/4": 3 } };
  };
  await w.run();
  // Delete: thrown away wherever it is. Keep, and a question not answered yet: left alone. Not asked yet: judged.
  assert.deepEqual(asked, [{ branch: "scopesoup/1", done: false, discard: true }, { branch: "scopesoup/4", done: false }, { branch: "scopesoup/6", done: false }]);
  // 4 holds work main does not have: claimed, asked once, and the claim goes back.
  assert.deepEqual(w.lines.filter((line) => / question /.test(line)).map((line) => line.split(" ")[0]), ["4"]);
  assert.ok(w.calls.some((call) => call.startsWith("claim 4 ")));
  assert.ok(w.calls.includes("release 4"));
  assert.match(w.reasons("orchestrator.branch_asked")[0] ?? "", /^4 is closed as a duplicate of 5, and scopesoup\/4 has 3 commits not on main: a person is asked whether to delete it or keep it\./);
  assert.deepEqual(w.reasons("orchestrator.branch_kept"), []);
});

// Two machines: only one asks, and both follow the answer (#342).
test("the closed-branch sweep asks nothing when another machine asked first or holds the claim, and both carry out the answer (#342)", async () => {
  const sweep = (claim: ClaimResult, onClaim?: (w: World) => void): World => {
    const w = world(config(), [item("4", { state: "abandoned" })]);
    w.claims = true;
    w.claimant = "scopesoup@laptop-b";
    w.claim = claim;
    if (onClaim) w.onClaim = () => onClaim(w);
    w.runner.clearBranches = async () => ({ deleted: [], kept: ["scopesoup/4"], ahead: { "scopesoup/4": 1 } });
    return w;
  };
  // The other machine holds the claim (it asks now): nothing is asked here, and the branch stays.
  const lost = sweep({ won: false, why: "held by scopesoup on laptop-a" });
  await lost.run();
  assert.deepEqual(lost.lines, []);
  assert.deepEqual(lost.runner.deleted, []);
  // The claim's read brings in the other machine's question: nothing is asked here either.
  const late = sweep({ won: true }, (w) => w.store.put(item("4", { state: "abandoned", log: branchLog("4") }), "sync", new Date(w.clock.ms).toISOString()));
  await late.run();
  assert.deepEqual(late.lines, []);
  assert.ok(late.calls.includes("release 4"), "the claim taken for the ask goes back");
  // Both machines read the answer from the log and throw the branch away.
  for (const machine of ["laptop-a", "laptop-b"]) {
    const w = world(config(), [item("4", { state: "abandoned", log: branchLog("4", "Delete") })]);
    w.claims = true;
    w.claimant = `scopesoup@${machine}`;
    const judged: unknown[] = [];
    w.runner.clearBranches = async (closed) => {
      judged.push(...closed);
      return { deleted: ["scopesoup/4"], kept: [] };
    };
    await w.run();
    assert.deepEqual(judged, [{ branch: "scopesoup/4", done: false, discard: true }], machine);
    assert.deepEqual(w.lines, [], machine);
  }
});

// GitHub keeps the question and its answer as comments, with no line for a reopen: only what came after the latest close counts (#342).
test("on an issue host a Delete given before a reopen does not count after the next close: the job's close asks again and keeps the branch (#342)", async () => {
  const question = branchQuestion("scopesoup/1", 2, "main").question;
  // Abandoned, asked, answered Delete; then reopened, worked on, and abandoned again at 10:00 (the latest close).
  const answered = { answers: [{ subject: ref("1"), question, answer: "Delete", by: "ada", at: "2026-11-18T09:05:00.000Z" }], closedAt: "2026-11-18T10:00:00.000Z" };
  const w = world(config(), [item("1"), item("2")]);
  w.claims = true;
  w.claimant = "scopesoup@laptop-a";
  w.runner.commitsAhead = async () => 2;
  saveJobs(w.store, { [refKey(ref("1"))]: pickedReview("1", { head: HEAD, at: atStep("review") }) });
  w.store.put(item("1", { state: "abandoned", ...answered }), "sync", new Date(w.clock.ms).toISOString());
  await w.run();
  assert.equal(w.job("1"), undefined);
  assert.deepEqual(w.runner.deleted, []);
  assert.equal(w.lines.filter((line) => line.startsWith("1 question ")).length, 1);
  // The sweep does not carry out the old Delete either.
  const swept = world(config(), [item("1", { state: "abandoned", ...answered })]);
  swept.claims = true;
  swept.claimant = "scopesoup@laptop-a";
  const judged: unknown[] = [];
  swept.runner.clearBranches = async (closed) => {
    judged.push(...closed);
    return { deleted: [], kept: [] };
  };
  await swept.run();
  assert.deepEqual(judged, [{ branch: "scopesoup/1", done: false }]);
});

// Where claims are not shared the job's close judges the pushed branch too (#342): commits only on the remote are asked about.
test("an abandoned Item's close without shared claims keeps a branch whose pushed head has work not on main, and asks (#342)", async () => {
  const w = world(config(), [item("1")]);
  w.runner.commitsAhead = async () => 0;
  const judged: unknown[] = [];
  w.runner.clearBranches = async (closed) => {
    judged.push(...closed);
    return { deleted: [], kept: ["scopesoup/1"], ahead: { "scopesoup/1": 1 } };
  };
  saveJobs(w.store, { [refKey(ref("1"))]: pickedReview("1", { head: HEAD, at: atStep("review") }) });
  w.store.put(item("1", { state: "abandoned" }), "sync", new Date(w.clock.ms).toISOString());
  await w.run();
  assert.deepEqual(judged.slice(0, 1), [{ branch: "scopesoup/1", done: false }]);
  assert.deepEqual(w.runner.deleted, []);
  assert.equal(w.lines.filter((line) => line.startsWith("1 question ")).length, 1);
  // The remote cannot be read: the commits here decide, and none here lets the branch go here only: its pushed copy, never judged, is left
  // to a later look at closed branches, also when the remote answers by the time of the delete.
  const unread = world(config(), [item("1")]);
  unread.runner.commitsAhead = async () => 0;
  unread.runner.clearBranches = async () => ({ deleted: [], kept: [], unread: "the remote did not answer" });
  saveJobs(unread.store, { [refKey(ref("1"))]: pickedReview("1", { head: HEAD, at: atStep("review") }) });
  unread.store.put(item("1", { state: "abandoned" }), "sync", new Date(unread.clock.ms).toISOString());
  await unread.run();
  assert.deepEqual(unread.runner.deleted, ["scopesoup/1 (here only)"]);
});

test("without shared claims the sweep carries out only a person's Delete about an abandoned Item's branch (#342)", async () => {
  const w = world(config(), [item("1", { state: "abandoned", log: branchLog("1", "Delete") }), item("2", { state: "abandoned" }), item("3", { state: "done" })]);
  const judged: unknown[] = [];
  w.runner.clearBranches = async (closed) => {
    judged.push(...closed);
    return { deleted: ["scopesoup/1"], kept: [] };
  };
  await w.run();
  assert.deepEqual(judged, [{ branch: "scopesoup/1", done: false, discard: true }]);
});

test("an answer to an escalation in a review round resumes the implementor in the same round with the answer, not triage; start over goes to triage", async () => {
  for (const startOver of [false, true]) {
    const w = world(config({ rules: { ...STAGE1 } }), [item("1")]);
    await w.run();
    await step(w, "1", "succeeded", TRIAGE_OK);
    await step(w, "1", "succeeded", IMPLEMENT_OK);
    await step(w, "1", "succeeded", REVIEW_CHANGES);
    await step(w, "1", "succeeded", { done: false, summary: "git commit was refused." }, { denied: ["git commit -m x"] });
    assert.equal(parkedOf(w.job("1"))?.as, "escalated");
    const round = w.job("1")?.fixRounds;
    assert.ok(round);
    const at = new Date(w.clock.ms).toISOString();
    addAnswer(w.store, { subject: ref("1"), answer: "Use git commit -F.", by: "Ada", at, question: "The implementer could not finish." });
    assert.ok(releaseJob(w.store, ref("1"), "Ada", at, "answered", startOver ? "start-over" : "go-on"));
    answerInLog(w, "1", "Use git commit -F.");
    w.clock.ms += 60_000;
    await w.run();
    const last = w.runner.requests[w.runner.requests.length - 1];
    if (startOver) {
      assert.equal(last?.role, "triage");
      assert.equal(w.job("1")?.fixRounds, 0);
    } else {
      assert.equal(last?.role, "implement");
      assert.equal(w.job("1")?.fixRounds, round);
      // The implementor's session (the newest id it reported) is resumed with the findings, and the answer goes with them.
      assert.equal(last?.resume, "agent-s4");
      assert.match(last?.message ?? "", /Off by one\.[\s\S]*Decided by a person[\s\S]*Use git commit -F\./);
    }
  }
});

test("a question with { label, description } options and a context reads as 'label: description' in the reason and carries the context into the log", async () => {
  const asked = {
    question: "Keep the old format?",
    options: [{ label: "keep", description: "no migration needed" }, { label: "migrate", description: "one format to maintain" }],
    recommendation: "keep",
    context: "Also confirm the legacy reader stays.",
  };
  const w = world(config(), [item("1")]);
  await w.run();
  await step(w, "1", "succeeded", TRIAGE_OK);
  await step(w, "1", "succeeded", { ...BLOCKED, decision: asked });
  assert.equal(parkedOf(w.job("1"))?.as, "needs-decision");
  assert.equal(w.reasons("orchestrator.needs_decision")[0], "Keep the old format? Options: keep: no migration needed | migrate: one format to maintain. Recommended: keep.");
  const line = w.lines.find((l) => l.includes(" question ")) ?? "";
  assert.match(line, /"options":\[\{"label":"keep","description":"no migration needed"\},\{"label":"migrate","description":"one format to maintain"\}\]/);
  assert.match(line, /"context":"Also confirm the legacy reader stays\."/);
});

test("an implementer's question parked for a person, whatever the risk, the recommendation or an old autonomy", async () => {
  const cases: unknown[] = [BLOCKED, { ...BLOCKED, risk: "high" }, { ...BLOCKED, decision: { ...ASKED, recommendation: "" } }];
  for (const settings of [{}, { autonomy: { value: 3, reason: "old" } }]) {
    for (const answer of cases) {
      const w = world(config({ settings }), [item("1")]);
      await w.run();
      await step(w, "1", "succeeded", TRIAGE_OK);
      await step(w, "1", "succeeded", answer);
      assert.equal(parkedOf(w.job("1"))?.as, "needs-decision");
      assert.deepEqual(w.runner.requests.map((request) => request.role), ["triage", "implement"]);
      assert.equal(w.lines.filter((line) => line.includes(" assumption ")).length, 0);
    }
  }
});

test("a resumed implementor that stops with a question is asked like a fresh one", async () => {
  const w = world(config({ rules: { ...STAGE1 }, settings: { autonomy: { value: 3, reason: "old" } } }), [item("1")]);
  await w.run();
  await step(w, "1", "succeeded", TRIAGE_OK);
  await step(w, "1", "succeeded", IMPLEMENT_OK);
  await step(w, "1", "succeeded", REVIEW_CHANGES);
  await step(w, "1", "succeeded", { done: false, summary: "Two findings contradict.", question: ASKED });
  assert.equal(parkedOf(w.job("1"))?.as, "needs-decision");
  assert.deepEqual(decisionAsked(w.job("1")), ASKED);
  assert.equal(w.lines.filter((line) => line.includes(" assumption ")).length, 0);
  // One that did not finish and asked nothing parked for a person with what it said, as a fresh implementor does.
  const f = world(config({ rules: { ...STAGE1 } }), [item("1")]);
  await f.run();
  await step(f, "1", "succeeded", TRIAGE_OK);
  await step(f, "1", "succeeded", IMPLEMENT_OK);
  await step(f, "1", "succeeded", REVIEW_CHANGES);
  await step(f, "1", "succeeded", { done: false, summary: "Gave up." });
  assert.equal(parkedOf(f.job("1"))?.as, "needs-decision");
  assert.equal(f.reasons("orchestrator.needs_decision")[0], "The implementer stopped: Gave up.");
});

test("a resumed implementor that fails starts afresh with the findings after its prompt (a lost session)", async () => {
  const w = world(config({ rules: { ...STAGE1 } }), [item("1")]);
  await w.run();
  await step(w, "1", "succeeded", TRIAGE_OK);
  await step(w, "1", "succeeded", IMPLEMENT_OK);
  await step(w, "1", "succeeded", REVIEW_CHANGES);
  assert.equal(w.runner.requests.at(-1)?.resume, "agent-s2");
  w.runner.end("1", "failed", undefined, { endReason: "No conversation found with session ID: agent-s2" });
  await w.run();
  w.clock.ms += 600_000;
  await w.run();
  const fresh = w.runner.requests.at(-1);
  assert.equal(fresh?.role, "implement");
  assert.equal(fresh?.resume, undefined);
  assert.equal(fresh?.message, "Earlier work on this Item is on the branch already.\nThe reviewer asked for these changes:\n- [must] src/a.ts: Off by one.\nFix them and commit.");
  // Done: the next review sees the change, and nothing is left to tell the implementor.
  await step(w, "1", "succeeded", IMPLEMENT_OK);
  assert.equal(w.runner.requests.at(-1)?.role, "review");
  assert.equal(w.job("1")?.resumeWith, undefined);
});

test("a proposed rewrite of the item's text in an answer (removed) is dropped: nothing parks for it", async () => {
  const rewrite = { description: "New text.", verification: "new check", reason: "This should be X instead, because Y." };
  const w = world(config({ rules: { ...STAGE1 } }), [item("1", { body: "Old text.", verification: "old check" })]);
  w.store.addUsageSample(usage(0.1, 0.1));
  await w.run();
  await step(w, "1", "succeeded", { ...TRIAGE_OK, proposal: rewrite });
  assert.equal(parkedOf(w.job("1")), undefined);
  assert.equal(stepAt(w.job("1")!), "implement");
  assert.equal(restructuringOf(w.job("1")), undefined);
  await step(w, "1", "succeeded", { ...IMPLEMENT_OK, proposal: rewrite });
  assert.equal(parkedOf(w.job("1")), undefined);
  assert.equal(stepAt(w.job("1")!), "review");
  assert.equal(w.lines.filter((line) => line.includes(" question ")).length, 0);
});

const CREATE = { op: "create" as const, item: "new-1", title: "Part one", description: "Do the first half.", verification: "Test one." };
const RESTRUCTURE = { reason: "Two changes; the second belongs to item 2.", ops: [CREATE, { op: "link", item: "new-1", type: "parent", to: "#1" }, { op: "edit", item: "#2", description: "Its own work, and the second half." }] };
/** As parked: an Item is named by its id, and an edit names the text it was proposed on. */
const opsOn = (two: WorkItem | null): RestructureOp[] => [CREATE, { op: "link", item: "new-1", type: "parent", to: "1" }, { op: "edit", item: "2", seen: two ? itemTextHash(two) : "", description: "Its own work, and the second half." }];
const RESTRUCTURE_REASON = "Triage proposes to restructure the Item: 1 new Item, 1 edit, 1 link change. Two changes; the second belongs to item 2.";

test("a restructuring that the log says was decided on another machine's board lets this machine's job go (#418)", async () => {
  const w = world(config(), [item("1")]);
  const at = new Date(T0).toISOString();
  const proposal = { id: "abc12345", reason: RESTRUCTURE_REASON, ops: [{ op: "close" as const, item: "1" }] };
  saveJobs(w.store, { [refKey(ref("1"))]: pickedReview("1", { pick: undefined, at: { kind: "parked", step: "triage", parked: { as: "needs-decision", reason: RESTRUCTURE_REASON, at }, ask: { is: "restructuring", proposal } } }) });
  const question: LogRecord = { at, by: { who: "scopesoup", agent: true }, kind: "question", fields: { question: RESTRUCTURE_REASON, proposal, parked: "needs-decision" } };
  w.store.put(item("1", { log: [question], openQuestions: [{ question: RESTRUCTURE_REASON, options: [], at, by: question.by, proposal }] }), "sync", at);
  await w.run();
  assert.equal(restructuringOf(w.job("1"))?.id, "abc12345", "it waits while the question is open");
  w.store.put(item("1", { log: [question, { at, by: { who: "Ada", agent: false }, kind: "answer", fields: { answer: "Rejected.", proposal: "rejected", to: at } }] }), "sync", at);
  await w.run();
  assert.equal(restructuringOf(w.job("1")), undefined);
  assert.match(w.reasons("orchestrator.job_released").at(-1) ?? "", /^Ada decided on the restructuring of 1 \(read from the item's log\)$/);
});

test("a restructuring decided on another machine's board, which went on since: this machine goes on at the step that machine named, not at a second triage (#686)", async () => {
  const w = world(config(), [item("1")]);
  w.claimant = "scopesoup@laptop-b";
  w.claims = true;
  w.store.addUsageSample(usage(0.1, 0.1));
  const at = new Date(T0).toISOString();
  const later = new Date(T0 + 60_000).toISOString();
  const proposal = { id: "abc12345", reason: RESTRUCTURE_REASON, ops: [{ op: "close" as const, item: "1" }] };
  saveJobs(w.store, { [refKey(ref("1"))]: pickedReview("1", { pick: undefined, head: undefined, epoch: 0, at: { kind: "parked", step: "triage", parked: { as: "needs-decision", reason: RESTRUCTURE_REASON, at }, ask: { is: "restructuring", proposal } } }) });
  const question: LogRecord = { at, by: { who: "scopesoup", machine: "laptop-b", agent: true }, kind: "question", fields: { question: RESTRUCTURE_REASON, proposal, parked: "needs-decision" } };
  w.store.put(item("1", { log: [question], openQuestions: [{ question: RESTRUCTURE_REASON, options: [], at, by: question.by, proposal }] }), "sync", at);
  await w.run();
  assert.equal(restructuringOf(w.job("1"))?.id, "abc12345", "it waits while the question is open");
  // Read in one sync: Ada rejected it on laptop-a's board, and laptop-a's triage named implement next and let the Item go.
  w.clock.ms += 2 * 60_000;
  w.store.put(item("1", { log: [
    question,
    { at: later, by: { who: "Ada", agent: false }, kind: "answer", fields: { answer: "Rejected.", proposal: "rejected", to: at } },
    { at: later, by: { who: "scopesoup", machine: "laptop-a", agent: true }, kind: "session", fields: { role: "triage", outcome: "succeeded", sessionId: "a1", ready: true, size: "small", paths: [], next: "implement" } },
  ] }), "sync", later);
  await w.run();
  assert.match(w.reasons("orchestrator.job_released").at(-1) ?? "", /^Ada decided on the restructuring of 1/);
  w.clock.ms += 1000;
  await w.run();
  assert.deepEqual(roles(w), ["implement"]);
});

test("a triage that proposes a restructuring parks it, with a person's recorded answers carried over; one that does not hold together is left out", async () => {
  const w = world(config(), [item("1"), item("2", { backlog: true, body: "Its own work." })]);
  const OPS = opsOn(item("2", { body: "Its own work." }));
  addAnswer(w.store, { subject: ref("1"), answer: "Keep the old format.", by: "Ada", at: "2026-11-18T08:00:00.000Z", question: "Which format?" });
  await w.run();
  // Proposed whatever the size: a duplicate can be small.
  await step(w, "1", "succeeded", { ...TRIAGE_OK, restructure: RESTRUCTURE });
  const job = w.job("1");
  assert.equal(parkedOf(job)?.as, "needs-decision");
  assert.deepEqual(restructuringOf(job)?.ops, OPS);
  assert.equal(restructuringOf(job)?.carried, "- Asked: Which format?\n  Answered: Keep the old format.");
  assert.equal(restructuringOf(job)?.reason, RESTRUCTURE_REASON);
  assert.deepEqual(w.calls, ["answerTurn 1 decision"]);
  // In the log too, so a restart (or another machine) puts it back.
  assert.match(w.lines[0] ?? "", /^1 question \{"question":"Triage proposes.*"proposal":\{"id":"[0-9a-f]{8}","reason":"Triage proposes.*","ops":\[\{"op":"create","item":"new-1","title":"Part one".*\},\{"op":"edit","item":"2","seen":"[^"]+",.*\}\],"carried":"- Asked: Which format\?.*"\},"parked":"needs-decision","set":"1@[^"]+"\}$/);
  // The board shows it as a person's turn.
  const held = loadSnapshot(w.store, new Date().toISOString()).parked?.find((each) => each.subject.id === "1");
  assert.deepEqual(askOfParked(held, "restructuring").proposal.ops, OPS);

  // A verdict on an earlier proposal is not a decision to carry.
  const later = world(config(), [item("1")]);
  addAnswer(later.store, { subject: ref("1"), answer: "Rejected the proposed restructuring of the item.", by: "Ada", at: "2026-11-18T08:00:00.000Z", question: "Proposed restructuring: Triage proposes." });
  await later.run();
  await step(later, "1", "succeeded", { ...TRIAGE_OK, restructure: RESTRUCTURE });
  assert.equal(restructuringOf(later.job("1"))?.carried, undefined);

  // No operations, or a new Item without a title: left out, and the triage goes on as if none was given.
  for (const restructure of [{ ...RESTRUCTURE, ops: [] }, { ...RESTRUCTURE, ops: [...RESTRUCTURE.ops, { ...CREATE, item: "new-2", title: " " }] }]) {
    const odd = world(config(), [item("1")]);
    await odd.run();
    await step(odd, "1", "succeeded", { ...TRIAGE_OK, restructure });
    assert.equal(stepAt(odd.job("1")!), "implement");
    assert.equal(odd.job("1")?.triage?.restructure, undefined);
  }
  // A large one without a restructuring is parked as "not ready".
  const bare = world(config(), [item("1")]);
  await bare.run();
  await step(bare, "1", "succeeded", { ...TRIAGE_OK, size: "large" });
  assert.equal(parkedOf(bare.job("1"))?.as, "not-ready");
  assert.equal(restructuringOf(bare.job("1")), undefined);
});

test("a restructuring shown after its triage's questions are answered is on the texts other Items had when the triage started, and on the Item's own text now", async () => {
  const w = world(config(), [item("1", { body: "Old." }), item("2", { backlog: true, body: "Its own work." })]);
  await w.run();
  const ops = [...RESTRUCTURE.ops, { op: "edit", item: "1", description: "The first half." }];
  // A person writes item 2 while the triage runs: it may have read the text before.
  w.store.put(item("2", { backlog: true, body: "Written while the triage ran." }), "sync", new Date(w.clock.ms).toISOString());
  await step(w, "1", "succeeded", { ...TRIAGE_OK, rewrite: "New.", restructure: { ...RESTRUCTURE, ops } });
  assert.ok(rewriteOf(w.job("1")));
  const at = new Date(w.clock.ms).toISOString();
  // Meanwhile a person writes item 2 once more, and accepts the rewrite of item 1.
  w.store.put(item("2", { backlog: true, body: "A person's newer text." }), "sync", at);
  w.store.put(item("1", { body: "New." }), "sync", at);
  assert.deepEqual(w.store.tx(() => settleRewrite(w.store, ref("1"), [], "accept", "Ada", at, parkedOf(w.job("1"))!.at, ["New."], true)), { settled: "accepted" });
  await w.run();
  await w.run();
  const seen = (id: string) => restructuringOf(w.job("1"))?.ops.flatMap((op) => (op.op === "edit" && op.item === id ? [op.seen] : []));
  assert.deepEqual(seen("2"), [itemTextHash(item("2", { body: "Its own work." }))]);
  assert.deepEqual(seen("1"), [itemTextHash(item("1", { body: "New." }))]);
});

// An answered question is not asked again after re-triage unless the item changed.
const REWORDED = { ...TRIAGE_OK, questions: [{ question: "Should amounts be rounded upward or downward?", options: ["down", "up"], recommendation: "down" }] };

async function answeredRun(changeText: boolean) {
  const w = world(config(), [item("1", { body: "Round the amounts." })]);
  w.store.addUsageSample(usage(0.1, 0.1));
  await w.run();
  await step(w, "1", "succeeded", ASKS);
  assert.equal(parkedOf(w.job("1"))?.as, "needs-decision");
  const at = new Date(w.clock.ms).toISOString();
  addAnswer(w.store, { subject: ref("1"), answer: "Down.", by: "Ada", at, question: "Round up or down?", options: ["up", "down"], textHash: itemTextHash(item("1", { body: "Round the amounts." })) });
  assert.ok(releaseJob(w.store, ref("1"), "Ada", at, "answered"));
  answerInLog(w, "1", "Down.");
  if (changeText) w.store.put(item("1", { body: "Round the amounts, per line." }), "sync", at);
  w.clock.ms += 1000;
  await w.run();
  await step(w, "1", "succeeded", REWORDED);
  return w;
}

test("a reworded question on an unchanged item reuses the recorded answer", async () => {
  const w = await answeredRun(false);
  assert.equal(stepAt(w.job("1")!), "implement");
  assert.equal(parkedOf(w.job("1")), undefined);
  assert.equal(w.reasons("orchestrator.needs_decision").length, 1);
  assert.equal(w.reasons("orchestrator.answer_reused").length, 1);
  // The reuse is an event in the store, not a line in the item's log.
  assert.equal(w.lines.filter((line) => line.includes(" assumption ")).length, 0);
});

test("the same question after the item's text changed is asked again", async () => {
  const w = await answeredRun(true);
  assert.equal(parkedOf(w.job("1"))?.as, "needs-decision");
  assert.equal(w.reasons("orchestrator.needs_decision").length, 2);
  assert.equal(w.reasons("orchestrator.answer_reused").length, 0);
});

test("an answer to a different decision, or kept without a text hash, is not reused", () => {
  const it = item("1", { body: "Text." });
  const base = { subject: it.ref, question: "Round up or down?", options: ["up", "down"], answer: "Down.", by: "Ada", at: "2026-11-20T10:00:00Z" };
  const asked = { question: "Which currency?", options: ["euro", "dollar"] };
  assert.equal(reusableAnswer([{ ...base, textHash: itemTextHash(it) }], it, asked), undefined);
  const again = { question: "Round upward or downward?", options: ["up", "down"] };
  assert.equal(reusableAnswer([base], it, again), undefined);
  assert.ok(reusableAnswer([{ ...base, textHash: itemTextHash(it) }], it, again));
});

// --- the triage rewrites the description and finds links ---

const QUESTION = { question: "Metric or imperial?", options: [{ label: "Metric", description: "Metres and knots." }, { label: "Imperial", description: "Feet." }], recommendation: "Metric", context: "The table shows both now." };
const REWRITE = "Show the tide table in metres. Done when the table shows metres only.";
const TRIAGE = { ...TRIAGE_OK, questions: [QUESTION], rewrite: REWRITE, links: [] };

/** What the server does for `POST /api/rewrite` in the store (the endpoint itself is tested in server/decisions.test.ts). */
function answerRewrite(w: World, id: string, answers: string[], action: "accept" | "edit" | "reject" = "accept") {
  const job = w.job(id)!;
  const at = new Date(w.clock.ms).toISOString();
  return w.store.tx(() => {
    rewriteOf(job)!.questions.forEach((question, index) => addAnswer(w.store, { subject: ref(id), answer: answers[index]!, by: "Ada", at, question: question.question }));
    return boardWroteLinks(w, ref(id), settleRewrite(w.store, ref(id), answers, action, "Ada", at, parkedOf(job)!.at));
  });
}

/** As the board that took the answer, once it wrote the links a person accepted (#368): all of them, in this world. */
function boardWroteLinks<T>(w: World, subject: Ref, outcome: T): T {
  const jobs = loadJobs(w.store);
  const job = jobs[refKey(subject)];
  const round = rewriteOf(job)?.round;
  if (job && round !== undefined && noteLinksWritten(job, round, settledOf(job)?.accepted ?? [])) saveJobs(w.store, jobs);
  return outcome;
}

test("a rewrite a person settles while the tick settles another Item goes on from the settle at the next tick: no triage starts on it (B3)", async () => {
  const w = world(config({ level: 3, settings: { maxParallelSessions: { value: 3, reason: "test" } } }), [item("1", { body: "Tide table units." }), item("2")]);
  w.store.addUsageSample(usage(0.1, 0.1));
  await w.run();
  // Item 1 parks on its rewrite; item 2's triage still runs.
  await step(w, "1", "succeeded", TRIAGE);
  assert.equal(parkedOf(w.job("1"))?.as, "needs-decision");
  // While the tick settles item 2's triage (after it has walked past item 1), a person accepts item 1's rewrite on the board. Item 2's
  // next step is saved with an event, which reads the settle into the tick's map before the tick picks what starts.
  const fetchMain = w.runner.fetchMain!;
  let settled = false;
  w.runner.fetchMain = async (branch) => {
    if (!settled && branch === "scopesoup/2") {
      settled = true;
      assert.deepEqual(answerRewrite(w, "1", ["Metric"]), { settled: "accepted" });
    }
    return fetchMain(branch);
  };
  w.runner.end("2", "succeeded", TRIAGE_OK);
  await w.run();
  w.runner.fetchMain = fetchMain;
  assert.ok(settled);
  const triagesOf1 = () => w.runner.requests.filter((request) => request.subject.id === "1" && request.role === "triage").length;
  assert.equal(triagesOf1(), 1, "the settled rewrite is not taken for a triage that waits");
  // The next tick goes on from the settle: the rewrite accepted, the implement step next.
  await w.run();
  assert.equal(triagesOf1(), 1);
  assert.match(w.reasons("orchestrator.step").find((reason) => reason.includes("accepted the rewrite")) ?? "", /accepted the rewrite/);
});

test("a triage with a question and a rewrite parked with both on the Item page, and no implement session starts", async () => {
  const w = world(config({ level: 3 }), [item("1", { body: "Tide table units." })]);
  w.store.addUsageSample(usage(0.1, 0.1));
  await w.run();
  await step(w, "1", "succeeded", TRIAGE);
  for (let i = 0; i < 3; i++) {
    w.clock.ms += 60_000;
    await w.run();
  }
  assert.deepEqual(roles(w), ["triage"]);
  const job = w.job("1")!;
  assert.equal(parkedOf(job)?.as, "needs-decision");
  assert.deepEqual(rewriteOf(job), { original: "Tide table units.", text: REWRITE, questions: [QUESTION], round: 1 });
  // The rewrite's questions are not the old one-by-one questions, and the log has one line naming the parked state.
  assert.deepEqual(jobQuestions(job), []);
  assert.deepEqual(w.lines.filter((line) => line.startsWith("1 question ")).map((line) => JSON.parse(line.slice("1 question ".length)).rewrite), [1]);
  const page = buildItemPage(loadSnapshot(w.store, new Date().toISOString()), refKey(ref("1")), new Date(w.clock.ms))!;
  const { rewrite } = askOfParked(page.parked, "rewrite");
  assert.equal(rewrite.text, REWRITE);
  assert.equal(rewrite.original, "Tide table units.");
  assert.deepEqual(rewrite.questions.map((each) => each.recommendation), ["Metric"]);
  assert.equal(page.actor, "anyone");
});

test("keeping every recommendation settles the rewrite in one action; then implement starts", async () => {
  const w = world(config(), [item("1", { body: "Tide table units." })]);
  w.store.addUsageSample(usage(0.1, 0.1));
  await w.run();
  await step(w, "1", "succeeded", TRIAGE);
  // The recommended label, or the label with its description as the page's other pickers send it, both keep it.
  assert.deepEqual(answerRewrite(w, "1", ["Metric: Metres and knots."]), { settled: "accepted" });
  assert.equal(w.events("orchestrator.rewrite_accepted").length, 1);
  await w.run();
  w.clock.ms += 1000;
  await w.run();
  assert.deepEqual(roles(w), ["triage", "implement"]);
  assert.match(w.reasons("orchestrator.step").at(-1) ?? "", /A person accepted the rewrite\. Next: implement\./);
  assert.equal(rewriteOf(w.job("1")), undefined);
});

test("a parked rewrite alone that the description reads as now is settled, its question ended in the log, and implement starts (#285)", async () => {
  const w = world(config(), [item("1", { body: "Tide table units." })]);
  w.store.addUsageSample(usage(0.1, 0.1));
  await w.run();
  await step(w, "1", "succeeded", { ...TRIAGE_OK, rewrite: REWRITE });
  const parked = parkedOf(w.job("1"))!;
  assert.equal(parked.as, "needs-decision");
  // Another board's accept wrote the rewrite as the description; this machine reads it at a sync.
  w.store.put(item("1", { body: REWRITE }), "sync", new Date(w.clock.ms).toISOString());
  w.clock.ms += 1000;
  await w.run();
  assert.equal(w.events("orchestrator.rewrite_caught_up").length, 1);
  const ended = w.calls.filter((call) => call.startsWith("appendLog 1 answer "));
  assert.equal(ended.length, 1, JSON.stringify(w.calls));
  assert.equal(JSON.parse(ended[0]!.slice("appendLog 1 answer ".length)).toSet, `1@${parked.at}`);
  w.clock.ms += 1000;
  await w.run();
  assert.deepEqual(roles(w), ["triage", "implement"]);
  // No person settled it: the records say the description already read so.
  assert.equal(w.events("orchestrator.rewrite_accepted").length, 0);
  assert.match(w.reasons("orchestrator.step").at(-1) ?? "", /The description already reads as the rewrite\. Next: implement\./);
});

/** Item 1 parked on a rewrite alone, and the description, read at a sync, reads as the rewrite now. */
async function caughtUp(): Promise<World> {
  const w = world(config(), [item("1", { body: "Tide table units." })]);
  w.store.addUsageSample(usage(0.1, 0.1));
  await w.run();
  await step(w, "1", "succeeded", { ...TRIAGE_OK, rewrite: REWRITE });
  w.store.put(item("1", { body: REWRITE }), "sync", new Date(w.clock.ms).toISOString());
  w.clock.ms += 1000;
  return w;
}

test("a caught-up rewrite whose answer line cannot be written stays parked, and the next tick writes it (#285)", async () => {
  const w = await caughtUp();
  w.logFails = { kind: "answer", error: new Error("the remote did not answer"), tries: 0 };
  await w.run();
  assert.equal(w.logFails.tries, 1);
  assert.equal(parkedOf(w.job("1"))?.as, "needs-decision");
  assert.equal(w.events("orchestrator.rewrite_caught_up").length, 0);
  assert.match(w.reasons("orchestrator.host_write_failed").at(-1) ?? "", /could not be written to the item's log: the remote did not answer/);
  delete w.logFails;
  w.clock.ms += 1000;
  await w.run();
  assert.equal(w.calls.filter((call) => call.startsWith("appendLog 1 answer ")).length, 1);
  assert.equal(w.events("orchestrator.rewrite_caught_up").length, 1);
});

test("a caught-up rewrite whose claim another machine wins is not ended here: nothing is written (#285)", async () => {
  const w = await caughtUp();
  w.claims = true;
  w.claimant = "scopesoup@laptop-a";
  w.claim = { won: false, why: "scopesoup@laptop-b holds it" };
  await w.run();
  assert.equal(w.calls.filter((call) => call.startsWith("appendLog 1 answer ")).length, 0);
  assert.equal(w.events("orchestrator.rewrite_caught_up").length, 0);
  assert.equal(parkedOf(w.job("1"))?.as, "needs-decision");
});

test("a parked rewrite with questions that the description reads as now keeps its questions, with nothing left to rewrite (#285)", async () => {
  const w = world(config(), [item("1", { body: "Tide table units." })]);
  w.store.addUsageSample(usage(0.1, 0.1));
  await w.run();
  await step(w, "1", "succeeded", TRIAGE);
  w.store.put(item("1", { body: REWRITE }), "sync", new Date(w.clock.ms).toISOString());
  w.clock.ms += 1000;
  await w.run();
  assert.deepEqual(rewriteOf(w.job("1")), { original: REWRITE, text: REWRITE, questions: [QUESTION], round: 1 });
  assert.equal(parkedOf(w.job("1"))?.as, "needs-decision");
  assert.equal(w.events("orchestrator.rewrite_caught_up").length, 1);
  w.clock.ms += 1000;
  await w.run();
  assert.equal(w.events("orchestrator.rewrite_caught_up").length, 1);
  assert.deepEqual(roles(w), ["triage"]);
});

test("another answer runs the triage again with the answer in its prompt, round after round", async () => {
  const w = world(config(), [item("1", { body: "Tide table units." })]);
  w.store.addUsageSample(usage(0.1, 0.1));
  await w.run();
  await step(w, "1", "succeeded", TRIAGE);
  assert.deepEqual(answerRewrite(w, "1", ["Imperial"]), { rerun: true });
  await w.run();
  assert.deepEqual(roles(w), ["triage", "triage"]);
  const prompt = w.runner.requests[1]!.vars.itemBody!;
  assert.match(w.runner.requests[1]!.vars.history!, /A person answered "Metric or imperial\?": Imperial/);
  // The second round asks a new question and writes a new rewrite.
  await step(w, "1", "succeeded", { ...TRIAGE, questions: [{ question: "Round to tenths?", options: [{ label: "Yes", description: "" }, { label: "No", description: "" }], recommendation: "Yes" }], rewrite: "Show the tide table in feet, to tenths." });
  assert.equal(rewriteOf(w.job("1"))?.round, 2);
  assert.match(w.reasons("orchestrator.needs_decision").at(-1) ?? "", /^Triage, round 2: a rewrite of the description and 1 question waits/);
  assert.deepEqual(roles(w), ["triage", "triage"]);
  assert.deepEqual(answerRewrite(w, "1", ["Yes"], "reject"), { settled: "rejected" });
  await w.run();
  w.clock.ms += 1000;
  await w.run();
  assert.deepEqual(roles(w), ["triage", "triage", "implement"]);
});

test("a not-ready triage's rewrite accepted with the recommended answers is triaged again, not parked as not ready; rounds count up", async () => {
  const w = world(config(), [item("1", { body: "Tide table units." })]);
  w.store.addUsageSample(usage(0.1, 0.1));
  await w.run();
  await step(w, "1", "succeeded", { ...TRIAGE, ready: false, notReadyReason: "Metric or imperial is not decided." });
  assert.equal(rewriteOf(w.job("1"))?.round, 1);
  assert.deepEqual(answerRewrite(w, "1", ["Metric"]), { settled: "accepted" });
  await w.run();
  // No not-ready park, so the old reason is never written as a question: the only question line is the rewrite's.
  assert.equal(w.events("orchestrator.not_ready").length, 0);
  assert.deepEqual(w.lines.filter((line) => line.startsWith("1 question ")).map((line) => JSON.parse(line.slice("1 question ".length)).parked), ["needs-decision"]);
  assert.match(w.reasons("orchestrator.step").at(-1) ?? "", /^A person accepted the rewrite with the answers to its questions after triage said 1 was not ready\. Next: triage again/);
  w.clock.ms += 1000;
  await w.run();
  assert.deepEqual(roles(w), ["triage", "triage"]);
  assert.match(w.runner.requests[1]!.vars.recheck ?? "", /taken again because a person accepted the rewrite with the answers to its questions after it said the Item was not ready\./);
  // The new triage's rewrite is round 2.
  await step(w, "1", "succeeded", { ...TRIAGE, questions: [], ready: false, notReadyReason: "Still unclear.", rewrite: "Show the tide table in metres, to tenths." });
  assert.equal(rewriteOf(w.job("1"))?.round, 2);
  assert.match(w.reasons("orchestrator.needs_decision").at(-1) ?? "", /^Triage, round 2: /);
  // Rejected with no question: nothing it asked for was given, so the verdict parks as before.
  assert.deepEqual(answerRewrite(w, "1", [], "reject"), { settled: "rejected" });
  await w.run();
  assert.equal(parkedOf(w.job("1"))?.as, "not-ready");
  assert.match(parkedOf(w.job("1"))?.reason ?? "", /^Triage: not ready\. Still unclear\./);
});

test("rejecting a rewrite leaves the text's hash as the triage saw it and starts no triage again", async () => {
  const w = world(config(), [item("1", { body: "Tide table units." })]);
  w.store.addUsageSample(usage(0.1, 0.1));
  await w.run();
  await step(w, "1", "succeeded", { ...TRIAGE, questions: [] });
  assert.deepEqual(answerRewrite(w, "1", [], "reject"), { settled: "rejected" });
  assert.equal(w.job("1")?.triaged?.textHash, itemTextHash(w.store.get<WorkItem>(ref("1"))!));
  assert.equal(writingOf(w.job("1")), undefined);
  await w.run();
  w.clock.ms += 1000;
  await w.run();
  assert.deepEqual(roles(w), ["triage", "implement"]);
  assert.equal(w.events("orchestrator.triage_again").length, 0);
});

test("an accepted rewrite not yet read back from the host holds the next step; then it starts on the new text, not taken for an edit", async () => {
  const w = world(config(), [item("1", { body: "Tide table units." })]);
  w.store.addUsageSample(usage(0.1, 0.1));
  await w.run();
  await step(w, "1", "succeeded", { ...TRIAGE, questions: [] });
  const job = w.job("1")!;
  const at = new Date(w.clock.ms).toISOString();
  // Scope Soup wrote the rewrite on the host; the store reads the old text until the next sync.
  assert.deepEqual(w.store.tx(() => settleRewrite(w.store, ref("1"), [], "accept", "Ada", at, parkedOf(job)!.at, [REWRITE], true)), { settled: "accepted" });
  assert.equal(w.events("orchestrator.text_wait").length, 1);
  for (let i = 0; i < 3; i++) {
    w.clock.ms += 60_000;
    const report = await w.run();
    assert.match(report.idle ?? "", /1 waits: the description written at a person.s Accept is not read back from fake yet/);
  }
  assert.deepEqual(roles(w), ["triage"]);
  w.store.put(item("1", { body: REWRITE }), "sync", new Date(w.clock.ms).toISOString());
  await w.run();
  assert.deepEqual(roles(w), ["triage", "implement"]);
  assert.match(w.runner.requests[1]!.vars.itemBody ?? "", /Show the tide table in metres/);
  assert.equal(w.events("orchestrator.triage_again").length, 0);
  assert.equal(writingOf(w.job("1")), undefined);
  assert.deepEqual(w.reasons("orchestrator.text_read"), ["The description written on fake is read back: 1's next step may start."]);
});

test("a written description never read back holds the next step only for the limit; then it goes on with the text the store has", async () => {
  const w = world(config(), [item("1", { body: "Tide table units." })]);
  w.store.addUsageSample(usage(0.1, 0.1));
  await w.run();
  await step(w, "1", "succeeded", { ...TRIAGE, questions: [] });
  const at = new Date(w.clock.ms).toISOString();
  w.store.tx(() => settleRewrite(w.store, ref("1"), [], "accept", "Ada", at, parkedOf(w.job("1"))!.at, [REWRITE], true));
  w.clock.ms += WRITING_WAIT_MS - 60_000;
  await w.run();
  assert.deepEqual(roles(w), ["triage"]);
  w.clock.ms += 60_000;
  await w.run();
  assert.match(w.reasons("orchestrator.text_unread")[0] ?? "", /is still not read back after 30 minutes: 1 goes on with the text the store has\.$/);
  w.clock.ms += 1000;
  await w.run();
  assert.equal(writingOf(w.job("1")), undefined);
  assert.equal(roles(w).length > 1, true);
});

test("a rewrite another Item's triage proposes, the same as the one waiting there, is dropped", async () => {
  const w = world(config(), [item("1", { body: "Tide table units." }), item("2", { body: "Wind units." })]);
  w.store.addUsageSample(usage(0.1, 0.1));
  await w.run();
  // Item 1's own triage parks its rewrite.
  await step(w, "1", "succeeded", { ...TRIAGE, questions: [] });
  assert.equal(rewriteOf(w.job("1"))?.text, REWRITE);
  w.clock.ms += 1000;
  await w.run();
  assert.equal(w.runner.requests.at(-1)?.subject.id, "2");
  await step(w, "2", "succeeded", { ...TRIAGE_OK, aboutOthers: [{ item: "1", questions: [], rewrite: `${REWRITE}\n` }] });
  assert.deepEqual(readProposedRewrites(w.store), {});
  assert.deepEqual(w.reasons("orchestrator.about_other_dropped"), ["Triage of 2 rewrote 1's description as its own triage proposed already: the rewrite is dropped."]);
  assert.equal(rewriteOf(w.job("1"))?.text, REWRITE);
});

/** What the board does when a person accepts the triage's proposed blocker (#368): the blocker is written (here as a sync reads it back), then the answers settle. */
function acceptBlocker(w: World, id: string, blocker: string, answers: string[]) {
  w.store.put({ ...w.store.get<WorkItem>(ref(id))!, blockedBy: [ref(blocker)] }, "sync", new Date(w.clock.ms).toISOString());
  const settled = answerRewrite(w, id, answers);
  answerInLog(w, id, answers.join("; "));
  return settled;
}

test("a triage's links are only proposed: the Item parks for a person and nothing is written; an accepted blocker makes it wait in Blocked (#368)", async () => {
  const w = world(config(), [item("1"), item("2", { title: "Harbour list" })]);
  w.store.addUsageSample(usage(0.1, 0.1));
  // Only item 1 gets a triage now.
  w.store.put(item("2", { title: "Harbour list", holder: { actor: { id: "p", name: "Pat" } } }), "sync", new Date(w.clock.ms).toISOString());
  await w.run();
  const deps = w.depsFor();
  w.runner.end("1", "succeeded", { ...TRIAGE, links: [{ type: "blockedBy", item: "#2", reason: "Needs the harbour list." }, { type: "related", item: "2", reason: "Same screen." }] });
  await tick(deps);
  w.clock.ms += 60_000;
  await tick(deps);
  // Nothing is linked before a person answers.
  assert.deepEqual(w.blocked, []);
  assert.deepEqual(w.store.get<WorkItem>(ref("1"))?.blockedBy, []);
  assert.equal(w.reasons("orchestrator.blocked").length, 0);
  const questions = rewriteOf(w.job("1"))?.questions ?? [];
  assert.deepEqual(questions.map((each) => each.question), [QUESTION.question, 'Triage proposes a link: 1 is blocked by 2 "Harbour list".', 'Triage proposes a link: 1 is related to 2 "Harbour list".']);
  assert.deepEqual(questions[1]?.options.map((each) => (typeof each === "string" ? each : each.label)), ["Accept", "Reject"]);
  assert.equal(questions[1]?.recommendation, "Accept");
  assert.equal(questions[1]?.context, "Needs the harbour list.");
  assert.deepEqual(questions[1]?.link, { type: "blockedBy", item: ref("2"), reason: "Needs the harbour list." });
  // The links go in the triage's session line, for the next sessions' earlier rounds (#176).
  assert.match(w.lines.find((each) => each.startsWith("1 session")) ?? "", /"links":\["blockedBy #2: Needs the harbour list\.","related 2: Same screen\."\]/);
  // Accepted (the board writes the blocker), the Item waits in Blocked; once the blocker is done, the triage runs again.
  assert.deepEqual(acceptBlocker(w, "1", "2", ["Metric", "Accept", "Reject"]), { settled: "accepted" });
  await tick(deps);
  assert.equal(w.job("1"), undefined);
  assert.match(w.reasons("orchestrator.blocked").join(" | "), /1 is blocked by 2\. It waits in Blocked|1 waits for 2\./);
  const board = buildBoard(loadSnapshot(w.store, new Date().toISOString()), new Date(w.clock.ms));
  assert.ok(board.lanes.find((lane) => lane.lane === "blocked")?.cards.some((card) => card.ref.id === "1"));
  w.store.put(item("2", { state: "done" }), "sync", new Date(w.clock.ms).toISOString());
  await tick(deps);
  assert.deepEqual(roles(w), ["triage", "triage"]);
});

test("an accepted blocker the store has not read yet still sends the Item to Blocked: it trusts what the board wrote (#377)", async () => {
  const w = world(config(), [item("1"), item("2", { title: "Harbour list" })]);
  w.store.addUsageSample(usage(0.1, 0.1));
  w.store.put(item("2", { title: "Harbour list", holder: { actor: { id: "p", name: "Pat" } } }), "sync", new Date(w.clock.ms).toISOString());
  await w.run();
  const deps = w.depsFor();
  w.runner.end("1", "succeeded", { ...TRIAGE, links: [{ type: "blockedBy", item: "#2", reason: "Needs the harbour list." }] });
  await tick(deps);
  w.clock.ms += 60_000;
  await tick(deps);
  // The board wrote the blocker on the host; this store has not synced it.
  assert.deepEqual(answerRewrite(w, "1", ["Metric", "Accept"]), { settled: "accepted" });
  answerInLog(w, "1", "Metric; Accept");
  assert.deepEqual(w.store.get<WorkItem>(ref("1"))?.blockedBy, []);
  await tick(deps);
  assert.match(w.reasons("orchestrator.blocked").join(" | "), /1 is blocked by 2\. It waits in Blocked/);
  // (The board that wrote it reads the Item back at once, so its store has the blocker before this tick: linksGithub.test.ts.)
});

test("an accepted blocker the board could not write parks the Item for a person with why; a board that stopped while writing parks it once the wait is over (#368)", async () => {
  for (const stopped of [false, true]) {
    const w = world(config(), [item("1"), item("2", { title: "Harbour list", holder: { actor: { id: "p", name: "Pat" } } })]);
    w.store.addUsageSample(usage(0.1, 0.1));
    await w.run();
    const deps = w.depsFor();
    w.runner.end("1", "succeeded", { ...TRIAGE, questions: [], links: [{ type: "blockedBy", item: "2", reason: "Needs the harbour list." }] });
    await tick(deps);
    const job = w.job("1")!;
    const at = new Date(w.clock.ms).toISOString();
    assert.deepEqual(w.store.tx(() => settleRewrite(w.store, ref("1"), ["Accept"], "accept", "Ada", at, parkedOf(job)!.at)), { settled: "accepted" });
    answerInLog(w, "1", "Accept");
    if (!stopped) {
      const jobs = loadJobs(w.store);
      assert.equal(noteLinksWritten(jobs[refKey(ref("1"))]!, 1, [], '"1 blocked by 2" was not written: 2 already waits on 1.'), true);
      saveJobs(w.store, jobs);
    } else {
      // The board is still writing: the tick waits for it, then gives up and asks a person.
      await tick(deps);
      assert.equal(parkedOf(w.job("1")), undefined);
      assert.ok(settledOf(w.job("1"))?.links);
      w.clock.ms += LINKS_WRITING_MS;
    }
    await tick(deps);
    assert.equal(parkedOf(w.job("1"))?.as, "escalated");
    assert.match(parkedOf(w.job("1"))?.reason ?? "", stopped ? /stopped before it wrote them/ : /not all are written: "1 blocked by 2" was not written: 2 already waits on 1\. .*its triage runs again/);
    assert.equal(w.reasons("orchestrator.blocked").length, 0);
    // As the park says: an answer runs the triage again.
    assert.ok(releaseJob(w.store, ref("1"), "Ada", new Date(w.clock.ms).toISOString(), "Added it myself."));
    answerInLog(w, "1", "Added it myself.");
    w.clock.ms += 1000;
    await tick(deps);
    assert.equal(w.runner.requests.at(-1)?.role, "triage");
    assert.equal(parkedOf(w.job("1")), undefined);
  }
});

test("accepted links that waited their turn behind other link writes are not taken for a board that stopped: the wait counts from the start of the write (#377)", async () => {
  const w = world(config(), [item("1"), item("2", { title: "Harbour list", holder: { actor: { id: "p", name: "Pat" } } })]);
  w.store.addUsageSample(usage(0.1, 0.1));
  await w.run();
  const deps = w.depsFor();
  w.runner.end("1", "succeeded", { ...TRIAGE, questions: [], links: [{ type: "blockedBy", item: "2", reason: "Needs the harbour list." }] });
  await tick(deps);
  const at = new Date(w.clock.ms).toISOString();
  assert.deepEqual(w.store.tx(() => settleRewrite(w.store, ref("1"), ["Accept"], "accept", "Ada", at, parkedOf(w.job("1")!)!.at)), { settled: "accepted" });
  answerInLog(w, "1", "Accept");
  // Its turn comes almost the whole wait later; then the write starts, and the tick waits again from there.
  w.clock.ms += LINKS_WRITING_MS - 1000;
  const jobs = loadJobs(w.store);
  assert.equal(startLinksWriting(jobs[refKey(ref("1"))]!, 1, new Date(w.clock.ms).toISOString()), true);
  saveJobs(w.store, jobs);
  w.clock.ms += 2000;
  await tick(deps);
  assert.equal(parkedOf(w.job("1")), undefined);
  assert.ok(settledOf(w.job("1"))?.links);
});

test("a triage with no link proposal goes on at once; one whose links the Items have already proposes nothing, and after a person removed the link it is a new proposal (#368)", async () => {
  const w = world(config(), [item("1", { body: "Tide table units.", links: [{ type: "related", item: ref("2") }] }), item("2", { title: "Harbour list", holder: { actor: { id: "p", name: "Pat" } } })]);
  w.store.addUsageSample(usage(0.1, 0.1));
  await w.run();
  const related = { type: "related" as const, item: "2", reason: "Same screen." };
  await step(w, "1", "succeeded", { ...TRIAGE, links: [related] });
  assert.deepEqual(rewriteOf(w.job("1"))?.questions.map((each) => each.question), [QUESTION.question]);
  // Another answer runs the triage again; meanwhile a person removed the link.
  assert.deepEqual(answerRewrite(w, "1", ["Imperial"]), { rerun: true });
  w.store.put({ ...w.store.get<WorkItem>(ref("1"))!, links: [] }, "sync", new Date(w.clock.ms).toISOString());
  await w.run();
  await step(w, "1", "succeeded", { ...TRIAGE, questions: [], links: [related] });
  assert.deepEqual(rewriteOf(w.job("1"))?.questions.map((each) => each.question), ['Triage proposes a link: 1 is related to 2 "Harbour list".']);
  // The other Item is asked nothing.
  assert.equal(w.job("2"), undefined);
  // Rejected, the rewrite stands and the work goes on.
  assert.deepEqual(answerRewrite(w, "1", ["Reject"]), { settled: "accepted" });
  await w.run();
  w.clock.ms += 1000;
  await w.run();
  assert.deepEqual(roles(w), ["triage", "triage", "implement"]);
  assert.deepEqual(w.store.get<WorkItem>(ref("1"))?.links, []);
});

// A person's Triage pick over work an implementor began, and the triage after it finds the Item blocked: the job goes with its claim and
// worktree, so the work only here is pushed first, and a push that fails is owed on this machine's list (#284, multiplayer seed 63).
test("a triage that finds the Item blocked pushes the work only here before the job goes, or owes the push (#284)", async () => {
  const mine = { id: "scopesoup@laptop-a", name: "scopesoup on laptop-a", bot: true };
  for (const fails of [false, true]) {
    const w = world(config(), [item("1"), item("2", { title: "Harbour list", holder: { actor: { id: "p", name: "Pat" } } })]);
    w.store.addUsageSample(usage(0.1, 0.1));
    w.claimant = mine.id;
    w.claims = true;
    w.runner.aheadOfRemote = true;
    await w.run();
    w.store.put(item("1", { holder: { actor: mine, until: new Date(w.clock.ms + 100 * 60_000).toISOString() } }), "sync", new Date(w.clock.ms).toISOString());
    const deps = w.depsFor();
    w.runner.saveFails = fails;
    w.runner.end("1", "succeeded", { ...TRIAGE, links: [{ type: "blockedBy", item: "#2", reason: "Needs the harbour list." }] });
    await tick(deps);
    acceptBlocker(w, "1", "2", ["Metric", "Accept"]);
    w.clock.ms += 60_000;
    await tick(deps);
    assert.equal(w.job("1"), undefined);
    assert.match(w.reasons("orchestrator.blocked").join(" | "), /1 is blocked by 2|1 waits for 2/);
    if (!fails) {
      assert.deepEqual(w.runner.saved, [`commit ${workspaceKey(ref("1"))}`, "push scopesoup/1"]);
      assert.deepEqual(readOwedPushes(w.store), []);
      continue;
    }
    assert.deepEqual(readOwedPushes(w.store).map((each) => [each.item, each.branch]), [[refKey(ref("1")), "scopesoup/1"]]);
  }
});

// #271's invariant on three rarer paths where a job goes with its worktree (#288): what is only here is pushed first, or owed.
const MINE = { id: "scopesoup@laptop-a", name: "scopesoup on laptop-a", bot: true };
const heldHere = (w: World, id: string, over: Partial<WorkItem> = {}) =>
  w.store.put({ ...w.store.get<WorkItem>(ref(id))!, holder: { actor: MINE, until: new Date(w.clock.ms + 100 * 60_000).toISOString() }, ...over }, "sync", new Date(w.clock.ms).toISOString());

test("an Item closed by another Item's answer while its triage runs on built work pushes the work only here first, or owes it (#288), and asks about its branch (#342)", async () => {
  // Closed before the tick comes to item 2, which then reads it as closed (#451), or while the tick takes item 2's own result.
  for (const when of ["before", "during"] as const) for (const close of ["abandoned", "abandoned, push fails", "duplicate", "duplicate, push fails"] as const) {
    const fails = close.endsWith("push fails");
    const duplicate = close.startsWith("duplicate");
    const w = world(config({ settings: { maxParallelSessions: { value: 2, reason: "test" } } }), [item("1", { title: "Tide units" }), item("2", { body: "Tide units too." })]);
    w.store.addUsageSample(usage(0.1, 0.1));
    w.claimant = MINE.id;
    w.claims = true;
    w.runner.aheadOfRemote = true;
    w.runner.commitsAhead = async () => 1;
    await w.run();
    heldHere(w, "1");
    heldHere(w, "2");
    // Item 2's triage is a recheck on built work.
    const jobs = loadJobs(w.store);
    jobs[refKey(ref("2"))]!.head = "a".repeat(40);
    saveJobs(w.store, jobs);
    const closes = (): unknown => w.store.put({ ...w.store.get<WorkItem>(ref("2"))!, state: "abandoned", ...(duplicate ? { duplicateOf: ref("1") } : {}) }, "sync", new Date(w.clock.ms).toISOString());
    // Item 1's answer, settled first in the tick, closes item 2 (read back after its session line).
    if (when === "before") w.readBack = async (target) => {
      if (target.id === "1") closes();
    };
    const fetchMain = w.runner.fetchMain.bind(w.runner);
    if (when === "during") w.runner.fetchMain = async (branch) => {
      if (branch === "scopesoup/2") closes();
      return fetchMain(branch);
    };
    w.runner.saveFails = fails;
    w.runner.end("1", "succeeded", TRIAGE_OK);
    w.runner.end("2", "succeeded", TRIAGE_OK);
    await w.run();
    assert.equal(w.job("2"), undefined, close);
    assert.match(w.reasons("orchestrator.result_dropped")[0] ?? "", when === "before" ? /^2 is abandoned: the result of its triage session \S+ is not taken/ : duplicate ? /^2 was closed as a duplicate of 1 while its triage ran/ : /^2 was abandoned while its triage ran/, close);
    // Abandoned or a duplicate alike (#342): the work is pushed first, and its branch kept.
    assert.deepEqual(w.runner.deleted, [], `${close}: the branch is kept`);
    const asked = w.lines.filter((line) => line.startsWith("2 question ") && line.includes('"branch":"scopesoup/2"'));
    if (!fails) {
      assert.deepEqual(w.runner.saved, [`commit ${workspaceKey(ref("2"))}`, "push scopesoup/2"], close);
      assert.deepEqual(readOwedPushes(w.store), [], close);
      assert.equal(asked.length, 1, `${close}: a person is asked about the branch`);
      continue;
    }
    // The push is owed: the branch stays on its list, and the sweep asks once it went through.
    assert.deepEqual(asked, [], close);
    assert.deepEqual(readOwedPushes(w.store).map((each) => [each.item, each.branch]), [[refKey(ref("2")), "scopesoup/2"]], close);
  }
});

test("a job other Items' questions made, closed in Backlog with work only here, pushes it first, or owes it (#288)", async () => {
  for (const fails of [false, true]) {
    const w = world(config(), [item("1", { backlog: true })]);
    w.store.addUsageSample(usage(0.1, 0.1));
    w.claimant = MINE.id;
    w.claims = true;
    w.runner.aheadOfRemote = true;
    w.runner.saveFails = fails;
    heldHere(w, "1");
    saveJobs(w.store, { [refKey(ref("1"))]: { item: ref("1"), workspace: workspaceKey(ref("1")), branch: "scopesoup/1", failures: 0, fixRounds: 0, startedAt: new Date(T0).toISOString(), othersAsked: true, head: "a".repeat(40), at: atStep("triage") } });
    await w.run();
    assert.equal(w.job("1"), undefined);
    assert.match(w.reasons("orchestrator.job_closed")[0] ?? "", /^A person answered what other Items' agents asked about 1, which is in Backlog/);
    if (!fails) {
      assert.deepEqual(w.runner.saved, [`commit ${workspaceKey(ref("1"))}`, "push scopesoup/1"]);
      assert.deepEqual(readOwedPushes(w.store), []);
      continue;
    }
    assert.deepEqual(readOwedPushes(w.store).map((each) => [each.item, each.branch]), [[refKey(ref("1")), "scopesoup/1"]]);
  }
});

test("a settle of other Items' questions on an Item in Backlog carries the push its job owes onto the owed list (#288)", async () => {
  const w = world(config(), [item("1", { body: "Tide table units." }), item("2", { body: "Wind units.", backlog: true })]);
  w.store.addUsageSample(usage(0.1, 0.1));
  w.claimant = MINE.id;
  w.claims = true;
  w.runner.aheadOfRemote = false;
  await w.run();
  heldHere(w, "1");
  await step(w, "1", "succeeded", { ...TRIAGE_OK, aboutOthers: [{ item: "#2", questions: [ABOUT_Q] }] });
  assert.equal(parkedOf(w.job("2"))?.as, "needs-decision");
  // A push from an earlier park is owed and still fails.
  const jobs = loadJobs(w.store);
  jobs[refKey(ref("2"))]!.unpushed = { since: new Date(w.clock.ms).toISOString(), lastError: "the remote did not answer" };
  saveJobs(w.store, jobs);
  w.runner.aheadOfRemote = true;
  w.runner.saveFails = true;
  heldHere(w, "2");
  assert.deepEqual(answerRewrite(w, "2", ["Knots"]), { settled: "accepted" });
  w.clock.ms += 1000;
  await w.run();
  assert.equal(w.job("2"), undefined);
  assert.match(w.reasons("orchestrator.job_closed").at(-1) ?? "", /^A person settled what triage of 1 asked about 2, which is in Backlog/);
  assert.deepEqual(readOwedPushes(w.store).map((each) => [each.item, each.branch]), [[refKey(ref("2")), "scopesoup/2"]]);
});

test("a triage's blockedBy link to an Item that already waits on this one is not proposed: no ring of waits (#168, #268)", async () => {
  // Item 2 waits on item 1 already (a triage that ran meanwhile found it); item 2 is held by a person, so only item 1 gets a triage.
  const w = world(config(), [item("1"), item("2", { title: "Harbour list", blockedBy: [ref("1")], holder: { actor: { id: "p", name: "Pat" } } })]);
  w.store.addUsageSample(usage(0.1, 0.1));
  await w.run();
  w.runner.end("1", "succeeded", { ...TRIAGE, links: [{ type: "blockedBy", item: "#2", reason: "Needs the harbour list." }] });
  await w.run();
  assert.deepEqual(w.blocked, []);
  assert.match(w.reasons("orchestrator.blocker_dropped")[0] ?? "", /2 already waits on 1 .*the link is not proposed/);
  assert.deepEqual(rewriteOf(w.job("1"))?.questions.map((each) => each.question), [QUESTION.question]);
});

// --- on GitHub the triage's blockers are issue dependencies, written through by the real adapter on a fake GitHub ---

const ghItem = (id: string, over: Partial<WorkItem> = {}): WorkItem => item(id, { ref: { host: "github", kind: "work", id }, ...over });
const ghKey = (id: string): string => `github:work:${id}`;
const ghRef = (id: string): Ref => ({ host: "github", kind: "work", id });
const DEPS = "/repos/harbour/tides/issues";

/** Item 1 gets a triage; item 2 is held by a person, so it does not; issue 3 is on GitHub only. Only `addBlockers` is the real one. */
async function githubWorld() {
  const w = world(config(), [ghItem("1"), ghItem("2", { title: "Harbour list", holder: { actor: { id: "p", name: "Pat" } } })]);
  w.store.addUsageSample(usage(0.1, 0.1));
  const fake = fakeIssues("harbour/tides", [1, 2, 3]);
  // In To do on GitHub (#221), so the re-read keeps them there.
  for (const issue of fake.issues.values()) issue.labels.push({ name: "scopesoup:todo" });
  const host = createGitHubHost({ token: "t", repo: "harbour/tides", apiUrl: ISSUES_API, fetchImpl: fake.fetch, allowWrites: true });
  const real = createHostActions({ host, git: async () => ({ code: 0, stdout: "", stderr: "" }), config: () => config(), store: w.store });
  const deps = w.depsFor();
  deps.actions.addBlockers = real.addBlockers;
  // GitHub keeps no Scope Soup log: its blockers are issue dependencies.
  delete deps.actions.keepsLog;
  await w.run();
  assert.deepEqual(roles(w), ["triage"]);
  fake.clear();
  return { w, fake, deps };
}

test("an entry of scopesoup.blockedBy from before is not read for a GitHub Item, and is left in the store", () => {
  const w = world(config(), [ghItem("1"), ghItem("2")]);
  const old = JSON.stringify({ [ghKey("1")]: [{ host: "github", kind: "work", id: "2" }] });
  w.store.setValue("scopesoup.blockedBy", old);
  assert.deepEqual(loadSnapshot(w.store, new Date().toISOString()).works.find((work) => work.ref.id === "1")?.blockedBy, []);
  assert.equal(w.store.getValue("scopesoup.blockedBy"), old);
});

test("a duplicateOf link becomes a proposal with a close of its own; the close answer parks the Item, and nothing is closed without a host to do it", async () => {
  const w = world(config(), [item("1"), item("2", { title: "Tide units", holder: { actor: { id: "p", name: "Pat" } } })]);
  w.store.addUsageSample(usage(0.1, 0.1));
  await w.run();
  await step(w, "1", "succeeded", { ...TRIAGE, questions: [], links: [{ type: "duplicateOf", item: "2", reason: "Both ask for metres." }] });
  const question = rewriteOf(w.job("1"))?.questions[0];
  assert.equal(question?.question, 'Triage proposes a link: 1 is a duplicate of 2 "Tide units".');
  assert.deepEqual(question?.options.map((each) => (typeof each === "string" ? each : each.label)), ["Accept", "Close 1 as a duplicate of 2", "Reject"]);
  assert.equal(question?.recommendation, "Accept");
  assert.equal(question?.context, "Both ask for metres.");
  assert.equal(question?.stopsOn, "Close 1 as a duplicate of 2");
  assert.deepEqual(answerRewrite(w, "1", ["Close 1 as a duplicate of 2"]), { settled: "accepted" });
  await w.run();
  w.clock.ms += 60_000;
  await w.run();
  assert.equal(parkedOf(w.job("1"))?.as, "not-ready");
  assert.deepEqual(roles(w), ["triage"]);
  assert.deepEqual(w.closes, []);
});

/** A fake `closeDuplicate` that records each close and writes the Item abandoned into the store, as a host's re-read does. */
function fakeCloseDuplicate(w: World): string[] {
  const closed: string[] = [];
  w.depsFor = ((base) => () => {
    const deps = base();
    deps.actions.closeDuplicate = async (target, of) => {
      closed.push(`${target.id} of ${of.id}`);
      const work = w.store.get<WorkItem>(target)!;
      w.store.put({ ...work, state: "abandoned", duplicateOf: of }, "sync", new Date(w.clock.ms).toISOString());
      return true;
    };
    return deps;
  })(w.depsFor);
  w.run = () => tick(w.depsFor());
  return closed;
}

const DUPLICATE = { ...TRIAGE, questions: [], links: [{ type: "duplicateOf" as const, item: "2", reason: "2 duplicates 1, and 1 is the fuller spec" }] };

test("closing the duplicate in triage's direction closes this Item", async () => {
  const w = world(config(), [item("1"), item("2", { title: "Tide units", state: "waiting" })]);
  const closed = fakeCloseDuplicate(w);
  w.store.addUsageSample(usage(0.1, 0.1));
  await w.run();
  await step(w, "1", "succeeded", DUPLICATE);
  assert.deepEqual(answerRewrite(w, "1", ["Close 1 as a duplicate of 2"]), { settled: "accepted" });
  w.clock.ms += 60_000;
  await w.run();
  assert.deepEqual(closed, ["1 of 2"]);
  assert.equal(w.store.get<WorkItem>(ref("1"))?.state, "abandoned");
});

const KEEP_WHICH = { question: "Which one should stay open, 1 or 2?", options: [{ label: "Keep 1", description: "Close 2." }, { label: "Keep 2", description: "Close 1." }], recommendation: "Keep 2" };

test("a triage that finishes after its Item was closed as a duplicate writes nothing on the other Item, and its result is dropped with an event", async () => {
  const w = world(config({ settings: { maxParallelSessions: { value: 2, reason: "test" } } }), [item("1", { title: "Tide units" }), item("2", { body: "Tide units too." })]);
  w.store.addUsageSample(usage(0.1, 0.1));
  await w.run();
  assert.deepEqual(w.runner.requests.map((request) => `${request.role} ${request.subject.id}`), ["triage 1", "triage 2"]);
  // 2 is closed as a duplicate of 1 while its triage runs.
  w.store.put({ ...w.store.get<WorkItem>(ref("2"))!, state: "abandoned", duplicateOf: ref("1") }, "sync", new Date(w.clock.ms).toISOString());
  await step(w, "2", "succeeded", { ...TRIAGE, links: [{ type: "duplicateOf", item: "1", reason: "Same." }], aboutOthers: [{ item: "1", questions: [KEEP_WHICH], rewrite: "Tide units, in metres." }] });
  assert.deepEqual(w.reasons("orchestrator.result_dropped"), ["2 is abandoned: the result of its triage session s2 is not taken."]);
  assert.equal(w.job("2"), undefined);
  assert.deepEqual(w.reasons("orchestrator.about_other_kept"), []);
  assert.deepEqual(readProposedRewrites(w.store), {});
  assert.equal(rewriteOf(w.job("1")), undefined);
  assert.deepEqual(w.runner.requests.map((request) => `${request.role} ${request.subject.id}`), ["triage 1", "triage 2"]);
});

test("questions waiting for an Item are dropped when the Item that asked is closed before they are written", async () => {
  const w = world(config({ settings: { maxParallelSessions: { value: 2, reason: "test" } } }), [item("1", { title: "Tide units" }), item("2", { body: "Tide units too." })]);
  w.store.addUsageSample(usage(0.1, 0.1));
  await w.run();
  // 2's triage asks about 1 while 1's own triage runs: it waits.
  await step(w, "2", "succeeded", { ...TRIAGE_OK, aboutOthers: [{ item: "1", questions: [ABOUT_Q] }] });
  assert.equal(w.reasons("orchestrator.about_other_kept").length, 1);
  w.store.put({ ...w.store.get<WorkItem>(ref("2"))!, state: "abandoned", duplicateOf: ref("1") }, "sync", new Date(w.clock.ms).toISOString());
  await step(w, "1", "succeeded", TRIAGE_OK);
  assert.match(w.reasons("orchestrator.about_other_dropped").at(-1) ?? "", /^What triage of 2 asked about 1 is dropped: 2 was closed as a duplicate of 1 before it was written\.$/);
  assert.equal(w.reasons("orchestrator.about_other_written").length, 0);
  assert.notEqual(parkedOf(w.job("1"))?.as, "needs-decision");
});

test("a triage reporting duplicateOf asks only Scope Soup's duplicate question, not its own which-one-stays question here or on the other Item", async () => {
  const w = world(config(), [item("1"), item("2", { title: "Tide units", state: "waiting" })]);
  w.store.addUsageSample(usage(0.1, 0.1));
  await w.run();
  await step(w, "1", "succeeded", { ...TRIAGE, questions: [KEEP_WHICH, QUESTION], links: [{ type: "duplicateOf", item: "2", reason: "Same." }], aboutOthers: [{ item: "2", questions: [{ ...KEEP_WHICH, question: "Should 2 stay open, or 1?" }] }] });
  assert.deepEqual(rewriteOf(w.job("1"))?.questions.map((each) => each.question), [QUESTION.question, 'Triage proposes a link: 1 is a duplicate of 2 "Tide units".']);
  assert.match(w.reasons("orchestrator.question_dropped")[0] ?? "", /^Triage of 1 asked which duplicate to keep: Which one should stay open, 1 or 2\? Not asked: Scope Soup asks which of 1 and 2 closes itself\.$/);
  assert.deepEqual(w.reasons("orchestrator.about_other_kept"), []);
  assert.match(w.reasons("orchestrator.about_other_dropped")[0] ?? "", /^Triage of 1 asked 2 which duplicate to keep: Should 2 stay open, or 1\? Not asked: Scope Soup asks which of 1 and 2 closes itself\.$/);
});

test("an agent's question counts as asking which duplicate to keep only when it names one of the pair with words of duplicates or staying open", () => {
  const asks = (question: string, options: string[] = []) => asksAboutDuplicate({ question, options }, "1", "2");
  assert.equal(asks("Which one should stay open, 1 or 2?"), true);
  assert.equal(asks("Is 2 a duplicate of this one?"), true);
  assert.equal(asks("Close 1 or 2?"), true);
  assert.equal(asks("Keep the 2 retries?"), false);
  assert.equal(asks("Close the 2 file handles?"), false);
  assert.equal(asks("Is this a duplicate of the parser work?"), false);
  assert.equal(asks("Knots or metres?", ["Keep 2 open: it is older"]), true);
});

/** 1 and 2 triaged as duplicates of each other, so each is parked with Scope Soup's duplicate question about the pair. */
async function bothDuplicates(extra: Partial<typeof TRIAGE_OK> & { rewrite?: string } = {}) {
  const w = world(config({ settings: { maxParallelSessions: { value: 2, reason: "test" } } }), [item("1", { title: "Tide units" }), item("2", { title: "Tide units too" })]);
  const closed = fakeCloseDuplicate(w);
  w.store.addUsageSample(usage(0.1, 0.1));
  await w.run();
  w.runner.end("1", "succeeded", { ...TRIAGE_OK, rewrite: "", ...extra, links: [{ type: "duplicateOf", item: "2", reason: "Same ask." }] });
  await step(w, "2", "succeeded", { ...TRIAGE_OK, rewrite: "", links: [{ type: "duplicateOf", item: "1", reason: "Same ask." }] });
  assert.equal(rewriteOf(w.job("1"))?.questions.length, 1);
  assert.equal(rewriteOf(w.job("2"))?.questions.length, 1);
  return { w, closed };
}

test("an Item closed as a duplicate withdraws the proposal about it still open on the other, which then goes on without being closed", async () => {
  const { w, closed } = await bothDuplicates();
  assert.deepEqual(answerRewrite(w, "2", ["Close 2 as a duplicate of 1"]), { settled: "accepted" });
  w.clock.ms += 60_000;
  await w.run();
  assert.deepEqual(closed, ["2 of 1"]);
  await w.run();
  assert.match(w.reasons("orchestrator.question_withdrawn")[0] ?? "", /^2 was closed \(abandoned\) since it was asked: the triage's proposal of a link to 2 on 1 is withdrawn\.$/);
  assert.equal(rewriteOf(w.job("1")), undefined);
  assert.equal(parkedOf(w.job("1")), undefined);
  assert.equal(stepAt(w.job("1")!), "implement");
  assert.equal(w.store.get<WorkItem>(ref("1"))?.state, "todo");
});

test("an answer that would close an Item whose duplicate is closed already is not carried out: the Item goes on", async () => {
  const { w, closed } = await bothDuplicates();
  answerRewrite(w, "2", ["Close 2 as a duplicate of 1"]);
  w.clock.ms += 60_000;
  await w.run();
  // 1 is answered after 2 was closed, before a tick withdrew its question.
  answerRewrite(w, "1", ["Close 1 as a duplicate of 2"]);
  await w.run();
  assert.deepEqual(closed, ["2 of 1"]);
  assert.match(w.reasons("orchestrator.duplicate_close_skipped")[0] ?? "", /^A person answered "Close 1 as a duplicate of 2", but 2 is closed already as a duplicate of 1: 1 is not closed, and its work goes on\.$/);
  assert.equal(w.store.get<WorkItem>(ref("1"))?.state, "todo");
  assert.equal(stepAt(w.job("1")!), "implement");
});

test("a waiting rewrite whose which-duplicate questions are all dropped is only proposed, and the Item's work goes on", async () => {
  const w = world(config({ settings: { maxParallelSessions: { value: 2, reason: "test" } } }), [item("1"), item("2", { title: "Tide units", body: "Wind units." })]);
  w.store.addUsageSample(usage(0.1, 0.1));
  await w.run();
  await step(w, "1", "succeeded", { ...TRIAGE_OK, aboutOthers: [{ item: "2", questions: [KEEP_WHICH], rewrite: ABOUT_REWRITE }] });
  assert.equal(w.reasons("orchestrator.about_other_kept").length, 1);
  // Meanwhile a person settled the pair on another question.
  addAnswer(w.store, { subject: ref("2"), answer: "Keep both", by: "Ada", at: new Date(w.clock.ms).toISOString(), question: duplicateQuestion("2", "1", "T", "Same.") });
  await step(w, "2", "succeeded", TRIAGE_OK);
  assert.match(w.reasons("orchestrator.about_other_dropped").at(-1) ?? "", /^Triage of 1 asked 2 which duplicate to keep: .* Not asked: a person answered which of 1 and 2 closes/);
  assert.equal(readProposedRewrites(w.store)[refKey(ref("2"))]?.text, ABOUT_REWRITE);
  assert.equal(w.reasons("orchestrator.about_other_written").length, 0);
  assert.equal(stepAt(w.job("2")!), "implement");
});

test("an implementor whose Item was closed as a duplicate is not taken from (#211); when done, everything it said is kept", async () => {
  const draft = { title: "Tidy the parser", description: "Found it while reading.", verification: "It is done." };
  const answer = { done: true, summary: "Did it.", aboutOthers: [{ item: "2", questions: [ABOUT_Q] }, { item: "3", questions: [ABOUT_Q] }], drafts: [draft] };
  const run = async (closed: Partial<WorkItem>) => {
    const w = world(config(), [item("1"), item("2", { state: "waiting" }), item("3", { state: "waiting" })]);
    w.store.addUsageSample(usage(0.1, 0.1));
    await w.run();
    await step(w, "1", "succeeded", TRIAGE_OK);
    assert.equal(roles(w).at(-1), "implement");
    w.store.put({ ...w.store.get<WorkItem>(ref("1"))!, ...closed }, "sync", new Date(w.clock.ms).toISOString());
    await step(w, "1", "succeeded", answer);
    return w;
  };
  const duplicate = await run({ state: "abandoned", duplicateOf: ref("2") });
  assert.deepEqual(duplicate.reasons("orchestrator.result_dropped"), ["1 is abandoned: the result of its implement session s2 is not taken."]);
  assert.deepEqual(duplicate.reasons("orchestrator.about_other_kept"), []);
  assert.equal(draftItemsOf(duplicate.store).length, 0);
  const done = await run({ state: "done" });
  assert.deepEqual(done.reasons("orchestrator.result_dropped"), []);
  assert.deepEqual(done.reasons("orchestrator.about_other_kept").map((reason) => /about (\d+);/.exec(reason)?.[1]), ["2", "3"]);
  assert.equal(draftItemsOf(done.store).length, 1);
});

test("a dropped triage of an abandoned Item deletes a branch with nothing beyond main, and keeps and asks about one with commits (#342)", async () => {
  const drop = async (ahead: number) => {
    const w = world(config(), [item("1")]);
    w.store.addUsageSample(usage(0.1, 0.1));
    await w.run();
    w.runner.commitsAhead = async () => ahead;
    w.store.put({ ...w.store.get<WorkItem>(ref("1"))!, state: "abandoned" }, "sync", new Date(w.clock.ms).toISOString());
    await step(w, "1", "succeeded", TRIAGE_OK);
    return { deleted: w.runner.deleted, said: w.reasons("orchestrator.job_closed")[0] ?? "", asked: w.lines.filter((line) => line.startsWith("1 question ")) };
  };
  const plain = await drop(0);
  // This fake pushes nothing (no `clearBranches`): only the branch here is judged, so only it goes.
  assert.deepEqual(plain.deleted, ["scopesoup/1 (here only)"]);
  assert.deepEqual(plain.asked, []);
  const ahead = await drop(2);
  assert.deepEqual(ahead.deleted, []);
  assert.equal(ahead.asked.length, 1);
  assert.match(ahead.said, /it has 2 commits not on main, and a person is asked whether to delete it\.$/);
});

const CONFLICT = { type: "conflictsWith" as const, item: "2", reason: "Both change the tide table." };

test("no conflict or duplicate question about an Item that is closed or Done (merged, the host not closed yet)", async () => {
  const merged = { sha: "abc", target: "main", at: "2026-11-20T10:00:00Z" };
  const w = world(config(), [item("1"), item("2", { title: "Done", state: "done" }), item("3", { title: "Merged", merged, holder: { actor: { id: "p", name: "Pat" } } }), item("4", { title: "Dropped", state: "abandoned" })]);
  w.store.addUsageSample(usage(0.1, 0.1));
  await w.run();
  const links = ["2", "3", "4"].flatMap((id) => [{ type: "conflictsWith" as const, item: id, reason: "Same file." }, { type: "duplicateOf" as const, item: id, reason: "Same ask." }]);
  await step(w, "1", "succeeded", { ...TRIAGE, links });
  assert.deepEqual(rewriteOf(w.job("1"))?.questions.map((each) => each.question), [QUESTION.question]);
});

/** As `answerRewrite`, for any ref, with the item's text hash as the server records it. */
function answerRewriteOf(w: World, subject: Ref, answers: string[], textHash?: string) {
  const job = loadJobs(w.store)[refKey(subject)]!;
  const at = new Date(w.clock.ms).toISOString();
  return w.store.tx(() => {
    rewriteOf(job)!.questions.forEach((question, index) => addAnswer(w.store, { subject, answer: answers[index]!, by: "Ada", at, question: question.question, ...(textHash ? { textHash } : {}) }));
    return boardWroteLinks(w, subject, settleRewrite(w.store, subject, answers, "accept", "Ada", at, parkedOf(job)!.at));
  });
}

test("a triage that names two Items this one duplicates: only the first is proposed, as an Item has one Duplicate of (#390)", async () => {
  const held = { holder: { actor: { id: "p", name: "Pat" } } };
  const w = world(config(), [item("1"), item("2", held), item("3", held)]);
  w.store.addUsageSample(usage(0.1, 0.1));
  await w.run();
  await step(w, "1", "succeeded", { ...TRIAGE, questions: [], links: [{ type: "duplicateOf", item: "2", reason: "Same ask." }, { type: "duplicateOf", item: "3", reason: "Same ask." }, { type: "related", item: "3", reason: "Same page." }] });
  assert.deepEqual(rewriteOf(w.job("1"))?.questions.map((each) => `${each.link?.type} ${each.link?.item.id}`), ["duplicateOf 2", "related 3"]);
  assert.deepEqual(w.reasons("orchestrator.duplicate_dropped"), ["The triage found 1 a duplicate of 2 and of 3: an Item is a duplicate of one other at most, so only 2 is proposed."]);
  // A later round for an Item that has one already: not proposed either, as it would replace the one a person took.
  const later = world(config(), [item("1", { duplicateOf: item("2").ref }), item("2", held), item("3", held)]);
  later.store.addUsageSample(usage(0.1, 0.1));
  await later.run();
  await step(later, "1", "succeeded", { ...TRIAGE, questions: [], links: [{ type: "duplicateOf", item: "3", reason: "Same ask." }, { type: "related", item: "3", reason: "Same page." }] });
  assert.deepEqual(rewriteOf(later.job("1"))?.questions.map((each) => `${each.link?.type} ${each.link?.item.id}`), ["related 3"]);
  assert.deepEqual(later.reasons("orchestrator.duplicate_dropped"), ["The triage found 1 a duplicate of 3, but it has the link to 2: an Item is a duplicate of one other at most, so 3 is not proposed."]);
});

test("a merged Item reopened is open work: its conflict is asked; on GitHub a merged Item the host has not closed is Done", async () => {
  const merged = { sha: "abc", target: "main", at: "2026-11-20T10:00:00Z" };
  const w = world(config(), [item("1"), item("2", { title: "Reopened", merged: { ...merged, reopened: "2026-11-21T10:00:00Z" }, holder: { actor: { id: "p", name: "Pat" } } })]);
  w.store.addUsageSample(usage(0.1, 0.1));
  await w.run();
  await step(w, "1", "succeeded", { ...TRIAGE, links: [CONFLICT] });
  assert.equal(rewriteOf(w.job("1"))?.questions.length, 2);
  const g = world(config(), [ghItem("1"), ghItem("2", { title: "Merged", merged, holder: { actor: { id: "p", name: "Pat" } } })]);
  g.store.addUsageSample(usage(0.1, 0.1));
  await g.run();
  await step(g, "1", "succeeded", { ...TRIAGE, links: [{ type: "conflictsWith", item: "#2", reason: "Same table." }] });
  assert.deepEqual(rewriteOf(loadJobs(g.store)[ghKey("1")])?.questions.map((each) => each.question), [QUESTION.question]);
});

test("on GitHub the answer closes the Item as a duplicate, with the target's database id; nothing before the answer", async () => {
  const w = world(config(), [ghItem("1"), ghItem("2", { title: "Tide units", holder: { actor: { id: "p", name: "Pat" } } })]);
  w.store.addUsageSample(usage(0.1, 0.1));
  const fake = fakeIssues("harbour/tides", [1, 2]);
  for (const issue of fake.issues.values()) issue.labels.push({ name: "scopesoup:todo" });
  const host = createGitHubHost({ token: "t", repo: "harbour/tides", apiUrl: ISSUES_API, fetchImpl: fake.fetch, allowWrites: true, conventions: true, records: fake.records.machine("laptop-a"), login: "scopesoup-bot" });
  const real = createHostActions({ host, git: async () => ({ code: 0, stdout: "", stderr: "" }), config: () => config(), store: w.store });
  const deps = w.depsFor();
  deps.actions.closeDuplicate = real.closeDuplicate;
  await tick(deps);
  w.runner.end("1", "succeeded", { ...TRIAGE, questions: [], links: [{ type: "duplicateOf", item: "2", reason: "Both ask for metres." }] });
  await tick(deps);
  const question = rewriteOf(loadJobs(w.store)[ghKey("1")])?.questions[0];
  assert.match(optionText(question!.options[1]!), /Scope Soup closes 1 on the host as a duplicate of 2/);
  assert.equal(fake.calls.some((call) => call.startsWith("PATCH")), false);
  const job = loadJobs(w.store)[ghKey("1")]!;
  const at = new Date(w.clock.ms).toISOString();
  assert.deepEqual(w.store.tx(() => boardWroteLinks(w, ghRef("1"), settleRewrite(w.store, ghRef("1"), ["Close 1 as a duplicate of 2"], "accept", "Ada", at, parkedOf(job)!.at))), { settled: "accepted" });
  await tick(deps);
  assert.deepEqual(fake.sent.find((each) => each.call === `PATCH ${DEPS}/1`)?.body, { state: "closed", state_reason: "duplicate", duplicate_issue_id: 9002 });
  assert.match(w.reasons("orchestrator.item_closed")[0] ?? "", /^1 was closed on its host as a duplicate of 2/);
  assert.equal(w.store.get<WorkItem>(ghRef("1"))?.duplicateOf?.id, "2");
  w.clock.ms += 60_000;
  await tick(deps);
  assert.equal(loadJobs(w.store)[ghKey("1")], undefined);
  assert.deepEqual(roles(w), ["triage"]);
});

test("a rewrite that keeps the description and asks nothing goes on at once; an answer from earlier is settled as before", async () => {
  const w = world(config({ settings: { maxParallelSessions: { value: 2, reason: "test" } } }), [item("1", { body: "Clear already." }), item("2")]);
  w.store.addUsageSample(usage(0.1, 0.1));
  await w.run();
  w.runner.end("1", "succeeded", { ...TRIAGE_OK, rewrite: "Clear already.", links: [] });
  // Another file, so the two do not wait for each other (core/sameFiles.ts).
  w.runner.end("2", "succeeded", { ...TRIAGE_OK, paths: ["src/b.ts"] });
  await w.run();
  w.clock.ms += 1000;
  await w.run();
  assert.deepEqual(roles(w), ["triage", "triage", "implement", "implement"]);
});

// --- on GitHub the questions an Item parked on are comments, and their answers are read from GitHub ---

const TWO_QUESTIONS = { ...TRIAGE_OK, questions: [{ question: "Round up or down?", options: ["up", "down"], recommendation: "down" }, { question: "Which unit?", options: ["metres", "feet"], recommendation: "metres" }] };

/** Item 1 gets a triage session on a fake GitHub; asking, settling and the re-reads are the real ones. `clocked`: the host reads the world's clock. */
async function questionWorld(clocked = false, numbers: number[] = [1]) {
  const w = world(config(), [ghItem("1")]);
  w.store.addUsageSample(usage(0.1, 0.1));
  const fake = fakeIssues("harbour/tides", numbers);
  for (const issue of fake.issues.values()) issue.labels.push({ name: "scopesoup:todo" });
  const host = createGitHubHost({ token: "t", repo: "harbour/tides", apiUrl: ISSUES_API, fetchImpl: fake.fetch, allowWrites: true, conventions: true, records: fake.records.machine("laptop-a"), login: "scopesoup-bot", ...(clocked ? { now: () => w.clock.ms } : {}) });
  const real = createHostActions({ host, git: async () => ({ code: 0, stdout: "", stderr: "" }), config: () => config(), store: w.store });
  const deps = w.depsFor();
  deps.actions.askQuestions = real.askQuestions;
  deps.actions.settleQuestions = real.settleQuestions;
  deps.actions.postRewrite = real.postRewrite;
  deps.actions.checkRewrite = real.checkRewrite;
  deps.actions.withdrawQuestions = real.withdrawQuestions;
  await w.run();
  assert.deepEqual(roles(w), ["triage"]);
  const sync = async (): Promise<void> => {
    const item = await host.work.getWork({ host: "github", kind: "work", id: "1" });
    if (item) w.store.put(item, "sync", new Date(w.clock.ms).toISOString());
  };
  return { w, fake, host, deps, sync };
}

/** Issue 1's labels, without `scopesoup:todo`, which the worlds put on so the Item is in To do (#221). */
const labelsOn = (fake: ReturnType<typeof fakeIssues>): string[] => fake.issues.get("1")!.labels.map((label) => (typeof label === "string" ? label : label.name)).filter((name) => name !== "scopesoup:todo");

test("an Item parked on GitHub and moved to Backlog elsewhere answers its park's questions there, not another question open on the issue", async () => {
  const { w, fake, host, deps, sync } = await questionWorld();
  const real = createHostActions({ host, git: async () => ({ code: 0, stdout: "", stderr: "" }), config: () => config(), store: w.store });
  deps.actions.answerQuestion = real.answerQuestion;
  deps.actions.answerQuestions = real.answerQuestions;
  w.runner.end("1", "succeeded", { ...TRIAGE_OK, questions: [QUESTION] });
  await tick(deps);
  assert.equal(parkedOf(loadJobs(w.store)[ghKey("1")])?.as, "needs-decision");
  // A question of Scope Soup's that is not this park's: another Item's triage asked it about this one.
  await real.askQuestions!(ghRef("1"), [{ question: "Split it?", options: [{ label: "Yes", description: "Two Items." }, { label: "No", description: "One Item." }], parked: "needs-decision", step: "triage" }]);
  // Moved to Backlog on a board that did not know the park.
  const issue = fake.issues.get("1")!;
  issue.labels = issue.labels.filter((label) => (typeof label === "string" ? label : label.name) !== "scopesoup:todo");
  await sync();
  await tick(deps);
  assert.equal(loadJobs(w.store)[ghKey("1")], undefined);
  const open = (await host.work.getWork(ghRef("1")))?.openQuestions ?? [];
  assert.deepEqual(open.map((question) => question.question), ["Split it?"]);
});

test("an Item parked on two questions posts two question comments and the label; A2: and A1: replies from trusted authors release it", async () => {
  const { w, fake, deps, sync } = await questionWorld();
  w.runner.end("1", "succeeded", TWO_QUESTIONS);
  await tick(deps);
  const job = loadJobs(w.store)[ghKey("1")];
  assert.equal(parkedOf(job)?.as, "needs-decision");
  const ids = parkedOf(job)?.questions ?? [];
  assert.deepEqual(ids, fake.comments.get("1")!.map((comment) => String(comment.id)));
  assert.match(fake.comments.get("1")![1]!.body!, /^\*\*Q2: Which unit\?\*\*/);
  assert.deepEqual(labelsOn(fake), ["scopesoup:needs-decision"]);
  // The comments tell a person: no separate person's comment.
  assert.deepEqual(w.calls.filter((call) => call.startsWith("answerTurn")), []);
  assert.equal(w.reasons("orchestrator.questions_asked").length, 1);

  // A stranger's A1: is a plain comment; a collaborator's A2: answers question 2.
  fake.reply(1, "stranger", "NONE", "A1: up");
  fake.reply(1, "kim", "COLLABORATOR", "A2: feet");
  await sync();
  await tick(deps);
  assert.deepEqual(parkedOf(loadJobs(w.store)[ghKey("1")])?.questions, ids);
  assert.deepEqual(w.store.get<WorkItem>({ host: "github", kind: "work", id: "1" })?.openQuestions?.map((each) => each.question), ["Round up or down?"]);
  // The board shows question 2 answered, from GitHub.
  assert.deepEqual(askOfParked(loadSnapshot(w.store, new Date().toISOString()).parked?.[0], "questions").list.map((each) => each.answer), [undefined, "feet"]);

  fake.reply(1, "robin", "OWNER", "A: down");
  await sync();
  await tick(deps);
  assert.match(w.reasons("orchestrator.job_released").at(-1) ?? "", /^Answered on github: Round up or down\? Answered: down Which unit\? Answered: feet$/);
  assert.deepEqual(labelsOn(fake), []);
  assert.equal(w.store.getValue("person.answers"), null);
  // The triage runs again in the same tick, with the answers in its prompt.
  assert.equal(parkedOf(loadJobs(w.store)[ghKey("1")]), undefined);
  assert.deepEqual(roles(w), ["triage", "triage"]);
  assert.match(w.runner.requests[1]?.vars?.itemBody ?? "", /Asked: Which unit\?\n  Answered: feet/);
});

test("on GitHub an earlier person's review still open is withdrawn when the next one is asked, so its answer is not taken for the new revision; another open question stays (#482)", async () => {
  const cfg = config({ level: 4, ...MERGES, review: { personReviews: "always" } });
  const w = world(cfg, [ghItem("1")]);
  w.queue = fakeQueue();
  w.store.addUsageSample(usage(0.1, 0.1));
  const fake = fakeIssues("harbour/tides", [1]);
  for (const issue of fake.issues.values()) issue.labels.push({ name: "scopesoup:todo" });
  const host = createGitHubHost({ token: "t", repo: "harbour/tides", apiUrl: ISSUES_API, fetchImpl: fake.fetch, allowWrites: true, conventions: true, records: fake.records.machine("laptop-a"), login: "scopesoup-bot" });
  const real = createHostActions({ host, git: async () => ({ code: 0, stdout: "", stderr: "" }), config: () => cfg, store: w.store });
  Object.assign(w.depsFor().actions, { askQuestions: real.askQuestions, settleQuestions: real.settleQuestions, withdrawQuestions: real.withdrawQuestions, keepAnswers: real.keepAnswers });
  await w.run();
  await step(w, "1", "succeeded", TRIAGE_OK);
  await step(w, "1", "succeeded", IMPLEMENT_OK);
  // A review question about an older revision, left open (a job rebuilt after a lost store when that revision had no passing review).
  const old = await real.askQuestions!(ghRef("1"), [{ ...reviewQuestion("The reviewer approved scopesoup/1 at 1111111."), parked: "needs-review", step: "review" }]);
  // And a question that is no review, asked by hand meanwhile: not the review's to withdraw.
  const other = await real.askQuestions!(ghRef("1"), [{ question: "Which unit?", options: ["metres", "feet"], recommendation: "metres", parked: "needs-decision", step: "review" }]);
  const seen = await host.work.getWork(ghRef("1"));
  w.store.put(seen!, "sync", new Date(w.clock.ms).toISOString());
  assert.equal(w.store.get<WorkItem>(ghRef("1"))?.openQuestions?.[0]?.review, true);
  await step(w, "1", "succeeded", REVIEW_OK);
  assert.equal(parkedOf(loadJobs(w.store)[ghKey("1")])?.as, "needs-review");
  const after = await host.work.getWork(ghRef("1"));
  const open = after?.openQuestions ?? [];
  assert.deepEqual(open.map((each) => !!each.review), [false, true]);
  assert.equal(open[0]?.id, other!.ids[0]);
  assert.notEqual(open[1]?.id, old!.ids[0]);
  assert.equal(readMarker(fake.comments.get("1")!.find((each) => String(each.id) === old!.ids[0])!.body)?.data.withdrawn, true);
});

test("on GitHub the earlier person's review is not withdrawn while a reply to it may count but cannot be told: the new one is posted later, not beside it (#482)", async () => {
  const cfg = config({ level: 4, ...MERGES, review: { personReviews: "always" } });
  const w = world(cfg, [ghItem("1")]);
  w.queue = fakeQueue();
  w.store.addUsageSample(usage(0.1, 0.1));
  const fake = fakeIssues("harbour/tides", [1]);
  for (const issue of fake.issues.values()) issue.labels.push({ name: "scopesoup:todo" });
  const host = createGitHubHost({ token: "t", repo: "harbour/tides", apiUrl: ISSUES_API, fetchImpl: fake.fetch, allowWrites: true, conventions: true, records: fake.records.machine("laptop-a"), login: "scopesoup-bot", now: () => w.clock.ms });
  const real = createHostActions({ host, git: async () => ({ code: 0, stdout: "", stderr: "" }), config: () => cfg, store: w.store });
  Object.assign(w.depsFor().actions, { askQuestions: real.askQuestions, settleQuestions: real.settleQuestions, withdrawQuestions: real.withdrawQuestions, keepAnswers: real.keepAnswers });
  await w.run();
  await step(w, "1", "succeeded", TRIAGE_OK);
  await step(w, "1", "succeeded", IMPLEMENT_OK);
  const old = await real.askQuestions!(ghRef("1"), [{ ...reviewQuestion("The reviewer approved scopesoup/1 at 1111111."), parked: "needs-review", step: "review" }]);
  // A reply to it whose author's push rights GitHub cannot say now (a 502).
  fake.permissions.set("mate", "write");
  fake.reply(1, "mate", "NONE", "A1: Approve");
  fake.fail((call) => call.includes("/collaborators/mate/"), 502);
  const seen = await host.work.getWork(ghRef("1"));
  w.store.put(seen!, "sync", new Date(w.clock.ms).toISOString());
  const reviews = (): string[] => fake.comments.get("1")!.filter((each) => readMarker(each.body)?.kind === "question" && readMarker(each.body)?.data.parked === "needs-review").map((each) => String(each.id));
  await step(w, "1", "succeeded", REVIEW_OK);
  const parked = parkedOf(loadJobs(w.store)[ghKey("1")]);
  assert.equal(parked?.retry, "post");
  assert.equal(parked?.review, true);
  assert.deepEqual(reviews(), [old!.ids[0]]);
  assert.notEqual(readMarker(fake.comments.get("1")!.find((each) => String(each.id) === old!.ids[0])!.body)?.data.withdrawn, true);
  // Once the rights can be read, the post goes through: the reply answered the old one, and the new one is asked.
  w.clock.ms += 60_000;
  await w.run();
  assert.equal(parkedOf(loadJobs(w.store)[ghKey("1")])?.as, "needs-review");
  assert.equal(reviews().length, 2);
});

test("on GitHub a person's review is a question comment with the label; its answer is read from there, also once a failing push went through (#482)", async () => {
  const cfg = config({ level: 4, ...MERGES, review: { personReviews: "always" } });
  const w = world(cfg, [ghItem("1")]);
  w.claimant = "scopesoup@laptop-a";
  w.claims = true;
  w.queue = fakeQueue();
  w.store.addUsageSample(usage(0.1, 0.1));
  const fake = fakeIssues("harbour/tides", [1]);
  for (const issue of fake.issues.values()) issue.labels.push({ name: "scopesoup:todo" });
  const host = createGitHubHost({ token: "t", repo: "harbour/tides", apiUrl: ISSUES_API, fetchImpl: fake.fetch, allowWrites: true, conventions: true, records: fake.records.machine("laptop-a"), login: "scopesoup-bot" });
  const real = createHostActions({ host, git: async () => ({ code: 0, stdout: "", stderr: "" }), config: () => cfg, store: w.store });
  Object.assign(w.depsFor().actions, { askQuestions: real.askQuestions, settleQuestions: real.settleQuestions, withdrawQuestions: real.withdrawQuestions, keepAnswers: real.keepAnswers });
  const ghJob = () => loadJobs(w.store)[ghKey("1")];
  const sync = async (): Promise<void> => {
    const item = await host.work.getWork(ghRef("1"));
    if (item) w.store.put(item, "sync", new Date(w.clock.ms).toISOString());
  };
  await w.run();
  await step(w, "1", "succeeded", TRIAGE_OK);
  await step(w, "1", "succeeded", IMPLEMENT_OK);
  // The push of the work fails from here on, so the park keeps work only here.
  w.runner.aheadOfRemote = true;
  w.runner.saveFails = true;
  await step(w, "1", "succeeded", REVIEW_OK);
  const parked = parkedOf(ghJob());
  assert.equal(parked?.as, "needs-review");
  const comment = fake.comments.get("1")!.at(-1)!;
  assert.deepEqual(parked?.questions, [String(comment.id)]);
  assert.equal(readMarker(comment.body)?.data.parked, "needs-review");
  assert.match(comment.body!, /^\*\*Q1: The reviewer approved scopesoup\/1/);
  assert.deepEqual(labelsOn(fake), ["scopesoup:needs-decision"]);
  assert.ok(ghJob()?.unpushed);
  // A collaborator approves on GitHub while the push fails: the job waits for the push, and the answer is not lost.
  fake.reply(1, "kim", "COLLABORATOR", "A1: Approve");
  await sync();
  await w.run();
  assert.equal(parkedOf(ghJob())?.as, "needs-review");
  w.runner.saveFails = false;
  for (let i = 0; i < 4 && parkedOf(ghJob())?.as !== "queued"; i++) {
    w.clock.ms += 1000;
    await w.run();
  }
  assert.match(w.reasons("orchestrator.job_released").at(-1) ?? "", /Answered: Approve$/);
  assert.equal(parkedOf(ghJob())?.as, "queued");
  assert.equal((w.queue as ReturnType<typeof fakeQueue>).enqueued.length, 1);
  assert.deepEqual(labelsOn(fake), []);
});

test("a deleted question whose implementor still holds for a quick answer: the work only here is pushed before the job goes, and a failing push keeps the job (#629)", async () => {
  const cfg = config();
  const w = world(cfg, [ghItem("1")]);
  w.claimant = "scopesoup@laptop-a";
  w.claims = true;
  const fake = fakeIssues("harbour/tides", [1]);
  for (const issue of fake.issues.values()) issue.labels.push({ name: "scopesoup:todo" });
  const host = createGitHubHost({ token: "t", repo: "harbour/tides", apiUrl: ISSUES_API, fetchImpl: fake.fetch, allowWrites: true, conventions: true, records: fake.records.machine("laptop-a"), login: "scopesoup-bot" });
  const real = createHostActions({ host, git: async () => ({ code: 0, stdout: "", stderr: "" }), config: () => cfg, store: w.store });
  Object.assign(w.depsFor().actions, { askQuestions: real.askQuestions, settleQuestions: real.settleQuestions, withdrawQuestions: real.withdrawQuestions, keepAnswers: real.keepAnswers });
  const ghJob = () => loadJobs(w.store)[ghKey("1")];
  await w.run();
  await step(w, "1", "succeeded", TRIAGE_OK);
  w.runner.aheadOfRemote = true;
  await step(w, "1", "succeeded", { done: false, summary: "Half done.", question: { question: "Metres or feet?", options: ["metres", "feet"], recommendation: "metres" } });
  assert.equal(keepsOf(ghJob())?.is, "holding");
  const id = parkedOf(ghJob())?.questions?.[0];
  assert.ok(id);
  fake.deleteComment(Number(id));
  const read = await host.work.getWork(ghRef("1"));
  w.store.put(read!, "sync", new Date(w.clock.ms).toISOString());
  // The push fails: the job stays, says that it owes it, and holds no slot any more.
  w.runner.saveFails = true;
  await w.run();
  assert.ok(ghJob()?.unpushed);
  assert.equal(keepsOf(ghJob()), undefined);
  assert.deepEqual(w.reasons("orchestrator.job_released"), []);
  w.runner.saveFails = false;
  w.clock.ms += 1000;
  await w.run();
  assert.ok(w.runner.saved.includes("push scopesoup/1"));
  assert.match(w.reasons("orchestrator.job_released").at(-1) ?? "", /was deleted on github: the Item is no longer parked/);
  assert.equal(w.runner.requests.at(-1)?.role, "triage");
});

test("a deleted question comment un-parks the Item, and it starts again at its triage; a quiet poll costs nothing", async () => {
  const { w, fake, host, deps } = await questionWorld();
  w.runner.end("1", "succeeded", { ...TRIAGE_OK, questions: [{ question: "Round up or down?", options: ["up", "down"], recommendation: "down" }] });
  await tick(deps);
  const id = parkedOf(loadJobs(w.store)[ghKey("1")])?.questions?.[0];
  assert.ok(id);
  const put = (items: WorkItem[]): void => {
    for (const item of items) w.store.put(item, "sync", new Date(w.clock.ms).toISOString());
  };
  const first = await host.work.listWork();
  put(first.items);
  // While the Item parked on the question its comments are listed again each poll: a free 304 when nothing changed.
  const settled = await host.work.listWork(first.cursor);
  fake.clear();
  const before = fake.notModified;
  const quiet = await host.work.listWork(settled.cursor);
  assert.equal(quiet.unchanged, true);
  assert.equal(fake.calls.length, 3);
  assert.ok(fake.calls[2]?.endsWith("/issues/1/comments?per_page=100"));
  assert.equal(fake.notModified - before, 3);

  fake.deleteComment(Number(id));
  const after = await host.work.listWork(quiet.cursor);
  put(after.items);
  assert.equal(w.store.get<WorkItem>({ host: "github", kind: "work", id: "1" })?.needsDecision, undefined);
  await tick(deps);
  assert.match(w.reasons("orchestrator.job_released").at(-1) ?? "", /was deleted on github: the Item is no longer parked/);
  // A new triage starts in the same tick.
  assert.equal(parkedOf(loadJobs(w.store)[ghKey("1")]), undefined);
  assert.deepEqual(roles(w), ["triage", "triage"]);
});

test("questions GitHub does not take (the label is dropped) post nothing, write orchestrator.host_write_failed and escalate", async () => {
  const { w, fake, deps } = await questionWorld();
  fake.dropsLabels = true;
  w.runner.end("1", "succeeded", TWO_QUESTIONS);
  await tick(deps);
  assert.equal(fake.comments.get("1"), undefined);
  assert.match(w.reasons("orchestrator.host_write_failed")[0] ?? "", /^Could not post the questions on github: GitHub answered but did not apply it on #1 \(label scopesoup:needs-decision not added\)/);
  const parked = parkedOf(loadJobs(w.store)[ghKey("1")]);
  assert.equal(parked?.as, "escalated");
  assert.equal(parked?.questions, undefined);
  assert.match(parked?.reason ?? "", /^github could not be written: .* The questions were: Round up or down\? Which unit\?/);
});

test("a needs-decision label that stayed when an answer landed is taken off by a later tick, again until it goes, and not while a question waits (#588)", async () => {
  for (const how of ["once", "for a while", "for good", "asked again"] as const) {
    const { w, fake, host, deps } = await questionWorld();
    const real = createHostActions({ host, git: async () => ({ code: 0, stdout: "", stderr: "" }), config: () => config(), store: w.store });
    w.runner.end("1", "succeeded", { ...TRIAGE_OK, questions: [QUESTION] });
    await tick(deps);
    const [id] = parkedOf(loadJobs(w.store)[ghKey("1")])!.questions!;
    assert.deepEqual(labelsOn(fake), ["scopesoup:needs-decision"], how);
    fake.dropsLabels = true;
    assert.deepEqual(await real.answerQuestion!(ghRef("1"), id!, { answer: "down", by: "Ada" }), { open: 0 }, how);
    // The board released the job with the answer, so no tick settles its questions.
    assert.ok(releaseJob(w.store, ghRef("1"), "Ada", new Date(w.clock.ms).toISOString(), "answered"), how);
    assert.deepEqual(labelsOn(fake), ["scopesoup:needs-decision"], how);
    if (how === "for a while" || how === "for good") {
      await tick(deps);
      assert.equal(readOwedLabels(w.store).length, 1, how);
      assert.equal(w.reasons("orchestrator.label_wait").length, 1, how);
      const calls = fake.calls.filter((call) => call.startsWith("DELETE")).length;
      w.clock.ms += 60_000;
      await tick(deps);
      assert.equal(fake.calls.filter((call) => call.startsWith("DELETE")).length, calls, `${how}: not at every tick`);
    }
    if (how === "for good") {
      w.clock.ms += 25 * 3600_000;
      await tick(deps);
      assert.deepEqual(readOwedLabels(w.store), [], how);
      assert.match(w.reasons("orchestrator.host_write_failed").at(-1) ?? "", /could not be removed for a day, and is left to a person/);
      continue;
    }
    fake.dropsLabels = false;
    if (how === "asked again") await real.askQuestions!(ghRef("1"), [{ question: "Split it?", options: ["Yes", "No"], parked: "needs-decision", step: "triage" }]);
    w.clock.ms += 5 * 60_000;
    await tick(deps);
    assert.deepEqual(readOwedLabels(w.store), [], how);
    assert.deepEqual(labelsOn(fake), how === "asked again" ? ["scopesoup:needs-decision"] : [], how);
  }
});

// --- on GitHub each triage round's rewrite is a comment, and so is a proposed restructuring ---

test("a triage round posts its rewrite as a comment with the hash of the body it read, and its questions as question comments naming it", async () => {
  const { w, fake, deps } = await questionWorld();
  w.runner.end("1", "succeeded", TRIAGE);
  await tick(deps);
  const job = loadJobs(w.store)[ghKey("1")]!;
  assert.equal(parkedOf(job)?.as, "needs-decision");
  const [rewrite, question] = fake.comments.get("1")!;
  assert.deepEqual(rewritePosted(job), { id: String(rewrite!.id), questions: [String(question!.id)], texts: [{ question: "Metric or imperial?", n: 1 }], askedAt: question!.created_at, shown: true });
  // The rewrite's questions are followed apart from the issue questions': their answers settle the rewrite only with Accept on the board, or start a new round.
  assert.equal(parkedOf(job)?.questions, undefined);
  assert.match(rewrite!.body!, /^<details><summary>Triage, round 1: proposed description<\/summary>\n\nShow the tide table in metres\. Done when the table shows metres only\.\n\n<\/details>\n\n<!-- scopesoup:rewrite /);
  assert.deepEqual(readMarker(rewrite!.body)?.data, { v: 1, round: 1, bodySha: createHash("sha256").update("Show the tides.").digest("hex") });
  assert.equal(readMarker(question!.body)?.data.rewrite, rewrite!.id);
  assert.match(question!.body!, /^\*\*Q1: Metric or imperial\?\*\*/);
  assert.deepEqual(labelsOn(fake), ["scopesoup:needs-decision"]);
  // The comments tell a person: no person's comment, no log line.
  assert.deepEqual(w.calls.filter((call) => call.startsWith("answerTurn")), []);
  assert.deepEqual(w.lines.filter((line) => line.startsWith("1 question ")), []);
  assert.equal(w.reasons("orchestrator.rewrite_posted").length, 1);
});

test("a rewrite over 60,000 characters stays on the board, and the parked Item says so", async () => {
  const { w, fake, deps } = await questionWorld();
  w.runner.end("1", "succeeded", { ...TRIAGE, rewrite: "Metres. ".repeat(7600) });
  await tick(deps);
  assert.equal(fake.comments.get("1"), undefined);
  const job = loadJobs(w.store)[ghKey("1")]!;
  assert.equal(rewritePosted(job), undefined);
  assert.match(parkedOf(job)?.reason ?? "", / The rewrite is over 60,000 characters, too large for a comment on github: it stays on Scope Soup's board\.$/);
  // As before: a person's list and the log line.
  assert.equal(w.calls.filter((call) => call.startsWith("answerTurn")).length, 1);
});

test("a proposed restructuring is a question comment with the restructuring in its marker", async () => {
  const { w, fake, deps } = await questionWorld();
  w.runner.end("1", "succeeded", { ...TRIAGE_OK, restructure: RESTRUCTURE });
  await tick(deps);
  const job = loadJobs(w.store)[ghKey("1")]!;
  const [asked] = fake.comments.get("1")!;
  assert.deepEqual(parkedOf(job)?.questions, [String(asked!.id)]);
  assert.equal(asked!.body!.split("\n\n<!--")[0], `**Q1: Proposed restructuring: ${RESTRUCTURE_REASON}**\n\n1. New Item "Part one": Do the first half.\n2. Add link: "Part one" child of #1\n3. Edit #2 (description)\n\nAccept, edit or reject the restructuring on Scope Soup's board.`);
  assert.deepEqual(readMarker(asked!.body)?.data.proposal, { id: restructuringOf(job)!.id, reason: RESTRUCTURE_REASON, ops: opsOn(w.store.get<WorkItem>({ ...job.item, id: "2" })) });
  assert.match(restructuringOf(job)!.id, /^[0-9a-f]{8}$/, "its own id, carried by its marker lines");
  // The Item page reads it from the comment; what is done is found on GitHub, nothing yet.
  const page = buildItemPage(loadSnapshot(w.store, new Date().toISOString()), ghKey("1"), new Date(w.clock.ms))!;
  assert.deepEqual(page.proposal?.ops, opsOn(w.store.get<WorkItem>({ ...job.item, id: "2" })));
  assert.deepEqual(page.proposal?.done, []);
  assert.deepEqual(w.calls.filter((call) => call.startsWith("answerTurn")), []);
});

test("a trusted A1: reply to a rewrite question other than the recommendation starts round 2; the recommendation leaves the rewrite for Accept", async () => {
  const other = await questionWorld();
  other.w.runner.end("1", "succeeded", TRIAGE);
  await tick(other.deps);
  other.fake.reply(1, "kim", "COLLABORATOR", "A1: Imperial");
  await other.sync();
  await tick(other.deps);
  assert.match(other.w.reasons("orchestrator.rewrite_answered").at(-1) ?? "", /^Answered on github otherwise than recommended in round 1 of the triage \(Metric or imperial\? Answered: Imperial\)/);
  assert.deepEqual(labelsOn(other.fake), []);
  const rerun = loadJobs(other.w.store)[ghKey("1")];
  assert.equal(rewriteOf(rerun), undefined);
  assert.equal(parkedOf(rerun), undefined);
  // The next triage is round 2, with the answer in its prompt.
  other.w.clock.ms += 60_000;
  await tick(other.deps);
  assert.deepEqual(roles(other.w), ["triage", "triage"]);
  assert.match(other.w.runner.requests[1]?.vars?.itemBody ?? "", /Answered: Imperial/);
  other.w.runner.end("1", "succeeded", { ...TRIAGE, questions: [], rewrite: "Show the tide table in feet." });
  await tick(other.deps);
  assert.equal(rewriteOf(loadJobs(other.w.store)[ghKey("1")])?.round, 2);

  const same = await questionWorld();
  same.w.runner.end("1", "succeeded", TRIAGE);
  await tick(same.deps);
  same.fake.reply(1, "robin", "OWNER", "A: Metric");
  await same.sync();
  await tick(same.deps);
  const waiting = loadJobs(same.w.store)[ghKey("1")]!;
  assert.equal(parkedOf(waiting)?.as, "needs-decision");
  assert.equal(rewritePosted(waiting)?.answered, true);
  assert.equal(settledOf(waiting)?.as, undefined);
  // The label stays while the rewrite waits for Accept, Edit or Reject.
  assert.deepEqual(labelsOn(same.fake), ["scopesoup:needs-decision"]);
  assert.equal(same.w.reasons("orchestrator.rewrite_questions_answered").length, 1);
  same.w.clock.ms += 60_000;
  await tick(same.deps);
  assert.deepEqual(roles(same.w), ["triage"]);
});

// --- transfer, delete and rate limits; failed posts retried; deleted questions ---

const R1 = "/repos/harbour/tides/issues/1";
const questionsOn = (fake: ReturnType<typeof fakeIssues>) => (fake.comments.get("1") ?? []).filter((comment) => readMarker(comment.body)?.kind === "question");

test("a question post GitHub answers 502 after taking it is retried by the next tick on its own, with no second comment", async () => {
  const { w, fake, deps } = await questionWorld();
  fake.fail((call) => call === `POST ${R1}/comments`, 502, { applied: true });
  w.runner.end("1", "succeeded", TWO_QUESTIONS);
  await tick(deps);
  const parked = parkedOf(loadJobs(w.store)[ghKey("1")]);
  assert.equal(parked?.as, "escalated");
  assert.equal(parked?.retry, "post");
  assert.match(parked?.reason ?? "", /^github could not be written: GitHub 502 .* Scope Soup tries again at each tick by itself/);
  assert.equal(questionsOn(fake).length, 1);
  // Not a person's to answer: no person's comment on the host that could not be written.
  assert.deepEqual(w.calls.filter((call) => call.startsWith("answerTurn")), []);

  await tick(deps);
  const after = parkedOf(loadJobs(w.store)[ghKey("1")]);
  assert.equal(after?.as, "needs-decision");
  assert.equal(after?.retry, undefined);
  assert.match(after?.reason ?? "", /^Triage found 2 decisions/);
  // Q1 was found on GitHub, not posted again; Q2 is posted.
  const asked = questionsOn(fake);
  assert.deepEqual(asked.map((comment) => readMarker(comment.body)?.data.n), [1, 2]);
  assert.deepEqual(after?.questions, asked.map((comment) => String(comment.id)));
  assert.equal(w.reasons("orchestrator.host_write_failed").length, 1);
  assert.equal(w.reasons("orchestrator.questions_asked").length, 1);
  assert.deepEqual(roles(w), ["triage"]);
});

test("a post GitHub refuses for good (403, missing rights) stays an escalation and is not retried", async () => {
  const { w, fake, deps } = await questionWorld();
  fake.refusesComments = true;
  w.runner.end("1", "succeeded", TWO_QUESTIONS);
  await tick(deps);
  const parked = parkedOf(loadJobs(w.store)[ghKey("1")]);
  assert.equal(parked?.as, "escalated");
  assert.equal(parked?.retry, undefined);
  assert.match(parked?.reason ?? "", /Answer here to start again\.$/);
  fake.refusesComments = false;
  fake.clear();
  await tick(deps);
  assert.equal(fake.calls.some((call) => !call.startsWith("GET")), false);
  assert.equal(parkedOf(loadJobs(w.store)[ghKey("1")])?.as, "escalated");
});

test("a 429 with retry-after holds the writes: the tick finishes in under 1 s while they wait, sends nothing, and posts once the wait is over", async () => {
  const { w, fake, deps } = await questionWorld(true);
  fake.fail((call) => call === `POST ${R1}/labels`, 429, { headers: { "retry-after": "60" } });
  w.runner.end("1", "succeeded", TWO_QUESTIONS);
  let started = performance.now();
  await tick(deps);
  assert.ok(performance.now() - started < 1000, "the tick that met the rate limit waited");
  assert.equal(parkedOf(loadJobs(w.store)[ghKey("1")])?.retry, "post");
  assert.match(w.reasons("orchestrator.host_write_failed")[0] ?? "", /GitHub 429/);

  fake.clear();
  w.clock.ms += 30_000;
  started = performance.now();
  await tick(deps);
  assert.ok(performance.now() - started < 1000, "the tick waited for the rate limit");
  // Nothing is sent while the wait lasts, and the same failure again writes no new event.
  assert.deepEqual(fake.calls, []);
  const failed = w.reasons("orchestrator.host_write_failed");
  assert.match(failed.at(-1) ?? "", /rate limited until .*; no request sent/);
  w.clock.ms += 10_000;
  await tick(deps);
  assert.deepEqual(fake.calls, []);
  assert.equal(w.reasons("orchestrator.host_write_failed").length, failed.length);

  w.clock.ms += 21_000;
  await tick(deps);
  assert.equal(parkedOf(loadJobs(w.store)[ghKey("1")])?.as, "needs-decision");
  assert.equal(questionsOn(fake).length, 2);
});

test("on GitHub, with the records on a real meta branch: a claim that runs out while its machine is offline is another's, and the session here is stopped once it reads that", async () => {
  const w = world(config(), [ghItem("1")]);
  const fake = fakeIssues("harbour/tides", [1]);
  for (const issue of fake.issues.values()) issue.labels.push({ name: "scopesoup:todo" });
  const origin = createTestRepo();
  origin.commit("refs/heads/main", { "README.md": "The project.\n" }, "2026-11-17T08:00:00Z");
  const machine = (name: string, store: Store) => {
    const clone = cloneTestRepo(origin);
    const meta = createMetaBranchHost({ repoDir: clone.dir, allowWrites: true, remote: "origin", machine: name, idPrefix: "A", person: { name: "Scope Soup", email: "scopesoup@localhost.invalid" }, now: () => new Date(w.clock.ms).toISOString(), fetchIntervalMs: 0 });
    const host = createGitHubHost({ token: "t", repo: "harbour/tides", apiUrl: ISSUES_API, fetchImpl: fake.fetch, allowWrites: true, conventions: true, records: meta.records!, login: "scopesoup-bot", now: () => w.clock.ms });
    const actions = createHostActions({ host, git: async () => ({ code: 0, stdout: "", stderr: "" }), config: () => config(), store });
    return { clone, meta, host, actions };
  };
  const otherStore = openStore(":memory:");
  const a = machine("laptop-a", w.store);
  const b = machine("laptop-b", otherStore);
  try {
    w.claims = true;
    w.claimant = a.actions.claimant!;
    const deps = w.depsFor();
    deps.actions.claim = a.actions.claim;
    const round = async (): Promise<void> => {
      w.store.put((await a.host.work.getWork(ghRef("1")))!, "sync", new Date(w.clock.ms).toISOString());
      await tick(deps);
    };
    await round();
    assert.equal(w.runner.running(), 1);

    // Offline: the renewal is only reported, and the session goes on, also past the claim's end.
    const url = a.clone.git(["remote", "get-url", "origin"]);
    a.clone.git(["remote", "set-url", "origin", `${url}-gone`]);
    w.clock.ms += 90 * 60_000;
    w.store.addUsageSample(usage(0.1, 0.1));
    await round();
    assert.match(w.reasons("orchestrator.claim_lost").at(-1) ?? "", /could not be renewed: the claim on 1 could not be shared/);
    w.clock.ms += 31 * 60_000;
    const until = new Date(w.clock.ms + 120 * 60_000).toISOString();
    assert.deepEqual(await b.actions.claim(ghRef("1"), until, new Date(w.clock.ms).toISOString()), { won: true });
    await round();
    assert.equal(w.runner.running(), 1);

    a.clone.git(["remote", "set-url", "origin", url]);
    await round();
    assert.match(w.runner.stops.at(-1) ?? "", /The claim on 1 was lost: scopesoup on laptop-b holds it\./);
    assert.equal(loadJobs(w.store)[ghKey("1")], undefined);
    assert.equal(w.runner.running(), 0);
  } finally {
    await Promise.all([a.meta.stop(), b.meta.stop()]);
    otherStore.close();
    a.clone.cleanup();
    b.clone.cleanup();
    origin.cleanup();
  }
});

test("a deleted question is kept as it was asked, once, whatever words it has", async () => {
  const { w, fake, deps, sync } = await questionWorld();
  const question = "Fixes #2, or ask @kim?";
  w.runner.end("1", "succeeded", { ...TRIAGE_OK, questions: [{ question, options: ["fix", "ask"], recommendation: "fix" }] });
  await tick(deps);
  const [id] = parkedOf(loadJobs(w.store)[ghKey("1")])!.questions!;
  assert.doesNotMatch(fake.comments.get("1")!.find((comment) => String(comment.id) === id)!.body!, /Fixes #2/, "made inert on GitHub");
  fake.deleteComment(Number(id));
  await sync();
  await tick(deps);
  assert.deepEqual(w.store.get<WorkItem>(ghRef("1"))?.hostRecord?.deletedQuestions, [question]);
  const lines = fake.records.of({ host: "github", id: "1" }).length;
  await deps.actions.withdrawQuestions!(ghRef("1"), [{ question, n: 1 }]);
  assert.equal(fake.records.of({ host: "github", id: "1" }).length, lines);
});

test("after Q2 is deleted unanswered the next question is Q3: the record keeps the deleted question and its number", async () => {
  const { w, fake, deps, sync } = await questionWorld();
  w.runner.end("1", "succeeded", TWO_QUESTIONS);
  await tick(deps);
  const [, second] = parkedOf(loadJobs(w.store)[ghKey("1")])!.questions!;
  fake.reply(1, "robin", "OWNER", "A1: down");
  fake.deleteComment(Number(second));
  await sync();
  await tick(deps);
  assert.match(w.reasons("orchestrator.job_released").at(-1) ?? "", /was deleted on github: the Item is no longer parked/);
  assert.deepEqual(fake.records.of({ host: "github", id: "1" }).filter((line) => line.kind === "withdrawn").map((line) => line.fields.questions), [[{ question: "Which unit?", n: 2 }]]);
  assert.deepEqual(roles(w), ["triage", "triage"]);
  w.runner.end("1", "succeeded", { ...TRIAGE_OK, questions: [{ question: "Which tide datum?", options: ["chart datum", "mean sea level"], recommendation: "chart datum" }] });
  await tick(deps);
  const asked = questionsOn(fake).at(-1)!;
  assert.match(asked.body!, /^\*\*Q3: Which tide datum\?\*\*/);
  assert.equal(readMarker(asked.body)?.data.n, 3);
});

test("deleting Q1 while Q2 is open withdraws Q2: edited to say so, and no longer open", async () => {
  const { w, fake, deps, sync } = await questionWorld();
  w.runner.end("1", "succeeded", TWO_QUESTIONS);
  await tick(deps);
  const [first, second] = parkedOf(loadJobs(w.store)[ghKey("1")])!.questions!;
  fake.deleteComment(Number(first));
  await sync();
  await tick(deps);
  const withdrawn = fake.comments.get("1")!.find((comment) => String(comment.id) === second)!;
  assert.match(withdrawn.body!, /^~~Q2~~ Withdrawn: Scope Soup asks again\./);
  assert.equal(readMarker(withdrawn.body)?.data.withdrawn, true);
  assert.equal(readMarker(withdrawn.body)?.data.n, 2);
  assert.equal(w.store.get<WorkItem>(ghRef("1"))?.openQuestions, undefined);
  assert.deepEqual(w.store.get<WorkItem>(ghRef("1"))?.hostRecord?.deletedQuestions, ["Round up or down?"]);
  // No question waits any more, so the label goes.
  assert.deepEqual(labelsOn(fake), []);
  // The triage runs again, and a withdrawn question cannot be answered.
  assert.deepEqual(roles(w), ["triage", "triage"]);
  fake.reply(1, "robin", "OWNER", "A2: feet");
  await sync();
  assert.equal(w.store.get<WorkItem>(ghRef("1"))?.answers, undefined);
});

test("deleting Q1 while a reply to Q2 may count but cannot be told keeps Q1 deleted, and leaves Q2 as it is (#482)", async () => {
  const { w, fake, deps, sync } = await questionWorld(true);
  w.runner.end("1", "succeeded", TWO_QUESTIONS);
  await tick(deps);
  const [first, second] = parkedOf(loadJobs(w.store)[ghKey("1")])!.questions!;
  fake.permissions.set("mate", "write");
  fake.reply(1, "mate", "NONE", "A2: feet");
  fake.fail((call) => call.includes("/collaborators/mate/"), 502);
  fake.deleteComment(Number(first));
  await sync();
  await tick(deps);
  assert.deepEqual(fake.records.of({ host: "github", id: "1" }).filter((line) => line.kind === "withdrawn").map((line) => line.fields.questions), [[{ question: "Round up or down?", n: 1 }]]);
  assert.notEqual(readMarker(fake.comments.get("1")!.find((comment) => String(comment.id) === second)!.body)?.data.withdrawn, true);
  assert.match(w.reasons("orchestrator.host_write_failed").at(-1) ?? "", /^Kept the deleted question on github, but could not withdraw the other open ones/);
});

test("deleting Q1 while withdrawing Q2 fails for now says the deleted question was not kept (#497)", async () => {
  const { w, fake, deps, sync } = await questionWorld();
  w.runner.end("1", "succeeded", TWO_QUESTIONS);
  await tick(deps);
  const [first, second] = parkedOf(loadJobs(w.store)[ghKey("1")])!.questions!;
  fake.fail((call) => call.startsWith(`PATCH /repos/harbour/tides/issues/comments/${second}`), 502);
  fake.deleteComment(Number(first));
  await sync();
  await tick(deps);
  assert.deepEqual(fake.records.of({ host: "github", id: "1" }).filter((line) => line.kind === "withdrawn"), []);
  assert.match(w.reasons("orchestrator.host_write_failed").at(-1) ?? "", /^Could not keep the deleted question on github or withdraw the other open ones/);
});

test("after Q1 (\"Which unit?\") is deleted, the next triage's prompt names it and says not to ask it again; later prompts too", async () => {
  const { w, fake, deps, sync } = await questionWorld();
  w.runner.end("1", "succeeded", { ...TRIAGE_OK, questions: [{ question: "Which unit?", options: ["metres", "feet"], recommendation: "metres" }] });
  await tick(deps);
  fake.deleteComment(Number(parkedOf(loadJobs(w.store)[ghKey("1")])!.questions![0]));
  await sync();
  await tick(deps);
  const told = /Questions a person deleted on the host \(do not ask them again; decide these points with your own judgement\):\n- Which unit\?/;
  assert.deepEqual(roles(w), ["triage", "triage"]);
  assert.match(w.runner.requests[1]?.vars.itemBody ?? "", told);
  // The record keeps it, so the next round is told too.
  w.runner.end("1", "succeeded", TRIAGE_OK);
  await tick(deps);
  w.clock.ms += 1000;
  await tick(deps);
  assert.deepEqual(roles(w), ["triage", "triage", "implement"]);
  assert.match(w.runner.requests[2]?.vars.itemBody ?? "", told);
});

test("a transferred issue (301) and a deleted one (410) leave the store with work.removed, and a job parked on one is closed", async () => {
  const { w, fake, host, deps } = await questionWorld();
  w.runner.end("1", "succeeded", TWO_QUESTIONS);
  await tick(deps);
  const only = { info: host.info, work: host.work };
  const options = { pipelines: [], recentLimit: 1, batchLimit: 1, full: false };
  const now = (): string => new Date(w.clock.ms).toISOString();
  assert.deepEqual(await syncHost(w.store, only, options, now), []);
  // The Item parked on its questions, so its comments are listed again each poll: the 301 shows at the next one.
  fake.transfer(1, `${ISSUES_API}/repositories/77/issues/12`);
  assert.deepEqual(await syncHost(w.store, only, options, now), []);
  assert.equal(w.store.get<WorkItem>(ghRef("1")), null);
  const removed = w.store.eventsAfter(0, 10_000).filter((event) => event.kind === "work.removed");
  assert.deepEqual(removed.map((event) => event.subject), [ghKey("1")]);
  assert.match((removed[0]?.data as { reason: string }).reason, /^1 was moved to https:\/\/api\.github\.test\/repositories\/77\/issues\/12 on github/);
  await tick(deps);
  assert.equal(loadJobs(w.store)[ghKey("1")], undefined);
  assert.match(w.reasons("orchestrator.job_closed").at(-1) ?? "", /no longer in the store/);
  assert.ok(w.runner.deleted.includes("scopesoup/1"));

  // An issue that is deleted answers 410: a full sync's look at it removes it, saying so.
  const other = fakeIssues("harbour/tides", [5, 6]);
  const store = openStore(":memory:");
  const second = createGitHubHost({ token: "t", repo: "harbour/tides", apiUrl: ISSUES_API, fetchImpl: other.fetch, conventions: true, records: other.records.machine("laptop-a"), login: "scopesoup-bot" });
  const pair = { info: second.info, work: second.work };
  await syncHost(store, pair, options, now);
  other.deleteIssue(5);
  other.transfer(6, `${ISSUES_API}/repositories/77/issues/13`);
  assert.deepEqual(await syncHost(store, pair, { ...options, full: true }, now), []);
  const gone = store.eventsAfter(0, 10_000).filter((event) => event.kind === "work.removed").map((event) => [event.subject, (event.data as { reason: string }).reason]);
  assert.deepEqual(gone, [["github:work:5", "#5 was deleted on GitHub."], ["github:work:6", `6 was moved to ${ISSUES_API}/repositories/77/issues/13 on github; it leaves the board.`]]);
  store.close();
});

// --- the triage proposes label changes in its rewrite ---

/** Item 1 is labelled `question` on a fake GitHub whose repository has `bug`, `question` and Scope Soup's own label; its triage starts. */
async function labelWorld() {
  const w = world(config(), [ghItem("1", { labels: ["question"] })]);
  w.store.addUsageSample(usage(0.1, 0.1));
  const fake = fakeIssues("harbour/tides", [1]);
  for (const issue of fake.issues.values()) issue.labels.push({ name: "scopesoup:todo" });
  for (const name of ["bug", "question", "scopesoup:needs-decision"]) fake.labels.add(name);
  fake.labelDescriptions.set("bug", "Something does not work");
  fake.labelDescriptions.set("scopesoup:needs-decision", "A Scope Soup question waits for an answer");
  fake.issues.get("1")!.labels.push({ name: "question" });
  const host = createGitHubHost({ token: "t", repo: "harbour/tides", apiUrl: ISSUES_API, fetchImpl: fake.fetch, allowWrites: true, conventions: true, records: fake.records.machine("laptop-a"), login: "scopesoup-bot" });
  const real = createHostActions({ host, git: async () => ({ code: 0, stdout: "", stderr: "" }), config: () => config(), store: w.store });
  const deps = w.depsFor();
  Object.assign(deps.actions, { askQuestions: real.askQuestions, settleQuestions: real.settleQuestions, postRewrite: real.postRewrite, checkRewrite: real.checkRewrite, repoLabels: real.repoLabels });
  await w.run();
  assert.deepEqual(roles(w), ["triage"]);
  return { w, fake, deps };
}

test("the triage is shown the repository's labels and the Item's, never scopesoup:*; it proposes +bug, −question with its rewrite", async () => {
  const { w, fake, deps } = await labelWorld();
  const vars = w.runner.requests[0]!.vars!;
  assert.match(vars.labels!, /^The repository's labels \(name: description\):\n- bug: Something does not work\n- question\nThe Item's labels: question$/);
  assert.doesNotMatch(vars.labels!, /scopesoup/);
  w.runner.end("1", "succeeded", { ...TRIAGE, labels: { add: ["bug", "scopesoup:needs-decision", "tidal"], remove: ["question"] } });
  await tick(deps);
  const job = loadJobs(w.store)[ghKey("1")]!;
  assert.deepEqual(rewriteOf(job)?.labels, { add: ["bug"], remove: ["question"] });
  // A label the repository does not have is dropped and noted, not an error; scopesoup:* is never proposed.
  assert.deepEqual(rewriteOf(job)?.droppedLabels, ["tidal"]);
  assert.match(parkedOf(job)?.reason ?? "", / Labels: \+bug, −question\. The triage named label the repository does not have, dropped: tidal\.$/);
  const [rewrite] = fake.comments.get("1")!;
  assert.deepEqual(readMarker(rewrite!.body)?.data.labels, { add: ["bug"], remove: ["question"] });
  assert.match(rewrite!.body!, /<\/details>\n\nLabels: \+bug, −question\n\n<!-- scopesoup:rewrite /);
  // Nothing is applied before Accept.
  assert.deepEqual(labelsOn(fake), ["question", "scopesoup:needs-decision"]);
  // The board shows the proposal with the rewrite.
  const page = buildItemPage(loadSnapshot(w.store, new Date().toISOString()), ghKey("1"), new Date(w.clock.ms));
  const shown = askOfParked(page?.parked, "rewrite").rewrite;
  assert.deepEqual(shown.labels, { add: ["bug"], remove: ["question"] });
  assert.deepEqual(shown.droppedLabels, ["tidal"]);
});

test("with no question and the description kept, a label proposal still waits for an answer's Accept or Reject", async () => {
  const { w, deps } = await labelWorld();
  w.runner.end("1", "succeeded", { ...TRIAGE_OK, rewrite: "", links: [], labels: { add: ["bug"], remove: [] } });
  await tick(deps);
  const job = loadJobs(w.store)[ghKey("1")]!;
  assert.equal(parkedOf(job)?.as, "needs-decision");
  assert.deepEqual(rewriteOf(job)?.labels, { add: ["bug"], remove: [] });
  assert.deepEqual(roles(w), ["triage"]);
});

// --- scopesoup:needs-decision is on while a rewrite waits for an answer, also with no question ---

test("a triage with no question and a changed description posts its rewrite and puts scopesoup:needs-decision on", async () => {
  const { w, fake, deps } = await labelWorld();
  w.runner.end("1", "succeeded", { ...TRIAGE_OK, rewrite: REWRITE, links: [] });
  await tick(deps);
  const job = loadJobs(w.store)[ghKey("1")]!;
  assert.equal(parkedOf(job)?.as, "needs-decision");
  assert.deepEqual(rewritePosted(job)?.questions, []);
  assert.deepEqual(fake.comments.get("1")!.map((comment) => readMarker(comment.body)?.kind), ["rewrite"]);
  assert.deepEqual(labelsOn(fake), ["question", "scopesoup:needs-decision"]);
});

test("a rewrite that parked only on a label proposal puts scopesoup:needs-decision on", async () => {
  const { w, fake, deps } = await labelWorld();
  w.runner.end("1", "succeeded", { ...TRIAGE_OK, rewrite: "", links: [], labels: { add: ["bug"], remove: [] } });
  await tick(deps);
  assert.equal(parkedOf(loadJobs(w.store)[ghKey("1")])?.as, "needs-decision");
  assert.deepEqual(labelsOn(fake), ["question", "scopesoup:needs-decision"]);
});

test("while a person's chat turn runs on an item, the cycle starts nothing on it and leaves its job alone", async () => {
  const w = world(config({ level: 2, settings: { maxParallelSessions: { value: 3, reason: "test" } } }), [item("1", { state: "doing" }), item("2"), item("3", { state: "done" })]);
  w.store.addUsageSample(usage(0.1, 0.1));
  const due = { item: ref("1"), workspace: workspaceKey(ref("1")), branch: "scopesoup/1", failures: 0, fixRounds: 1, agentSession: "agent-1", resumeWith: "Fix it.", startedAt: new Date(T0).toISOString(), at: atStep("implement") };
  // Item 3 is done, which would close its job and remove its worktree and branch: not while a person talks to its session.
  const closing = { ...due, item: ref("3"), workspace: workspaceKey(ref("3")), branch: "scopesoup/3" };
  w.store.tx(() => saveJobs(w.store, { [refKey(ref("1"))]: due, [refKey(ref("3"))]: closing }));
  let talking = new Set(["1", "3"]);
  w.runner.busy = (subject) => talking.has(subject.id);
  const report = await w.run();
  assert.deepEqual(report.started.map((each) => each.item), [refKey(ref("2"))]);
  assert.deepEqual(w.runner.requests.map((request) => `${request.subject.id} ${request.role}`), ["2 triage"]);
  assert.deepEqual(w.job("1"), due);
  assert.deepEqual(w.job("3"), closing);
  assert.deepEqual([w.runner.released, w.runner.deleted], [[], []]);
  // The turns count as running sessions.
  assert.equal(report.running, 3);

  // The turns are over: the next tick goes on with both.
  talking = new Set();
  const next = await w.run();
  assert.deepEqual(next.started.map((each) => each.item), [refKey(ref("1"))]);
  assert.equal(w.runner.requests.at(-1)?.resume, "agent-1");
  assert.equal(w.job("3"), undefined);
  assert.deepEqual(w.runner.deleted, ["scopesoup/3 (here only)"]);
});

test("a chat turn a person starts while the tick prepares the item's step keeps the item: the step is not started", async () => {
  const w = world(config({ level: 2 }), [item("1", { state: "doing" })]);
  w.store.addUsageSample(usage(0.1, 0.1));
  const due = { item: ref("1"), workspace: workspaceKey(ref("1")), branch: "scopesoup/1", failures: 0, fixRounds: 1, agentSession: "agent-1", resumeWith: "Fix it.", startedAt: new Date(T0).toISOString(), seenInTodo: true as const, at: atStep("implement") };
  w.store.tx(() => saveJobs(w.store, { [refKey(ref("1"))]: due }));
  // Not busy when the tick picks the item; a person's turn starts while the tick awaits the workspace, before its start.
  let talking = false;
  const checks: boolean[] = [];
  w.runner.busy = () => {
    checks.push(talking);
    return talking;
  };
  const take = w.runner.takeWorkspace.bind(w.runner);
  w.runner.takeWorkspace = async (...args) => {
    talking = true;
    return take(...args);
  };
  const report = await w.run();
  assert.deepEqual(report.started, []);
  assert.deepEqual(w.runner.requests, []);
  assert.deepEqual(w.job("1"), due);
  // Checked when picking (not busy) and again right before the start (busy).
  assert.deepEqual(checks.slice(-2), [false, true]);
  assert.match(report.idle ?? "", /1 waits: a person is talking to one of its sessions/);
});

// --- questions while implementing: cheap ones decided and recorded, expensive ones parked and asked ---

const TAKEN = [
  { question: "Which name for the helper?", chosen: "roundHeight", others: ["round", "toDecimal"], why: "Says what it rounds." },
  { question: "Sort the list by?", chosen: "time", others: ["height"], why: "As the tables do." },
];

test("an implementor answer with two decisions records them in one assumption line and the work goes on", async () => {
  const w = world(config({ rules: { ...STAGE1 } }), [item("1")]);
  await w.run();
  await step(w, "1", "succeeded", TRIAGE_OK);
  await step(w, "1", "succeeded", { ...IMPLEMENT_OK, decisions: TAKEN });
  const lines = w.lines.filter((line) => line.includes(" assumption "));
  assert.equal(lines.length, 1);
  assert.deepEqual(JSON.parse(lines[0]!.slice("1 assumption ".length)).decisions, TAKEN);
  assert.match(w.reasons("orchestrator.decisions_recorded")[0] ?? "", /^The implementor decided 2 questions itself as cheap to change later: 1\. Which name for the helper\? Chose: roundHeight\. 2\. Sort the list by\? Chose: time\. .*the work goes on\.$/);
  // Nothing parked: the review starts, and the reviewer is shown both decisions to check.
  assert.equal(parkedOf(w.job("1")), undefined);
  assert.deepEqual(roles(w), ["triage", "implement", "review"]);
  const told = w.runner.requests[2]?.vars.decisions ?? "";
  assert.match(told, /should have been a question; give it as a `must` finding with `ask` true\.\n1\. Which name for the helper\? Chose: roundHeight\. Other options: round; toDecimal\. Why: Says what it rounds\.\n2\. Sort the list by\?/);
  assert.equal(w.calls.filter((call) => call.startsWith("answerTurn")).length, 0);
});

test("a question of the expensive kind still parks the Item, and the decisions taken before it are recorded too", async () => {
  const w = world(config(), [item("1")]);
  await w.run();
  await step(w, "1", "succeeded", TRIAGE_OK);
  await step(w, "1", "succeeded", { done: false, summary: "The file format must change.", question: ASKED, decisions: [TAKEN[0]] });
  assert.equal(parkedOf(w.job("1"))?.as, "needs-decision");
  assert.deepEqual(decisionAsked(w.job("1")), ASKED);
  assert.equal(w.lines.filter((line) => line.includes(" assumption ")).length, 1);
  assert.equal(w.lines.filter((line) => line.includes(" question ")).length, 1);
});


// Shortened from real implement answers: the fields after the summary ran into its string as tool-call markup.
const MARKUP_DECISIONS = `Added the helper and its test.</summary>\n<parameter name="decisions">${JSON.stringify(TAKEN)}`;
const MARKUP_QUESTION = `Fixed the docstring; the Item still says 6.</summary>\n<parameter name="question">${JSON.stringify({ question: "Which value should the Item use?", options: [{ label: "Keep 0.06", description: "Square metres." }, { label: "Return 6", description: "Not square metres." }], recommendation: "Keep 0.06" })}</parameter>\n<parameter name="decisions">${JSON.stringify([TAKEN[0]])}`;

test("an implement answer with its decisions run into the summary as markup: the decisions are recorded, and no log line carries the markup", async () => {
  const w = world(config({ rules: { ...STAGE1 } }), [item("1")]);
  await w.run();
  await step(w, "1", "succeeded", TRIAGE_OK);
  await step(w, "1", "succeeded", { done: true, summary: MARKUP_DECISIONS, aboutOthers: [] });
  assert.match(w.reasons("orchestrator.answer_repaired")[0] ?? "", /^The implement answer had decisions run into another field as tool-call markup/);
  const lines = w.lines.filter((line) => line.includes(" assumption "));
  assert.equal(lines.length, 1);
  assert.deepEqual(JSON.parse(lines[0]!.slice("1 assumption ".length)).decisions, TAKEN);
  assert.equal(w.job("1")?.implement?.summary, "Added the helper and its test.");
  assert.match(w.runner.requests[2]?.vars.decisions ?? "", /1\. Which name for the helper\? Chose: roundHeight\./);
  assert.ok(w.hostWrites.some((write) => write.includes("appendLog 1 session") && write.includes("Added the helper and its test.")), w.hostWrites.join("\n"));
  assert.deepEqual(w.hostWrites.filter((write) => /<parameter|<\/summary>/.test(write)), []);
  assert.deepEqual(roles(w), ["triage", "implement", "review"]);
});

test("an implement question run into the summary as markup is asked with its options and recommendation", async () => {
  const w = world(config(), [item("1")]);
  await w.run();
  await step(w, "1", "succeeded", TRIAGE_OK);
  await step(w, "1", "succeeded", { done: false, summary: MARKUP_QUESTION });
  assert.equal(parkedOf(w.job("1"))?.as, "needs-decision");
  assert.deepEqual(decisionAsked(w.job("1"))?.options, [{ label: "Keep 0.06", description: "Square metres." }, { label: "Return 6", description: "Not square metres." }]);
  assert.equal(decisionAsked(w.job("1"))?.recommendation, "Keep 0.06");
  assert.equal(w.lines.filter((line) => line.includes(" assumption ")).length, 1);
  assert.deepEqual(w.hostWrites.filter((write) => /<parameter|<\/summary>/.test(write)), []);
});

test("an implement answer whose markup cannot be taken out is retried as malformed, and the markup is not written to the host", async () => {
  const w = world(config(), [item("1")]);
  await w.run();
  await step(w, "1", "succeeded", TRIAGE_OK);
  w.runner.end("1", "succeeded", { done: true, summary: 'Done.</summary>\n<parameter name="decisions">[{"question":' });
  await w.run();
  assert.equal(parkedOf(w.job("1")), undefined);
  assert.match(w.reasons("orchestrator.retry_scheduled")[0] ?? "", /implement step failed \(1 of 3\): The implementer's answer does not have the expected shape, or has tool-call markup inside a string\./);
  assert.ok(w.hostWrites.some((write) => write.includes("appendLog 1 session") && write.includes("tool-call markup inside its summary and was not taken")), w.hostWrites.join("\n"));
  assert.deepEqual(w.hostWrites.filter((write) => /<parameter|<\/summary>/.test(write)), []);
});
test("the reviewer's send-back for a decision that should have been a question resumes the implementor, told to stop and ask it", async () => {
  const w = world(config({ rules: { ...STAGE1 } }), [item("1")]);
  await w.run();
  await step(w, "1", "succeeded", TRIAGE_OK);
  await step(w, "1", "succeeded", { ...IMPLEMENT_OK, decisions: TAKEN });
  await step(w, "1", "succeeded", { verdict: "changes", findings: [{ severity: "should", ask: true, text: "Sorting by time changes the saved file's order: ask a person." }] });
  const last = w.runner.requests[w.runner.requests.length - 1];
  assert.equal(last?.role, "implement");
  assert.equal(last?.resume, "agent-s2");
  assert.match(last?.message ?? "", /- \[must, ask a person\] Sorting by time changes the saved file's order: ask a person\./);
  assert.match(last?.message ?? "", /stop and ask it in `question`, and change nothing for it yet\. Fix the others and commit\./);
  // The implementor asks it: the Item parked for a person, and an answer resumes the implement step.
  await step(w, "1", "succeeded", { done: false, summary: "Asked.", question: ASKED });
  assert.equal(parkedOf(w.job("1"))?.as, "needs-decision");
  assert.ok(releaseJob(w.store, ref("1"), "Ada", new Date(w.clock.ms).toISOString(), "answered"));
  assert.ok(w.job("1")?.answerArrived);
  await w.run();
  assert.equal(w.runner.requests[w.runner.requests.length - 1]?.role, "implement");
  assert.equal(w.job("1")?.answerArrived, undefined);
});

test("after a started Item whose answer arrived counts as started; a blocker still starts first", async () => {
  for (const answered of [true, false]) {
    const w = world(config({ settings: { maxParallelSessions: { value: 1, reason: "test" } } }), [item("1"), item("2", { labels: ["bug"], priority: "blocker" })]);
    const job = (id: string) => ({ item: ref(id), workspace: workspaceKey(ref(id)), branch: `scopesoup/${id}`, failures: 0, fixRounds: 0, startedAt: new Date(T0).toISOString(), at: atStep("implement") });
    saveJobs(w.store, { [refKey(ref("1"))]: { ...job("1"), ...(answered ? { answerArrived: new Date(T0).toISOString() } : {}) }, [refKey(ref("2"))]: job("2") });
    await w.run();
    assert.deepEqual(w.runner.requests.map((request) => request.subject.id), ["2"]);
  }
  const jobs = { [refKey(ref("1"))]: ({ answerArrived: "2026-11-18T10:00:00Z", at: atStep("triage") } as unknown as Job) };
  const triagedLog = [{ at: new Date(T0).toISOString(), by: { who: "scopesoup", agent: true as const }, kind: "session" as const, fields: { role: "triage" } }];
  const both = [item("2", { priority: "blocker", log: triagedLog }), item("1")];
  assert.deepEqual([...both].sort(compareItems([], jobs, both)).map((each) => each.ref.id), ["2", "1"]);
});

// --- an Overturn while the change has not merged goes into the running work ---

/** A person overturns the implementor's second decision on the Item, as `overturnAssumption` does on the host. */
function overturn(w: World, id: string, answer = "By height"): boolean {
  const decision = { id: `d-${id}`, at: new Date(T0).toISOString(), question: TAKEN[1]!.question, chosen: TAKEN[1]!.chosen, others: TAKEN[1]!.others, why: TAKEN[1]!.why };
  return overturnIntoWork(w.store, w.store.get<WorkItem>(ref(id))!, decision, answer, "robin", new Date(w.clock.ms).toISOString());
}

test("Overturn on an Item in work resumes the implementor's own session with the answer before review, and files no new Item", async () => {
  const w = world(config({ rules: { ...STAGE1 } }), [item("1")]);
  await w.run();
  await step(w, "1", "succeeded", TRIAGE_OK);
  assert.equal(w.runner.requests[1]?.role, "implement");
  // The implementor is running: the answer is kept for it.
  assert.equal(overturn(w, "1"), true);
  assert.match(w.reasons("orchestrator.overturn_kept")[0] ?? "", /goes into the running work.*No new Item is filed\./);
  await step(w, "1", "succeeded", { ...IMPLEMENT_OK, decisions: TAKEN });
  // Its turn ended: its own session is resumed with the answer, not the review.
  assert.deepEqual(roles(w), ["triage", "implement", "implement"]);
  const last = w.runner.requests[2]!;
  assert.equal(last.resume, "agent-s2");
  assert.match(last.message ?? "", /^A person overturned decision "Sort the list by\?" \(you chose: time\): By height\nChange the work to match before review, and commit\. Answer as before\./);
  assert.deepEqual(w.job("1")?.overturned, ["d-1"]);
  assert.deepEqual(overturnsFor(w.store, refKey(ref("1"))), []);
  assert.ok(w.reasons("orchestrator.step").some((reason) => /A person overturned a decision .* while the change has not merged\. Next: the implementor's own session changes the work to match, before review\./.test(reason)));
  // Then the review, and nothing is told twice.
  await step(w, "1", "succeeded", IMPLEMENT_OK);
  assert.deepEqual(roles(w), ["triage", "implement", "implement", "review"]);
  assert.equal(w.calls.filter((call) => call.startsWith("createWork")).length, 0);
});

test("Overturn on an Item waiting for review sends it back to the implementor first; one in review is not merged", async () => {
  const w = world(config({ rules: { ...STAGE1 } }), [item("1")]);
  await w.run();
  await step(w, "1", "succeeded", TRIAGE_OK);
  // The implementor is done; the review waits for its continuation delay.
  w.runner.end("1", "succeeded", IMPLEMENT_OK);
  await w.run();
  assert.equal(stepAt(w.job("1")!), "review");
  assert.equal(overturn(w, "1"), true);
  w.clock.ms += 1000;
  await w.run();
  assert.equal(stepAt(w.job("1")!), "implement");
  w.clock.ms += 1000;
  await w.run();
  assert.deepEqual(roles(w), ["triage", "implement", "implement"]);
  assert.equal(w.runner.requests[2]?.resume, "agent-s2");
  assert.match(w.runner.requests[2]?.message ?? "", /By height/);
  await step(w, "1", "succeeded", IMPLEMENT_OK);
  assert.deepEqual(roles(w), ["triage", "implement", "implement", "review"]);

  // In review: an overturn of another decision while the reviewer runs. It approves, but the change goes back, not on to the merge.
  const other = { id: "d-other", at: new Date(T0).toISOString(), question: TAKEN[0]!.question, chosen: TAKEN[0]!.chosen, others: TAKEN[0]!.others, why: TAKEN[0]!.why };
  assert.equal(overturnIntoWork(w.store, w.store.get<WorkItem>(ref("1"))!, other, "Call it round", "robin", new Date(w.clock.ms).toISOString()), true);
  await step(w, "1", "succeeded", REVIEW_OK);
  const last = w.runner.requests[w.runner.requests.length - 1]!;
  assert.equal(last.role, "implement");
  // The newest implementor session (the fake gives each run an id of its own).
  assert.equal(last.resume, "agent-s3");
  assert.doesNotMatch(last.message ?? "", /Merge now/);
  assert.match(last.message ?? "", /A person overturned decision "Which name for the helper\?" \(you chose: roundHeight\): Call it round/);
  assert.equal(mergeApproved(w.job("1")!), false);
  assert.deepEqual(w.job("1")?.overturned, ["d-1", "d-other"]);
});

test("pressing Overturn twice does not resume twice; a change in the queue or merged is not taken into the work", async () => {
  const w = world(config({ rules: { ...STAGE1 } }), [item("1")]);
  await w.run();
  await step(w, "1", "succeeded", TRIAGE_OK);
  assert.equal(overturn(w, "1"), true);
  // The verdict could not be written, so a person presses again: it is kept once.
  assert.equal(overturn(w, "1"), true);
  assert.equal(overturnsFor(w.store, refKey(ref("1"))).length, 1);
  assert.equal(w.reasons("orchestrator.overturn_kept").length, 1);
  await step(w, "1", "succeeded", IMPLEMENT_OK);
  // Handed to the work; a third press (the verdict failed again) keeps nothing new.
  assert.equal(overturn(w, "1"), true);
  assert.deepEqual(overturnsFor(w.store, refKey(ref("1"))), []);
  await step(w, "1", "succeeded", IMPLEMENT_OK);
  await step(w, "1", "succeeded", { verdict: "changes", findings: [{ severity: "must", text: "Off by one." }] });
  const told = w.runner.requests.filter((request) => /overturned decision/.test(request.message ?? ""));
  assert.equal(told.length, 1);

  // Not taken: in the merge queue, handed over, merged, done, or no work under way. (Parked, the job runs no session.)
  const job: Job = { ...w.job("1")! };
  if (sessionIdOf(job)) endSession(job);
  const stepNow = stepAt(job);
  assert.equal(takesOverturn({ ...job, at: { kind: "parked", step: stepNow, parked: { as: "queued", reason: "", at: "" } } }, { state: "doing" }), false);
  assert.equal(takesOverturn({ ...job, at: { kind: "parked", step: stepNow, parked: { as: "handed-over", reason: "", at: "" } } }, { state: "doing" }), false);
  assert.equal(takesOverturn({ ...job, at: { kind: "merged", step: stepNow, sha: HEAD } }, { state: "doing" }), false);
  assert.equal(takesOverturn(job, { state: "done" }), false);
  assert.equal(takesOverturn(undefined, { state: "doing" }), false);
  assert.equal(takesOverturn({ ...job, at: { kind: "parked", step: stepNow, parked: { as: "needs-decision", reason: "", at: "", byStep: true } } }, { state: "doing" }), true);
});

test("an overturn kept for work whose change merged before it was handed gets the new Item an Overturn after merging files", async () => {
  const w = world(config({ rules: { ...STAGE1 } }), [item("1")]);
  await w.run();
  await step(w, "1", "succeeded", TRIAGE_OK);
  assert.equal(overturn(w, "1"), true);
  // The change merged (the Item is done) before the implementor's turn ended; its job closes.
  w.store.put({ ...w.store.get<WorkItem>(ref("1"))!, state: "done" }, "sync", new Date(w.clock.ms).toISOString());
  const reworked: string[] = [];
  const deps = w.depsFor();
  const actions: Actions = { ...deps.actions, async reworkOverturn(subject, id, answer) { reworked.push(`${subject.id} ${id} ${answer}`); return ref("9"); } };
  w.runner.end("1", "succeeded", IMPLEMENT_OK);
  await tick({ ...deps, actions });
  await tick({ ...deps, actions });
  assert.equal(w.job("1"), undefined);
  assert.deepEqual(reworked, ["1 d-1 By height"]);
  assert.match(w.reasons("orchestrator.overturn_merged")[0] ?? "", /merged before a person's overturn of "Sort the list by\?" reached it: 9 reworks it\./);
  assert.deepEqual(overturnsFor(w.store, refKey(ref("1"))), []);
});

// --- triage and implementors ask questions about other Items (aboutOthers), and triage may rewrite them ---

const ABOUT_Q = { question: "Knots or metres per second?", options: [{ label: "Knots", description: "As the charts." }, { label: "Metres per second", description: "SI." }], recommendation: "Knots" };
const ABOUT_REWRITE = "Show wind speed in knots. Done when the forecast shows knots.";

test("a triage puts a question and a rewrite on another backlog Item, which parks on them as needs-decision naming the asker", async () => {
  const w = world(config(), [item("1", { body: "Tide table units." }), item("2", { body: "Wind units." })]);
  w.store.addUsageSample(usage(0.1, 0.1));
  await w.run();
  assert.deepEqual(roles(w), ["triage"]);
  await step(w, "1", "succeeded", { ...TRIAGE_OK, aboutOthers: [{ item: "#2", questions: [ABOUT_Q], rewrite: ABOUT_REWRITE }] });
  const job = w.job("2")!;
  assert.equal(parkedOf(job)?.as, "needs-decision");
  assert.equal(stepAt(job), "triage");
  assert.deepEqual(rewriteOf(job), { original: "Wind units.", text: ABOUT_REWRITE, questions: [{ ...ABOUT_Q, question: "Knots or metres per second? (asked by triage of 1)" }], round: 1, askedBy: ["triage of 1"] });
  assert.match(parkedOf(job)?.reason ?? "", /^Asked by triage of 1: a rewrite of the description and 1 question about 2 waits for an answer: 1\. Knots or metres per second\? \(asked by triage of 1\)/);
  // Its own triage did not start; item 1 went on to implement.
  assert.deepEqual(w.runner.requests.map((request) => `${request.role} ${request.subject.id}`), ["triage 1", "implement 1"]);
  assert.ok(w.calls.includes("answerTurn 2 decision"));
  const page = buildItemPage(loadSnapshot(w.store, new Date().toISOString()), refKey(ref("2")), new Date(w.clock.ms))!;
  assert.equal(askOfParked(page.parked, "rewrite").rewrite.text, ABOUT_REWRITE);
  assert.deepEqual(w.reasons("orchestrator.about_other_written"), ["Wrote on 2 what triage of 1 asked: 1 question and a rewrite."]);

  // Answering works as for triage's own rewrite: accepting it triages Item 2 again, with the answer in its prompt.
  assert.deepEqual(answerRewrite(w, "2", ["Knots"]), { settled: "accepted" });
  w.runner.end("1", "succeeded", IMPLEMENT_OK);
  await w.run();
  w.clock.ms += 1000;
  await w.run();
  assert.equal(w.runner.requests.at(-1)?.role, "triage");
  assert.equal(w.runner.requests.at(-1)?.subject.id, "2");
  assert.match(w.runner.requests.at(-1)!.vars.itemBody!, /Answered: Knots/);
  assert.match(w.reasons("orchestrator.step").find((reason) => reason.includes("asked about 2")) ?? "", /A person settled what triage of 1 asked about 2 \(the rewrite accepted\)\. Next: triage again/);
});

test("a triage's own rewrite that changes only whitespace, or only appends the Verification field again, goes on at once (#171)", async () => {
  const w = world(config({ settings: { maxParallelSessions: { value: 2, reason: "test" } } }), [
    item("1", { body: "First part.\n\nSecond part." }),
    item("2", { body: "Show tides.", verification: "The table shows metres." }),
  ]);
  w.store.addUsageSample(usage(0.1, 0.1));
  await w.run();
  w.runner.end("1", "succeeded", { ...TRIAGE_OK, rewrite: "First part.  Second part.\n", links: [] });
  w.runner.end("2", "succeeded", { ...TRIAGE_OK, paths: ["src/b.ts"], rewrite: "Show tides.\n\n## Verification\nThe table shows  metres.", links: [] });
  await w.run();
  w.clock.ms += 1000;
  await w.run();
  assert.deepEqual(roles(w), ["triage", "triage", "implement", "implement"]);
  assert.equal(w.reasons("orchestrator.needs_decision").length + w.calls.filter((call) => call.startsWith("answerTurn")).length, 0);
});

test("a cross-Item rewrite that changes only whitespace is dropped, not written there (#171)", async () => {
  const w = world(config(), [item("1", { body: "Tide table units." }), item("2", { body: "Wind units.\nShow them on the chart." })]);
  w.store.addUsageSample(usage(0.1, 0.1));
  await w.run();
  await step(w, "1", "succeeded", { ...TRIAGE_OK, aboutOthers: [{ item: "2", questions: [], rewrite: "Wind units.\n\nShow them  on the chart." }] });
  assert.deepEqual(w.reasons("orchestrator.about_other_written"), []);
  assert.deepEqual(w.reasons("orchestrator.about_other_dropped"), ["Triage of 1 rewrote 2's description as it already is (whitespace aside), with no question: nothing to write."]);
  assert.notEqual(parkedOf(w.job("2"))?.as, "needs-decision");
});

test("a cross-Item rewrite with no question is proposed on that Item and leaves its job exactly as it is (#171)", async () => {
  const w = world(config(), [item("1", { body: "Tide table units." }), item("2", { body: "Wind units." }), item("3", { body: "Gusts." })]);
  w.store.addUsageSample(usage(0.1, 0.1));
  const at = new Date(w.clock.ms).toISOString();
  const later = new Date(w.clock.ms + 3600_000).toISOString();
  w.store.tx(() => {
    const jobs = loadJobs(w.store);
    // Approved and to be merged, waiting for its merge turn; and one in a backoff wait after a failed attempt.
    jobs[refKey(ref("2"))] = { item: ref("2"), workspace: workspaceKey(ref("2")), branch: "scopesoup/2", failures: 0, fixRounds: 1, startedAt: at, agentSession: "agent-2", seenInTodo: true, at: { kind: "implement", run: { is: "waiting", notBefore: later }, merge: true } };
    jobs[refKey(ref("3"))] = { item: ref("3"), workspace: workspaceKey(ref("3")), branch: "scopesoup/3", failures: 1, fixRounds: 0, startedAt: at, seenInTodo: true, at: atStep("implement", { is: "waiting", notBefore: later }) };
    saveJobs(w.store, jobs);
  });
  const before = { two: structuredClone(w.job("2")), three: structuredClone(w.job("3")) };
  await w.run();
  await step(w, "1", "succeeded", { ...TRIAGE_OK, aboutOthers: [{ item: "2", questions: [], rewrite: ABOUT_REWRITE }, { item: "3", questions: [], rewrite: "Gusts in knots." }] });
  w.clock.ms += 1000;
  await w.run();
  assert.deepEqual(w.job("2"), before.two);
  assert.deepEqual(w.job("3"), before.three);
  const proposed = readProposedRewrites(w.store);
  assert.deepEqual(Object.keys(proposed).sort(), [refKey(ref("2")), refKey(ref("3"))]);
  assert.deepEqual({ ...proposed[refKey(ref("2"))], at: "" }, { askedBy: "triage of 1", from: refKey(ref("1")), original: "Wind units.", text: ABOUT_REWRITE, at: "" });
  assert.deepEqual(w.reasons("orchestrator.about_other_written"), []);
  assert.match(w.reasons("orchestrator.rewrite_proposed")[0] ?? "", /^Triage of 1 proposed a rewrite of 2's description, with no question: it waits for a person/);
  assert.equal(w.runner.requests.some((request) => request.role === "triage" && request.subject.id !== "1"), false);
  // The Item page shows it to decide (POST /api/proposed-rewrite; src/server/proposedRewrite.test.ts).
  const page = buildItemPage(loadSnapshot(w.store, new Date().toISOString()), refKey(ref("2")), new Date(w.clock.ms))!;
  assert.equal(page.proposedRewrite?.text, ABOUT_REWRITE);
  assert.equal(page.parked, undefined);
});

test("an implementor puts a question on an Item with paused work, which keeps its branch and session", async () => {
  const w = world(config(), [item("1"), item("2", { body: "Wind units." })]);
  w.store.addUsageSample(usage(0.1, 0.1));
  const at = new Date(w.clock.ms).toISOString();
  w.store.tx(() => {
    const jobs = loadJobs(w.store);
    jobs[refKey(ref("2"))] = {
      item: ref("2"), workspace: workspaceKey(ref("2")), branch: "scopesoup/2", failures: 0, fixRounds: 1, startedAt: at,
      agentSession: "agent-old", resumeWith: "Fix the rounding.", at: { kind: "parked", step: "implement", parked: { as: "escalated", reason: "The implement step failed 3 times.", at, byStep: true } }
};
    saveJobs(w.store, jobs);
  });
  await w.run();
  await step(w, "1", "succeeded", TRIAGE_OK);
  await step(w, "1", "succeeded", { ...IMPLEMENT_OK, aboutOthers: [{ item: "2", questions: [ABOUT_Q], rewrite: "An implementor's rewrite is not taken." }] });
  const job = w.job("2")!;
  assert.equal(parkedOf(job)?.as, "needs-decision");
  assert.equal(stepAt(job), "triage");
  assert.deepEqual(rewriteOf(job)?.askedBy, ["the implementor of 1"]);
  assert.equal(rewriteOf(job)?.text, "Wind units.");
  assert.deepEqual(rewriteOf(job)?.questions.map((each) => each.question), ["Knots or metres per second? (asked by the implementor of 1)"]);
  assert.deepEqual([job.agentSession, job.resumeWith, job.branch, job.fixRounds], ["agent-old", "Fix the rounding.", "scopesoup/2", 1]);
  // It had given back its workspace and claim when it parked before.
  assert.equal(w.calls.includes("release 2"), false);
});

test("a question for an Item held by a person, or with a running session, waits in the store and is written once it is free", async () => {
  const pat = { holder: { actor: { id: "p", name: "Pat" } } };
  const w = world(config({ settings: { maxParallelSessions: { value: 2, reason: "test" } } }), [item("1"), item("2", pat), item("3")]);
  w.store.addUsageSample(usage(0.1, 0.1));
  await w.run();
  assert.deepEqual(w.runner.requests.map((request) => `${request.role} ${request.subject.id}`), ["triage 1", "triage 3"]);
  w.runner.end("1", "succeeded", { ...TRIAGE_OK, aboutOthers: [{ item: "2", questions: [ABOUT_Q] }, { item: "3", questions: [{ ...ABOUT_Q, question: "Gusts too?" }] }] });
  await w.run();
  assert.equal(w.job("2"), undefined);
  assert.equal(parkedOf(w.job("3")), undefined);
  const waits = w.reasons("orchestrator.about_other_wait");
  assert.ok(waits.includes("Questions from triage of 1 wait for 2: it is held by Pat."), waits.join(" / "));
  assert.ok(waits.includes("Questions from triage of 1 wait for 3: its triage session runs."), waits.join(" / "));
  // Item 3's triage ends ready: before its implement step starts, the question is written.
  w.runner.end("3", "succeeded", TRIAGE_OK);
  await w.run();
  w.clock.ms += 1000;
  await w.run();
  assert.equal(parkedOf(w.job("3"))?.as, "needs-decision");
  assert.deepEqual(rewriteOf(w.job("3"))?.questions.map((each) => each.question), ["Gusts too? (asked by triage of 1)"]);
  assert.equal(w.runner.requests.some((request) => request.role === "implement" && request.subject.id === "3"), false);
  // Pat lets go of item 2.
  w.store.put(item("2"), "sync", new Date(w.clock.ms).toISOString());
  await w.run();
  assert.equal(parkedOf(w.job("2"))?.as, "needs-decision");
  assert.deepEqual(rewriteOf(w.job("2"))?.askedBy, ["triage of 1"]);
  assert.equal(w.store.getValue("orchestrator.aboutOthers"), "{}");
});

test("a question for a draft waits until a person approves the draft: no claim and no job on it before (#390)", async () => {
  const proposed = { backlog: true, draft: true, proposedBy: { item: ref("1"), role: "reviewer", id: "d1" } } as const;
  const w = world(config(), [item("1"), item("2", proposed)]);
  w.store.addUsageSample(usage(0.1, 0.1));
  await w.run();
  await step(w, "1", "succeeded", { ...TRIAGE_OK, aboutOthers: [{ item: "2", questions: [ABOUT_Q] }] });
  await w.run();
  assert.equal(w.job("2"), undefined);
  assert.deepEqual(w.calls.filter((call) => / 2( |$)/.test(call)), []);
  assert.deepEqual(w.reasons("orchestrator.about_other_wait"), ["Questions from triage of 1 wait for 2: it is a draft an agent proposed: it waits for a person to approve it."]);
  w.store.put(item("2", { proposedBy: proposed.proposedBy }), "sync", new Date(w.clock.ms).toISOString());
  await w.run();
  assert.equal(parkedOf(w.job("2"))?.as, "needs-decision");
  assert.deepEqual(rewriteOf(w.job("2"))?.askedBy, ["triage of 1"]);
});

test("a question about another Item that is open there, or a person answered there, is not asked again by any asker", async () => {
  // As in the trial: triage of A-9 asked about A-7, a person answered on A-7, then other triages asked the same again.
  const q = { ...ABOUT_Q, question: "Item 2 says to change only src/units.js. Should it also update test/sum.test.js?" };
  const w = world(config(), [item("1", { priority: "major" }), item("2", { body: "Rename the unit key." }), item("3", { priority: "critical" })]);
  w.store.addUsageSample(usage(0.1, 0.1));
  await w.run();
  await step(w, "3", "succeeded", { ...TRIAGE_OK, aboutOthers: [{ item: "2", questions: [q] }] });
  const parked = parkedOf(w.job("2"))!;
  assert.equal(parked.as, "needs-decision");
  assert.equal(w.reasons("orchestrator.about_other_written").length, 1);
  // Asked again while it is open there: not added.
  await step(w, "3", "succeeded", { done: false, summary: "Stopped.", aboutOthers: [{ item: "2", questions: [q] }] });
  assert.match(w.reasons("orchestrator.about_other_dropped").at(-1) ?? "", /^The implementor of 3 asked about 2 again: .* Not asked again: it is open there\.$/);
  assert.equal(w.store.getValue("orchestrator.aboutOthers") ?? "{}", "{}");
  // A person answers on Item 2 as the trial did (one answer to the parked questions, kept with the parked reason); its text is unchanged.
  const at = new Date(w.clock.ms).toISOString();
  addAnswer(w.store, { subject: ref("2"), answer: "Yes: every file that uses m.", by: "Ada", at, question: parked.reason, textHash: itemTextHash(w.store.get<WorkItem>(ref("2"))!) });
  assert.ok(releaseJob(w.store, ref("2"), "Ada", at, "Yes: every file that uses m."));
  answerInLog(w, "2", "Yes: every file that uses m.");
  await w.run();
  // Triage of 1, another asker, asks the same: it is not asked again, and Item 2 is not parked again.
  assert.equal(w.runner.requests.map((request) => `${request.role} ${request.subject.id}`).at(-1), "triage 1");
  await step(w, "1", "succeeded", { ...TRIAGE_OK, aboutOthers: [{ item: "#2", questions: [q] }] });
  assert.match(w.reasons("orchestrator.about_other_dropped").at(-1) ?? "", /^Triage of 1 asked about 2 again: .* Not asked again: a person answered it there at .* \("Yes: every file that uses m\."\)\.$/);
  assert.equal(w.store.getValue("orchestrator.aboutOthers") ?? "{}", "{}");
  assert.equal(w.reasons("orchestrator.about_other_written").length, 1);
  assert.notEqual(parkedOf(w.job("2"))?.as, "needs-decision");
});

test("a question for an Item whose change is in review waits, and does not pull it back to triage", async () => {
  // As in the trial: A-7 was built ("Next: review") when triage of A-9's question about it was written, and it went back to triage.
  const w = world(config({ rules: STAGE1, settings: { maxParallelSessions: { value: 2, reason: "test" } } }), [item("1", { priority: "major" }), item("2")]);
  w.store.addUsageSample(usage(0.1, 0.1));
  await w.run();
  assert.deepEqual(roles(w), ["triage", "triage"]);
  await step(w, "1", "succeeded", TRIAGE_OK);
  assert.deepEqual(roles(w), ["triage", "triage", "implement"]);
  // Item 1 is built in the same tick in which triage of 2 asks about it: its review session has not started yet.
  w.runner.end("1", "succeeded", IMPLEMENT_OK);
  w.runner.end("2", "succeeded", { ...TRIAGE_OK, aboutOthers: [{ item: "1", questions: [ABOUT_Q] }] });
  await w.run();
  assert.equal(parkedOf(w.job("1")), undefined);
  assert.equal(stepAt(w.job("1")!), "review");
  assert.ok(w.reasons("orchestrator.about_other_wait").some((reason) => /^Questions from triage of 2 wait for 1: its (change is in review|review session runs)\.$/.test(reason)), w.reasons("orchestrator.about_other_wait").join(" / "));
  assert.deepEqual(w.reasons("orchestrator.about_other_written"), []);
});

test("questions about an unknown or closed Item, or the asker's own, are dropped with an event", async () => {
  const w = world(config(), [item("1"), item("2", { state: "done" })]);
  w.store.addUsageSample(usage(0.1, 0.1));
  await w.run();
  await step(w, "1", "succeeded", { ...TRIAGE_OK, aboutOthers: [{ item: "99", questions: [ABOUT_Q] }, { item: "2", questions: [ABOUT_Q] }, { item: "1", questions: [ABOUT_Q] }] });
  const dropped = w.reasons("orchestrator.about_other_dropped");
  assert.equal(dropped.length, 3);
  assert.match(dropped[0]!, /asked about "99", but there is no such open Item other than its own: 1 question dropped/);
  assert.match(dropped[1]!, /asked about "2", but it is done/);
  assert.equal(w.store.getValue("orchestrator.aboutOthers") ?? "{}", "{}");
  assert.equal(stepAt(w.job("1")!), "implement");
});

test("an answer's aboutOthers: an entry with tool-call markup or without a question is dropped, and an implementor's rewrite is not read", () => {
  assert.deepEqual(asImplement({ done: true, summary: "x", aboutOthers: [{ item: "2", questions: [ABOUT_Q], rewrite: "no" }, { item: "3", questions: [] }, { item: "4", questions: [{ ...ABOUT_Q, question: "a</question>b" }] }] })?.aboutOthers, [{ item: "2", questions: [ABOUT_Q] }]);
  assert.deepEqual(asTriage({ ...TRIAGE_OK, aboutOthers: [{ item: " #5 ", questions: [], rewrite: " D " }] })?.aboutOthers, [{ item: "#5", questions: [], rewrite: "D" }]);
});

test("on GitHub the other Item's rewrite and question are posted there, the agent's text made inert", async () => {
  const w = world(config(), [ghItem("1"), ghItem("2", { body: "Wind units." })]);
  w.store.addUsageSample(usage(0.1, 0.1));
  const fake = fakeIssues("harbour/tides", [1, 2]);
  for (const issue of fake.issues.values()) issue.labels.push({ name: "scopesoup:todo" });
  const host = createGitHubHost({ token: "t", repo: "harbour/tides", apiUrl: ISSUES_API, fetchImpl: fake.fetch, allowWrites: true, conventions: true, records: fake.records.machine("laptop-a"), login: "scopesoup-bot" });
  const real = createHostActions({ host, git: async () => ({ code: 0, stdout: "", stderr: "" }), config: () => config(), store: w.store });
  const deps = w.depsFor();
  deps.actions.askQuestions = real.askQuestions;
  deps.actions.postRewrite = real.postRewrite;
  deps.actions.checkRewrite = real.checkRewrite;
  await tick(deps);
  assert.deepEqual(roles(w), ["triage"]);
  w.runner.end("1", "succeeded", { ...TRIAGE_OK, aboutOthers: [{ item: "2", questions: [{ ...ABOUT_Q, question: "Fixes #3 too? Ask @ada." }], rewrite: "Closes #4. Show knots." }] });
  await tick(deps);
  const comments = (fake.comments.get("2") ?? []).map((comment) => comment.body);
  assert.equal(comments.length, 2);
  const all = comments.join("\n");
  const zw = "​";
  assert.ok(all.includes(`F${zw}ixes #3 too? Ask @${zw}ada. (asked by triage of 1)`), all);
  assert.ok(all.includes(`C${zw}loses #4. Show knots.`), all);
  assert.ok(!/Fixes #3|@ada|Closes #4/.test(all), all);
  const parked = parkedOf(loadJobs(w.store)[ghKey("2")]);
  assert.equal(parked?.as, "needs-decision");
  assert.equal(rewritePosted(loadJobs(w.store)[ghKey("2")])?.questions.length, 1);
});

// --- a Jira project at level 2, end to end against the fake Jira: every host action is the real one ---

test("Jira at level 2: claimed in the records, a question comment answered by a person's A1: reply, implemented, merged and closed on Jira", async () => {
  const w = world(config({ level: 2, ...MERGES }));
  // The fake Jira and the host keep the world's clock.
  const jira = writable("cloud", { clock: w.clock });
  const made = await jira.write.createWork!({ title: "Tide table in metres", body: "Show metres.", verification: "The table says m.", lane: "todo" });
  w.store.put((await jira.host.work.getWork(made.work))!, "sync", new Date(w.clock.ms).toISOString());
  w.queue = fakeQueue();
  w.store.addUsageSample(usage(0.1, 0.1));
  const deps = w.depsFor();
  deps.actions = createHostActions({ host: jira.host, git: async () => ({ code: 0, stdout: "", stderr: "" }), config: () => config({ level: 2, ...MERGES }), store: w.store });
  const key = refKey(made.work);
  const sync = async (): Promise<void> => {
    const item = await jira.host.work.getWork(made.work);
    if (item) w.store.put(item, "sync", new Date(w.clock.ms).toISOString());
  };
  const claimedBy = () => jira.records.of(made.work).filter((line) => line.kind === "claimed").map((line) => line.by.machine);

  await tick(deps);
  assert.deepEqual(roles(w), ["triage"]);
  assert.deepEqual(claimedBy(), ["laptop-a"]);
  assert.equal(w.store.get<WorkItem>(made.work)?.holder?.actor.id, "scopesoup@laptop-a");

  // The triage asks: one question comment with its property, and the needs-decision label.
  w.runner.end(made.work.id, "succeeded", { ...TRIAGE_OK, questions: [{ question: "Round up or down?", options: ["up", "down"], recommendation: "down" }] });
  await tick(deps);
  assert.equal(parkedOf(loadJobs(w.store)[key])?.as, "needs-decision");
  const comments = jira.fake.comments[made.work.id] ?? [];
  assert.equal(comments.length, 1);
  assert.equal((jira.fake.commentProperties[comments[0]!.id]?.scopesoup as { kind: string }).kind, "question");
  assert.ok(jira.fake.issues.get(made.work.id)!.fields.labels?.includes("scopesoup-needs-decision"));

  // A person answers on Jira itself; the next sync reads it and the triage runs again with the answer.
  jira.fake.comments[made.work.id]!.push({ id: "99001", author: jira.person, created: "2026-11-18T10:05:00.000+0000", body: { version: 1, type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "A1: down" }] }] } });
  await sync();
  await tick(deps);
  assert.equal(parkedOf(loadJobs(w.store)[key]), undefined);
  assert.deepEqual(roles(w), ["triage", "triage"]);
  assert.equal(jira.fake.issues.get(made.work.id)!.fields.labels?.includes("scopesoup-needs-decision"), false);

  // Ready now: implemented, merged by the session at level 2, and closed on Jira with the merged property.
  const next = async (output: unknown): Promise<void> => {
    w.runner.end(made.work.id, "succeeded", output);
    await tick(deps);
    w.clock.ms += 1000;
    await tick(deps);
  };
  await next(TRIAGE_OK);
  assert.deepEqual(roles(w), ["triage", "triage", "implement"]);
  await next(IMPLEMENT_OK);
  assert.match(w.reasons("orchestrator.merged")[0] ?? "", /The implementing session merged it/);
  const closed = jira.fake.issues.get(made.work.id)!;
  assert.deepEqual([closed.fields.status?.name, closed.fields.resolution?.name], ["Done", "Done"]);
  const merged = Object.values(jira.fake.commentProperties).map((each) => each.scopesoup as { kind?: string; sha?: string }).find((each) => each?.kind === "merged");
  assert.equal(merged?.sha, HEAD);
  // The session lines went to the records, never a comment.
  assert.ok(jira.records.of(made.work).some((line) => line.kind === "session"));
  await sync();
  assert.equal(w.store.get<WorkItem>(made.work)?.state, "done");
});

test("a job a person put back in To do on the board is dropped once its session is over, with this machine's claim and workspace", async () => {
  const w = world(config({ level: 2 }), [item("1")]);
  w.claims = true;
  w.claimant = "scopesoup@here";
  w.store.addUsageSample(usage(0.1, 0.1));
  await w.run();
  assert.deepEqual(roles(w), ["triage"]);
  // The person's move (src/server/moves.ts) only marks the job; the triage session still runs.
  const jobs = loadJobs(w.store);
  pick(jobs[refKey(ref("1"))]!, "Ada", "todo");
  saveJobs(w.store, jobs);
  w.store.put(item("1", { holder: { actor: { id: "scopesoup@here", name: "here", bot: true }, until: "2099-01-01T00:00:00Z" } }), "sync", new Date(w.clock.ms).toISOString());
  await w.run();
  assert.ok(w.job("1"), "kept while its session runs");
  w.runner.end("1", "succeeded", TRIAGE_OK);
  await w.run();
  assert.equal(w.job("1"), undefined);
  assert.match(w.reasons("orchestrator.job_dropped")[0] ?? "", /Ada put 1 back in To do/);
  assert.ok(w.calls.includes("release 1"), w.calls.join("\n"));
  assert.ok(w.runner.released.includes(workspaceKey(ref("1"))));
});

// --- A person's picks on the board (#156): at any level, ending the running session at once ---

/** A job at the review step with a revision, as a person's In review leaves it (src/server/moves.ts). */
const pickedReview = (id: string, over: Record<string, unknown> = {}) => ({
  item: ref(id), workspace: workspaceKey(ref(id)), branch: `scopesoup/${id}`, failures: 0, fixRounds: 0,
  startedAt: new Date(T0).toISOString(), head: HEAD, pick: { by: "Ada", to: "in-review" as const }, at: atStep("review"), ...over
});

test("a review step a person picked runs below level 3, even at level 0 with its hidden switch paused; only Stop holds it", async () => {
  for (const level of [0, 1, 2]) {
    const w = world(config({ level }), [item("1"), item("2")]);
    w.store.addUsageSample(usage(0.1, 0.1));
    // After a start-up every switch is paused; at these levels the board shows no Review switch.
    applyControl(w.store, "pause", new Date(T0).toISOString(), "test");
    saveJobs(w.store, { [refKey(ref("1"))]: pickedReview("1"), [refKey(ref("2"))]: pickedReview("2", { pick: undefined }) });
    await w.run();
    assert.deepEqual(w.runner.requests.map((request) => `${request.role} ${request.subject.id}`), ["review 1"], `level ${level}: only the review a person asked for`);
    // Its settling clears the ask: what comes next goes as the level says.
    w.runner.end("1", "succeeded", REVIEW_OK);
    await w.run();
    assert.equal(pickedFor(w.job("1"), "in-review"), undefined);
    assert.equal(w.job("1")?.reviewedHead, HEAD);
  }
  const stopped = world(config({ level: 2 }), [item("1")]);
  stopped.store.addUsageSample(usage(0.1, 0.1));
  applyControl(stopped.store, "stop", new Date(T0).toISOString(), "test");
  saveJobs(stopped.store, { [refKey(ref("1"))]: pickedReview("1") });
  await stopped.run();
  assert.deepEqual(roles(stopped), [], "Stop in force holds it");
});

test("a person's Merge queue pick hands over only the revision the reviewer approved: the branch's head is read again", async () => {
  const picked = (over: Record<string, unknown> = {}) => pickedReview("1", { reviewedHead: HEAD, review: { verdict: "approve", findings: [] }, at: { kind: "hand-over", step: "review" }, pick: { by: "Ada", to: "merge-queue" as const }, ...over });
  const queue = fakeQueue();
  const w = world(config({ level: 4, ...MERGES }), [item("1")]);
  w.queue = queue;
  saveJobs(w.store, { [refKey(ref("1"))]: picked() });
  await w.run();
  assert.deepEqual(queue.enqueued, ["1 scopesoup/1"]);
  assert.equal(pickedFor(w.job("1"), "merge-queue"), undefined);

  // The implementor committed after the approval (its session ended by the pick): the new revision is not reviewed.
  const other = fakeQueue();
  const v = world(config({ level: 4, ...MERGES }), [item("1")]);
  v.queue = other;
  v.runner.headSha = "4".repeat(40);
  saveJobs(v.store, { [refKey(ref("1"))]: picked() });
  await v.run();
  assert.deepEqual(other.enqueued, []);
  assert.deepEqual([stepAt(v.job("1")!), pickedFor(v.job("1"), "merge-queue"), owesHandOver(v.job("1")), v.job("1")?.head], ["review", undefined, false, "4".repeat(40)]);
  assert.match(v.reasons("orchestrator.step").at(-1) ?? "", /Ada's Merge queue pick is not carried out: scopesoup\/1 is at 4444444, not at the revision the reviewer approved/);
});

test("a person's Merge queue over a running review ends that review and hands the change over: no review starts again (B8)", async () => {
  const queue = fakeQueue();
  const w = world(config({ level: 4, ...MERGES }), [item("1")]);
  w.queue = queue;
  w.store.addUsageSample(usage(0.1, 0.1));
  // A review a person asked for runs on a change the reviewer approved at this head before.
  saveJobs(w.store, { [refKey(ref("1"))]: pickedReview("1", { reviewedHead: HEAD, review: { verdict: "approve", findings: [] } }) });
  await w.run();
  assert.deepEqual(roles(w), ["review"]);
  // The person picks Merge queue on the Item page while it runs (src/server/moves.ts).
  const jobs = loadJobs(w.store);
  const key = refKey(ref("1"));
  const now = new Date(w.clock.ms).toISOString();
  const moved = applyMove(jobs, key, "merge-queue", { item: w.store.get<WorkItem>(ref("1"))!, job: jobs[key], lane: "in-review", level: 4, mergeQueueOn: true, at: w.clock.ms }, "Ada", now);
  assert.ok(moved.ok);
  assert.deepEqual([owesHandOver(jobs[key]), sessionIdOf(jobs[key])], [true, "s1"]);
  saveJobs(w.store, jobs);
  await w.run();
  await w.run();
  assert.deepEqual(roles(w), ["review"], "no review starts again");
  assert.deepEqual(queue.enqueued, ["1 scopesoup/1"]);
});

test("a person's Merge queue made while a review's start is prepared wins: no review runs, and the change is handed over", async () => {
  for (const when of ["workspace", "start"] as const) {
    const queue = fakeQueue();
    const w = world(config({ level: 4, ...MERGES }), [item("1")]);
    w.queue = queue;
    w.store.addUsageSample(usage(0.1, 0.1));
    // A review a person asked for waits to start on a change the reviewer approved at this head before.
    saveJobs(w.store, { [refKey(ref("1"))]: pickedReview("1", { reviewedHead: HEAD, review: { verdict: "approve", findings: [] } }) });
    const key = refKey(ref("1"));
    // The person picks Merge queue while the workspace is prepared, or while the runner starts the session: no session is stored yet,
    // so the pick ends none, and the job owes the hand-over.
    const pick = (): void => {
      const jobs = loadJobs(w.store);
      const now = new Date(w.clock.ms).toISOString();
      assert.ok(applyMove(jobs, key, "merge-queue", { item: w.store.get<WorkItem>(ref("1"))!, job: jobs[key], lane: "in-review", level: 4, mergeQueueOn: true, at: w.clock.ms }, "Ada", now).ok);
      saveJobs(w.store, jobs);
    };
    const take = w.runner.takeWorkspace;
    const start = w.runner.start;
    if (when === "workspace") w.runner.takeWorkspace = async (...args) => (pick(), take(...args));
    else w.runner.start = async (request) => (pick(), start(request));
    await w.run();
    w.runner.takeWorkspace = take;
    w.runner.start = start;
    // Before the start nothing starts; a session the runner started meanwhile is ended and not taken.
    if (when === "workspace") assert.deepEqual(roles(w), [], when);
    else assert.match(w.runner.stops[0] ?? "", /a person picked a state for the Item while this session started/, when);
    assert.deepEqual([sessionIdOf(w.job("1")), owesHandOver(w.job("1"))], [undefined, true], when);
    await w.run();
    assert.deepEqual(queue.enqueued, ["1 scopesoup/1"], when);
  }
});

test("a person's Merge queue on one Item made while another Item's start is prepared is not undone by that Item's start", async () => {
  const queue = fakeQueue();
  const w = world(config({ level: 4, ...MERGES, settings: { maxParallelSessions: { value: 2, reason: "test" } } }), [item("1"), item("2")]);
  w.queue = queue;
  w.store.addUsageSample(usage(0.1, 0.1));
  // Two reviews a person asked for wait to start, each on a change the reviewer approved at this head before.
  const approved = { reviewedHead: HEAD, review: { verdict: "approve" as const, findings: [] } };
  saveJobs(w.store, { [refKey(ref("1"))]: pickedReview("1", approved), [refKey(ref("2"))]: pickedReview("2", approved) });
  // While the first start's workspace is prepared, the person picks Merge queue for the other Item; the first start saves the jobs,
  // and so reads the pick in, before the other Item's start.
  const take = w.runner.takeWorkspace;
  let other: string | undefined;
  w.runner.takeWorkspace = async (target, ...rest) => {
    if (other === undefined) {
      other = target.id === "1" ? "2" : "1";
      const key = refKey(ref(other));
      const jobs = loadJobs(w.store);
      const now = new Date(w.clock.ms).toISOString();
      assert.ok(applyMove(jobs, key, "merge-queue", { item: w.store.get<WorkItem>(ref(other))!, job: jobs[key], lane: "in-review", level: 4, mergeQueueOn: true, at: w.clock.ms }, "Ada", now).ok);
      saveJobs(w.store, jobs);
    }
    return take(target, ...rest);
  };
  await w.run();
  w.runner.takeWorkspace = take;
  // The pick stands: the other Item's review does not run, and its hand-over is owed.
  assert.deepEqual(w.runner.requests.map((request) => request.subject.id), [other === "1" ? "2" : "1"]);
  assert.deepEqual([sessionIdOf(w.job(other!)), owesHandOver(w.job(other!))], [undefined, true]);
});

test("a triage a person picked runs at level 0, and its settling clears the ask", async () => {
  const w = world(config({ level: 0 }), [item("1"), item("2")]);
  w.store.addUsageSample(usage(0.1, 0.1));
  applyControl(w.store, "pause", new Date(T0).toISOString(), "test");
  const ask = { item: ref("1"), workspace: workspaceKey(ref("1")), branch: "scopesoup/1", failures: 0, fixRounds: 0, startedAt: new Date(T0).toISOString(), pick: { by: "Ada", to: "triage" as const }, at: atStep("triage") };
  saveJobs(w.store, { [refKey(ref("1"))]: ask });
  await w.run();
  assert.deepEqual(w.runner.requests.map((request) => `${request.role} ${request.subject.id}`), ["triage 1"]);
  w.runner.end("1", "succeeded", TRIAGE_OK);
  await w.run();
  assert.equal(pickedFor(w.job("1"), "triage"), undefined);
  assert.equal(stepAt(w.job("1")!), "implement");
  w.clock.ms += 60_000;
  await w.run();
  assert.equal(roles(w).length, 1, "nothing more starts on its own at level 0");
});

test("Backlog (#221): nothing starts there; a person's triage runs and the Item stays; its implement step waits for To do", async () => {
  const w = world(config(), [item("1", { backlog: true }), item("2", { backlog: true })]);
  w.store.addUsageSample(usage(0.1, 0.1));
  const report = await w.run();
  assert.deepEqual(report.started, []);
  assert.equal(report.idle, "Nothing was started because To do is empty (2 items wait in Backlog for a person to move them to To do).");
  const ask = { item: ref("1"), workspace: workspaceKey(ref("1")), branch: "scopesoup/1", failures: 0, fixRounds: 0, startedAt: new Date(T0).toISOString(), pick: { by: "Ada", to: "triage" as const }, at: atStep("triage") };
  saveJobs(w.store, { [refKey(ref("1"))]: ask });
  await w.run();
  assert.deepEqual(w.runner.requests.map((request) => `${request.role} ${request.subject.id}`), ["triage 1"]);
  w.runner.end("1", "succeeded", TRIAGE_OK);
  await w.run();
  assert.equal(stepAt(w.job("1")!), "implement");
  w.clock.ms += 60_000;
  const waits = await w.run();
  assert.equal(roles(w).length, 1, "nothing more starts while it is in Backlog");
  assert.match(waits.idle ?? "", /1 is in Backlog: it waits for a person to move it to To do before its implement step/);
  // A person moves it to To do: the implement step starts.
  w.store.put({ ...w.store.get<WorkItem>(ref("1"))!, backlog: undefined }, "sync", new Date(w.clock.ms).toISOString());
  w.clock.ms += 60_000;
  await w.run();
  assert.deepEqual(roles(w), ["triage", "implement"]);
});

test("a Triage ask taken back before it ran never starts: the job is dropped, and the Item waits in Backlog", async () => {
  const w = world(config(), [item("1", { backlog: true })]);
  w.store.addUsageSample(usage(0.1, 0.1));
  const key = refKey(ref("1"));
  const jobs: Jobs = { [key]: { item: ref("1"), workspace: workspaceKey(ref("1")), branch: "scopesoup/1", failures: 0, fixRounds: 0, startedAt: new Date(T0).toISOString(), pick: { by: "Ada", to: "triage" as const }, at: atStep("triage") } };
  const item1 = w.store.get<WorkItem>(ref("1"))!;
  const taken = takeBackTriage(jobs, key, { item: item1, job: jobs[key], lane: "backlog", level: 4, mergeQueueOn: true, at: w.clock.ms }, "Ada");
  assert.equal(taken.ok, true);
  saveJobs(w.store, jobs);
  await w.run();
  w.clock.ms += 60_000;
  const report = await w.run();
  assert.deepEqual(roles(w), []);
  assert.equal(w.job("1"), undefined);
  assert.equal(report.idle, "Nothing was started because To do is empty (1 item waits in Backlog for a person to move it to To do).");
});

test("Backlog read at a fetch (#243): a job no person put under way is dropped, not started; a person's triage there stays", async () => {
  // Another machine's person moved the Items to Backlog while this machine had their jobs waiting at triage (seen in To do before).
  const w = world(config(), [item("1", { backlog: true }), item("2", { backlog: true })]);
  w.store.addUsageSample(usage(0.1, 0.1));
  const waiting = (id: string, over: Record<string, unknown> = {}) => ({ item: ref(id), workspace: workspaceKey(ref(id)), branch: `scopesoup/${id}`, failures: 0, fixRounds: 0, startedAt: new Date(T0).toISOString(), at: atStep("triage"), ...over });
  saveJobs(w.store, { [refKey(ref("1"))]: waiting("1", { seenInTodo: true }), [refKey(ref("2"))]: waiting("2", { seenInTodo: true, pick: { by: "Ada", to: "triage" as const } }) });
  await w.run();
  assert.equal(w.job("1"), undefined, "the job on 1 is given up");
  assert.match(w.reasons("orchestrator.job_dropped")[0] ?? "", /^1 is in Backlog \(moved there on another machine\)/);
  assert.deepEqual(w.runner.requests.map((request) => `${request.role} ${request.subject.id}`), ["triage 2"], "only the person's triage runs");
});

test("Backlog (#221): a question another Item's triage asked about an Item there, answered otherwise than recommended, runs no triage there (#264)", async () => {
  const w = world(config(), [item("1", { body: "Tide table units." }), item("2", { body: "Wind units.", backlog: true })]);
  w.store.addUsageSample(usage(0.1, 0.1));
  await w.run();
  await step(w, "1", "succeeded", { ...TRIAGE_OK, aboutOthers: [{ item: "#2", questions: [ABOUT_Q] }] });
  assert.equal(parkedOf(w.job("2"))?.as, "needs-decision");
  assert.deepEqual(answerRewrite(w, "2", ["Metres per second"]), { rerun: true });
  w.clock.ms += 1000;
  await w.run();
  w.clock.ms += 60_000;
  await w.run();
  assert.equal(w.job("2"), undefined, "the job the questions made is closed");
  assert.match(w.reasons("orchestrator.job_closed").at(-1) ?? "", /^A person answered what other Items' agents asked about 2, which is in Backlog: nothing runs on it/);
  assert.ok(!w.runner.requests.some((request) => request.subject.id === "2"), "no triage of 2 in Backlog");
});

// --- Implement anyway and the implementor's model per size (#159) ---

/** A job parked by triage's verdict and overruled by a person (src/server/moves.ts): at the implement step, with Ada's ask. */
const overruled = (id: string, over: Record<string, unknown> = {}) => ({
  item: ref(id), workspace: workspaceKey(ref(id)), branch: `scopesoup/${id}`, failures: 0, fixRounds: 0,
  startedAt: new Date(T0).toISOString(), triage: { ready: false, notReadyReason: "Vague.", size: "large" as const, paths: ["src/a.ts"] }, pick: { by: "Ada", to: "implement" as const }, at: atStep("implement"), ...over
});

test("Implement anyway runs the implement step below level 2, even at level 0, with triage's notes as they are; its settling clears the ask", async () => {
  for (const level of [0, 1]) {
    const w = world(config({ level }), [item("1"), item("2")]);
    w.store.addUsageSample(usage(0.1, 0.1));
    applyControl(w.store, "pause", new Date(T0).toISOString(), "test");
    // Its text changed since its triage: a triage that is out of date is not taken again first for a person's Implement anyway.
    saveJobs(w.store, { [refKey(ref("1"))]: overruled("1", { triaged: { at: "2020-01-01T00:00:00Z", textHash: "old", title: "Item 1", body: "", verification: "", blockers: [] } }) });
    await w.run();
    assert.deepEqual(w.runner.requests.map((request) => `${request.role} ${request.subject.id}`), ["implement 1"], `level ${level}: only the step a person asked for`);
    assert.equal(pickedFor(w.job("1"), "implement"), "Ada", "kept while it runs");
    w.runner.end("1", "succeeded", IMPLEMENT_OK);
    await w.run();
    assert.equal(pickedFor(w.job("1"), "implement"), undefined, `level ${level}: settled, so what comes next goes as the level says`);
    w.clock.ms += 60_000;
    await w.run();
    assert.equal(roles(w).length, 1, "nothing more starts on its own");
  }
});

test("Backlog (#221): work a person put under way never stalls there; Implement anyway, then review findings, then the second implement runs", async () => {
  // The board moves the Item to To do at Implement anyway; this is the safety net if that edit has not been read back yet.
  const w = world(config({ level: 3 }), [item("1", { backlog: true })]);
  w.store.addUsageSample(usage(0.1, 0.1));
  saveJobs(w.store, { [refKey(ref("1"))]: overruled("1", { triage: { ...TRIAGE_OK } }) });
  await w.run();
  assert.deepEqual(roles(w), ["implement"]);
  await step(w, "1", "succeeded", IMPLEMENT_OK);
  assert.deepEqual(roles(w), ["implement", "review"]);
  assert.equal(pickedFor(w.job("1"), "implement"), undefined);
  assert.ok(w.job("1")?.head, "the first implement step left a revision");
  await step(w, "1", "succeeded", REVIEW_CHANGES);
  assert.deepEqual(roles(w), ["implement", "review", "implement"]);
});

test("Backlog (#221): a job with a revision (a person's hand-back sent back by review) goes on to implement", async () => {
  const w = world(config({ level: 3 }), [item("1", { backlog: true })]);
  w.store.addUsageSample(usage(0.1, 0.1));
  saveJobs(w.store, { [refKey(ref("1"))]: overruled("1", { pick: undefined, head: "a".repeat(40), triage: { ...TRIAGE_OK } }) });
  await w.run();
  assert.deepEqual(roles(w), ["implement"]);
});

test("the implementor's model by triage's size, and one step stronger after two send-backs by review, said in the start line", async () => {
  const roles = { implement: { model: "sonnet", modelBySize: { small: "haiku", large: "opus" } } };
  const started = async (over: Record<string, unknown>, cfg: Record<string, unknown> = { roles }) => {
    const w = world(config({ level: 3, ...cfg }), [item("1")]);
    w.store.addUsageSample(usage(0.1, 0.1));
    saveJobs(w.store, { [refKey(ref("1"))]: overruled("1", { pick: undefined, triage: { ...TRIAGE_OK }, ...over }) });
    await w.run();
    return { model: w.runner.requests[0]?.model, line: w.reasons("orchestrator.started")[0] ?? "" };
  };
  assert.equal((await started({})).model, "haiku", "small");
  assert.equal((await started({ triage: { ...TRIAGE_OK, size: "medium" } })).model, undefined, "a size left out takes the role's model");
  assert.equal((await started({ triage: undefined })).model, undefined, "no size counts as medium");
  assert.equal((await started({ triage: { ...TRIAGE_OK, size: "large" } })).model, "opus");
  // One send-back: no step-up yet. Two: haiku steps up to sonnet for the round that answers the review, and the start line says so.
  const changes = { review: { verdict: "changes" as const, findings: [] }, resumeWith: "Fix it." };
  assert.equal((await started({ ...changes, reviewSendBacks: 1, fixRounds: 1 })).model, "haiku");
  const up = await started({ ...changes, reviewSendBacks: 2, fixRounds: 2 });
  assert.equal(up.model, undefined, "sonnet is the role's own model, so nothing in its place");
  assert.match(up.line, / Stepped up to sonnet after 2 send-backs by review \(from haiku\)\.$/);
  assert.match((await started({ ...changes, reviewSendBacks: 3, fixRounds: 3 })).line, /Stepped up to sonnet after 3 send-backs/);
  // Said once: a later round on the same stepped-up model says nothing more.
  const again = await started({ ...changes, reviewSendBacks: 3, fixRounds: 3, implementModel: "sonnet" });
  assert.deepEqual([again.model, /Stepped up/.test(again.line)], [undefined, false]);
  // Not the merge turn after an approval, nor a round for an approval's `should` findings: those run on the size's model.
  assert.deepEqual([(await started({ ...changes, reviewSendBacks: 2, at: { kind: "implement", run: { is: "waiting" }, merge: true } })).model, (await started({ review: { verdict: "approve", findings: [] }, resumeWith: "Merge.", reviewSendBacks: 2, at: { kind: "implement", run: { is: "waiting" }, merge: true } })).model], ["haiku", "haiku"]);
  assert.equal((await started({ ...changes, reviewSendBacks: 2, at: { kind: "implement", run: { is: "waiting" }, shouldRound: true } })).model, "haiku");
  // The strongest has nothing above it, and an unknown name has no order: no step-up.
  assert.doesNotMatch((await started({ ...changes, reviewSendBacks: 2, triage: { ...TRIAGE_OK, size: "large" } })).line, /Stepped up/);
  const odd = await started({ ...changes, reviewSendBacks: 2 }, { roles: { implement: { model: "sonnet", modelBySize: { small: "house-model" } } } });
  assert.deepEqual([odd.model, /Stepped up/.test(odd.line)], ["house-model", false]);
  // Without modelBySize every size runs on the role's model, as before, and nothing steps up.
  const plain = await started({ ...changes, reviewSendBacks: 4 }, {});
  assert.deepEqual([plain.model, /Stepped up/.test(plain.line)], [undefined, false]);
});

test("an Item that skips triage by its size label runs on that size's model", async () => {
  const w = world(config({ level: 2, roles: { implement: { model: "sonnet", modelBySize: { small: "haiku" } } } }), [item("1", STATED_EARLY)]);
  w.store.addUsageSample(usage(0.1, 0.1));
  await w.run();
  assert.deepEqual(w.runner.requests.map((request) => [request.role, request.model]), [["implement", "haiku"]]);
  assert.equal(w.job("1")?.implementModel, "haiku");
});

test("Implement anyway lapses when a person takes the Item: after their release the level decides again", async () => {
  const w = world(config({ level: 1 }), [item("1", { holder: { actor: { id: "bo", name: "Bo" } } })]);
  w.store.addUsageSample(usage(0.1, 0.1));
  saveJobs(w.store, { [refKey(ref("1"))]: overruled("1") });
  await w.run();
  assert.deepEqual(roles(w), []);
  assert.equal(pickedFor(w.job("1"), "implement"), undefined);
  assert.match(w.reasons("orchestrator.step").at(-1) ?? "", /Ada's Implement anyway on 1 lapses: Bo holds it now/);
  w.store.put(item("1"), "sync", new Date(w.clock.ms).toISOString());
  w.clock.ms += 60_000;
  await w.run();
  assert.deepEqual(roles(w), [], "released at level 1: the implement step waits for the level");
});

test("a send-back by review is counted for the step-up; a merging failure is not", async () => {
  const w = world(config({ rules: STAGE1 }), [item("1")]);
  w.store.addUsageSample(usage(0.1, 0.1));
  await w.run();
  await step(w, "1", "succeeded", TRIAGE_OK);
  await step(w, "1", "succeeded", IMPLEMENT_OK);
  await step(w, "1", "succeeded", REVIEW_CHANGES);
  assert.deepEqual([stepAt(w.job("1")!), w.job("1")?.reviewSendBacks, w.job("1")?.fixRounds], ["implement", 1, 1]);
});

test("a pick that replaces the running step ends its session at once, as Stop does, and its result is not settled", async () => {
  const w = world(config({ level: 2 }), [item("1")]);
  w.store.addUsageSample(usage(0.1, 0.1));
  await w.run();
  w.runner.end("1", "succeeded", TRIAGE_OK);
  await w.run();
  w.clock.ms += 5_000;
  await w.run();
  assert.deepEqual(roles(w), ["triage", "implement"]);
  // The person's In review (src/server/moves.ts) over the running implementor.
  const jobs = loadJobs(w.store);
  const key = refKey(ref("1"));
  Object.assign(jobs[key]!, { head: HEAD, pick: { by: "Ada", to: "in-review" as const, ending: new Date(T0).toISOString() } });
  pickReview(jobs[key]!, false);
  saveJobs(w.store, jobs);
  await w.run();
  assert.match(w.runner.stops[0] ?? "", /^Stopped: Ada picked In review for 1 on the board: the implement session s2 is ended now/);
  const event = w.events("orchestrator.stopped").at(-1);
  assert.deepEqual([event?.subject, (event?.data as Record<string, unknown>).by, (event?.data as Record<string, unknown>).session], [key, "Ada", "s2"]);
  await w.run();
  // The ended implementor is not settled (no failure counted, no build); the review the person asked for starts.
  assert.deepEqual(roles(w), ["triage", "implement", "review"]);
  assert.equal(w.job("1")?.failures, 0);
  assert.equal(w.job("1")?.pick?.ending, undefined);
});

test("another change to the job while its session starts (an answer, not a pick) is kept, and so is the session", async () => {
  const w = world(config({ level: 2 }), [item("1")]);
  w.store.addUsageSample(usage(0.1, 0.1));
  await w.run();
  w.runner.end("1", "succeeded", TRIAGE_OK);
  await w.run();
  w.clock.ms += 5_000;
  const key = refKey(ref("1"));
  const start = w.runner.start;
  // The server writes to the job while the runner starts the session (it awaits a setup): not a pick.
  w.runner.start = async (request) => {
    const session = await start(request);
    const jobs = loadJobs(w.store);
    jobs[key]!.reviewSendBacks = 1;
    saveJobs(w.store, jobs);
    return session;
  };
  await w.run();
  w.runner.start = start;
  assert.deepEqual(roles(w), ["triage", "implement"]);
  assert.deepEqual(w.runner.stops, []);
  assert.equal(sessionIdOf(w.job("1")), "s2");
  assert.equal(w.job("1")?.reviewSendBacks, 1);
});

test("a pick made while the tick prepares a session's start wins: nothing starts, and the pick is carried out", async () => {
  const w = world(config({ level: 2 }), [item("1")]);
  w.store.addUsageSample(usage(0.1, 0.1));
  await w.run();
  w.runner.end("1", "succeeded", TRIAGE_OK);
  await w.run();
  w.clock.ms += 5_000;
  const key = refKey(ref("1"));
  const take = w.runner.takeWorkspace;
  // The person's Backlog arrives while the implement step's workspace is prepared.
  w.runner.takeWorkspace = async (...args) => {
    const jobs = loadJobs(w.store);
    if (jobs[key]) pick(jobs[key], "Ada", "todo");
    saveJobs(w.store, jobs);
    return take(...args);
  };
  await w.run();
  assert.deepEqual(roles(w), ["triage"]);
  w.runner.takeWorkspace = take;
  await w.run();
  // Dropped, and started again from triage, as Backlog says.
  assert.deepEqual(roles(w), ["triage", "triage"]);
  assert.match(w.reasons("orchestrator.job_dropped")[0] ?? "", /Ada put 1 back in To do/);
});

test("a session a pick could not end is waited for 2 minutes, then the job goes on as the pick left it, with an event", async () => {
  const w = world(config({ level: 2 }), [item("1")]);
  w.store.addUsageSample(usage(0.1, 0.1));
  await w.run();
  const key = refKey(ref("1"));
  // The process does not go: the runner tells it to stop, and it stays.
  w.runner.stopFor = () => 0;
  const jobs = loadJobs(w.store);
  Object.assign(jobs[key]!, { pick: { by: "Ada", to: "todo" as const, ending: new Date(w.clock.ms).toISOString() } });
  saveJobs(w.store, jobs);
  await w.run();
  assert.ok(w.job("1")?.pick?.ending, "waited for");
  w.clock.ms += 3 * 60_000;
  await w.run();
  assert.match(w.reasons("orchestrator.interrupt_failed")[0] ?? "", /still there 2 minutes after Ada's pick ended it/);
  assert.match(w.reasons("orchestrator.job_dropped")[0] ?? "", /Ada put 1 back in To do/);
});

test("a claim lost while a pick waits for its session to end parks the job, and a session that never goes is still reported after 2 minutes", async () => {
  const mine = { id: "scopesoup@laptop-a", name: "scopesoup on laptop-a", bot: true };
  const w = world(config({ level: 2 }), [item("1")]);
  w.claimant = mine.id;
  w.claims = true;
  w.store.addUsageSample(usage(0.1, 0.1));
  await w.run();
  assert.deepEqual(roles(w), ["triage"]);
  const key = refKey(ref("1"));
  // The process does not go: the runner tells it to stop, and it stays.
  w.runner.stopFor = () => 0;
  const jobs = loadJobs(w.store);
  Object.assign(jobs[key]!, { pick: { by: "Ada", to: "triage" as const, ending: new Date(w.clock.ms).toISOString() } });
  saveJobs(w.store, jobs);
  // The claim is lost at its renewal while the pick waits for the session to go: the job parks.
  w.store.put(item("1", { holder: { actor: mine, until: new Date(w.clock.ms + 50 * 60_000).toISOString() } }), "sync", new Date(w.clock.ms).toISOString());
  w.claim = { won: false, why: "scopesoup on laptop-b claimed it first" };
  await w.run();
  assert.equal(parkedOf(w.job("1"))?.as, "escalated");
  w.clock.ms += 3 * 60_000;
  await w.run();
  assert.match(w.reasons("orchestrator.interrupt_failed")[0] ?? "", /still there 2 minutes after Ada's pick ended it/);
  // The park settled the pick's step: once the wait is over, nothing of the pick is left.
  assert.equal(w.job("1")?.pick, undefined);
  assert.equal(parkedOf(w.job("1"))?.as, "escalated");
});

test("an implementor that merged untold, its session over before a person's Triage pick reached it, is escalated: the pick does not hide the merge (#485)", async () => {
  const w = world(config({ level: 3 }), [item("1")]);
  w.runner.commitsAhead = async () => 0;
  w.store.addUsageSample(usage(0.1, 0.1));
  await w.run();
  await step(w, "1", "succeeded", TRIAGE_OK);
  assert.deepEqual(roles(w), ["triage", "implement"]);
  w.runner.main = MAIN_MERGED; // it merged on its own, against its instructions
  w.runner.end("1", "succeeded", { ...IMPLEMENT_OK, mergedAs: MAIN_MERGED });
  const jobs = loadJobs(w.store);
  Object.assign(jobs[refKey(ref("1"))]!, { pick: { by: "Ada", to: "triage" as const, ending: new Date(w.clock.ms).toISOString() } });
  saveJobs(w.store, jobs);
  await w.run();
  assert.match(w.reasons("orchestrator.result_dropped")[0] ?? "", /Ada picked Triage for 1 on the board: the result of its implement session \S+, which had ended, is not taken/);
  assert.equal(parkedOf(w.job("1"))?.as, "escalated");
  assert.match(w.reasons("orchestrator.escalated")[0] ?? "", /merged scopesoup\/1 to main .* although its instructions said to commit and stop.*before Ada's pick of Triage reached it/);
  assert.deepEqual(roles(w), ["triage", "implement"], "no triage starts over the merge");
});

for (const [when, owed] of [["runs", false], ["runs", true], ["runs, with a Triage pick here", true], ["holds for a quick answer", false], ["holds for a quick answer", true]] as const) {
  test(`an implementor that merged untold, put back in To do on another board while it ${when}, is escalated${owed ? ", also while the log does not take the question" : ""}: the restart does not hide the merge (#651)`, async () => {
    const w = world(config({ level: 4, ...MERGES }), [item("1")]);
    w.claims = true;
    w.claimant = "scopesoup@laptop-a";
    w.queue = fakeQueue();
    w.runner.commitsAhead = async () => 0;
    w.store.addUsageSample(usage(0.1, 0.1));
    await w.run();
    await step(w, "1", "succeeded", TRIAGE_OK);
    w.runner.main = MAIN_MERGED; // it merged on its own, against its instructions
    if (when !== "holds for a quick answer") w.runner.end("1", "succeeded", { ...IMPLEMENT_OK, mergedAs: MAIN_MERGED });
    else {
      await step(w, "1", "succeeded", BLOCKED);
      assert.equal(keepsOf(w.job("1"))?.is, "holding");
      answerInLog(w, "1", "Put back in To do");
    }
    const read = w.store.get<WorkItem>(ref("1"))!;
    w.store.put({ ...read, log: [...(read.log ?? []), { at: new Date(w.clock.ms).toISOString(), by: { who: "mira", machine: "laptop-b", agent: false }, kind: "edited", fields: { changed: ["work"], restart: "todo", after: workLines(read.log ?? []), via: "Put back in To do" } }] }, "sync", new Date(w.clock.ms).toISOString());
    if (when === "runs, with a Triage pick here") {
      const jobs = loadJobs(w.store);
      Object.assign(jobs[refKey(ref("1"))]!, { pick: { by: "Ada", to: "triage" as const, ending: new Date(w.clock.ms).toISOString() } });
      saveJobs(w.store, jobs);
    }
    if (owed) w.logFails = { kind: "question", error: new WriteLater("the remote did not answer"), tries: 0 };
    for (let n = 0; n < 6; n++) {
      if (n === 3) {
        if (owed) assert.ok(w.logFails!.tries > 0);
        delete w.logFails;
        // The claim renewed for the owed line, as the host shows it once it is read back.
        w.store.put({ ...w.store.get<WorkItem>(ref("1"))!, holder: { actor: { id: "scopesoup@laptop-a", name: "scopesoup on laptop-a", bot: true }, until: new Date(w.clock.ms + 120 * 60_000).toISOString() } }, "sync", new Date(w.clock.ms).toISOString());
      }
      await w.run();
      w.clock.ms += 1000;
    }
    assert.equal(parkedOf(w.job("1"))?.as, "escalated");
    assert.ok(w.lines.some((line) => line.startsWith("1 question") && line.includes("although its instructions said to commit and stop")), "a person is asked in the log");
    assert.equal(keepsOf(w.job("1")), undefined);
    assert.match(w.reasons("orchestrator.escalated").join(" "), /merged scopesoup\/1 to main .* although its instructions said to commit and stop.*pick of (To do or Triage on another board|Triage) reached it/);
    assert.deepEqual(roles(w), ["triage", "implement"], "no triage starts over the merge");
  });
}

test("meta branch: a handed-over change a person merged is logged as merged and the Item is closed", async () => {
  const w = await handedOver();
  w.closesItself = true;
  await w.run();
  assert.equal(w.closes.length, 0);
  w.runner.main = MAIN_MERGED;
  await w.run();
  assert.deepEqual(w.closes, [`1 ${HEAD} -`]);
  assert.match(w.calls.join("\n"), /appendLog 1 merged/);
  assert.equal(w.events("orchestrator.item_closed").length, 1);
  await w.run();
  assert.equal(w.closes.length, 1);
});

test("an escalated hand-over whose branch head is still the base is no merge: the Item is not closed (#268)", async () => {
  // The implementor said done with no commit; reading main failed, so it parked for a person before the base was compared. Now the
  // head is main's own commit, which main contains: that is no work done, not a person's merge.
  const w = world(config({ level: 2 }), [item("1")]);
  w.closesItself = true;
  w.store.addUsageSample(usage(0.1, 0.1));
  const key = refKey(ref("1"));
  const parked = (over: Partial<Job>): Job => ({
    item: ref("1"), workspace: workspaceKey(ref("1")), branch: "scopesoup/1", failures: 0, fixRounds: 0, startedAt: new Date(T0).toISOString(), ...over,
    at: { kind: "parked", step: "implement", parked: { as: "escalated", reason: "Could not read whether main contains it.", at: new Date(T0).toISOString(), retry: "hand-over" } },
  });
  w.runner.main = MAIN_START;
  w.runner.headSha = MAIN_START;
  saveJobs(w.store, { [key]: parked({ base: MAIN_START }) });
  await w.run();
  assert.equal(w.closes.length, 0);
  assert.equal(parkedOf(w.job("1"))?.as, "escalated");
  // With a commit over the base that main holds now, a person merged it: done.
  w.runner.headSha = HEAD;
  w.runner.main = MAIN_MERGED;
  await w.run();
  assert.deepEqual(w.closes, [`1 ${HEAD} -`]);
});

/** A commit graph for the fake runner, by each commit's parents: `contains` and `mergeBase` read it. */
function commitGraph(w: World, parents: Record<string, string[]>): void {
  const ancestors = (sha: string): Set<string> => {
    const seen = new Set<string>();
    const todo = [sha];
    while (todo.length > 0) {
      const at = todo.pop()!;
      if (seen.has(at)) continue;
      seen.add(at);
      todo.push(...(parents[at] ?? []));
    }
    return seen;
  };
  w.runner.contains = async (_branch, ancestor, descendant) => ancestors(descendant).has(ancestor);
  w.runner.mergeBase = async (_branch, a, b) => {
    const common = [...ancestors(a)].filter((sha) => ancestors(b).has(sha));
    return common.find((sha) => !common.some((other) => other !== sha && ancestors(other).has(sha))) ?? null;
  };
}

test("a hand-back reviewed at R whose change reaches main rebased, as H, is a person's merge: the Item closes, nobody is asked (#334)", async () => {
  // R is the hand-back's head, on MAIN_START. Main moves on (M1); the person rebases the branch onto it (H) and fast-forwards main to H.
  const R = "5".repeat(40);
  const M1 = "6".repeat(40);
  const H = "7".repeat(40);
  const handback: LogRecord = { at: new Date(T0).toISOString(), by: { who: "Ada", agent: false }, kind: "revision", fields: { sha: R, branch: "scopesoup/1", handback: true } };
  const w = world(config(QUEUE), [item("1", { log: [handback] })]);
  w.queue = fakeQueue();
  w.closesItself = true;
  commitGraph(w, { [R]: [MAIN_START], [M1]: [MAIN_START], [H]: [M1] });
  w.runner.headSha = R;
  w.store.setValue(KEYS.mergeQueue, "paused");
  w.store.addUsageSample(usage(0.1, 0.1));
  await w.run();
  assert.equal(w.reasons("orchestrator.handback").length, 1);
  assert.equal(w.job("1")?.base, MAIN_START, "the hand-back's base is where its branch left main");
  w.clock.ms += 60_000;
  await w.run();
  assert.equal(w.runner.requests.at(-1)?.role, "review");
  await step(w, "1", "succeeded", REVIEW_OK);
  assert.equal(w.job("1")?.reviewedHead, R);
  // Main moves on without the change, and the branch is still at R: no merge.
  w.runner.main = M1;
  await w.run();
  assert.equal(w.closes.length, 0);
  // The person rebases it and fast-forwards main: merged, as H.
  w.runner.headSha = H;
  w.runner.main = H;
  await w.run();
  assert.deepEqual(w.closes, [`1 ${H} -`]);
  assert.deepEqual(w.calls.filter((call) => call.startsWith("answerTurn")), []);
});

test("an implement start whose read of main failed gets its base when the session ends: a rebased merge closes the Item (#334)", async () => {
  const M1 = "6".repeat(40);
  const H = "7".repeat(40);
  const w = world(config(QUEUE), [item("1")]);
  w.queue = fakeQueue();
  w.closesItself = true;
  commitGraph(w, { [HEAD]: [MAIN_START], [M1]: [MAIN_START], [H]: [M1] });
  const fetchMain = w.runner.fetchMain.bind(w.runner);
  let unreadable = false;
  w.runner.fetchMain = async (branch) => {
    if (unreadable) throw new Error("the remote did not answer");
    return fetchMain(branch);
  };
  // Nor did the runner read main for the start.
  const start = w.runner.start.bind(w.runner);
  w.runner.start = async (request) => {
    const session = await start(request);
    if (unreadable) delete session.mainAtStart;
    return session;
  };
  w.store.setValue(KEYS.mergeQueue, "paused");
  w.store.addUsageSample(usage(0.1, 0.1));
  await w.run();
  unreadable = true;
  await step(w, "1", "succeeded", TRIAGE_OK);
  assert.equal(w.runner.requests.at(-1)?.role, "implement");
  assert.equal(w.job("1")?.base, undefined, "main could not be read when the implement session started");
  unreadable = false;
  await step(w, "1", "succeeded", IMPLEMENT_OK);
  assert.equal(w.job("1")?.base, MAIN_START);
  await step(w, "1", "succeeded", REVIEW_OK);
  assert.equal(w.job("1")?.reviewedHead, HEAD);
  w.runner.headSha = H;
  w.runner.main = H;
  await w.run();
  assert.deepEqual(w.closes, [`1 ${H} -`]);
});

test("a job with no base whose branch never reached main is no merge, whatever main holds (#334)", async () => {
  // As after an implement start whose read of main failed: no base, the reviewed revision R. Main moves on; the branch does not reach it.
  const R = "5".repeat(40);
  const M1 = "6".repeat(40);
  const w = world(config({ level: 2 }), [item("1")]);
  w.closesItself = true;
  commitGraph(w, { [R]: [MAIN_START], [M1]: [MAIN_START] });
  w.runner.headSha = R;
  w.runner.main = M1;
  const key = refKey(ref("1"));
  saveJobs(w.store, { [key]: {
    item: ref("1"), workspace: workspaceKey(ref("1")), branch: "scopesoup/1", failures: 0, fixRounds: 0, startedAt: new Date(T0).toISOString(), head: R, reviewedHead: R,
    at: { kind: "parked", step: "implement", parked: { as: "handed-over", reason: "Pull request opened.", at: new Date(T0).toISOString() } },
  } });
  await w.run();
  assert.equal(w.closes.length, 0);
  // The branch rebuilt here still at main's own commit is no merge either (#299).
  w.runner.headSha = MAIN_START;
  await w.run();
  assert.equal(w.closes.length, 0);
  assert.equal(parkedOf(w.job("1"))?.as, "handed-over");
});

test("GitHub: a handed-over change a person merged is left to the host to close", async () => {
  const w = await handedOver();
  w.runner.main = MAIN_MERGED;
  await w.run();
  assert.equal(w.closes.length, 0);
});

// --- Pacing and the waiting caps (#223) ---

const CEILING_4 = { maxParallelSessions: { value: 4, reason: "test" } };

test("the pace: under the pace line up to the ceiling starts; close to it fewer start, and the Usage tab is told how many and why", async () => {
  // 5-hour window: 3 h of 5 gone, the line by a 20-minute session's end is 0.8 * 200/300 = 53 %. A session's default use is 5 %.
  const room = world(config({ settings: CEILING_4 }), [item("1"), item("2"), item("3"), item("4"), item("5")]);
  room.store.addUsageSample(usage(0.1, 0.1));
  assert.equal((await room.run()).started.length, 4);
  const roomy = readPacing(room.store)!;
  assert.deepEqual([roomy.running, roomy.ceiling, roomy.cap, roomy.why], [{ triage: 4, implement: 0, review: 0 }, 4, 4, "the ceiling is 4 sessions"]);

  // 45 % used: the first starts (nothing ran: the kick), a second would end over the line.
  const tight = world(config({ settings: CEILING_4 }), [item("1"), item("2"), item("3")]);
  tight.store.addUsageSample(usage(0.45, 0.1));
  assert.equal((await tight.run()).started.length, 1);
  const state = readPacing(tight.store)!;
  assert.deepEqual([state.cap, state.ceiling], [1, 4]);
  assert.match(state.why, /^the 5-hour window is at 45 %; one more session would put it at about 55 % by .*, over its pace line \(53 % then\)$/);
  // Nothing more starts in the next tick, and the status line says the pace holds it.
  const again = await tight.run();
  assert.equal(again.started.length, 0);
  assert.match(again.idle ?? "", /1 session is running; no more sessions start for now: the 5-hour window is at 45 %/);
  // The board's snapshot carries the hold (one source with the Usage tab), and the ceiling's stop is no hold.
  assert.deepEqual(loadSnapshot(tight.store, new Date().toISOString()).paced, { window: "five_hour" });
  assert.equal(loadSnapshot(room.store, new Date().toISOString()).paced, undefined);
  // A higher budget raises the line: a second starts.
  const fast = world(config({ settings: CEILING_4 }), [item("1"), item("2"), item("3")]);
  fast.machine = memoryMachine({ five_hour: 1.5, seven_day: 0.8 }).project("p");
  fast.store.addUsageSample(usage(0.45, 0.1));
  assert.equal((await fast.run()).started.length, 3);
});

test("one pace for the machine (#384): the tick tells the others what runs here, and counts what runs in the other projects", async () => {
  const machine = memoryMachine();
  // Alone at 45 % of the 5-hour window, one session fits (the test above).
  const here = world(config({ settings: CEILING_4 }), [item("1"), item("2")]);
  here.machine = machine.project("here");
  here.store.addUsageSample(usage(0.45, 0.1));
  // When the runner is asked to start the session, the machine already counts it: another project's tick meanwhile sees it.
  const told: unknown[] = [];
  const start = here.runner.start.bind(here.runner);
  here.runner.start = async (request) => {
    told.push(machine.shares.get("here")?.running.map((each) => each.role));
    return start(request);
  };
  assert.equal((await here.run()).started.length, 1);
  assert.deepEqual(told, [["triage"]]);
  assert.deepEqual(machine.shares.get("here")?.running.map((each) => each.role), ["triage"], "the running session is on the machine's store");
  // Another project at the same reading: that session runs on the machine, so nothing more fits there.
  const other = world(config({ settings: CEILING_4 }), [item("1"), item("2")]);
  other.machine = machine.project("other");
  other.store.addUsageSample(usage(0.45, 0.1));
  const report = await other.run();
  assert.equal(report.started.length, 0);
  assert.match(report.idle ?? "", /no more sessions start for now: the 5-hour window is at 45 %/);
  // An idle project with no reading of its own paces on the other project's: no probe while the machine has a reading.
  const fresh = world(config({ settings: CEILING_4 }), [item("1")]);
  fresh.machine = machine.project("fresh");
  assert.equal((await fresh.run()).started.length, 0);
});

test("the pace: a role's expected use is the median of its recent sessions as the readings attribute them", async () => {
  // Three finished triages that each used 10 % of the 5-hour window in 20 minutes: a triage is expected to use 10 %, not 5 %.
  const w = world(config({ settings: CEILING_4 }), [item("1"), item("2"), item("3")]);
  for (let n = 0; n < 3; n++) {
    const start = T0 - (3 - n) * 3600_000;
    w.store.put<Session>({ ref: { host: "scopesoup", kind: "session", id: `old-${n}` }, role: "triage", subject: { host: "fake", kind: "work", id: "9" }, status: "succeeded", attempt: 1, startedAt: new Date(start).toISOString(), finishedAt: new Date(start + 20 * 60_000).toISOString() }, "test", new Date(T0).toISOString());
    w.store.addUsageSample({ at: new Date(start - 60_000).toISOString(), status: "allowed", windows: [{ kind: "five_hour", utilization: 0.05 + n * 0.1, resetsAt: new Date(T0 + 2 * 3600_000).toISOString() }] });
    w.store.addUsageSample({ at: new Date(start + 21 * 60_000).toISOString(), status: "allowed", windows: [{ kind: "five_hour", utilization: 0.15 + n * 0.1, resetsAt: new Date(T0 + 2 * 3600_000).toISOString() }] });
  }
  // 30 % used now: with the default 5 % three more would fit beside the kick; at 10 % each, 0.3 + 0.1 + 0.1 = 50 % fits and a third does not.
  w.store.addUsageSample(usage(0.3, 0.1));
  assert.equal((await w.run()).started.length, 2);
});

test("the gates follow what an Item waits for: a cap is said before the slots, and a paused role's timer keeps no slot (#542)", async () => {
  const draft = (n: number) => ({ title: `Draft ${n}`, description: `Something ${n}.`, verification: "It works." });
  const full = world(config({ settings: { maxParallelSessions: { value: 1, reason: "test" } } }), [item("1"), item("2")]);
  full.store.addUsageSample(usage(0.1, 0.1));
  await full.run();
  putDraftItems(full.store, { host: "fake", kind: "work", id: "8" }, "reviewer", [draft(1), draft(2)], "test", new Date(T0).toISOString());
  // The slot is in use too, but a free one would not start item 2.
  assert.equal((await full.run()).idle, "Nothing was started because 1 session is running; new triage waits: 2 things wait for you (it starts below 2).");

  const w = world(config({ settings: { maxParallelSessions: { value: 1, reason: "test" } } }), [item("1"), item("2")]);
  w.store.addUsageSample(usage(0.1, 0.1));
  const at = new Date(w.clock.ms).toISOString();
  w.store.tx(() => {
    const jobs = loadJobs(w.store);
    jobs[refKey(ref("2"))] = { item: ref("2"), workspace: workspaceKey(ref("2")), branch: "scopesoup/2", failures: 1, fixRounds: 0, startedAt: at, seenInTodo: true, at: atStep("implement", { is: "waiting", notBefore: new Date(w.clock.ms + 1000).toISOString() }) };
    saveJobs(w.store, jobs);
  });
  // With implementors on, the one slot is kept for item 2.
  assert.match((await w.run()).idle ?? "", /the free slot is kept for the next step of work under way/);
  applyControl(w.store, "implement.pause", at, "test");
  assert.deepEqual((await w.run()).started.map((entry) => `${entry.role} ${entry.item}`), ["triage fake:work:1"]);
});

test("a claim lost during the tick frees the slot kept for a step that the same files hold from then on (#542)", async () => {
  const w = world(config({ level: 3, machineName: "laptop-a", settings: { maxParallelSessions: { value: 1, reason: "test" } } }), [item("1"), item("2"), item("3")]);
  w.claims = true;
  w.claimant = "scopesoup@laptop-a";
  w.store.addUsageSample(usage(0.1, 0.1));
  const at = new Date(w.clock.ms).toISOString();
  const waiting = (id: string, notBefore?: string): Job => ({
    item: ref(id), workspace: workspaceKey(ref(id)), branch: `scopesoup/${id}`, failures: 0, fixRounds: 0, startedAt: at, seenInTodo: true,
    triage: { ready: true, size: "small", paths: ["src/core"] }, at: atStep("implement", notBefore ? { is: "waiting", notBefore } : undefined),
  });
  w.store.tx(() => saveJobs(w.store, { ...loadJobs(w.store), [refKey(ref("1"))]: waiting("1"), [refKey(ref("2"))]: waiting("2", new Date(w.clock.ms + 1000).toISOString()) }));
  // laptop-b wins item 1 when this machine asks for it first; the claim after that is won here.
  w.claim = { won: false, why: "held by scopesoup on laptop-b" };
  w.onClaim = () => {
    w.onClaim = () => { w.claim = { won: true }; };
    w.store.put<WorkItem>({
      ...w.store.get<WorkItem>(ref("1"))!, holder: { actor: { id: "scopesoup@laptop-b", name: "scopesoup on laptop-b", bot: true }, until: new Date(w.clock.ms + 3600_000).toISOString() },
      log: [{ at: new Date(w.clock.ms - 60_000).toISOString(), by: { who: "scopesoup", machine: "laptop-b", agent: true }, kind: "session", fields: { role: "triage", ready: true, paths: ["src/core"] } }],
    }, "sync", at);
  };
  // Item 2's timer ends in a second, but item 1 holds its files now: the slot goes to new work.
  assert.deepEqual((await w.run()).started.map((entry) => `${entry.role} ${entry.item}`), ["triage fake:work:3"]);
});

test("the waiting caps: new triage stops while 2 things wait for a person, new work at 5; work under way goes on", async () => {
  const draft = (n: number) => ({ title: `Draft ${n}`, description: `Something ${n}.`, verification: "It works." });
  const w = world(config({ settings: CEILING_4 }), [item("1"), item("2")]);
  w.store.addUsageSample(usage(0.1, 0.1));
  putDraftItems(w.store, { host: "fake", kind: "work", id: "8" }, "reviewer", [draft(1), draft(2)], "test", new Date(T0).toISOString());
  const held = await w.run();
  assert.equal(held.started.length, 0);
  assert.match(held.idle ?? "", /new triage waits: 2 things wait for you \(it starts below 2\)/);
  assert.deepEqual([readPacing(w.store)?.waiting, readPacing(w.store)?.waits], [2, ["new triage waits: 2 things wait for you (it starts below 2)"]]);

  // Under the caps triage and the first implement step go on.
  const one = world(config({ settings: CEILING_4 }), [item("1")]);
  one.store.addUsageSample(usage(0.1, 0.1));
  putDraftItems(one.store, { host: "fake", kind: "work", id: "8" }, "reviewer", [draft(1)], "test", new Date(T0).toISOString());
  await one.run();
  await step(one, "1", "succeeded", TRIAGE_OK);
  // Item 1's first implement step started (1 waiting is under 5). Five drafts now: no first implement step of a new Item starts.
  assert.deepEqual(one.runner.requests.map((request) => request.role), ["triage", "implement"]);

  const work = world(config({ settings: { ...CEILING_4, waitingCapTriage: { value: 5, reason: "test" } } }), [item("1")]);
  work.store.addUsageSample(usage(0.1, 0.1));
  await work.run();
  putDraftItems(work.store, { host: "fake", kind: "work", id: "8" }, "reviewer", [1, 2, 3, 4, 5].map(draft), "test", new Date(T0).toISOString());
  const waits = await step(work, "1", "succeeded", TRIAGE_OK);
  assert.deepEqual(work.runner.requests.map((request) => request.role), ["triage"]);
  assert.match(waits.idle ?? "", /new work waits: 5 things wait for you \(it starts below 5\)/);
  // A size label skips triage, which is new work too.
  const sized = world(config({ settings: { ...CEILING_4, waitingCapTriage: { value: 5, reason: "test" } } }), [item("1", { labels: ["size:small"] })]);
  sized.store.addUsageSample(usage(0.1, 0.1));
  putDraftItems(sized.store, { host: "fake", kind: "work", id: "8" }, "reviewer", [1, 2, 3, 4, 5].map(draft), "test", new Date(T0).toISOString());
  assert.equal((await sized.run()).started.length, 0);

  // Work under way goes on: review's findings go back to the implementor with 5 things waiting.
  const under = world(config({ rules: STAGE1 }), [item("1")]);
  under.store.addUsageSample(usage(0.1, 0.1));
  await under.run();
  await step(under, "1", "succeeded", TRIAGE_OK);
  await step(under, "1", "succeeded", IMPLEMENT_OK);
  putDraftItems(under.store, { host: "fake", kind: "work", id: "8" }, "reviewer", [1, 2, 3, 4, 5].map(draft), "test", new Date(T0).toISOString());
  await step(under, "1", "succeeded", REVIEW_CHANGES);
  assert.deepEqual(under.runner.requests.map((request) => request.role), ["triage", "implement", "review", "implement"]);
});

test("on GitHub a failing push posts no question: nothing to answer, the board shows it, and the push is tried again on its own (#271)", async () => {
  const { w, fake, deps } = await questionWorld();
  w.claims = true;
  w.claimant = "scopesoup@laptop-a";
  w.runner.saveFails = true;
  w.runner.end("1", "succeeded", { ...TRIAGE_OK, questions: [{ question: "Round up or down?", options: ["up", "down"], recommendation: "down" }] });
  await tick(deps);
  const comments = fake.comments.get("1")!.length;
  w.clock.ms += 11 * 60_000;
  await tick(deps);
  w.clock.ms += 10 * 60_000 + 1000;
  await tick(deps);
  assert.equal(fake.comments.get("1")!.length, comments, "no comment for the push");
  assert.equal(w.events("orchestrator.push_stuck").length, 1);
  w.runner.saveFails = false;
  w.clock.ms += 10 * 60_000 + 1000;
  await tick(deps);
  assert.equal(loadJobs(w.store)[ghKey("1")]?.unpushed, undefined);
});

test("a wait rebuilt from the log over work only this clone has is pushed before its claim goes (#271)", async () => {
  const soup = { who: "scopesoup", machine: "laptop-a", agent: true };
  const asked = { at: new Date(T0).toISOString(), by: soup, kind: "question", fields: { question: "Metres?", parked: "needs-decision", set: `1@${new Date(T0).toISOString()}` } };
  const w = world(config(), [item("1", { log: [asked], openQuestions: [{ at: asked.at, by: soup, question: "Metres?", options: [] }] })]);
  w.claims = true;
  w.claimant = "scopesoup@laptop-a";
  w.runner.aheadOfRemote = true;
  w.runner.saveFails = true;
  await w.run();
  assert.equal(parkedOf(w.job("1"))?.as, "needs-decision");
  assert.match(w.reasons("orchestrator.push_owed")[0] ?? "", /found only here/);
  assert.ok(pushFailing(w.job("1")), "its push was tried, and is owed");
  w.runner.saveFails = false;
  w.clock.ms += 1000;
  await w.run();
  assert.equal(w.job("1")?.unpushed, undefined);
  assert.deepEqual(w.runner.saved.slice(-1), ["push scopesoup/1"]);
});

test("a closed Item keeps no job, claim or worktree: a failed push at close is owed on a list and pushed by retryOwedPushes (#271)", async () => {
  for (const state of ["done", "abandoned"] as const) {
    const w = world(config(), [item("1", { state, holder: { actor: { id: "scopesoup@laptop-a", name: "scopesoup on laptop-a", bot: true }, until: new Date(T0 + 100 * 60_000).toISOString() } })]);
    w.claims = true;
    w.claimant = "scopesoup@laptop-a";
    saveJobs(w.store, { [refKey(ref("1"))]: pickedReview("1", { head: HEAD, at: atStep("review") }) });
    const judged: string[] = [];
    w.runner.clearBranches = async (closed) => {
      judged.push(...closed.map((each) => each.branch));
      return { deleted: [], kept: closed.map((each) => each.branch), ...(state === "abandoned" ? { ahead: Object.fromEntries(closed.map((each) => [each.branch, 2])) } : {}) };
    };
    // The question is read back into the store, as on the meta branch: the closed-branch sweep later in the tick does not ask again.
    w.readBack = async (target) => {
      if (target.id === "1" && state === "abandoned") w.store.put({ ...w.store.get<WorkItem>(ref("1"))!, log: branchLog("1") }, "sync", new Date(w.clock.ms).toISOString());
    };
    w.runner.saveFails = true;
    await w.run();
    // The job, its claim and its worktree go at once, whatever the push did.
    assert.equal(w.job("1"), undefined, state);
    assert.ok(w.calls.some((call) => call.startsWith("release 1")), "the claim goes");
    assert.ok(w.runner.released.some((each) => each.startsWith(workspaceKey(ref("1")))), "the worktree goes");
    if (state === "abandoned") {
      // Nothing of an abandoned Item's is pushed; its branch with work not on main is kept and asked about (#342).
      assert.deepEqual(w.runner.deleted, [], "kept until a person answers");
      assert.deepEqual(readOwedPushes(w.store), []);
      assert.equal(w.lines.filter((line) => line.startsWith("1 question ")).length, 1);
      continue;
    }
    // Done, and the push failed: the branch stays here, owed on the list, which the board shows; it is not judged or cleared.
    assert.deepEqual(readOwedPushes(w.store).map((each) => [each.item, each.branch]), [[refKey(ref("1")), "scopesoup/1"]]);
    assert.match(w.reasons("orchestrator.push_owed")[0] ?? "", /could not be pushed: The commit was refused: the pre-commit hook failed/);
    assert.deepEqual(w.runner.deleted, []);
    // retryOwedPushes tried it again at once (this run's first try): still failing, the board shows it.
    assert.match(buildBoard(loadSnapshot(w.store, new Date(w.clock.ms).toISOString()), new Date(w.clock.ms)).owedPushes?.[0]?.branch ?? "", /scopesoup\/1/);
    // retryOwedPushes, every 30 minutes, pushes it, and the entry goes.
    w.runner.saveFails = false;
    w.clock.ms += 31 * 60_000;
    await w.run();
    assert.ok(w.runner.saved.includes("push scopesoup/1"));
    assert.deepEqual(readOwedPushes(w.store), []);
    assert.match(w.reasons("orchestrator.pushed").at(-1) ?? "", /owed since .* is pushed/);
  }
});

test("a push owed with nothing left to push (pushed by hand, the branch gone) is no longer owed; a rebuilt wait another machine holds is merged in and pushed (#271)", async () => {
  const soup = { who: "scopesoup", machine: "laptop-a", agent: true };
  const asked = { at: new Date(T0).toISOString(), by: soup, kind: "question", fields: { question: "Metres?", parked: "needs-decision", set: `1@${new Date(T0).toISOString()}` } };
  const log = { log: [asked], openQuestions: [{ at: asked.at, by: soup, question: "Metres?", options: [] }] };
  {
    const w = world(config(), [item("1", log)]);
    w.claims = true;
    w.claimant = "scopesoup@laptop-a";
    w.runner.aheadOfRemote = true;
    w.runner.saveFails = true;
    await w.run();
    assert.ok(pushFailing(w.job("1")));
    // A person pushed it by hand: nothing is only here any more.
    w.runner.aheadOfRemote = false;
    const before = w.runner.attempts;
    w.clock.ms += 1000;
    await w.run();
    assert.equal(w.job("1")?.unpushed, undefined);
    assert.match(w.reasons("orchestrator.pushed")[0] ?? "", /no push is owed/);
    assert.equal(w.runner.attempts, before, "nothing tried");
  }
  {
    const other = { id: "scopesoup@laptop-b", name: "scopesoup on laptop-b", bot: true };
    const w = world(config(), [item("1", log)]);
    w.claims = true;
    w.claimant = "scopesoup@laptop-a";
    w.runner.aheadOfRemote = true;
    w.runner.saveFails = true;
    await w.run();
    assert.ok(pushFailing(w.job("1")));
    // Another machine's Scope Soup claimed the Item meanwhile and goes on with it: the work here is merged into its branch and pushed
    // (never forced), then the job goes; this machine never holds the claim for that.
    w.store.put(item("1", { ...log, holder: { actor: other, until: new Date(w.clock.ms + 100 * 60_000).toISOString() } }), "sync", new Date(w.clock.ms).toISOString());
    w.claim = { won: false, why: "held by scopesoup on laptop-b" };
    w.runner.saveFails = false;
    w.clock.ms += 1000;
    await w.run();
    assert.equal(w.job("1"), undefined, "the rebuilt job goes once pushed");
    assert.ok(w.runner.saved.includes("push scopesoup/1"));
    assert.equal(w.events("orchestrator.branch_kept").length, 0);
  }
});

test("a job out of date because another machine went on pushes once and goes; a failed push is owed on the list, never a stale start (#271)", async () => {
  // The reviewer's case: A wins the claim, finds the Item out of date (B asks a person now), its push fails; then B's question is
  // answered. A's old job is gone at once (its claim with it), its work is owed on the list, and A never starts that old step.
  const b = { who: "scopesoup", machine: "laptop-b", agent: true };
  const question = { at: new Date(T0).toISOString(), by: b, question: "Metres?", options: [] };
  const mine = { actor: { id: "scopesoup@laptop-a", name: "scopesoup on laptop-a", bot: true }, until: new Date(T0 + 100 * 60_000).toISOString() };
  const w = world(config(), [item("1", { openQuestions: [question], holder: mine })]);
  w.claims = true;
  w.claimant = "scopesoup@laptop-a";
  saveJobs(w.store, { [refKey(ref("1"))]: pickedReview("1", { head: HEAD, at: atStep("implement") }) });
  w.runner.aheadOfRemote = true;
  w.runner.saveFails = true;
  await w.run();
  assert.match(w.reasons("orchestrator.job_dropped")[0] ?? "", /^1 is out of date here: another machine.s Scope Soup went on with it/);
  assert.deepEqual(readOwedPushes(w.store).map((each) => each.branch), ["scopesoup/1"]);
  assert.ok(w.calls.some((call) => call.startsWith("release 1")), "the claim goes with the job");
  // B's question is answered; nothing of A's old job starts (a new job, if any, starts at triage from the log, not the old step).
  w.store.put(item("1"), "sync", new Date(w.clock.ms).toISOString());
  w.runner.saveFails = false;
  w.clock.ms += 1000;
  await w.run();
  assert.equal(w.runner.requests.filter((request) => request.role === "implement").length, 0, "no stale implement step");
});

test("a push into another machine's branch that conflicts keeps the branch here and the job goes; holdFor's out-of-date drop pushes first and lets the claim go only after (#271)", async () => {
  const b = { who: "scopesoup", machine: "laptop-b", agent: true };
  {
    const w = world(config(), [item("1", { openQuestions: [{ at: new Date(T0).toISOString(), by: b, question: "Metres?", options: [] }] })]);
    w.claims = true;
    w.claimant = "scopesoup@laptop-a";
    saveJobs(w.store, { [refKey(ref("1"))]: pickedReview("1", { head: HEAD, at: atStep("implement") }) });
    w.runner.aheadOfRemote = true;
    w.runner.pushBranch = async () => {
      throw new MergeConflict("merging origin's scopesoup/1 conflicts");
    };
    await w.run();
    assert.match(w.reasons("orchestrator.branch_kept")[0] ?? "", /cannot be merged with what was pushed .*conflicts.*: it is kept here/);
    assert.match(w.reasons("orchestrator.job_dropped")[0] ?? "", /^1 is out of date here: another machine.s Scope Soup went on with it/);
    assert.deepEqual(w.runner.deleted, [], "the branch stays here");
    // Owed too, so the board's notice tells a person to merge by hand.
    assert.deepEqual(readOwedPushes(w.store).map((each) => each.branch), ["scopesoup/1"]);
    assert.match(pushAdvice(readOwedPushes(w.store)[0]!.error, "scopesoup/1"), /^Merge the remote's scopesoup\/1 into it by hand/);
  }
  {
    // A job waiting at its step, owing a push, wins the claim, and the read-back shows another machine's questions: out of date. It pushes
    // once and goes; the push that failed is owed on the list.
    const w = world(config(), [item("1")]);
    w.claims = true;
    w.claimant = "scopesoup@laptop-a";
    saveJobs(w.store, { [refKey(ref("1"))]: pickedReview("1", { head: HEAD, at: atStep("implement"), unpushed: { owed: true } }) });
    w.runner.aheadOfRemote = true;
    w.runner.saveFails = true;
    const read = item("1", { openQuestions: [{ at: new Date(T0 + 1000).toISOString(), by: b, question: "Feet?", options: [] }] });
    const deps = w.depsFor();
    let claims = 0;
    deps.actions.claim = async () => {
      claims++;
      w.store.put(read, "sync", new Date(w.clock.ms).toISOString());
      return { won: true };
    };
    await tick(deps);
    assert.ok(claims > 0, "it claimed first");
    assert.equal(w.job("1")?.at.kind === "implement" && w.job("1")?.head === HEAD, false, "the old job is gone");
    assert.match(w.reasons("orchestrator.job_dropped").at(-1) ?? "", /^1 is out of date here: another machine.s Scope Soup went on with it/);
    assert.deepEqual(readOwedPushes(w.store).map((each) => each.branch), ["scopesoup/1"]);
  }
});

test("owed pushes: one a tick, each every 30 minutes; gone when nothing is only here, when the Item is abandoned, left alone while a job here owns the branch (#271)", async () => {
  const w = world(config(), [item("1", { state: "done" }), item("2", { state: "done" }), item("3")]);
  w.claims = true;
  w.claimant = "scopesoup@laptop-a";
  const at = new Date(T0).toISOString();
  writeOwedPushes(w.store, [
    { item: refKey(ref("1")), branch: "scopesoup/1", error: "the remote did not answer", since: at },
    { item: refKey(ref("2")), branch: "scopesoup/2", error: "the remote did not answer", since: at },
    { item: refKey(ref("3")), branch: "scopesoup/3", error: "the remote did not answer", since: at },
  ]);
  saveJobs(w.store, { [refKey(ref("3"))]: pickedReview("3", { head: HEAD, at: atStep("implement") }) });
  const pushed: string[] = [];
  w.runner.pushBranch = async (branch) => {
    pushed.push(branch);
  };
  // Nothing of 1 is only here any more: it goes without a push.
  w.runner.unpushed = async (branch) => branch !== "scopesoup/1" && !pushed.includes(branch);
  await w.run();
  assert.deepEqual(readOwedPushes(w.store).map((each) => each.branch), ["scopesoup/2", "scopesoup/3"]);
  assert.match(w.reasons("orchestrator.pushed").at(-1) ?? "", /not owed any more/);
  assert.equal(pushed.length, 0);
  // The next tick takes the next due one (2), never 3, whose job here owns the branch.
  w.clock.ms += 1000;
  await w.run();
  assert.deepEqual(pushed.filter((branch) => branch !== "scopesoup/3"), ["scopesoup/2"]);
  assert.equal(pushed.includes("scopesoup/3"), false);
  assert.deepEqual(readOwedPushes(w.store).map((each) => each.branch), ["scopesoup/3"]);
  // 3 is set abandoned: its entry goes, so the branch may be cleared.
  w.store.put(item("3", { state: "abandoned" }), "sync", new Date(w.clock.ms).toISOString());
  w.clock.ms += 1000;
  await w.run();
  assert.deepEqual(readOwedPushes(w.store), []);
  assert.match(w.reasons("orchestrator.push_dropped")[0] ?? "", /^3 was set abandoned/);
});

test("the board shows an owed push as a notice, not while a job here owns its branch (#271)", () => {
  const store = openStore(":memory:");
  const at = new Date(T0).toISOString();
  store.put(item("1", { state: "done" }), "sync", at);
  writeOwedPushes(store, [{ item: refKey(ref("1")), branch: "scopesoup/1", error: "the remote did not answer", since: at }]);
  saveJobs(store, { [refKey(ref("1"))]: pickedReview("1", { head: HEAD, at: atStep("implement") }) });
  assert.equal(loadSnapshot(store, at).owedPushes, undefined, "the job here pushes it");
  saveJobs(store, {});
  assert.deepEqual(loadSnapshot(store, at).owedPushes, [{ id: "1", branch: "scopesoup/1", error: "the remote did not answer", since: at }]);
  // A start over let its claim go (#344): the notice says so.
  letGoOwedClaim(store, refKey(ref("1")), "Robin", at);
  assert.equal(loadSnapshot(store, at).owedPushes?.[0]?.letGo, true);
  assert.equal(buildBoard(loadSnapshot(store, at), new Date(T0)).owedPushes?.[0]?.letGo, true);
});

// --- work on another machine (#344) ---

const LAPTOP_B = { who: "scopesoup", machine: "laptop-b", agent: true };
const atB = (s: number): string => new Date(T0 - 60_000 + s * 1000).toISOString();
/** An Item laptop-b built and reviewed at HEAD: rebuilt here, its hand-over is done again (`resumeFromLines`). */
function reviewedOnB(): WorkItem {
  return item("1", { log: [
    { at: atB(1), by: LAPTOP_B, kind: "session", fields: { role: "triage", outcome: "succeeded", next: "implement" } },
    { at: atB(2), by: LAPTOP_B, kind: "session", fields: { role: "implement", outcome: "succeeded", next: "review" } },
    { at: atB(3), by: LAPTOP_B, kind: "revision", fields: { sha: HEAD, branch: "scopesoup/1" } },
    { at: atB(4), by: LAPTOP_B, kind: "review", fields: { verdict: "pass", sha: HEAD } },
    { at: atB(5), by: LAPTOP_B, kind: "session", fields: { role: "review", outcome: "succeeded" } },
  ] });
}
/** As `reviewedOnB`, but the review asked for changes: rebuilt here, the implement step starts again on HEAD. */
function sentBackOnB(): WorkItem {
  return item("1", { log: [
    { at: atB(1), by: LAPTOP_B, kind: "session", fields: { role: "triage", outcome: "succeeded", next: "implement" } },
    { at: atB(2), by: LAPTOP_B, kind: "session", fields: { role: "implement", outcome: "succeeded", next: "review" } },
    { at: atB(3), by: LAPTOP_B, kind: "revision", fields: { sha: HEAD, branch: "scopesoup/1" } },
    { at: atB(4), by: LAPTOP_B, kind: "review", fields: { verdict: "fail", sha: HEAD, findings: ["Off by one."] } },
    { at: atB(5), by: LAPTOP_B, kind: "session", fields: { role: "review", outcome: "succeeded", next: "implement" } },
  ] });
}
/** The fake's branch is not here until fetched; `remote.has` says whether the remote has HEAD. Returns the looks. */
function branchAway(w: World, remote: { has: boolean }): string[] {
  let here = false;
  const looks: string[] = [];
  w.runner.head = async (branch) => {
    if (!here) throw new Error(`The branch ${branch} is not there.`);
    return HEAD;
  };
  w.runner.fetchWork = async (branch, head) => {
    looks.push(`${branch} ${head ?? "-"}`);
    if (here) return "here";
    if (!remote.has) return "missing";
    here = true;
    return "here";
  };
  return looks;
}

test("a hand-over rebuilt where its branch is only on the remote fetches it and goes on (#344)", async () => {
  const w = world(config(), [reviewedOnB()]);
  w.claims = true;
  w.claimant = "scopesoup@laptop-a";
  w.runner.main = MAIN_MERGED;
  const looks = branchAway(w, { has: true });
  await w.run();
  assert.deepEqual(looks, [`scopesoup/1 ${HEAD}`]);
  assert.equal(w.events("orchestrator.escalated").length, 0, "nobody is asked");
  assert.equal(w.events("orchestrator.merged").length, 1);
});

test("a hand-over whose branch here is at a newer main, and cannot be moved to the work, closes nothing and writes no revision from it (#354)", async () => {
  // laptop-b's work HEAD left main at MAIN_START. This machine made the branch at a newer main (MAIN_MERGED) for a triage of its own;
  // it is checked out in a worktree, so the hand-over cannot move it: on main, but not the work.
  const log: LogRecord[] = [
    { at: atB(1), by: LAPTOP_B, kind: "session", fields: { role: "triage", outcome: "succeeded", next: "implement" } },
    { at: atB(2), by: LAPTOP_B, kind: "revision", fields: { sha: HEAD, branch: "scopesoup/1" } },
    { at: atB(3), by: LAPTOP_B, kind: "session", fields: { role: "implement", outcome: "succeeded" } },
  ];
  const w = world(config({ level: 2 }), [item("1", { log })]);
  w.claims = true;
  w.claimant = "scopesoup@laptop-a";
  w.closesItself = true;
  w.store.addUsageSample(usage(0.1, 0.1));
  commitGraph(w, { [HEAD]: [MAIN_START], [MAIN_MERGED]: [MAIN_START] });
  w.runner.main = MAIN_MERGED;
  w.runner.headSha = MAIN_MERGED;
  w.runner.fetchWork = async () => "remote";
  const key = refKey(ref("1"));
  saveJobs(w.store, { [key]: { item: ref("1"), workspace: workspaceKey(ref("1")), branch: "scopesoup/1", failures: 0, fixRounds: 0, startedAt: atB(1), head: HEAD, at: { kind: "hand-over", step: "implement" } } });
  await w.run();
  assert.equal(w.events("orchestrator.merged").length, 0, "not merged");
  assert.equal(w.closes.length, 0);
  assert.equal(parkedOf(w.job("1"))?.as, "escalated");
  assert.match(parkedOf(w.job("1"))?.reason ?? "", /does not hold its work, revision 3333333/);
  assert.ok(!w.calls.some((call) => call.startsWith("appendLog 1 revision")), w.calls.join("\n"));
  assert.equal(w.job("1")?.head, HEAD);
});

for (const at of ["review", "hand-over"] as const) {
  test(`no clone of the pool can be taken for work on the remote: a person is told what to clean at the ${at}, and an answer goes on with it (#618)`, async () => {
    const w = world(config({ level: 4, ...MERGES, workspaces: { kind: "pool", paths: ["/srv/clones/a"] } }), [item("1", { log: [
      { at: atB(1), by: LAPTOP_B, kind: "session", fields: { role: "triage", outcome: "succeeded", next: "implement" } },
      { at: atB(2), by: LAPTOP_B, kind: "revision", fields: { sha: HEAD, branch: "scopesoup/1" } },
      { at: atB(3), by: LAPTOP_B, kind: "session", fields: { role: "implement", outcome: "succeeded" } },
    ] })]);
    w.queue = fakeQueue();
    w.claims = true;
    w.claimant = "scopesoup@laptop-a";
    w.store.addUsageSample(usage(0.1, 0.1));
    w.runner.fetchWork = async () => "remote";
    let clean = false;
    w.runner.takeWorkspace = async () => {
      if (clean) return null;
      throw new ClonesRefused("no clone of the pool is free (left.txt)", ["/srv/clones/a"]);
    };
    const key = refKey(ref("1"));
    saveJobs(w.store, { [key]: {
      item: ref("1"), workspace: workspaceKey(ref("1")), branch: "scopesoup/1", failures: 0, fixRounds: 0, startedAt: atB(1), head: HEAD,
      at: at === "review" ? { kind: "review", run: { is: "waiting" } } : { kind: "hand-over", step: "review" },
    } });
    for (let n = 0; n < 3; n++) {
      await w.run();
      w.clock.ms += 5000;
    }
    assert.deepEqual(roles(w), []);
    assert.match(parkedOf(w.job("1"))?.reason ?? "", /\(revision 3333333\) is on origin, but no clone .* can be taken .*: a\. /);
    assert.ok(!/left\.txt|\/srv\/clones/.test(w.hostWrites.join("\n")), "what is in the clone, and its path, stay here");
    clean = true;
    assert.ok(releaseJob(w.store, ref("1"), "Ada", new Date(w.clock.ms).toISOString(), "Ada answered.", "go-on", "Clean."));
    for (let n = 0; n < 3; n++) {
      w.clock.ms += 5000;
      await w.run();
    }
    assert.deepEqual(roles(w), ["review"]);
  });
}

for (const [what, at] of [["no clone can be taken", "review"], ["no clone can be taken", "hand-over"], ["the branch here is held", "review"]] as const) {
  test(`${what} for work on the remote at the ${at}: a machine that does not get the Item's claim asks nobody (#618)`, async () => {
    const w = world(config({ level: 4, ...MERGES, ...(what === "no clone can be taken" ? { workspaces: { kind: "pool" as const, paths: ["/srv/clones/a"] } } : {}) }), [item("1", { log: [
      { at: atB(1), by: LAPTOP_B, kind: "session", fields: { role: "triage", outcome: "succeeded", next: "implement" } },
      { at: atB(2), by: LAPTOP_B, kind: "revision", fields: { sha: HEAD, branch: "scopesoup/1" } },
      { at: atB(3), by: LAPTOP_B, kind: "session", fields: { role: "implement", outcome: "succeeded" } },
    ] })]);
    w.queue = fakeQueue();
    w.claims = true;
    w.claimant = "scopesoup@laptop-a";
    w.store.addUsageSample(usage(0.1, 0.1));
    w.runner.fetchWork = async () => "remote";
    if (what === "no clone can be taken") w.runner.takeWorkspace = async () => {
      throw new ClonesRefused("no clone of the pool is free (left.txt)", ["/srv/clones/a"]);
    };
    else w.runner.commitsAhead = async () => 0;
    const key = refKey(ref("1"));
    saveJobs(w.store, { [key]: {
      item: ref("1"), workspace: workspaceKey(ref("1")), branch: "scopesoup/1", failures: 0, fixRounds: 0, startedAt: atB(1), head: HEAD,
      at: at === "review" ? { kind: "review", run: { is: "waiting" } } : { kind: "hand-over", step: "review" },
    } });
    w.claim = { won: false, why: "scopesoup on laptop-b holds it" };
    await w.run();
    assert.equal(parkedOf(w.job("1")), undefined);
    assert.equal(w.events("orchestrator.escalated").length, 0);
    assert.deepEqual(roles(w), []);
    // The claim is free later: now this machine asks.
    w.claim = { won: true };
    w.clock.ms += 5000;
    await w.run();
    assert.equal(parkedOf(w.job("1"))?.as, "escalated");
  });
}

test("a change with a person whose branch here is at a newer main is no person's merge; main holding the logged revision is (#354)", async () => {
  // The log named HEAD, which left main at MAIN_START; the branch here was made at a newer main (MAIN_MERGED), which main contains.
  const w = world(config({ level: 2 }), [item("1")]);
  w.closesItself = true;
  w.store.addUsageSample(usage(0.1, 0.1));
  commitGraph(w, { [HEAD]: [MAIN_START], [MAIN_MERGED]: [MAIN_START] });
  w.runner.main = MAIN_MERGED;
  w.runner.headSha = MAIN_MERGED;
  const key = refKey(ref("1"));
  saveJobs(w.store, { [key]: {
    item: ref("1"), workspace: workspaceKey(ref("1")), branch: "scopesoup/1", failures: 0, fixRounds: 0, startedAt: new Date(T0).toISOString(), head: HEAD,
    at: { kind: "parked", step: "implement", parked: { as: "handed-over", reason: "Merge pull request 7.", at: new Date(T0).toISOString() } },
  } });
  await w.run();
  assert.equal(w.events("orchestrator.merged").length, 0, "the branch here is not the work");
  assert.equal(w.closes.length, 0);
  // A person merges the work: main holds HEAD, and the Item closes with it, not with the branch here.
  const merged = "8".repeat(40);
  commitGraph(w, { [HEAD]: [MAIN_START], [MAIN_MERGED]: [MAIN_START], [merged]: [MAIN_MERGED, HEAD] });
  w.runner.main = merged;
  w.clock.ms += 60_000;
  await w.run();
  assert.deepEqual(w.closes, [`1 ${HEAD} -`]);
});

test("a hand-over with a base whose branch was rebased, and main has the rebased head, is merged as before: the logged revision is not asked for (#354)", async () => {
  // R left main at MAIN_START; main moved on (M1) and the branch was rebased onto it (H), which main has now. The log named R.
  const R = "5".repeat(40);
  const M1 = "6".repeat(40);
  const H = "7".repeat(40);
  const w = world(config({ level: 2 }), [item("1")]);
  w.closesItself = true;
  w.store.addUsageSample(usage(0.1, 0.1));
  commitGraph(w, { [R]: [MAIN_START], [M1]: [MAIN_START], [H]: [M1] });
  w.runner.main = H;
  w.runner.headSha = H;
  const key = refKey(ref("1"));
  saveJobs(w.store, { [key]: { item: ref("1"), workspace: workspaceKey(ref("1")), branch: "scopesoup/1", failures: 0, fixRounds: 0, startedAt: new Date(T0).toISOString(), base: MAIN_START, head: R, at: { kind: "hand-over", step: "implement" } } });
  await w.run();
  assert.equal(w.events("orchestrator.merged").length, 1);
  assert.deepEqual(w.closes, [`1 ${H} -`]);
});

test("a hand-over whose branch is nowhere waits and asks nobody, on every tick, until the work is on the remote (#344)", async () => {
  const w = world(config(), [reviewedOnB()]);
  w.claims = true;
  w.claimant = "scopesoup@laptop-a";
  w.runner.main = MAIN_MERGED;
  const remote = { has: false };
  branchAway(w, remote);
  for (let n = 0; n < 3; n++) {
    await w.run();
    w.clock.ms += 60_000;
  }
  assert.equal(parkedOf(w.job("1")), undefined, "not parked for a person");
  assert.equal(w.calls.filter((call) => call.startsWith("answerTurn")).length, 0);
  assert.equal(w.job("1")?.at.kind, "hand-over");
  assert.equal(w.job("1")?.elsewhere?.head, HEAD);
  assert.equal(w.events("orchestrator.work_elsewhere").length, 1, "said once");
  const board = buildBoard(loadSnapshot(w.store, new Date(w.clock.ms).toISOString()), new Date(w.clock.ms));
  const card = board.lanes.flatMap((lane) => lane.cards).find((each) => each.ref.id === "1");
  assert.match(card?.reason ?? "", /on another machine and not pushed yet/);
  remote.has = true;
  await w.run();
  assert.equal(w.events("orchestrator.merged").length, 1);
  assert.equal(w.events("orchestrator.work_arrived").length, 1);
});

test("a step whose work cannot be looked for, as the remote cannot be read, says so on its card, not that it waits for a slot (#542)", async () => {
  const w = world(config(), [sentBackOnB()]);
  w.claims = true;
  w.claimant = "scopesoup@laptop-a";
  const remote = { has: true };
  branchAway(w, remote);
  const fetchWork = w.runner.fetchWork!;
  w.runner.fetchWork = async () => {
    throw new Error("origin could not be read");
  };
  const reason = () => buildBoard(loadSnapshot(w.store, new Date(w.clock.ms).toISOString()), new Date(w.clock.ms)).lanes.flatMap((lane) => lane.cards).find((each) => each.ref.id === "1")?.reason ?? "";
  for (let n = 0; n < 2; n++) {
    assert.match((await w.run()).idle ?? "", /1 waits: origin could not be read/);
    assert.match(reason(), /waits until the git remote can be read again.*origin could not be read/);
    w.clock.ms += 60_000;
  }
  assert.equal(w.events("orchestrator.remote_wait").length, 1, "said once");
  w.runner.fetchWork = fetchWork;
  await w.run();
  assert.deepEqual(w.runner.requests.map((request) => request.role), ["implement"]);
  assert.equal(w.job("1")?.remoteUnread, undefined);
  assert.equal(w.events("orchestrator.remote_read").length, 1);
});

test("an owed hand-over whose switch is off says so, not that the remote it could not read before is still away (#542)", async () => {
  for (const level of [4, 2] as const) {
    const w = world(config(level === 4 ? { level, ...MERGES } : { level }), [reviewedOnB()]);
    w.claims = true;
    w.claimant = "scopesoup@laptop-a";
    w.runner.main = MAIN_MERGED;
    const looks = branchAway(w, { has: true });
    const fetchWork = w.runner.fetchWork!;
    w.runner.fetchWork = async () => {
      throw new Error("origin could not be read");
    };
    const reason = () => buildBoard({ ...loadSnapshot(w.store, new Date(w.clock.ms).toISOString()), level }, new Date(w.clock.ms)).lanes.flatMap((lane) => lane.cards).find((each) => each.ref.id === "1")?.reason ?? "";
    await w.run();
    assert.match(reason(), /waits until the git remote can be read again.*origin could not be read/, `level ${level}`);
    // The remote is back, but nothing looks while the switch is off.
    w.runner.fetchWork = fetchWork;
    applyControl(w.store, level === 4 ? "mergeQueue.pause" : "implement.pause", new Date(w.clock.ms).toISOString(), "test");
    w.clock.ms += 60_000;
    await w.run();
    assert.deepEqual(looks, []);
    assert.match(reason(), level === 4 ? /merge queue, which is paused \(Resume on Merge queue\)/ : /implementors are paused \(Resume on In progress\)/, `level ${level}`);
  }
});

test("a step whose log revision the remote does not have does not start until it arrives, or a person moves it to To do (#344)", async () => {
  for (const ending of ["arrives", "todo"] as const) {
    const w = world(config(), [sentBackOnB()]);
    w.claims = true;
    w.claimant = "scopesoup@laptop-a";
    const remote = { has: false };
    branchAway(w, remote);
    await w.run();
    w.clock.ms += 60_000;
    await w.run();
    assert.deepEqual(w.runner.requests.map((request) => request.role), [], ending);
    assert.match(w.reasons("orchestrator.work_elsewhere")[0] ?? "", /revision 3333333 on scopesoup\/1\) is on another machine and not pushed yet/);
    w.clock.ms += 60_000;
    if (ending === "arrives") {
      remote.has = true;
      await w.run();
      assert.deepEqual(w.runner.requests.map((request) => request.role), ["implement"]);
      assert.equal(w.job("1")?.elsewhere, undefined);
      continue;
    }
    // Start over: the job goes, and the Item starts again at triage on what the remote has.
    const jobs = loadJobs(w.store);
    const key = refKey(ref("1"));
    assert.ok(applyMove(jobs, key, "todo", { item: w.store.get<WorkItem>(ref("1"))!, job: jobs[key], lane: "in-progress", level: 2, mergeQueueOn: true, at: w.clock.ms }, "Robin", new Date(w.clock.ms).toISOString()).ok);
    saveJobs(w.store, jobs);
    await w.run();
    w.clock.ms += 60_000;
    await w.run();
    assert.deepEqual(w.runner.requests.map((request) => request.role), ["triage"]);
  }
});

test("a push owed keeps this machine's claim on the open Item, renewed, and lets it go once the push is through (#344)", async () => {
  const until = new Date(T0 + 10 * 60_000).toISOString();
  const w = world(config(), [item("1", { holder: { actor: MINE, until } })]);
  w.claims = true;
  w.claimant = "scopesoup@laptop-a";
  writeOwedPushes(w.store, [{ item: refKey(ref("1")), branch: "scopesoup/1", error: "the remote did not answer", since: new Date(T0).toISOString() }]);
  w.runner.saveFails = true;
  await w.run();
  assert.equal(w.calls.filter((call) => call.startsWith("release 1")).length, 0, "the claim stays");
  assert.ok(w.calls.some((call) => call.startsWith("claim 1")), "renewed, as a job's is");
  assert.equal(w.runner.requests.length, 0, "nothing starts on it here either");
  // Another machine reads the claim: the Item is not ready there.
  const there = readyItems(w.store.list<WorkItem>("work"), [], {}, new Date(w.clock.ms).toISOString());
  assert.deepEqual(there.held.map((each) => `${each.item.ref.id}: ${each.reason}`), ["1: held by scopesoup on laptop-a"]);
  // The push goes through: the entry goes, and the next tick lets the claim go (agents paused, so no new start takes the Item first).
  w.runner.saveFails = false;
  w.clock.ms += 31 * 60_000;
  setRolesForTest(w.store, "paused");
  await w.run();
  assert.deepEqual(readOwedPushes(w.store), []);
  w.clock.ms += 1000;
  await w.run();
  assert.ok(w.calls.some((call) => call.startsWith("release 1")));
  // A closed Item keeps no claim for a push.
  const done = world(config(), [item("2", { state: "done", holder: { actor: MINE, until } })]);
  done.claims = true;
  done.claimant = "scopesoup@laptop-a";
  writeOwedPushes(done.store, [{ item: refKey(ref("2")), branch: "scopesoup/2", error: "the remote did not answer", since: new Date(T0).toISOString() }]);
  done.runner.saveFails = true;
  await done.run();
  assert.ok(done.calls.some((call) => call.startsWith("release 2")));
});

test("a triage that finds its Item blocked keeps the claim while the push of its work is owed (#344)", async () => {
  const w = world(config(), [item("1", { holder: { actor: MINE, until: new Date(T0 + 100 * 60_000).toISOString() } }), item("2", { holder: { actor: { id: "p", name: "Pat" } } })]);
  w.claims = true;
  w.claimant = "scopesoup@laptop-a";
  saveJobs(w.store, { [refKey(ref("1"))]: { item: ref("1"), workspace: workspaceKey(ref("1")), branch: "scopesoup/1", failures: 0, fixRounds: 0, startedAt: new Date(T0).toISOString(), at: atStep("triage") } });
  await w.run();
  w.runner.aheadOfRemote = true;
  w.runner.saveFails = true;
  w.runner.end("1", "succeeded", { ...TRIAGE, links: [{ type: "blockedBy", item: "#2", reason: "Needs the harbour list." }] });
  await w.run();
  acceptBlocker(w, "1", "2", ["Metric", "Accept"]);
  await w.run();
  assert.equal(w.job("1"), undefined);
  assert.deepEqual(readOwedPushes(w.store).map((each) => each.branch), ["scopesoup/1"]);
  assert.equal(w.calls.filter((call) => call.startsWith("release 1")).length, 0, "the claim stays while the push is owed");
});

test("a push owed whose claim a person's start over let go: the claim goes, and the push still goes later, into the branch (#344)", async () => {
  const w = world(config(), [item("1", { holder: { actor: MINE, until: new Date(T0 + 100 * 60_000).toISOString() } })]);
  w.claims = true;
  w.claimant = "scopesoup@laptop-a";
  writeOwedPushes(w.store, [{ item: refKey(ref("1")), branch: "scopesoup/1", error: "the remote did not answer", since: new Date(T0).toISOString() }]);
  assert.ok(letGoOwedClaim(w.store, refKey(ref("1")), "Robin", new Date(T0).toISOString()));
  setRolesForTest(w.store, "paused");
  w.runner.saveFails = true;
  await w.run();
  assert.ok(w.calls.some((call) => call.startsWith("release 1")), "the claim goes");
  assert.equal(readOwedPushes(w.store).length, 1, "the push stays owed");
  w.runner.saveFails = false;
  w.clock.ms += 31 * 60_000;
  await w.run();
  assert.deepEqual(readOwedPushes(w.store), []);
  assert.ok(w.runner.saved.includes("push scopesoup/1"));
});

test("a job let go because its question was answered on GitHub goes on where another machine's lines in the record say, not at a second triage (#686)", async () => {
  const w = world(config(), [ghItem("1")]);
  w.claimant = "scopesoup@laptop-b";
  w.claims = true;
  w.store.addUsageSample(usage(0.1, 0.1));
  const at = new Date(T0).toISOString();
  const by = { who: "scopesoup", machine: "laptop-a", agent: true as const };
  const hostRecord = (log: LogRecord[]) => ({ log, rewriteRounds: 0, rewriteQuestions: [] });
  const asked: LogRecord = { at, by, kind: "session", fields: { role: "triage", outcome: "succeeded", sessionId: "a1", ready: true, size: "small", paths: [] } };
  w.store.put(ghItem("1", { updatedAt: at, needsDecision: true, openQuestions: [{ id: "11", at, by, question: "Which unit?", options: [] }], hostRecord: hostRecord([asked]) }), "sync", at);
  await w.run();
  assert.deepEqual(parkedOf(loadJobs(w.store)[ghKey("1")])?.questions, ["11"]);
  // Read in one sync: the answer, and laptop-a's triage with it, which let the Item go with implement next.
  w.clock.ms += 5 * 60_000;
  const later = new Date(w.clock.ms).toISOString();
  w.store.put(ghItem("1", {
    updatedAt: later, answers: [{ subject: ghRef("1"), to: "11", question: "Which unit?", askedAt: at, answer: "Metres.", by: "Ada", at: later }],
    hostRecord: hostRecord([asked, { ...asked, at: later, fields: { ...asked.fields, sessionId: "a2", next: "implement" } }]),
  }), "sync", later);
  await w.run();
  assert.match(w.reasons("orchestrator.job_released").at(-1) ?? "", /^Answered on github: Which unit\? Answered: Metres\./);
  w.clock.ms += 1000;
  await w.run();
  assert.deepEqual(roles(w), ["implement"]);
});

// --- two boards on one GitHub: a rewrite's questions answered, or the rewrite decided, on one are followed on the other (#432) ---

const UNITS = [
  QUESTION,
  { question: "Round up or down?", options: [{ label: "Down", description: "As the tables do." }, { label: "Up", description: "Safer." }], recommendation: "Down" },
  { question: "Which datum?", options: [{ label: "Chart datum", description: "Lowest tide." }, { label: "Mean sea level", description: "The mean." }], recommendation: "Chart datum" },
];
const DUPLICATE_OF_2 = { ...TRIAGE_OK, questions: [], rewrite: REWRITE, links: [{ type: "duplicateOf", item: "2", reason: "Both ask for metres." }] };
/** A question whose recommended option has a keyword in it: the host's copy of the answer and of the option are made inert. */
const CLOSE_OLD = { question: "What happens to the old table?", options: [{ label: "Close the old table", description: "It is replaced." }, { label: "Keep it", description: "Both stay." }], recommendation: "Close the old table" };
const CLOSE_AS_DUPLICATE = "Close 1 as a duplicate of 2";

/**
 * Machine A's triage parked a rewrite on a fake GitHub (`duplicate`: one question, to close the Item as a duplicate, which stops it; `empty`: none; else three); machine B, with a store of its own, has read it. One clock and, once `claims` is called, one claim between the two.
 */
async function twoBoards(kind: "units" | "duplicate" | "empty" | "keyword" = "units", hooks: { afterDecision?: () => Promise<void>; failAfterDecision?: boolean } = {}) {
  const a = await questionWorld(false, [1, 2]);
  // GitHub's clock is the world's, so the age of a comment is the world's too.
  a.fake.clock = new Date(a.w.clock.ms).toISOString();
  const person = { actor: { id: "p", name: "Pat" } };
  a.w.store.put(ghItem("2", { title: "Tide units", holder: person }), "sync", new Date(a.w.clock.ms).toISOString());
  a.w.runner.end("1", "succeeded", kind === "duplicate" ? DUPLICATE_OF_2 : { ...TRIAGE, questions: kind === "empty" ? [] : kind === "keyword" ? [CLOSE_OLD] : UNITS });
  const gitless = async () => ({ code: 0, stdout: "", stderr: "" });
  const realA = createHostActions({ host: a.host, git: gitless, config: () => config(), store: a.w.store });
  await tick(a.deps);
  await a.sync();
  // From here on A's log lines reach the records, where B reads them.
  a.deps.actions.appendLog = realA.appendLog;
  const b = world(config({ machineName: "laptop-b" }), [ghItem("1"), ghItem("2", { title: "Tide units", holder: person })]);
  b.store.addUsageSample(usage(0.1, 0.1));
  const hostB = createGitHubHost({ token: "t", repo: "harbour/tides", apiUrl: ISSUES_API, fetchImpl: a.fake.fetch, allowWrites: true, conventions: true, records: a.fake.records.machine("laptop-b"), login: "scopesoup-bot" });
  const depsB = b.depsFor();
  const realB = createHostActions({ host: hostB, git: gitless, config: () => config(), store: b.store });
  depsB.actions.settleQuestions = realB.settleQuestions;
  depsB.actions.appendLog = realB.appendLog;
  const advance = (ms: number): void => {
    a.w.clock.ms += ms;
    b.clock.ms = a.w.clock.ms;
    a.fake.clock = new Date(a.w.clock.ms).toISOString();
  };
  const syncB = async (): Promise<void> => {
    const read = await hostB.work.getWork(ghRef("1"));
    if (read) b.store.put(read, "sync", new Date(b.clock.ms).toISOString());
  };
  const tickB = async (): Promise<void> => {
    await syncB();
    await tick(depsB);
  };
  const tickA = async (): Promise<void> => {
    await a.sync();
    await tick(a.deps);
  };
  b.clock.ms = a.w.clock.ms;
  await tickB();
  /** One claim between the machines: whoever asks first while it stands holds the Item, and both stores read it at once. */
  const claims = (): void => {
    let holder: { id: string; until: number } | null = null;
    const machines = [{ id: "scopesoup@laptop-a", w: a.w, deps: a.deps }, { id: "scopesoup@laptop-b", w: b, deps: depsB }];
    for (const me of machines) {
      me.w.claims = true;
      me.w.claimant = me.id;
      me.deps.actions.claim = async (_target, until) => {
        if (holder && holder.id !== me.id && holder.until > me.w.clock.ms) return { won: false, why: `${holder.id} holds it` };
        holder = { id: me.id, until: Date.parse(until) };
        for (const each of machines) {
          const read = each.w.store.get<WorkItem>(ghRef("1"));
          if (read) each.w.store.put({ ...read, holder: { actor: { id: me.id, name: me.id, bot: true }, until } }, "sync", new Date(me.w.clock.ms).toISOString());
        }
        return { won: true };
      };
    }
  };
  const afterDecision = async (): Promise<void> => {
    await hooks.afterDecision?.();
    if (hooks.failAfterDecision) throw new Error("GitHub did not answer");
  };
  const server = createServer({
    store: a.w.store, port: 0,
    questions: {
      host: "github", checkRewrite: realA.checkRewrite!,
      // What happens right after the decision comment is on GitHub: a poll and a tick, or the request failing.
      answer: async (item, to, answer) => {
        const done = await realA.answerQuestion!(item, to, answer);
        if (answer.proposal) await afterDecision();
        return done;
      },
      answerMany: async (item, answers) => {
        const done = await realA.answerQuestions!(item, answers);
        if (answers.some((each) => each.answer.proposal)) await afterDecision();
        return done;
      },
    },
    description: { host: "github", replace: realA.replaceDescription! },
    labels: { host: "github", change: realA.changeLabels! },
    syncNow: a.sync,
  });
  const base = (await server.start()).url;
  const post = (path: string, body: Record<string, unknown>) => fetch(`${base}${path}`, { method: "POST", headers: { "Content-Type": "application/json", "X-ScopeSoup-Person": "Ada" }, body: JSON.stringify(body) });
  /** What B's board says of Item 1 after it has read GitHub again and ticked. */
  const boardB = async (): Promise<{ reason: string; asks: string[] }> => {
    advance(60_000);
    await tickB();
    const { reason, parked } = cardOf(b.store, new Date(b.clock.ms));
    return { reason, asks: (parked ?? []).flatMap((each) => (each.ask?.is === "rewrite" ? each.ask.rewrite.questions.map((question) => question.question) : [])) };
  };
  return { a, b, post, boardB, advance, tickA, tickB, claims, stop: () => server.stop() };
}

/** The words of the card of Item 1 in a board's snapshot, and the rewrite its job is parked on. */
function cardOf(store: Store, now: Date): { reason: string; parked: ReturnType<typeof loadSnapshot>["parked"] } {
  const snapshot = loadSnapshot(store, now.toISOString());
  const board = buildBoard(snapshot, now);
  const card = [...board.yourTurn, ...board.lanes.flatMap((lane) => lane.cards)].find((each) => each.key === ghKey("1"));
  return { reason: card?.reason ?? "", parked: snapshot.parked };
}

const ACCEPT_WORDS = /^Accept, edit or reject the rewrite of the description: its questions are answered/;
type Boards = Awaited<ReturnType<typeof twoBoards>>;
const parkedKind = (store: Store): string | undefined => parkedOf(loadJobs(store)[ghKey("1")])?.as;
const decideRewrite = async (boards: Boards, answers: string[]) => {
  const job = loadJobs(boards.a.w.store)[ghKey("1")]!;
  return boards.post("/api/rewrite", { ref: ghKey("1"), parkedAt: parkedOf(job)!.at, answers, action: "accept" });
};

describe("a rewrite's questions answered on one machine (#432)", () => {
  for (const via of ["POST /api/rewrite", "POST /api/answers naming each question's comment"]) {
    const answer = async (boards: Boards, answers: string[]): Promise<void> => {
      const job = loadJobs(boards.a.w.store)[ghKey("1")]!;
      const response = via === "POST /api/rewrite"
        ? await boards.post("/api/rewrite", { ref: ghKey("1"), parkedAt: parkedOf(job)!.at, answers, action: "accept" })
        : await boards.post("/api/answers", { ref: ghKey("1"), answers: rewritePosted(job)!.questions.map((to, index) => ({ to, answer: answers[index]! })) });
      assert.equal(response.status, 200, await response.clone().text());
      for (let round = 0; round < 2; round++) {
        boards.advance(60_000);
        await tick(boards.a.deps);
      }
    };

    test(`${via}: the recommendations: B stops asking the questions, and lets go once the rewrite is decided and A went on`, async () => {
      const boards = await twoBoards();
      try {
        const { a, b, boardB } = boards;
        const before = await boardB();
        assert.deepEqual(before.asks, UNITS.map((each) => each.question));
        assert.match(before.reason, /^Accept, edit or reject the rewrite of the description \(triage, round 1\); another answer to its questions? runs the triage again$/);
        const recommended = UNITS.map((each) => each.recommendation);
        if (via === "POST /api/rewrite") {
          boards.claims();
          // The page's Accept answers the questions and decides the rewrite in one request.
          await answer(boards, recommended);
          assert.equal(rewritePosted(loadJobs(a.w.store)[ghKey("1")]), undefined);
          assert.match((await boardB()).reason, /was decided on github; the machine that decided goes on with it/);
          assert.equal(parkedKind(b.store), "needs-decision", "within the wait, B leaves it to A");
          boards.advance(6 * 60_000);
          assert.deepEqual((await boardB()).asks, []);
          assert.equal(parkedKind(b.store), undefined);
          assert.deepEqual(roles(b), [], "B starts no triage of its own");
          return;
        }
        // One by one: the questions are answered, and the rewrite waits for a person, here and there, saying so.
        await answer(boards, recommended);
        assert.match(cardOf(a.w.store, new Date(a.w.clock.ms)).reason, ACCEPT_WORDS);
        assert.match((await boardB()).reason, ACCEPT_WORDS);
        assert.equal(parkedKind(b.store), "needs-decision");
        assert.deepEqual(roles(a.w), ["triage"], "no second triage on A");
      } finally {
        await boards.stop();
      }
    });

    test(`${via}: other answers: the triage runs again on A, and B does not ask the old questions`, async () => {
      const boards = await twoBoards();
      try {
        await answer(boards, ["Imperial", "Up", "Mean sea level"]);
        assert.deepEqual(roles(boards.a.w), ["triage", "triage"]);
        const after = await boards.boardB();
        assert.deepEqual(after.asks, []);
        assert.doesNotMatch(after.reason, /Answer the question|questions? wait/);
      } finally {
        await boards.stop();
      }
    });
  }

  for (const asksAgain of [false, true]) {
    test(`other answers, and A went on${asksAgain ? " past a second rewrite" : ""} and is off, its claim run out: B goes on at implement, not at a second triage (#686)`, async () => {
      const boards = await twoBoards();
      try {
        boards.claims();
        const { a, b } = boards;
        const { questions } = rewritePosted(loadJobs(a.w.store)[ghKey("1")])!;
        const response = await boards.post("/api/answers", { ref: ghKey("1"), answers: questions.map((to, index) => ({ to, answer: ["Imperial", "Up", "Mean sea level"][index]! })) });
        assert.equal(response.status, 200, await response.clone().text());
        const goOn = async (): Promise<void> => {
          for (let round = 0; round < 2; round++) {
            boards.advance(60_000);
            await boards.tickA();
          }
        };
        await goOn();
        if (asksAgain) {
          a.w.runner.end("1", "succeeded", { ...TRIAGE, questions: [], rewrite: "Show the tide table in feet." });
          await boards.tickA();
          assert.equal((await decideRewrite(boards, [])).status, 200);
          await goOn();
        }
        a.w.runner.end("1", "succeeded", TRIAGE_OK);
        await boards.tickA();
        boards.advance(3 * 60 * 60_000);
        await boards.tickB();
        boards.advance(1000);
        await boards.tickB();
        assert.deepEqual(roles(b), ["implement"]);
      } finally {
        await boards.stop();
      }
    });
  }

  test("a session line of a machine whose clock is ahead, dated after the rewrite: B's job stays while the rewrite waits (#686)", async () => {
    const boards = await twoBoards();
    try {
      const { a, b } = boards;
      const parked = parkedOf(loadJobs(b.store)[ghKey("1")])!;
      const ahead = new Date(Date.parse(parked.at) + 2 * 60_000).toISOString();
      const line: LogRecord = { at: ahead, by: { who: "scopesoup", machine: "laptop-c", agent: true }, kind: "session", fields: { role: "implement", outcome: "succeeded", sessionId: "c1", summary: "Could not finish." } };
      const read = b.store.get<WorkItem>(ghRef("1"))!;
      b.store.put({ ...read, hostRecord: { ...read.hostRecord!, log: [line, ...read.hostRecord!.log] } }, "sync", new Date(b.clock.ms).toISOString());
      await b.run();
      assert.deepEqual([parkedKind(b.store), roles(b), roles(a.w)], ["needs-decision", [], ["triage"]]);
      assert.deepEqual(b.reasons("orchestrator.job_released"), []);
    } finally {
      await boards.stop();
    }
  });
});

describe("a rewrite decided on one machine, with a stop in its answers (#432)", () => {
  test("a poll and a tick between the decision comment and the settle leave the job to the request, and the stop is kept", async () => {
    const hooks: { afterDecision?: () => Promise<void> } = {};
    const boards = await twoBoards("duplicate", hooks);
    hooks.afterDecision = async () => {
      boards.advance(1000);
      await boards.tickA();
    };
    try {
      const response = await decideRewrite(boards, [CLOSE_AS_DUPLICATE]);
      assert.equal(response.status, 200, await response.clone().text());
      boards.advance(60_000);
      await boards.tickA();
      boards.advance(60_000);
      await boards.tickA();
      const job = loadJobs(boards.a.w.store)[ghKey("1")];
      assert.equal(parkedOf(job)?.as, "not-ready");
      assert.match(parkedOf(job)?.reason ?? "", /A person answered: Close 1 as a duplicate of 2/);
      assert.deepEqual(roles(boards.a.w), ["triage"]);
    } finally {
      await boards.stop();
    }
  });

  test("the request failing after the decision comment: within the wait the job stays; later the tick settles it from what GitHub has, and the stop is kept", async () => {
    const boards = await twoBoards("duplicate", { failAfterDecision: true });
    try {
      const response = await decideRewrite(boards, [CLOSE_AS_DUPLICATE]);
      assert.equal(response.status, 400);
      // Pressing again is refused: the decision is on GitHub already.
      assert.equal((await decideRewrite(boards, [CLOSE_AS_DUPLICATE])).status, 409);
      boards.advance(60_000);
      await boards.tickA();
      assert.equal(parkedKind(boards.a.w.store), "needs-decision");
      assert.match(cardOf(boards.a.w.store, new Date(boards.a.w.clock.ms)).reason, /was decided on github/);
      boards.advance(6 * 60_000);
      await boards.tickA();
      assert.match(boards.a.w.reasons("orchestrator.rewrite_accepted").at(-1) ?? "", /nothing went on from it: its settle is made from what github has\. Answered: Close 1 as a duplicate of 2/);
      // No board wrote the links the person accepted, so the Item says so after the wait for one, and names the answer not carried out.
      boards.advance(31 * 60_000);
      await boards.tickA();
      const job = loadJobs(boards.a.w.store)[ghKey("1")];
      assert.equal(parkedOf(job)?.as, "escalated");
      assert.match(parkedOf(job)?.reason ?? "", /the board that took the answer stopped before it wrote them.* Its answer "Close 1 as a duplicate of 2" is not carried out either\./);
      assert.deepEqual(roles(boards.a.w), ["triage"]);
    } finally {
      await boards.stop();
    }
  });

  test("with one claim between the machines, whichever goes on first keeps the stop, and the other neither triages nor repeats it: A first", async () => {
    const boards = await twoBoards("duplicate");
    try {
      boards.claims();
      assert.equal((await decideRewrite(boards, [CLOSE_AS_DUPLICATE])).status, 200);
      boards.advance(60_000);
      await boards.tickA();
      assert.equal(parkedKind(boards.a.w.store), "not-ready");
      // B reads the decision, and later what A wrote since: it lets go without acting.
      await boards.boardB();
      assert.equal(parkedKind(boards.b.store), "needs-decision");
      boards.advance(6 * 60_000);
      await boards.tickB();
      await boards.tickB();
      assert.equal(parkedKind(boards.b.store), undefined);
      assert.deepEqual([roles(boards.a.w), roles(boards.b)], [["triage"], []]);
    } finally {
      await boards.stop();
    }
  });

  test("... B first: B settles it from what GitHub has and takes the claim; A's job goes without acting, and nothing is triaged again", async () => {
    const boards = await twoBoards("duplicate", { failAfterDecision: true });
    try {
      boards.claims();
      // A's request dies after the decision comment, and A does not tick again for a while.
      assert.equal((await decideRewrite(boards, [CLOSE_AS_DUPLICATE])).status, 400);
      boards.advance(6 * 60_000);
      await boards.tickB();
      assert.match(boards.b.reasons("orchestrator.rewrite_accepted").at(-1) ?? "", /Answered: Close 1 as a duplicate of 2/);
      boards.advance(31 * 60_000);
      await boards.tickB();
      await boards.tickB();
      assert.equal(parkedKind(boards.b.store), "escalated");
      assert.match(parkedOf(loadJobs(boards.b.store)[ghKey("1")])?.reason ?? "", /Its answer "Close 1 as a duplicate of 2" is not carried out either/);
      boards.advance(60_000);
      await boards.tickA();
      await boards.tickA();
      assert.equal(parkedKind(boards.a.w.store), undefined, "A does not act on the decision a second time");
      assert.deepEqual([roles(boards.a.w), roles(boards.b)], [["triage"], []]);
    } finally {
      await boards.stop();
    }
  });

});

describe("a rewrite with no questions, decided on one machine (#432)", () => {
  test("A went on: B lets go after the wait, and starts nothing", async () => {
    const boards = await twoBoards("empty");
    try {
      boards.claims();
      assert.equal((await decideRewrite(boards, [])).status, 200);
      boards.advance(60_000);
      await boards.tickA();
      assert.match((await boards.boardB()).reason, /was decided on github/);
      boards.advance(6 * 60_000);
      await boards.tickB();
      await boards.tickB();
      assert.equal(parkedKind(boards.b.store), undefined);
      assert.deepEqual(roles(boards.b), []);
    } finally {
      await boards.stop();
    }
  });

  test("A went on and is off, its claim run out: B lets go after the wait and goes on at implement, not at a second triage (#686)", async () => {
    const boards = await twoBoards("empty");
    try {
      boards.claims();
      assert.equal((await decideRewrite(boards, [])).status, 200);
      boards.advance(60_000);
      await boards.tickA();
      boards.advance(1000);
      await boards.tickA();
      // A read the accepted text again: implement is next.
      boards.a.w.runner.end("1", "succeeded", TRIAGE_OK);
      await boards.tickA();
      // B was off, and A's claim has run out.
      boards.advance(3 * 60 * 60_000);
      await boards.tickB();
      assert.match(boards.b.reasons("orchestrator.job_released").at(-1) ?? "", /Scope Soup went on with 1 since: nothing is left for this job/);
      boards.advance(1000);
      await boards.tickB();
      assert.deepEqual(roles(boards.b), ["implement"]);
    } finally {
      await boards.stop();
    }
  });

  test("A died after the comment: B settles it from what GitHub has, and goes on once", async () => {
    const boards = await twoBoards("empty", { failAfterDecision: true });
    try {
      boards.claims();
      assert.equal((await decideRewrite(boards, [])).status, 400);
      boards.advance(6 * 60_000);
      await boards.tickB();
      assert.match(boards.b.reasons("orchestrator.rewrite_accepted").at(-1) ?? "", /nothing went on from it/);
      boards.advance(60_000);
      await boards.tickB();
      const taken = loadJobs(boards.b.store)[ghKey("1")];
      assert.deepEqual([parkedOf(taken), stepAt(taken!)], [undefined, "implement"], "B goes on from the settle, at the step after triage");
      assert.equal(roles(boards.b).includes("triage"), false);
      boards.advance(60_000);
      await boards.tickA();
      assert.equal(parkedKind(boards.a.w.store), undefined, "A's job goes without acting");
    } finally {
      await boards.stop();
    }
  });
});

describe("answers with a keyword, made inert by the host (#432)", () => {
  test("POST /api/answers with the recommended option, whose text has a keyword: the rewrite waits for Accept on both machines, whichever job read the question", async () => {
    const boards = await twoBoards("keyword");
    try {
      const job = loadJobs(boards.a.w.store)[ghKey("1")]!;
      const response = await boards.post("/api/answers", { ref: ghKey("1"), answers: rewritePosted(job)!.questions.map((to) => ({ to, answer: CLOSE_OLD.recommendation })) });
      assert.equal(response.status, 200, await response.clone().text());
      boards.advance(60_000);
      await boards.tickA();
      assert.match((await boards.boardB()).reason, ACCEPT_WORDS);
      assert.deepEqual([parkedKind(boards.a.w.store), parkedKind(boards.b.store)], ["needs-decision", "needs-decision"]);
      assert.deepEqual([roles(boards.a.w), roles(boards.b)], [["triage"], []]);
    } finally {
      await boards.stop();
    }
  });

  test("POST /api/answers to a rewrite's question with its stopping answer keeps the rewrite for Accept on both machines, and triages nothing again", async () => {
    const boards = await twoBoards("duplicate");
    try {
      const job = loadJobs(boards.a.w.store)[ghKey("1")]!;
      const response = await boards.post("/api/answers", { ref: ghKey("1"), answers: rewritePosted(job)!.questions.map((to) => ({ to, answer: CLOSE_AS_DUPLICATE })) });
      assert.equal(response.status, 200, await response.clone().text());
      boards.advance(60_000);
      await boards.tickA();
      assert.match(cardOf(boards.a.w.store, new Date(boards.a.w.clock.ms)).reason, ACCEPT_WORDS);
      assert.match((await boards.boardB()).reason, ACCEPT_WORDS);
      assert.equal(parkedKind(boards.a.w.store), "needs-decision");
      assert.equal(parkedKind(boards.b.store), "needs-decision");
      assert.deepEqual([roles(boards.a.w), roles(boards.b)], [["triage"], []]);
    } finally {
      await boards.stop();
    }
  });
});

test("Jira: a rewrite decided on one machine ends the park on another, as on GitHub (#432)", async () => {
  const a = world(config({ level: 2, ...MERGES }));
  const jira = writable("cloud", { clock: a.clock });
  const made = await jira.write.createWork!({ title: "Tide table in metres", body: "Show the tides.", verification: "The table says m.", lane: "todo" });
  const key = refKey(made.work);
  const syncInto = async (into: World): Promise<void> => {
    const item = await jira.host.work.getWork(made.work);
    if (item) into.store.put(item, "sync", new Date(a.clock.ms).toISOString());
  };
  await syncInto(a);
  a.store.addUsageSample(usage(0.1, 0.1));
  const depsA = a.depsFor();
  depsA.actions = createHostActions({ host: jira.host, git: async () => ({ code: 0, stdout: "", stderr: "" }), config: () => config({ level: 2, ...MERGES }), store: a.store });
  await tick(depsA);
  a.runner.end(made.work.id, "succeeded", TRIAGE);
  await tick(depsA);
  const posted = rewritePosted(loadJobs(a.store)[key])!;
  assert.equal(posted.questions.length, 1);

  const b = world(config({ level: 2, ...MERGES, machineName: "laptop-b" }));
  b.store.addUsageSample(usage(0.1, 0.1));
  const hostB = jira.another("laptop-b");
  const depsB = b.depsFor();
  depsB.actions = createHostActions({ host: hostB, git: async () => ({ code: 0, stdout: "", stderr: "" }), config: () => config({ level: 2, ...MERGES }), store: b.store });
  const tickB = async (): Promise<void> => {
    const item = await hostB.work.getWork(made.work);
    if (item) b.store.put(item, "sync", new Date(b.clock.ms).toISOString());
    b.clock.ms += 60_000;
    await tick(depsB);
  };
  await tickB();
  assert.equal(parkedOf(loadJobs(b.store)[key])?.as, "needs-decision");
  assert.match(cardJira(b, key).reason, /^Accept, edit or reject the rewrite of the description \(triage, round 1\); another answer to its questions? runs the triage again$/);

  // The question answered with the recommendation, then the rewrite accepted, both on A's board.
  await jira.write.answerQuestion!(made.work, posted.questions[0]!, { answer: "Metric", by: "Ada" });
  await tickB();
  assert.equal(parkedOf(loadJobs(b.store)[key])?.as, "needs-decision");
  assert.match(cardJira(b, key).reason, ACCEPT_WORDS);
  await jira.write.answerQuestion!(made.work, posted.id, { answer: "Accepted the triage's rewrite.", by: "Ada", proposal: "accepted" });
  await tickB();
  assert.equal(parkedOf(loadJobs(b.store)[key])?.as, "needs-decision", "within the wait B leaves it to the machine that decided");
  b.clock.ms += 6 * 60_000;
  jira.clock.ms = b.clock.ms;
  await tickB();
  assert.equal(parkedOf(loadJobs(b.store)[key]), undefined);
  assert.match(b.reasons("orchestrator.rewrite_accepted").at(-1) ?? "", /accepted the triage's rewrite \(round 1\) on jira, and nothing went on from it/);
});

function cardJira(w: World, key: string): { reason: string } {
  const now = new Date(w.clock.ms);
  const board = buildBoard(loadSnapshot(w.store, now.toISOString()), now);
  return { reason: [...board.yourTurn, ...board.lanes.flatMap((lane) => lane.cards)].find((each) => each.key === key)?.reason ?? "" };
}
