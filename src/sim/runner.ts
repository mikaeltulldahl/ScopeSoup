// The simulator's runner: an AgentRunner whose sessions start when the tick asks and end when the simulator says, over the
// fake git. Below it (processes, streams, worktrees on disk) is not simulated.

import { roleKey } from "../orchestrator/reviewers.ts";
import { itemTextHash } from "../core/answerReuse.ts";
import type { Ref, Session, SessionStatus, WorkItem } from "../model/types.ts";
import { refKey } from "../model/types.ts";
import type { AgentRunner, SessionRequest } from "../orchestrator/ports.ts";
import { sessionResultKey } from "../orchestrator/runner.ts";
import type { Store } from "../store/store.ts";
import { sweepLeftovers } from "../orchestrator/strayRefs.ts";
import type { Slots } from "../orchestrator/slots.ts";
import { SLOTS_KEY } from "../orchestrator/slots.ts";
import type { FakeGit } from "./git.ts";
import { WriteLater } from "../ports/host.ts";
import { RemoteUnread } from "../orchestrator/worktree.ts";

export interface LiveSession {
  session: Session;
  request: SessionRequest;
  /** The maxParallelSessions in force when it started (rule D1). */
  limitAtStart: number;
  /** The simulator's step when it started. */
  startedStep: number;
  /** A triage: the text of every Item as the store had it when it started, by id (`itemTextHash` and the description). */
  texts?: Map<string, { hash: string; body: string }>;
}

export interface SimRunner extends AgentRunner {
  /** Sessions with a live process, by session id. */
  live: Map<string, LiveSession>;
  requests: SessionRequest[];
  /** Workspaces released, with the reason. */
  released: string[];
  /** Branch deletions refused (main, or outside the item prefix). */
  refusedDeletes: string[];
  /** Ends a live session with a status and a result. */
  end(sessionId: string, status: SessionStatus, output?: unknown, extra?: { resumeAt?: string; endReason?: string }): void;
}

export interface RunnerContext {
  store: Store;
  git: FakeGit;
  /** The id of the Items' host. */
  host: string;
  now: () => string;
  limit: () => number;
  step: () => number;
  /** Called inside a start, before it returns: the "request inside a tick's await" step uses it. */
  during?: () => Promise<void>;
  /** A commit or push of work fails now (the host is down). */
  failWrites?: () => boolean;
  /** Another machine may have pushed the Item's work (claims are shared): a start reads the remote first, as the real runner does. */
  strict?: boolean;
  /** A push of `branch` refused with the remote up (a hook that refuses it for a while), or not. */
  refusePush?: (branch: string) => boolean;
}

const LIVE: readonly string[] = ["starting", "running", "stalled"];

