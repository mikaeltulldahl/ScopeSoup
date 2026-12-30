// The agent runner: one agent CLI child per session (started, read and resumed through its provider, `agent.ts`), in a
// worktree the runner makes itself or in a clone it takes from the project's pool (workspaces.ts).
// It writes the raw stream to a file, keeps the Session object in the store current, kills
// whole process trees on stall, timeout and stop, and leaves no orphan behind a restart.

import { randomUUID } from "node:crypto";
import type { ChildProcess } from "node:child_process";
import { createWriteStream, existsSync, mkdirSync } from "node:fs";
import type { WriteStream } from "node:fs";
import { join } from "node:path";
import { itemToken, withoutTokens } from "../config/tokens.ts";
import type { ProjectConfig } from "../config/types.ts";
import { mediaShared, reviewRoles } from "../config/types.ts";
import { mediaPromptText } from "../core/media.ts";
import { plural } from "../model/plural.ts";
import { refKey } from "../model/types.ts";
import type { Ref, Session, SessionRole, SessionStatus, UsageSample } from "../model/types.ts";
import { ROLES } from "../store/control.ts";
import type { Store } from "../store/store.ts";
import { resetAfterRejection } from "./usageCheck.ts";
import { identityEnv, scopeSoupIdentity, sessionIdentity } from "./identity.ts";
import { BRANCH_PREFIX, commandFolder, PathRefused, samePath, workBranch } from "./paths.ts";
import type { AgentRunner, SessionRequest, SessionResultRecord } from "./ports.ts";
import { realGit, realProcesses } from "./process.ts";
import type { Git, ProcessControl } from "./process.ts";
import type { AgentProvider, EventReader, Launch } from "./agent.ts";
import { providerFor } from "./providers/index.ts";
import { loadRole, renderTemplate } from "./roles.ts";
import { focusText, roleKey } from "./reviewers.ts";
import { restoreWip, wipPatchPath } from "./wip.ts";
import { workOutsideBranch } from "./workLog.ts";
import { baseRef, changedPaths, commitAll, commitsAhead, commitsTouching, deleteBranch, deleteRemoteBranch, catchUpBranch, catchUpDetached, fetchMain, followRemoteMain, hasUncommitted, isAncestor, localBranches, mergeBaseOf, MergeConflict, pushBranch, PushBehind, pushedBranches, fetchWork, remoteBranch, RemoteUnread, squashedOnMain, unpushedCommits } from "./worktree.ts";
import type { RunCheck } from "./checkRunner.ts";
import { createSetupRunner, ensureSetup, setupPromptLine } from "./setup.ts";
import { prepareSlot, releaseSlot, slotPathFor } from "./slots.ts";
import { gitRefs, sweepLeftovers } from "./strayRefs.ts";
import { cloneRepoForBranch, deleteBranchInPool, loadHoldings, NoFreeClone, poolRepoPath, prepareClone, releaseClone, takeClone, uncommitted } from "./workspaces.ts";
import type { PoolDeps } from "./workspaces.ts";
import { NO_DECISIONS } from "./jobs.ts";
import type { Resources } from "./resources.ts";

export const SESSION_HOST = "scopesoup";
const ACTOR = "orchestrator";
/** When a limit was hit and nothing said when it resets. */
const UNKNOWN_RESET_WAIT_MS = 30 * 60_000;

export interface RunnerDeps {
  store: Store;
  /** The configuration in use now. Read at every start and every reconcile. */
  config: () => ProjectConfig;
  /** Milliseconds since the epoch. */
  now?: () => number;
  processes?: ProcessControl;
  git?: Git;
  newId?: () => string;
  /** The environment children inherit. */
  env?: NodeJS.ProcessEnv;
  /** Called after a session is over and stored. */
  onFinished?: (session: Session) => void;
  /** The Session object is rewritten at most this often while events stream in. */
  storeWriteIntervalMs?: number;
  /** Runs `setupCommand`. Default: a check runner over `processes` with `setupEnv` of `env` and the configuration. */
  runSetup?: RunCheck;
  /** True once a person pressed Stop and the role was not resumed since: a setup under way for its session is ended. */
  stopped?: (role: SessionRole) => boolean;
  /** The agent provider for a session. Default: `providerFor` (`providers/index.ts`); tests give a fake. */
  provider?: (config: ProjectConfig, request: SessionRequest) => AgentProvider;
  /** Agents' images (`media.ts`): the clone's media folder made before a session, its images taken after. */
  media?: { prepare(cwd: string): void; collect(subject: Ref, cwd: string): unknown };
  /**
   * Whether another machine may push an Item's work (claims are shared, #271): a remote that cannot be read then holds a session back
   * rather than starting it from main. Default false.
   */
  sharedWork?: () => boolean;
  /** The limited resources: the units the caller took for a session are given back here once it is over, however it ended. */
  resources?: Resources;
}

export interface Runner extends AgentRunner {
  /** Resolves with the stored Session once it is over. */
  finished(sessionId: string): Promise<Session>;
  busy(subject: Ref): boolean;
}

interface Live {
  session: Session;
  child: ChildProcess;
  provider: AgentProvider;
  /** The environment the child got, for `readUsage`. */
  env: NodeJS.ProcessEnv;
  parser: EventReader;
  file: WriteStream;
  workspace: string;
  hasSchema: boolean;
  startedMs: number;
  lastEventMs: number;
  lastWriteMs: number;
  stderrTail: string;
  /** Set when the runner itself ended the session; decides the final status. */
  kill?: { status: SessionStatus; endReason: string };
  over: boolean;
  done: Promise<Session>;
  settle: (session: Session) => void;
}

export function sessionResultKey(sessionId: string): string {
  return `session.result:${sessionId}`;
}

export function readSessionResult(store: Store, sessionId: string): SessionResultRecord {
  const text = store.getValue(sessionResultKey(sessionId));
  if (!text) return {};
  try {
    return JSON.parse(text) as SessionResultRecord;
  } catch {
    return {};
  }
}

/** How far a process's creation time may differ from the recorded session start and still be that session's. */
const SPAWN_BEFORE_MS = 5 * 60_000;
const SPAWN_AFTER_MS = 10_000;