export function simRunner(ctx: RunnerContext, firstId = 1): SimRunner {
  const { store, git, now } = ctx;
  let count = firstId - 1;
  const live = new Map<string, LiveSession>();
  const settle = (session: Session, status: SessionStatus, endReason: string, output?: unknown, resumeAt?: string): void => {
    const over: Session = { ...session, status, finishedAt: now(), endReason, agentSessionId: `agent-${session.ref.id}` };
    live.delete(session.ref.id);
    store.setValue(sessionResultKey(session.ref.id), JSON.stringify({ output, resumeAt }));
    store.put(over, "orchestrator", now());
  };
  /** Which worktree an Item holds, where the real runner keeps it: the tick frees one held for an Item with no work under way. */
  const noteHeld = (): void => {
    const held: Slots = Object.fromEntries([...git.worktrees.values()].map((tree) => [tree.workspace, { workspace: tree.workspace, item: tree.item, branch: tree.branch, held: true, at: now() }]));
    store.setValue(SLOTS_KEY, JSON.stringify(held));
  };
  const runner: SimRunner = {
    live, requests: [], released: [], refusedDeletes: [],
    async start(request) {
      const session: Session = {
        ref: { host: "scopesoup", kind: "session", id: `s${++count}` }, role: request.role, subject: request.subject, status: "running",
        attempt: request.attempt, startedAt: now(), pid: 1000 + count, model: request.model ?? `model-of-${request.role}`, cwd: request.workspace,
        ...(request.reviewer ? { reviewer: request.reviewer.name, reviewerKey: roleKey(request.reviewer) } : {}),
      };
      // Where claims are shared the real runner reads the remote's branch before every start (to make the worktree from it, or to bring
      // the worktree up to it, #271): not while the remote cannot be read. It throws before anything is recorded.
      if (ctx.strict && ctx.failWrites?.()) throw new RemoteUnread("the remote could not be read");
      runner.requests.push(request);
      live.set(session.ref.id, { session, request, limitAtStart: ctx.limit(), startedStep: ctx.step(), ...(request.role === "triage" ? { texts: new Map(store.list<WorkItem>("work").map((each) => [each.ref.id, { hash: itemTextHash(each), body: each.body ?? "" }])) } : {}) });
      git.ensureWorktree(request.workspace, request.branch, refKey(request.subject), !request.chat);
      noteHeld();
      session.mainAtStart = git.main;
      if (request.role === "review" && !request.chat) {
        const before = request.resume ? store.list<Session>("session").find((each) => each.agentSessionId === request.resume && each.headAtStart !== undefined) : undefined;
        const head = before?.headAtStart ?? git.branches.get(request.branch);
        if (head !== undefined) session.headAtStart = head;
        const pushed = before ? before.pushedAtStart : git.remoteBranches.get(request.branch);
        if (pushed !== undefined) session.pushedAtStart = pushed;
      }
      store.put(session, "orchestrator", now());
      if (ctx.during) await ctx.during();
      return session;
    },
    async reconcile() {
      // Sessions the store calls running with no process behind them (after a restart) are over.
      for (const session of store.list<Session>("session")) {
        if (LIVE.includes(session.status) && !live.has(session.ref.id)) {
          store.put({ ...session, status: "failed", finishedAt: now(), endReason: "no process backs it (Scope Soup restarted)", orphaned: true }, "orchestrator", now());
        }
      }
    },
    stopAll(reason, roles) {
      let n = 0;
      for (const each of [...live.values()]) {
        if (roles && !roles.includes(each.session.role)) continue;
        settle(each.session, "cancelled", reason);
        n++;
      }
      return n;
    },
    stopFor(subject: Ref, reason: string) {
      let n = 0;
      for (const each of [...live.values()]) {
        if (refKey(each.session.subject) !== refKey(subject)) continue;
        settle(each.session, "cancelled", reason);
        n++;
      }
      return n;
    },
    running: () => live.size,
    busy: (subject) => [...live.values()].some((each) => refKey(each.session.subject) === refKey(subject)),
    async takeWorkspace() {
      return null;
    },
    async releaseWorkspace(workspace, reason) {
      runner.released.push(`${workspace}: ${reason ?? ""}`);
      git.removeWorktree(workspace);
      noteHeld();
    },
    async sweepLeftovers(work) {
      const sessions = [...live.values()].map((each) => ({ item: refKey(each.session.subject), branch: each.request.branch }));
      await sweepLeftovers({ store, git: git.refGit(), at: now(), live: [...work, ...sessions] });
    },
    async deleteBranch(branch, only) {
      if (branch === "main" || !branch.startsWith("scopesoup/")) {
        runner.refusedDeletes.push(branch);
        throw new Error(`refused to delete ${branch}`);
      }
      for (const [workspace, tree] of git.worktrees) if (tree.branch === branch) git.removeWorktree(workspace);
      noteHeld();
      git.deleteBranch(branch);
      if (!only?.localOnly) git.deleteRemoteBranch(branch);
    },
    async commitWork(workspace, _branch, message) {
      if (ctx.failWrites?.()) throw new WriteLater("the remote did not answer");
      return git.commitWorktree(workspace, message, "agent");
    },
    async pushBranch(branch, workspace) {
      if (ctx.failWrites?.()) throw new WriteLater("the remote did not answer");
      if (ctx.refusePush?.(branch)) throw new Error("the remote's pre-receive hook refused the push");
      // Another machine pushed meanwhile: merged in first in the job's worktree (the simulator's merges never conflict), as the real one.
      void workspace;
      git.catchUp(branch);
      git.push(branch);
    },
    async workBranches() {
      return [...git.branches.keys()].filter((branch) => branch.startsWith("scopesoup/")).sort();
    },
    async unpushed(branch, workspace) {
      if (ctx.failWrites?.()) throw new WriteLater("the remote did not answer");
      const tree = workspace === undefined ? undefined : git.worktrees.get(workspace);
      return git.unpushed(branch) || (!!tree && tree.branch === branch && (tree.dirty.length > 0 || tree.untracked.length > 0));
    },
    async pushedHead(branch) {
      if (ctx.failWrites?.()) throw new RemoteUnread("the remote could not be read");
      git.fetchBranch(branch);
      return git.remoteBranches.get(branch) ?? null;
    },
    async clearBranches(closed) {
      const deleted: string[] = [];
      const kept: string[] = [];
      const ahead: Record<string, number> = {};
      const down = ctx.failWrites?.() === true;
      for (const { branch, done, discard, merged } of closed) {
        const head = git.branches.get(branch);
        const there = down ? undefined : git.remoteBranches.get(branch);
        if (head === undefined && there === undefined) continue;
        if (head !== undefined && down && !discard) continue;
        // Fetched first, as the real runner does: a head this clone never fetched cannot be told apart from lost work.
        if (there !== undefined) git.fetchBranch(branch);
        git.fetchBranch("main");
        const known = (ancestor: string, descendant: string): boolean => git.containsHere(ancestor, descendant) === true;
        // On main, or within a revision that merged (#352).
        const landed = (sha: string): boolean => [git.main, ...(merged ?? [])].some((tip) => known(sha, tip));
        // A done Item's work may be on its pushed branch; an abandoned Item's must be on main, here and pushed (#342).
        const safeHere = head === undefined || landed(head) || (done && there !== undefined && known(head, there));
        const loses = !safeHere || (there !== undefined && !landed(there));
        if (loses && !discard) {
          kept.push(branch);
          if (!done) ahead[branch] = Math.max(...[head, there].filter((sha): sha is string => sha !== undefined).map((sha) => git.between(git.main, sha).length));
          continue;
        }
        for (const [workspace, tree] of git.worktrees) if (tree.branch === branch) git.removeWorktree(workspace);
        noteHeld();
        git.deleteBranch(branch);
        if (there !== undefined) git.deleteRemoteBranch(branch);
        deleted.push(branch);
      }
      return { deleted, kept, ...(down ? { unread: "the remote did not answer" } : {}), ...(Object.keys(ahead).length > 0 ? { ahead } : {}) };
    },
    async fetchWork(branch, head, bring) {
      const local = git.branches.get(branch);
      if (local !== undefined && git.containsHere(head, local) === true) return "here";
      if (ctx.failWrites?.()) throw new RemoteUnread("the remote could not be read");
      git.fetchBranch(branch);
      git.fetchBranch("main");
      const there = git.remoteBranches.get(branch);
      if (!(there !== undefined && git.contains(head, there) === true) && git.contains(head, git.main) !== true) return "missing";
      if (!bring) return "remote";
      const checkedOut = [...git.worktrees.values()].some((tree) => tree.branch === branch && !tree.detached);
      if (local === undefined) {
        git.branches.set(branch, head);
        git.owners.set(`refs/heads/${branch}`, { item: `${ctx.host}:work:${branch.replace(/^scopesoup\//, "")}`, scopesoup: true });
        return "here";
      }
      // Behind the work, or holding nothing main lacks (made at a newer main for a step here, #354): moved to the work.
      if (checkedOut || (git.contains(local, head) !== true && git.contains(local, git.main) !== true)) return "remote";
      git.branches.set(branch, head);
      return "here";
    },
    instance: `runner-${firstId}`,
    async changedPaths(branch) {
      const head = git.branches.get(branch);
      if (!head) return [];
      return [...new Set(git.between(git.main, head).flatMap((c) => c.paths))].sort();
    },
    async commitsAhead(branch) {
      const head = git.branches.get(branch);
      if (!head) throw new Error(`no branch ${branch}`);
      return git.between(git.main, head).filter((c) => c.by === "agent").length;
    },
    async workHeld(branch, workspace, built = true) {
      const head = git.branches.get(branch);
      const tree = git.worktrees.get(workspace);
      if (head && git.contains(head, git.main) !== true) return `${branch} has commits over main.`;
      const pushed = git.remoteBranches.get(branch);
      if (pushed && git.contains(pushed, git.main) !== true) return `The pushed ${branch} has commits over main.`;
      if (!tree) return built ? `The worktree of ${branch} is not there.` : null;
      if (!head) return `${branch} is not there.`;
      if (tree.branch !== branch || tree.detached) return `The worktree is not on ${branch}.`;
      const stashed = git.stash.find((entry) => entry.scopesoup && entry.workspace === workspace && !git.stashSafe(entry, branch));
      if (stashed) return `The worktree has a stash entry (${stashed.sha}) on ${stashed.branch}.`;
      return tree.dirty.length + tree.untracked.length > 0 ? "The worktree has uncommitted changes." : null;
    },
    async head(branch) {
      const head = git.branches.get(branch);
      if (!head) throw new Error(`no branch ${branch}`);
      return head;
    },
    async fetchMain() {
      return { repo: "/srv/clone", main: git.main };
    },
    async contains(_branch, ancestor, descendant) {
      return git.contains(ancestor, descendant);
    },
    async mergeBase(_branch, a, b) {
      return git.mergeBase(a, b);
    },
    async commitsTouching(_branch, since, until, paths, max) {
      if (!git.commits.has(since)) return null;
      const touching = git.between(since, until).filter((c) => c.paths.some((p) => paths.includes(p)));
      return { commits: touching.slice(0, max).map((c) => ({ sha: c.sha, subject: c.subject })), count: touching.length };
    },
    end(sessionId, status, output, extra = {}) {
      const each = live.get(sessionId);
      if (!each) throw new Error(`no live session ${sessionId}`);
      settle(each.session, status, extra.endReason ?? status, output, extra.resumeAt);
    },
  };
  return runner;
}