export function createRunner(deps: RunnerDeps): Runner {
  const { store } = deps;
  const now = deps.now ?? Date.now;
  const processes = deps.processes ?? realProcesses;
  const git = deps.git ?? realGit;
  const writeInterval = deps.storeWriteIntervalMs ?? 2000;
  let counter = 0;
  const newId = deps.newId ?? (() => `s${now().toString(36)}${(counter++).toString(36)}${Math.random().toString(36).slice(2, 6)}`);
  const live = new Map<string, Live>();
  /** Starts being prepared, by subject: counted from the moment `start` is called, so `busy` sees them before the first await. */
  const preparing = new Map<string, number>();
  /** The id of the record a session has from the moment it is asked for, by subject, until it spawns or is stillborn. */
  const provisional = new Map<string, string>();
  const finishedSessions = new Map<string, Promise<Session>>();

  const runSetup = deps.runSetup ?? createSetupRunner(processes, deps.env ?? process.env, deps.config, now);
  /** Counts the stops per role, so a setup under way sees one that happened meanwhile. */
  const stops: Record<SessionRole, number> = { triage: 0, implement: 0, review: 0 };
  const iso = (ms: number): string => new Date(ms).toISOString();
  const poolDeps = (config: ProjectConfig): PoolDeps => ({ store, config, git, at: iso(now()), processes });
  /** The repository that has the Item branch: the project's, or the pool's clone that holds it (an error when none does). */
  const repoOf = (config: ProjectConfig, branch: string): string => (config.workspaces.kind === "pool" ? cloneRepoForBranch(store, config, branch) : config.repoPath);
  /** The same, or null when no clone holds it. */
  const branchRepo = (config: ProjectConfig, branch: string): string | null => {
    try {
      return repoOf(config, branch);
    } catch {
      return null;
    }
  };
  /** The folder the workspace works in now: its worktree, or the repository in the clone it holds. Null when it holds none. */
  const heldPath = (config: ProjectConfig, workspace: string): string | null => {
    if (config.workspaces.kind !== "pool") return slotPathFor(store, config, workspace);
    const holding = loadHoldings(store)[workspace];
    return holding?.held ? poolRepoPath(config, holding.clone) : null;
  };
  /** The repository with the Item branch: the project's, the pool clone a holding names, or else the first pool clone that has it. */
  const repoWithBranch = async (config: ProjectConfig, branch: string): Promise<string | null> => {
    const held = branchRepo(config, branch);
    if (held !== null) return held;
    for (const repo of poolRepos(config)) if ((await localBranches(git, repo, branch)).has(branch)) return repo;
    return null;
  };
  /** The project's repository in each clone of the pool that is there and allowed. */
  const poolRepos = (config: ProjectConfig): string[] => {
    if (config.workspaces.kind !== "pool") return [];
    return config.workspaces.paths.flatMap((clone) => {
      try {
        const repo = poolRepoPath(config, clone);
        return existsSync(repo) ? [repo] : [];
      } catch {
        return [];
      }
    });
  };

  /** The most commits any of the heads has that main does not (the base the prompts name), or null when one cannot be counted (#342). */
  async function workNotOnMain(config: ProjectConfig, heads: readonly { repo: string; head: string }[]): Promise<number | null> {
    let most = 0;
    try {
      for (const { repo, head } of heads) {
        const base = await baseRef(git, repo, config.mainBranch, config.remote);
        const result = await git(["rev-list", "--count", `${base}..${head}`], repo);
        if (result.code !== 0) return null;
        most = Math.max(most, Number(result.stdout.trim()));
      }
    } catch {
      return null;
    }
    return most;
  }

  function save(entry: Live): void {
    entry.lastWriteMs = now();
    store.put(entry.session, ACTOR, iso(now()));
  }

  function takeProvisionalId(subject: Ref): string | undefined {
    const key = refKey(subject);
    const id = provisional.get(key);
    provisional.delete(key);
    return id;
  }

  /** A session that never got a process: refused, or its preparation failed. */
  function stillborn(request: SessionRequest, endReason: string, extra: { status?: SessionStatus; setupFailed?: true; setupOutcome?: string; cwd?: string } = {}): Session {
    const at = iso(now());
    const session: Session = {
      ref: { host: SESSION_HOST, kind: "session", id: takeProvisionalId(request.subject) ?? newId() },
      role: request.role,
      subject: request.subject,
      status: extra.status ?? "failed",
      attempt: request.attempt,
      startedAt: at,
      finishedAt: at,
      endReason,
      ...(extra.setupFailed ? { setupFailed: true as const } : {}),
      ...(extra.setupOutcome ? { setupOutcome: extra.setupOutcome } : {}),
      ...(extra.cwd ? { cwd: extra.cwd } : {}),
      ...(request.reviewer ? { reviewer: request.reviewer.name, reviewerKey: roleKey(request.reviewer) } : {}),
    };
    store.tx(() => {
      store.put(session, ACTOR, at);
      store.setValue(sessionResultKey(session.ref.id), "{}");
    });
    finishedSessions.set(session.ref.id, Promise.resolve(session));
    void deps.resources?.give(refKey(request.subject));
    deps.onFinished?.(session);
    return session;
  }

  function finish(entry: Live, code: number | null, signal: string | null, spawnError?: Error): void {
    if (entry.over) return;
    entry.over = true;
    for (const event of entry.parser.end()) {
      if (event.kind === "usage") store.addUsageSample(event.sample);
    }
    if (!entry.provider.readUsage) {
      conclude(entry, code, signal, spawnError);
      return;
    }
    // A provider whose stream carries no usage reads it once the session is over: the reading tells a limit hit apart.
    void entry.provider.readUsage(deps.config(), entry.env).catch(() => null).then((sample) => {
      if (sample) store.addUsageSample(sample);
      conclude(entry, code, signal, spawnError, sample ?? undefined);
    });
  }

  function conclude(entry: Live, code: number | null, signal: string | null, spawnError?: Error, readUsage?: UsageSample): void {
    // The session counts as over only once its stream file is on disk: whoever is told it finished may read the file.
    const flushed = new Promise<void>((resolve) => entry.file.end(() => resolve()));
    entry.file.on("error", () => undefined);
    const summary = entry.parser.summary();
    const lastUsage = readUsage ?? summary.lastUsage;
    const at = now();
    const record: SessionResultRecord = { malformedLines: summary.malformed };
    if (summary.result?.turns !== undefined) record.turns = summary.result.turns;
    if (summary.result?.subtype !== undefined) record.subtype = summary.result.subtype;
    if (summary.result?.denied) record.denied = summary.result.denied;
    if (summary.result?.premiumRequests !== undefined) record.premiumRequests = summary.result.premiumRequests;
    if (summary.result?.aiCredits !== undefined) record.aiCredits = summary.result.aiCredits;

    let status: SessionStatus;
    let endReason: string;
    const exit = signal ? `signal ${signal}` : `code ${code ?? "unknown"}`;
    if (entry.kill) {
      ({ status, endReason } = entry.kill);
    } else if (spawnError) {
      status = "failed";
      endReason = `Could not start the agent: ${spawnError.message}`;
    } else if (entry.parser.limitHit(lastUsage)) {
      status = "limit";
      const reset = lastUsage ? resetAfterRejection(lastUsage, iso(at)) : undefined;
      record.resumeAt = reset ?? iso(at + UNKNOWN_RESET_WAIT_MS);
      endReason = reset
        ? `Usage limit hit; it resets at ${reset}.`
        : `Usage limit hit; the reset time is unknown, trying again at ${record.resumeAt}.`;
    } else if (!summary.result) {
      status = "failed";
      endReason = `The agent exited with ${exit} and no result.${entry.stderrTail ? ` Last error output: ${entry.stderrTail.trim().slice(-300)}` : ""}`;
    } else if (summary.result.isError) {
      status = "failed";
      endReason = `The agent ended with an error (${summary.result.subtype ?? "unknown"})${summary.result.text ? `: ${summary.result.text.slice(0, 300)}` : "."}`;
    } else if (entry.hasSchema && !summary.result.hasStructuredOutput) {
      status = "failed";
      endReason = "The agent ended without an answer that fits the schema.";
    } else if (code !== 0) {
      status = "failed";
      endReason = `The agent gave a result but exited with ${exit}.`;
    } else {
      status = "succeeded";
      endReason = "Completed.";
      // A chat turn's reply is free text: never kept as the role's answer, whatever the stream says.
      if (summary.result.hasStructuredOutput && !entry.session.chat) record.output = summary.result.structuredOutput;
    }

    const session = entry.session;
    session.status = status;
    session.endReason = endReason;
    session.finishedAt = iso(at);
    if (summary.sessionId) session.agentSessionId = summary.sessionId;
    if (summary.lastAction) session.lastAction = summary.lastAction;
    if (summary.result?.costUsd !== undefined) session.costUsd = summary.result.costUsd;
    // The images the agent saved, taken before anyone is told the session is over (the answer refers to them).
    if (session.cwd) deps.media?.collect(session.subject, session.cwd);
    store.tx(() => {
      store.setValue(sessionResultKey(session.ref.id), JSON.stringify(record));
      store.put(session, ACTOR, iso(at));
    });
    live.delete(session.ref.id);
    void deps.resources?.give(refKey(session.subject));
    const timeout = new Promise<void>((resolve) => setTimeout(resolve, 2000).unref());
    void Promise.race([flushed, timeout]).then(() => {
      entry.settle(session);
      deps.onFinished?.(session);
    });
  }

  function onChunk(entry: Live, chunk: string): void {
    entry.file.write(chunk);
    const events = entry.parser.push(chunk);
    if (events.length === 0) return;
    const at = now();
    entry.lastEventMs = at;
    const session = entry.session;
    session.lastEventAt = iso(at);
    let important = false;
    for (const event of events) {
      if (event.kind === "init") {
        session.agentSessionId = event.sessionId;
        important = true;
      } else if (event.kind === "action") session.lastAction = event.text;
      else if (event.kind === "usage") store.addUsageSample(event.sample);
      else if (event.kind === "result" && event.result.costUsd !== undefined) session.costUsd = event.result.costUsd;
    }
    if (important || at - entry.lastWriteMs >= writeInterval) save(entry);
  }

  function kill(entry: Live, status: SessionStatus, endReason: string): void {
    if (entry.kill || entry.over) return;
    entry.kill = { status, endReason };
    entry.session.status = status === "stalled" ? "stalled" : entry.session.status;
    const pid = entry.child.pid;
    if (pid !== undefined) processes.killTree(pid);
    else finish(entry, null, null);
  }

  /** Puts the item's worktree, or the project's repository in its clone, on its branch, and returns the path. */
  async function prepareWorkspace(config: ProjectConfig, subject: Ref, workspace: string, branch: string, catchUp: "fresh" | "resumed" | undefined, onNote?: (note: string, behind: boolean) => void): Promise<string> {
    // A merge of another machine's pushed work is Scope Soup's commit (#271).
    const gitEnv = identityEnv(scopeSoupIdentity(subject.id, config.machineName));
    const strict = deps.sharedWork?.() === true;
    const onFetchFailed = (reason: string): void => {
      store.appendEvent({
        kind: "orchestrator.fetch_failed", subject: refKey(subject), actor: ACTOR,
        data: { remote: config.remote, branch: config.mainBranch, reason: `Could not fetch ${config.remote}/${config.mainBranch}; the branch starts from the local ${config.mainBranch}. ${reason}` },
      }, iso(now()));
    };
    if (config.workspaces.kind === "pool") {
      const cwd = await prepareClone(poolDeps(config), { item: subject, workspace, branch, mainBranch: config.mainBranch, remote: config.remote, onFetchFailed, gitEnv, strict, ...(catchUp ? { catchUp } : {}), ...(onNote ? { onNote } : {}) });
      // Checked again on what is on disk now: the subfolder must not have become a link elsewhere.
      const holding = loadHoldings(store)[workspace];
      if (!holding || poolRepoPath(config, holding.clone) !== cwd) throw new PathRefused(`${cwd} is no longer the project's repository in the item's clone.`);
      return cwd;
    }
    // A worktree reused across Items, put on this Item's branch.
    const cwd = await prepareSlot({ store, config, git, at: iso(now()) }, { item: subject, workspace, branch, mainBranch: config.mainBranch, remote: config.remote, onFetchFailed, gitEnv, strict, ...(catchUp ? { catchUp } : {}), ...(onNote ? { onNote } : {}) });
    return cwd;
  }

  /**
   * The project's setup in the folder, when it must run (`setup.ts`). Not before a triage, which only reads. Null when the
   * session may start; else the stillborn session (setup failed, or Stop ended it).
   */
  async function setUp(config: ProjectConfig, request: SessionRequest, cwd: string): Promise<Session | null> {
    if (!config.setupCommand || request.role === "triage") return null;
    const key = refKey(request.subject);
    const begun = stops[request.role];
    const result = await ensureSetup({
      git, run: (command, folder, ...rest) => runSetup(command, commandFolder(config, folder), ...rest), timeoutMs: config.settings.checkTimeoutMinutes.value * 60_000, stop: () => stops[request.role] !== begun || deps.stopped?.(request.role) === true, now: () => iso(now()),
    }, config, cwd);
    if (result.kind === "ran") {
      store.appendEvent({ kind: "orchestrator.setup_ran", subject: key, actor: ACTOR, data: { cwd, ms: result.ms, reason: `The setup ran in ${cwd} before the ${request.role} session (${result.why}) and passed in ${Math.round(result.ms / 1000)} s.` } }, iso(now()));
    } else if (result.kind === "stopped") {
      return stillborn(request, "Stopped while the setup ran; the session did not start.", { status: "cancelled", cwd });
    } else if (result.kind === "failed") {
      // The whole reason, with the end of the output, stays on this machine: the local event and the session the Item page shows.
      // What the cycle writes to the host is built from `setupOutcome` (`setupFailedText`), never from this.
      const reason = `Setup failed in ${cwd} (${result.why}), so no ${request.role} session started. ${result.reason}`;
      store.appendEvent({ kind: "orchestrator.setup_failed", subject: key, actor: ACTOR, data: { cwd, outcome: result.outcome, reason } }, iso(now()));
      return stillborn(request, reason, { setupFailed: true, setupOutcome: result.outcome, cwd });
    }
    return null;
  }

  /** The reason the local main was last left alone, per folder, so the same one is said once. */
  const mainLeft = new Map<string, string>();

  /**
   * Fetches the remote's main branch into the repository the session works in and names what the
   * change is compared with: the remote's main branch, or the local one when there is no such
   * ref. The local main branch follows the remote's (`followRemoteMain`), so an agent reading `git log main` is not misled; when
   * it cannot be moved that is said once per reason as an event. A failed fetch is not logged here; the ref fetched last is used.
   */
  async function freshBase(config: ProjectConfig, cwd: string, subject: Ref): Promise<string> {
    await git(["fetch", "--quiet", config.remote, `+refs/heads/${config.mainBranch}:refs/remotes/${config.remote}/${config.mainBranch}`], cwd);
    const left = await followRemoteMain(git, cwd, config.mainBranch, config.remote);
    if (left !== null && mainLeft.get(cwd) !== left) {
      mainLeft.set(cwd, left);
      store.appendEvent({ kind: "orchestrator.main_not_moved", subject: refKey(subject), actor: ACTOR, data: { remote: config.remote, branch: config.mainBranch, reason: `Agents may read a stale ${config.mainBranch} here: ${left}.` } }, iso(now()));
    } else if (left === null) mainLeft.delete(cwd);
    const ref = await baseRef(git, cwd, config.mainBranch, config.remote);
    return ref === config.mainBranch ? ref : `${config.remote}/${config.mainBranch}`;
  }

  async function start(request: SessionRequest): Promise<Session> {
    // Marked before anything is awaited: a caller that checks `busy` and then starts (the tick, a chat turn) cannot be overtaken.
    const key = refKey(request.subject);
    preparing.set(key, (preparing.get(key) ?? 0) + 1);
    try {
      return await startSession(request);
    } finally {
      const left = (preparing.get(key) ?? 1) - 1;
      if (left > 0) preparing.set(key, left);
      else preparing.delete(key);
    }
  }

  async function startSession(request: SessionRequest): Promise<Session> {
    const given = deps.config();
    // A model in place of the role's goes to the provider (and on the session) as the role's own.
    const config = request.model ? { ...given, roles: { ...given.roles, [request.role]: { ...given.roles[request.role], model: request.model } } } : given;
    const provider = deps.provider?.(config, request) ?? providerFor(config, request.role);
    // A core rule: a session runs only where the CLI itself refuses the commands its role may not run.
    if (provider.commandLimit !== "allowlist") {
      return stillborn(request, `Refused: the agent provider ${provider.name} cannot hold a session to the role's allowedTools (it limits commands with a ${provider.commandLimit} only), and whether that is enough is a person's decision.`);
    }
    // The board and the session list see the session from now on, not only once its folder is ready (a clone, a fetch can take a while): the Item is held from the claim.
    const id = newId();
    provisional.set(refKey(request.subject), id);
    store.put({ ref: { host: SESSION_HOST, kind: "session", id }, role: request.role, subject: request.subject, status: "starting", attempt: request.attempt, startedAt: iso(now()), ...(request.reviewer ? { reviewer: request.reviewer.name, reviewerKey: roleKey(request.reviewer) } : {}) } satisfies Session, ACTOR, iso(now()));
    const streamPath = join(config.streamsDir, `${id}.ndjson`);
    let cwd: string;
    /** Where the session to resume ran, as it was spelled then: the agent CLI keeps a session per folder. */
    let ranIn: string | undefined;
    let command: Launch;
    let hasSchema: boolean;
    let schema: string | undefined;
    let mainAtStart: string | undefined;
    let headAtStart: string | undefined;
    let pushedAtStart: string | undefined;
    try {
      if (request.chat && !(request.resume && request.message)) throw new Error("a chat turn needs the session to resume and a person's message");
      const role = loadRole(config.promptsDir, request.role);
      // A chat turn keeps the role's model, permission mode and tools but not its answer schema: the reply is free text.
      const spec = request.chat ? { role: role.role, template: role.template } : role;
      hasSchema = spec.schema !== undefined;
      schema = spec.schema;
      const notes: { text: string; behind: boolean }[] = [];
      const noted = (text: string, behind: boolean): void => void notes.push({ text, behind });
      // A chat turn, or a held implementor's own resume, goes on in the checkout as it left it; another resumed session is brought up too,
      // unless it has an operation under way there (a merge it was resolving, say), and told (#284).
      cwd = await prepareWorkspace(config, request.subject, request.workspace, request.branch, request.chat || request.held ? undefined : request.resume ? "resumed" : "fresh", noted);
      // A reused worktree may not be the folder the session to resume ran in; the agent CLI keeps a session per folder, so it starts afresh
      // with the prompt: a fresh session after all, brought up to the remote's branch as one before anything else is put there (#282).
      if (request.resume) {
        const ran = store.list<Session>("session", SESSION_HOST).find((each) => each.agentSessionId === request.resume && each.cwd !== undefined);
        if (ran?.cwd && samePath(ran.cwd, cwd)) ranIn = ran.cwd;
        else if (ran?.cwd && config.workspaces.kind === "worktree" && !request.chat) {
          const { resume: _elsewhere, ...fresh } = request;
          request = fresh;
          // What the resume was told about the checkout is said again, as to a fresh session.
          notes.length = 0;
          cwd = await prepareWorkspace(config, request.subject, request.workspace, request.branch, "fresh", noted);
        }
      }
      const base = await freshBase(config, cwd, request.subject);
      // Where main is now, before the agent can push to it: read once the session runs, it may hold the session's own merge.
      const read = await git(["rev-parse", "--verify", "--quiet", `${base}^{commit}`], cwd);
      if (read.code === 0) mainAtStart = read.stdout.trim();
      // What a reviewer reads, before anyone can commit during its session. A resumed one read the first part of its answer earlier: what
      // the branch was at then counts, and its catch-up may have brought commits since (#612).
      if (request.role === "review" && !request.chat) {
        const before = request.resume ? store.list<Session>("session", SESSION_HOST).find((each) => each.agentSessionId === request.resume && each.headAtStart !== undefined) : undefined;
        const at = before ? null : await git(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], cwd);
        headAtStart = before?.headAtStart ?? (at?.code === 0 ? at.stdout.trim() : undefined);
        // As the preparation of the folder just fetched it.
        const pushed = before ? null : await git(["rev-parse", "--verify", "--quiet", `refs/remotes/${config.remote}/${request.branch}^{commit}`], cwd);
        pushedAtStart = before ? before.pushedAtStart : pushed?.code === 0 ? pushed.stdout.trim() : undefined;
      }
      // A fresh worktree gets back the edits the item's last session left uncommitted; the session is told.
      const restored = config.workspaces.kind === "worktree" ? await restoreWip(git, cwd, wipPatchPath(config.streamsDir, request.workspace)) : null;
      const unset = await setUp(config, request, cwd);
      if (unset) return unset;
      deps.media?.prepare(cwd);
      // A resumed session with a message (findings, a failed merging) is sent only the message: it has the prompt already.
      // A review role's focus (#463), its file read as the main branch has it.
      const focus = request.reviewer ? await focusText(git, cwd, `refs/remotes/${config.remote}/${config.mainBranch}`, request.reviewer, reviewRoles(config).length) : "";
      const rendered = request.resume && request.message ? request.message : renderTemplate(spec.template, { setup: setupPromptLine(config), decisions: NO_DECISIONS, recheck: "", children: "", hierarchy: "", history: "", nothingCommitted: "", personReview: "", media: mediaPromptText(mediaShared(config)), ...request.vars, base, focus });
      const told = request.message && rendered !== request.message ? `${rendered}\n\n${request.message}` : rendered;
      // What it must know about its branch first (another machine's work it could not be merged with, #271). Only an implementor may
      // commit, so only it is told to merge; a reviewer of a branch that lacks that work here (`behind`: it could not be merged in) is told
      // not to approve it as it is, but to send it back (#282). A left merge aborted alone is only said.
      const said = notes.map((each) => each.text);
      const behind = notes.some((each) => each.behind);
      if (notes.length > 0) {
        const reason = behind
          ? `The ${request.role} session on ${request.subject.id} starts on ${request.branch} as it is here, without work another machine pushed: ${said.join(" ")}`
          : `The ${request.role} session on ${request.subject.id} starts on ${request.branch}, up to date: ${said.join(" ")}`;
        store.appendEvent({ kind: "orchestrator.branch_behind", subject: refKey(request.subject), actor: ACTOR, data: { reason, behind } }, iso(now()));
      }
      const first = notes.length === 0 || request.chat ? undefined
        : request.role === "implement" ? said.join("\n")
        : request.role === "review" ? (behind ? `${said.join("\n")} You review the branch as it is here: do not approve it; request changes, so the implementor merges that work first.` : said.join("\n"))
        : undefined;
      const prompt = first ? `${first}\n\n${told}` : told;
      const env = deps.env ?? process.env;
      command = provider.launch({
        config, role: spec.role, prompt: restored ? `${prompt}\n\n${restored}\n` : prompt, partial: request.chat === true, env: withoutTokens(env, itemToken(config, env)), streamPath, nodePath: process.execPath,
        ...(spec.schema ? { schema: spec.schema } : {}), ...(request.resume ? { resume: request.resume } : {}),
      });
      mkdirSync(config.streamsDir, { recursive: true });
    } catch (error) {
      // Not known whether another machine pushed the work: nothing starts, and the tick tries again (#271).
      // The session record shown since the claim goes (it never ran: no failure, no orphan for a later run to find); the caller, which
      // took the units, gives them back.
      if (error instanceof RemoteUnread) {
        provisional.delete(refKey(request.subject));
        store.remove({ host: SESSION_HOST, kind: "session", id }, ACTOR, iso(now()));
        throw error;
      }
      const message = error instanceof Error ? error.message : String(error);
      return stillborn(request, error instanceof PathRefused ? `Refused: ${message}` : error instanceof NoFreeClone ? message : `Could not prepare the session: ${message}`);
    }

    // The checked folder, as the session to resume or the configuration spells it; looked at again, as it is now.
    const folder = ranIn !== undefined && samePath(ranIn, cwd) ? ranIn : commandFolder(config, cwd);
    const startedMs = now();
    const session: Session = {
      ref: { host: SESSION_HOST, kind: "session", id },
      role: request.role,
      subject: request.subject,
      status: "starting",
      model: config.roles[request.role].model,
      provider: provider.name,
      attempt: request.attempt,
      startedAt: iso(startedMs),
      streamPath,
      cwd: folder,
      ...(mainAtStart ? { mainAtStart } : {}),
      ...(headAtStart ? { headAtStart } : {}),
      ...(pushedAtStart ? { pushedAtStart } : {}),
      ...(request.reviewer ? { reviewer: request.reviewer.name, reviewerKey: roleKey(request.reviewer) } : {}),
    };
    if (request.resume) session.agentSessionId = request.resume;
    if (request.chat) session.chat = true;

    const env = { ...command.env };
    // Commits are the session's, not the person's whose machine this is.
    Object.assign(env, identityEnv(sessionIdentity(request.role, request.subject.id, session.model ?? "", config.machineName)));
    // The instance of each resource unit the session holds (its emulator's port, its database's name).
    if (request.env) Object.assign(env, request.env);

    let settle: (session: Session) => void = () => undefined;
    const done = new Promise<Session>((resolve) => (settle = resolve));
    finishedSessions.set(id, done);

    let child: ChildProcess;
    try {
      child = processes.spawn(command.command, command.args, { cwd: folder, env, stdin: command.stdin !== undefined, advice: provider.advice });
    } catch (error) {
      finishedSessions.delete(id);
      return stillborn(request, `Could not start the agent: ${error instanceof Error ? error.message : String(error)}`);
    }
    provisional.delete(refKey(request.subject));

    const entry: Live = {
      session, child, provider, env, workspace: request.workspace, hasSchema, startedMs,
      parser: provider.reader(() => iso(now()), cwd, schema),
      file: createWriteStream(streamPath, { flags: "a" }),
      lastEventMs: startedMs, lastWriteMs: 0, stderrTail: "", over: false, done, settle,
    };
    entry.file.on("error", () => undefined);
    live.set(id, entry);
    if (child.pid !== undefined) {
      session.pid = child.pid;
      session.status = "running";
    }
    save(entry);

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => onChunk(entry, chunk));
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => (entry.stderrTail = (entry.stderrTail + chunk).slice(-2000)));
    let spawnError: Error | undefined;
    child.on("error", (error) => {
      spawnError = error;
      // Without a pid there will be no close event.
      if (child.pid === undefined) finish(entry, null, null, error);
    });
    child.on("close", (code, signal) => finish(entry, code, signal, spawnError));
    if (command.stdin !== undefined && child.stdin) {
      child.stdin.on("error", () => undefined);
      child.stdin.end(command.stdin);
    }
    return session;
  }

  async function reconcile(): Promise<void> {
    const config = deps.config();
    const at = now();
    const stallMs = config.settings.stallTimeoutMinutes.value * 60_000;
    const hardMs = config.settings.sessionTimeoutMinutes.value * 60_000;
    for (const entry of live.values()) {
      if (entry.kill || entry.over) continue;
      if (at - entry.startedMs > hardMs) {
        kill(entry, "failed", `Timed out: still running after ${config.settings.sessionTimeoutMinutes.value} minutes. Killed.`);
      } else if (at - entry.lastEventMs > stallMs) {
        kill(entry, "stalled", `Stalled: no event for ${config.settings.stallTimeoutMinutes.value} minutes. Killed.`);
        save(entry);
      }
    }

    // Sessions the store calls live that this process neither holds nor prepares: left by an earlier run.
    const prepared = new Set(provisional.values());
    for (const session of store.list<Session>("session", SESSION_HOST)) {
      if (session.status !== "starting" && session.status !== "running" && session.status !== "stalled") continue;
      if (session.finishedAt || live.has(session.ref.id) || prepared.has(session.ref.id)) continue;
      let what = "its process is gone";
      if (session.pid !== undefined && processes.isAlive(session.pid)) {
        const startedMs = Date.parse(session.startedAt);
        if (startedMs < processes.bootTimeMs()) {
          what = `the machine restarted since, so process ${session.pid} is another program and was left alone`;
        } else {
          // Pids are reused (Windows does it quickly, and a shutdown that hibernates does not reset the boot time), so the process
          // must also have been created when this session started: at most SPAWN_BEFORE_MS before it was recorded, not after.
          const created = await processes.startTimeMs(session.pid);
          if (created === null) {
            // It may be this session's agent, still working: the session stays running (two agents must not share a worktree), until
            // the process is gone or the session's time limit is up, when it is over as a failure, not as left by a restart.
            if (at - startedMs <= hardMs) continue;
            const over: Session = { ...session, status: "failed", finishedAt: iso(at), endReason: `Timed out: left by an earlier run of Scope Soup; process ${session.pid} is there but its start time could not be read, so it was left alone, and the session is older than ${config.settings.sessionTimeoutMinutes.value} minutes.` };
            store.tx(() => {
              if (store.getValue(sessionResultKey(session.ref.id)) === null) store.setValue(sessionResultKey(session.ref.id), "{}");
              store.put(over, ACTOR, iso(at));
            });
            continue;
          } else if (created > startedMs + SPAWN_AFTER_MS || created < startedMs - SPAWN_BEFORE_MS) {
            what = `process ${session.pid} was created at ${iso(created)}, not when the session started, so it is another program and was left alone`;
          } else {
            processes.killTree(session.pid, created);
            what = `its process ${session.pid} was still there and was killed`;
          }
        }
      }
      const over: Session = { ...session, status: "failed", finishedAt: iso(at), endReason: `Orphaned: left by an earlier run of Scope Soup; ${what}.`, orphaned: true };
      store.tx(() => {
        if (store.getValue(sessionResultKey(session.ref.id)) === null) store.setValue(sessionResultKey(session.ref.id), "{}");
        store.put(over, ACTOR, iso(at));
      });
    }
  }

  return {
    start,
    reconcile,

    stopAll(reason, roles) {
      for (const role of roles ?? ROLES) stops[role]++;
      let stopped = 0;
      for (const entry of live.values()) {
        if (entry.kill || entry.over || (roles && !roles.includes(entry.session.role))) continue;
        kill(entry, "cancelled", reason);
        stopped++;
      }
      return stopped;
    },

    stopFor(subject, reason, stepsOnly) {
      let stopped = 0;
      for (const entry of live.values()) {
        if (entry.kill || entry.over || refKey(entry.session.subject) !== refKey(subject) || (stepsOnly && entry.session.chat)) continue;
        kill(entry, "cancelled", reason);
        stopped++;
      }
      return stopped;
    },

    running() {
      return live.size;
    },

    async takeWorkspace(item, workspace, branch, head) {
      const config = deps.config();
      if (config.workspaces.kind !== "pool") return null;
      return takeClone(poolDeps(config), item, workspace, branch, head);
    },

    async releaseWorkspace(workspace, reason) {
      for (const entry of live.values()) {
        if (entry.workspace === workspace) throw new Error(`Workspace ${workspace} is in use by session ${entry.session.ref.id}.`);
      }
      const config = deps.config();
      if (config.workspaces.kind === "pool") await releaseClone(poolDeps(config), workspace, reason);
      else await releaseSlot({ store, config, git, at: iso(now()) }, workspace, wipPatchPath(config.streamsDir, workspace), reason);
    },

    async sweepLeftovers(work) {
      const config = deps.config();
      // A pool's clones are listed by a person; only Scope Soup's own clone of reused worktrees is swept.
      if (config.workspaces.kind === "pool") return;
      const sessions = [...live.values()].map((entry) => ({ item: refKey(entry.session.subject), branch: workBranch(entry.session.subject) }));
      await sweepLeftovers({ store, git: gitRefs(git, config.repoPath, config.remote, config.mainBranch), at: iso(now()), live: [...work, ...sessions] });
    },

    async deleteBranch(branch, only) {
      const config = deps.config();
      if (branch === config.mainBranch || !branch.startsWith(BRANCH_PREFIX) || branch.length === BRANCH_PREFIX.length) {
        throw new Error(`Refusing to delete ${branch}: only item branches (${BRANCH_PREFIX}...) are deleted, never the main branch.`);
      }
      // In the pool, the clone that has the branch, or any clone to reach the remote from: no clone holding it is no error.
      const repo = branchRepo(config, branch) ?? poolRepos(config)[0] ?? null;
      if (config.workspaces.kind === "pool") await deleteBranchInPool(poolDeps(config), branch);
      else await deleteBranch(git, config.repoPath, branch, config.workspacesDir);
      // The work branch pushed while the Item waited for a person (#271) goes with it.
      if (repo !== null && !only?.localOnly) await deleteRemoteBranch(git, repo, config.remote, branch, deps.sharedWork?.() === true);
    },

    async commitWork(workspace, branch, message) {
      const config = deps.config();
      const path = heldPath(config, workspace);
      // Holding no worktree or clone (freed when it was parked): what it had uncommitted is in its patch, not here.
      if (!path) return null;
      return commitAll(git, path, branch, message, identityEnv(scopeSoupIdentity(branch, config.machineName)));
    },

    async unpushed(branch, workspace) {
      const config = deps.config();
      const strict = deps.sharedWork?.() === true;
      // With no job's workspace (an owed push), or no holding naming the branch (the store was lost, say), every clone of the pool that
      // has it is looked at.
      const repo = workspace === undefined && config.workspaces.kind === "pool" ? null : branchRepo(config, branch);
      if (repo === null) {
        for (const each of poolRepos(config)) {
          try {
            if ((await localBranches(git, each, branch)).has(branch) && (await unpushedCommits(git, each, config.mainBranch, config.remote, branch, strict))) return true;
          } catch {
            return true;
          }
        }
        return false;
      }
      if (await unpushedCommits(git, repo, config.mainBranch, config.remote, branch, strict)) return true;
      const path = workspace === undefined ? null : config.workspaces.kind === "pool" ? (loadHoldings(store)[workspace]?.held ? repo : null) : slotPathFor(store, config, workspace);
      return path !== null && existsSync(path) && (await hasUncommitted(git, path));
    },

    async pushedHead(branch) {
      const config = deps.config();
      const repo = await repoWithBranch(config, branch);
      if (repo === null || (await git(["remote", "get-url", config.remote], repo)).code !== 0) return null;
      const there = await remoteBranch(git, repo, config.remote, branch);
      return there === null ? null : (await git(["rev-parse", "--verify", "--quiet", `${there}^{commit}`], repo)).stdout.trim() || null;
    },

    async clearBranches(closed) {
      const config = deps.config();
      const repos = config.workspaces.kind === "pool" ? poolRepos(config) : [config.repoPath];
      const deleted: string[] = [];
      const kept: string[] = [];
      if (repos.length === 0) return { deleted, kept };
      let pushed: Map<string, string> | null;
      let unread: string | undefined;
      try {
        pushed = await pushedBranches(git, repos[0]!, config.remote, BRANCH_PREFIX);
      } catch (error) {
        pushed = null;
        unread = error instanceof Error ? error.message : String(error);
      }
      const local = await Promise.all(repos.map(async (repo) => ({ repo, branches: await localBranches(git, repo, BRANCH_PREFIX) })));
      // The closed Items' pushed branches are fetched where they are judged, in one fetch per clone: a head that was never fetched here
      // cannot be told apart from lost work. One that still is not known is kept.
      const wanted = closed.map((each) => each.branch).filter((branch) => pushed?.has(branch));
      // In batches of 100 refspecs, each on its own: one that fails leaves its branches unknown (kept), not the others.
      for (const repo of repos) {
        const refspecs = wanted.filter((branch) => repo === repos[0] || local.find((each) => each.repo === repo)?.branches.has(branch)).map((branch) => `+refs/heads/${branch}:refs/remotes/${config.remote}/${branch}`);
        for (let start = 0; start < refspecs.length; start += 100) {
          try {
            await git(["fetch", "--quiet", config.remote, ...refspecs.slice(start, start + 100)], repo);
          } catch {
            // Kept: their heads stay unknown here.
          }
        }
      }
      const ahead: Record<string, number> = {};
      for (const { branch, done, discard, merged } of closed) {
        try {
          const here = local.filter((each) => each.branches.has(branch));
          const there = pushed?.get(branch);
          if (here.length === 0 && there === undefined) continue;
          // Not known what the remote has: a local branch is left for a later look, unless a person said to delete it.
          if (here.length > 0 && pushed === null && !discard) continue;
          // On main, or within a revision that merged (#352); not known (an object never fetched) is not.
          const landed = async (repo: string, head: string): Promise<boolean> => {
            for (const tip of [await baseRef(git, repo, config.mainBranch, config.remote), ...(merged ?? [])]) if ((await isAncestor(git, repo, head, tip)) === true) return true;
            return false;
          };
          // Safe when known to be landed or, for a done Item, on what is pushed.
          let safe = true;
          for (const { repo, branches } of here) {
            const head = branches.get(branch)!;
            if (!(await landed(repo, head)) && (!done || there === undefined || (await isAncestor(git, repo, head, there)) !== true)) safe = false;
          }
          // Pushed work that did not land: a done Item's (closed by hand, or pushed beyond what merged) stays where it can be found, and an
          // abandoned Item's is asked about first (#342).
          if (safe && there !== undefined && !(await landed(here[0]?.repo ?? repos[0]!, there))) safe = false;
          // A person threw the work away (said Delete, #342): it goes, here and pushed, safe or not.
          if (!safe && !discard) {
            kept.push(branch);
            if (!done) {
              const counted = await workNotOnMain(config, [...here.map(({ repo, branches }) => ({ repo, head: branches.get(branch)! })), ...(there !== undefined ? [{ repo: here[0]?.repo ?? repos[0]!, head: there }] : [])]);
              if (counted !== null) ahead[branch] = counted;
            }
            continue;
          }
          if (config.workspaces.kind === "pool") await deleteBranchInPool(poolDeps(config), branch);
          else if (here.length > 0) await deleteBranch(git, config.repoPath, branch, config.workspacesDir);
          // With a lease on the head that was judged: one another machine pushed since is not deleted.
          if (there !== undefined) await deleteRemoteBranch(git, repos[0]!, config.remote, branch, true, there);
          deleted.push(branch);
        } catch {
          kept.push(branch);
        }
      }
      return { deleted, kept, ...(unread ? { unread } : {}), ...(Object.keys(ahead).length > 0 ? { ahead } : {}) };
    },

    async pushBranch(branch, workspace) {
      const config = deps.config();
      // In a pool, the clone that has the branch, also when no holding names it (a wait rebuilt after the store was lost).
      const repo = await repoWithBranch(config, branch);
      if (repo === null) throw new Error(`No clone of the pool has ${branch}, so it is not pushed.`);
      try {
        await pushBranch(git, repo, config.remote, branch);
        return;
      } catch (error) {
        // Another machine pushed meanwhile: its work is merged in first, never forced over. Any other failure is what it is.
        if (!(error instanceof PushBehind)) throw error;
        const held = workspace === undefined ? null : config.workspaces.kind === "pool" ? (loadHoldings(store)[workspace]?.held ? repo : null) : slotPathFor(store, config, workspace);
        // A pool clone may have it checked out while no Item holds the clone. The project's own checkout (worktree mode) is the person's:
        // never merged into; a branch checked out there is refused (`catchUpDetached`).
        const path = held ?? (config.workspaces.kind === "pool" && (await git(["symbolic-ref", "--quiet", "--short", "HEAD"], repo)).stdout.trim() === branch ? repo : null);
        const checkout = path !== null && existsSync(path) ? path : null;
        const env = identityEnv(scopeSoupIdentity(branch, config.machineName));
        // With no checkout of it (its worktree was freed), in a worktree of its own under Scope Soup's streams folder.
        const note = checkout !== null
          ? await catchUpBranch(git, checkout, config.remote, branch, env, true)
          : await catchUpDetached(git, repo, config.remote, branch, join(config.streamsDir, `merge-${branch.replace(/[^A-Za-z0-9._-]/g, "-")}`), env);
        if (note) throw new MergeConflict(`${error.message}. ${note}`);
      }
      await pushBranch(git, repo, config.remote, branch);
    },

    async fetchWork(branch, head, bring) {
      const config = deps.config();
      // In a pool with no clone that has the branch, the first clone reads the remote; a branch is made there only for a hand-over.
      const repo = (await repoWithBranch(config, branch)) ?? (config.workspaces.kind === "pool" ? poolRepos(config)[0] ?? null : config.repoPath);
      if (repo === null) return "missing";
      return fetchWork(git, repo, config.remote, config.mainBranch, branch, head, bring);
    },

    instance: randomUUID(),

    async changedPaths(branch) {
      const config = deps.config();
      const repo = repoOf(config, branch);
      return changedPaths(git, repo, config.mainBranch, config.remote, branch);
    },

    async commitsAhead(branch) {
      const config = deps.config();
      const repo = repoOf(config, branch);
      return commitsAhead(git, repo, config.mainBranch, config.remote, branch);
    },

    async workHeld(branch, workspace, built = true) {
      const config = deps.config();
      try {
        const repos = config.workspaces.kind === "pool" ? poolRepos(config) : [config.repoPath];
        let there = false;
        for (const repo of repos) {
          if (!(await localBranches(git, repo, branch)).has(branch)) continue;
          there = true;
          const ahead = await commitsAhead(git, repo, config.mainBranch, config.remote, branch);
          if (ahead > 0) return `The branch ${branch} in ${repo} has ${plural(ahead, "commit")} over ${config.mainBranch}.`;
        }
        const path = heldPath(config, workspace);
        const here = async (): Promise<string | null> => {
          if (!path || !existsSync(path)) return built ? `The workspace of ${branch} is gone, so whether it had uncommitted work cannot be told.` : null;
          if (built && !there) return `The branch ${branch} is gone, so whether it had commits cannot be told.`;
          const on = (await git(["symbolic-ref", "--quiet", "--short", "HEAD"], path)).stdout.trim();
          if (on !== branch) return `The workspace is on ${on || "no branch (a detached HEAD)"}, not on ${branch}, so the work may be there.`;
          const outside = await workOutsideBranch(git, path, await baseRef(git, path, config.mainBranch, config.remote), branch);
          if (outside) return outside;
          const dirt = await uncommitted(git, path, config.workspaces.kind === "pool" ? config.workspaces.keep ?? [] : []);
          if (dirt.length > 0) return `The workspace has uncommitted changes (${dirt.slice(0, 5).map((line) => line.slice(3)).join(", ")}${dirt.length > 5 ? `, and ${dirt.length - 5} more` : ""}).`;
          return null;
        };
        const local = await here();
        if (local) return local;
        // Last, since only this needs the remote, and a person has to look at anything above however it answers. Pushed by another
        // machine or by a person, compared with the remote's main as it is now: this machine's may be older than the one the branch was
        // made from. A repository without that remote has nothing pushed; one that cannot be read may have (`RemoteUnread`, where work is shared).
        const from = repos[0];
        if (from && (await git(["remote", "get-url", config.remote], from)).code === 0) {
          const pushed = await remoteBranch(git, from, config.remote, branch, deps.sharedWork?.() === true);
          if (pushed) {
            const main = await fetchMain(git, from, config.mainBranch, config.remote).catch((error: unknown) => {
              throw new RemoteUnread(`${config.remote}'s ${config.mainBranch} could not be fetched: ${error instanceof Error ? error.message : String(error)}`.slice(0, 300));
            });
            const ahead = await git(["rev-list", "--count", `${main}..${pushed}`], from);
            if (ahead.code !== 0) throw new Error(`git rev-list failed: ${ahead.stderr.trim()}`);
            if (Number(ahead.stdout) > 0) return `The branch ${branch} on ${config.remote} has ${plural(Number(ahead.stdout), "commit")} over ${config.mainBranch}.`;
          }
        }
        return null;
      } catch (error) {
        if (error instanceof RemoteUnread) throw error;
        return `The branch ${branch} or its workspace could not be read (${error instanceof Error ? error.message : String(error)}).`;
      }
    },

    async head(branch) {
      const config = deps.config();
      const repo = repoOf(config, branch);
      const result = await git(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}^{commit}`], repo);
      if (result.code !== 0) throw new Error(`The branch ${branch} is not there.`);
      return result.stdout.trim();
    },

    async fetchMain(branch) {
      const config = deps.config();
      const repo = repoOf(config, branch);
      return { repo, main: await fetchMain(git, repo, config.mainBranch, config.remote) };
    },

    async contains(branch, ancestor, descendant) {
      const config = deps.config();
      const repo = repoOf(config, branch);
      return isAncestor(git, repo, ancestor, descendant);
    },

    async mergeBase(branch, a, b) {
      const config = deps.config();
      const repo = repoOf(config, branch);
      return mergeBaseOf(git, repo, a, b);
    },

    async squashed(branch, commit, base, head, tip) {
      const config = deps.config();
      const repo = repoOf(config, branch);
      return squashedOnMain(git, repo, commit, base, head, tip);
    },

    async commitsTouching(branch, since, until, paths, max) {
      const config = deps.config();
      const repo = repoOf(config, branch);
      return commitsTouching(git, repo, since, until, paths, max);
    },

    busy(subject) {
      const key = refKey(subject);
      if (preparing.has(key)) return true;
      for (const entry of live.values()) if (!entry.over && refKey(entry.session.subject) === key) return true;
      return false;
    },

    finished(sessionId) {
      return finishedSessions.get(sessionId) ?? Promise.reject(new Error(`No session ${sessionId} was started by this runner.`));
    },
  };
}
