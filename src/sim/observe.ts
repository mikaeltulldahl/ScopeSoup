// What the checker reads after each step: only what a person or another program could read (the store, the fake host, the
// board and the Item pages, the events since the step before, the fake runner and git), plus the simulator's own ledger.

import { loadOutbox, withOutbox } from "../orchestrator/outbox.ts";
import { buildBoard } from "../core/board.ts";
import { buildIndex } from "../core/snapshot.ts";
import { DEFAULT_BUDGETS } from "../orchestrator/machineStore.ts";
import type { RoleMode } from "../config/types.ts";
import type { CardView } from "../core/views.ts";
import type { Change, LogRecord, RecordedAnswer, Ref, ScopeSoupEvent, Session, UsageSample, UsageWindowKind, WorkItem } from "../model/types.ts";
import { refKey } from "../model/types.ts";
import type { Job } from "../orchestrator/jobs.ts";
import type { SessionRequest } from "../orchestrator/ports.ts";
import type { TickReport } from "../orchestrator/tick.ts";
import { loadSnapshot } from "../server/snapshot.ts";
import { readOwedPushes } from "../orchestrator/owedPushes.ts";
import { knownAnswers } from "../store/answers.ts";
import { switchState } from "../store/control.ts";
import type { Commit, FakeGit, StashEntry, Worktree } from "./git.ts";
import type { FirstStep, Role, W } from "./waits.ts";
import { firstStep, isBusy, pathsInUse, personHolds, unreadChild, unreadChildKey, recordOf, waitsFor } from "./waits.ts";
import type { Wait } from "../core/waits.ts";
import { waitsFor as productWaitsFor } from "../core/waits.ts";
import { itemTextHash } from "../core/answerReuse.ts";
import { clearWithoutTriage } from "../core/statedSize.ts";
import { phaseOf, pickOf } from "../orchestrator/phase.ts";
import type { Action, Ledger, PageJson, SimWorld } from "./world.ts";
import { readLinks } from "../store/links.ts";
import type { Posted, SimGithub } from "./github.ts";
import { labelsOf } from "./github.ts";
import { keepsOf, parkedOf, sessionIdOf } from "../orchestrator/jobs.ts";

export interface ItemObs {
  key: string;
  id: string;
  item: WorkItem;
  /** The Item as the fake host has it; null while the host does not answer. */
  host: WorkItem | null;
  job?: Job;
  w: W;
  /** With no job, where a tick takes it as new: the step its job would start with, and why that has not started (`firstStep`). */
  next?: FirstStep;
  /** The product's own W (`src/core/waits.ts`) from the job's phase and the same world the checker reads; A1 compares the two. */
  product?: Wait;
  card?: CardView;
  /** The questions this machine's board asks on it, in words. */
  asks?: string[];
  /** The served page with the server's additions (moves), for Items that wait for a person, or whose questions are all answered. */
  served?: PageJson | null;
  /** The paths its triage named. */
  paths: string[];
  /** The paths in use: a person's, else its triage's (#369). */
  used: string[];
  /** The live sessions on it. */
  live: { id: string; role: Role }[];
}

export interface GitObs {
  main: string;
  branches: Map<string, string>;
  /** The remote's branches other than main. */
  pushed: Map<string, string>;
  tags: Map<string, string>;
  stash: StashEntry[];
  worktrees: Worktree[];
  /** Scope Soup's tags, branches (full names) and stash entries (`stash:<sha>`) that hold work on neither main nor their Item's pushed branch. */
  unique: Set<string>;
  owners: Map<string, { item?: string; scopesoup: boolean }>;
  deleted: { ref: string; madeBy?: { item?: string; scopesoup: boolean }; unmerged: boolean }[];
  /** The remote's branches this machine deleted, with whether their head was not on main then (#342). */
  remoteDeleted: { branch: string; sha: string; unmerged: boolean }[];
  mainMoves: { sha: string; how: string; item?: string }[];
  contains(ancestor: string, descendant: string): boolean | null;
  commit(sha: string): Commit | undefined;
  /** How many commits on `until` since `since` touch any of `paths` (as `git log since..until -- paths` counts them); an unknown `since` counts as one. */
  touching(since: string, until: string, paths: readonly string[]): number;
}

export interface StartObs {
  session: string;
  item: string;
  role: Role;
  limitAtStart: number;
  request: SessionRequest;
}

export interface GithubObs {
  /** Every comment ever made there, in order. */
  posted: readonly Posted[];
  /** Per issue, Scope Soup's questions that stand, each with the first answer that names it. */
  asked: Map<string, ReturnType<SimGithub["answered"]>>;
  /** The issues' labels. */
  labels: Map<string, string[]>;
  /** The issues this machine's own write closed, each with `troubles` at that moment (#459). */
  soupClosed: ReadonlyMap<string, number>;
  /** The texts of the issues, as they are there. */
  bodies: Map<string, string>;
  /** What Scope Soup changed of other people's, in words. */
  touched: readonly string[];
  login: string;
  /** Each machine's clock minus GitHub's, in milliseconds. */
  skews: ReadonlyMap<string, number>;
  /** A poll ended in this step with everything read, and no request of the step failed or was answered from before a write. */
  polled: boolean;
  /** The last of them read every issue again. */
  full: boolean;
  /** Who may answer could not be read lately: this machine asks again within a minute, and takes no reply until then (#482). */
  rightsUnread: boolean;
  /** Nor could the relationships: read again within a minute too. */
  linksUnread: boolean;
  /** GitHub refuses every request now, after a rate limit. */
  limited: boolean;
  /** The records' remote could not be reached when the last tick began, so no claim could be shared. */
  recordsDown: boolean;
  /** It cannot be reached now: what this machine writes to the records waits here. */
  recordsOffline: boolean;
  /** How many of Scope Soup's requests so far failed, were refused or were answered from before a write. */
  troubles: number;
  /** The issues closed there now, whatever this machine could read. */
  closed: Set<string>;
  /** The records' lines of an Item as this machine has them: shared, and its own still waiting for the remote. */
  mine: (item: Ref) => readonly LogRecord[];
}

export interface Observation {
  seed: number;
  /** The id of the Items' host. */
  host: string;
  /** The machine observed (one of several in the multiplayer profile). */
  machine?: string;
  step: number;
  action: Action;
  at: string;
  level: number;
  slots: number;
  /** A person reviews every approved change before the merge queue (#462). */
  personReviews?: boolean;
  /** The world's two review roles run so (#463). */
  reviewers?: RoleMode;
  switches: Record<Role | "mergeQueue", string>;
  usageReserve: boolean;
  /**
   * Some window's use is over its pace line even at the end of the longest session (the session timeout from now): no session may
   * start then but by the kick, one while nothing runs (#223).
   */
  overPace: boolean;
  /** The product's snapshot says that pacing holds starts back: it knows more of it than `overPace` does. */
  paced?: boolean;
  /**
   * Some window's use is over its pace line now and more than a fresh window's (about one session's worth): with nothing running, no
   * session may start either (the kick is for a fresh window, #223).
   */
  kickBlocked: boolean;
  /** What waits for a person, counted by the checker: Items parked for one (not in the queue's hands) or with decisions to look at, and drafts. */
  waiting: number;
  /** The share of use the triages Scope Soup takes again on its own may take (`settings.retriageShare`, #217). */
  retriageShare: number;
  /** The waiting caps the configuration holds. */
  caps: { triage: number; work: number };
  fair: boolean;
  items: ItemObs[];
  sessions: Session[];
  /** Sessions started in this step. */
  started: StartObs[];
  liveCount: number;
  events: ScopeSoupEvent[];
  lastSeq: number;
  /** The first event and the last one seen before this step, as they read now (E2). */
  firstEvent?: string;
  answers: RecordedAnswer[];
  tick: TickReport | null;
  tickError: string | null;
  git: GitObs;
  ledger: Ledger;
  /** Requests made in this step (a slice of the ledger). */
  requests: Ledger["requests"];
  /** The multiplayer profile: the answers people gave on the other machines' boards, which this machine reads from the logs (B1). */
  answersElsewhere?: Ledger["answers"];
  /** Several machines: the sessions each other machine ended, one list per machine. */
  endedElsewhere?: Ledger["ended"][];
  /** The multiplayer profile: the requests people made on the other machines' boards (a pick there is carried out here, J1). */
  requestsElsewhere?: Ledger["requests"];
  /** On GitHub, several machines: the rewrite comments another machine's job is parked on (P7). */
  rewritesElsewhere?: string[];
  /** `retries`: swaps refused because another push got in first, since the start (5 in a row and a write gives up: "the remote kept moving"). */
  remote: { refusedRewrites: number; down: boolean; items: number; retries: number; refusing?: string[] };
  /** The pushes this machine owes for jobs that went (`orchestrator.owed_pushes`). */
  owed?: { branch: string; since: string; error?: string }[];
  /** The Items this machine owes log lines (its outbox, #337 step 3), by key. */
  owing?: string[];
  /** The host's Items as read at a version of the remote, so an unchanged remote is not read again; the last read while it is down. */
  hostRead?: { version: number; items: Map<string, WorkItem> };
  /** Items in the queue's hands. */
  queued: string[];
  /** Items the board lists as waiting in the merge queue. */
  listed?: string[];
  /** A drain of this machine's queue runs. */
  draining: boolean;
  /** Where the Items are on GitHub: what it holds beyond the Items read from it, and whether this step's polls all came through. */
  github?: GithubObs;
  /** The run's end, after the fair tail: the liveness rules read it. */
  final?: true;
  /** The run has been in the fair tail for this many ticks. */
  fairTicks: number;
}

const closedState = (item: WorkItem): boolean => item.state === "done" || item.state === "abandoned";

export async function observe(world: SimWorld, seed: number, action: Action, previous: Observation | undefined, startedBefore: number): Promise<Observation> {
  const store = world.store;
  const at = world.now();
  const claimant = `scopesoup@${world.machine}`;
  // As the server's board: the project's level with the snapshot, and this machine's claimant.
  const snapshot = { ...loadSnapshot(store, world.now(), claimant), level: world.configNow.level };
  const board = buildBoard(snapshot, new Date(world.ms));
  const shown = buildIndex(snapshot);
  const asksOn = (key: string): string[] => {
    const parked = shown.parkedByWork.get(key);
    return [...(shown.work.get(key)?.openQuestions ?? []).map((each) => each.question), ...(parked ? [parked.reason, ...(parked.ask?.is === "rewrite" ? parked.ask.rewrite.questions : []).map((each) => each.question)] : [])];
  };
  const cards = new Map<string, CardView>();
  for (const lane of board.lanes) for (const card of lane.cards) cards.set(card.key, card);
  const jobs = world.jobs();
  // Read as the tick reads them: a blockers line this machine owes counts here (#298).
  const items = withOutbox(world.items(), loadOutbox(store), jobs);
  const open = new Map(items.filter((item) => !closedState(item)).map((item) => [refKey(item.ref), item]));
  // The host is read again only when the remote moved.
  let hostItems: Map<string, WorkItem> | null = null;
  if (world.remote.down === 0) {
    if (previous?.hostRead && previous.hostRead.version === world.hostVersion()) hostItems = previous.hostRead.items;
    else hostItems = await world.readHost();
  }
  const switches = {
    triage: switchState(store, "triage"), implement: switchState(store, "implement"), review: switchState(store, "review"), mergeQueue: switchState(store, "mergeQueue"),
  };
  const sample = store.latestUsageSample();
  const usageReserve = (sample?.windows ?? []).some((window) => (window.utilization ?? 0) >= 0.9);
  const settings = world.configNow.settings;
  const overPace = overThePace(sample, Date.parse(at), DEFAULT_BUDGETS, settings.sessionTimeoutMinutes.value * 60_000);
  const kickBlocked = overThePace(sample, Date.parse(at), DEFAULT_BUDGETS, 0, FRESH);
  const caps = { triage: settings.waitingCapTriage.value, work: settings.waitingCapWork.value };
  const waiting = items.filter((item) => !closedState(item)).filter((item) => {
    const job = jobs[refKey(item.ref)];
    const parked = parkedOf(job);
    const asks = job ? !!parked && parked.as !== "queued" : item.needsDecision === true;
    return asks || (item.assumptions ?? []).some((each) => !each.settled);
  }).length + items.filter((item) => !closedState(item) && item.draft).length;
  const live = [...world.runner.live.values()];
  const onMain = (head: string | undefined): boolean => !!head && world.git.contains(head, world.git.main) === true;
  // The paths an Item's work is known by: what its triage named (#187 compares these; what the branch changes is not looked at).
  const pathsOf = (job: Job): string[] => [...new Set(job.triage?.paths ?? [])];
  // What the same-files wait compares: a person's paths, when they set some, else the triage's (#369).
  const usedOf = (job: Job): string[] => pathsInUse(items.find((item) => refKey(item.ref) === refKey(job.item)), job);
  // A change the merge queue pushed is on main before the tick reads the queue's notice: until then it is busy, as the tick sees it.
  // The Items a person linked an Item to with `conflictsWith` (#368), from either side: its header, and the headers that name it; with
  // writes off, the links are in this machine's store.
  const storedConflicts = readLinks(world.store).filter((link) => link.kept === "scopesoup" && link.type === "conflictsWith").map((link) => [link.from, link.to] as const);
  const idOf = (key: string): string => key.split(":").pop()!;
  const conflictsOf = (key: string): string[] => [...new Set([...storedConflicts.flatMap(([from, to]) => (from === key ? [idOf(to)] : to === key ? [idOf(from)] : [])), ...items.flatMap((item) => (item.links ?? []).filter((l) => l.type === "conflictsWith").flatMap((l) => {
    if (refKey(item.ref) === key) return [l.item.id];
    return refKey(l.item) === key ? [item.ref.id] : [];
  }))])];
  const busy = Object.values(jobs).filter((job) => isBusy(job, parkedOf(job)?.as !== "queued" && onMain(job.head)) && open.has(refKey(job.item))).map((job) => ({ key: refKey(job.item), paths: usedOf(job), conflicts: conflictsOf(refKey(job.item)) }));
  // Items another machine's agent holds (#296), as their logs tell: the paths of the newest finished triage line (a person's over them), and their links. Until an implement or review session that succeeded, a revision or a review follows that line, one counts only for an Item triaged after it.
  // A separate transliteration of the product's rule (`namedInLog`, `holdsBack`), not an independent one: H1 guards against a wait for each other.
  const newestTriage = (log: readonly LogRecord[]): number => log.findLastIndex((line) => line.kind === "session" && line.fields.role === "triage" && typeof line.fields.ready === "boolean");
  const elsewhere = items.filter((item) => open.has(refKey(item.ref)) && !jobs[refKey(item.ref)] && item.holder?.actor.bot === true && item.holder.actor.id !== claimant && (!item.holder.until || item.holder.until > at)).flatMap((item) => {
    const log = recordOf(item);
    const t = newestTriage(log);
    // Before any triage, a person's paths are the Item's, from when they were set (#369).
    if (t < 0) {
      const person = log.findLast((line) => line.kind === "scope" && ["small", "medium", "large"].includes(line.fields.size as string));
      return person ? [{ key: refKey(item.ref), paths: pathsInUse(item, undefined), conflicts: conflictsOf(refKey(item.ref)), triagedAt: person.at }] : [];
    }
    const fields = log[t]!.fields;
    const begun = log.slice(t + 1).some((line) => line.kind === "revision" || line.kind === "review" || (line.kind === "session" && line.fields.outcome === "succeeded" && (line.fields.role === "implement" || line.fields.role === "review")));
    return [{
      key: refKey(item.ref), paths: log.some((line) => line.kind === "scope") ? pathsInUse(item, undefined) : Array.isArray(fields.paths) ? fields.paths.filter((p): p is string => typeof p === "string") : [],
      conflicts: conflictsOf(refKey(item.ref)),
      ...(begun ? {} : { triagedAt: log[t]!.at }),
    }];
  });
  const openChildrenKeys = (key: string): Ref[] => [...open.values()].filter((each) => each.parent && refKey(each.parent) === key).map((each) => each.ref);
  // Whether the Item `from` waits on `target` through the open Items' blockers and open children (#386).
  const waitsOnKey = (from: string, target: string): boolean => {
    const seen = new Set<string>([from]);
    const queue = [from];
    while (queue.length > 0) {
      const at = queue.shift()!;
      for (const ref of [...(items.find((each) => refKey(each.ref) === at)?.blockedBy ?? []), ...openChildrenKeys(at)]) {
        const key = refKey(ref);
        if (key === target) return true;
        if (seen.has(key) || !open.has(key)) continue;
        seen.add(key);
        queue.push(key);
      }
    }
    return false;
  };
  const busyFor = (item: WorkItem): { key: string; paths: string[]; conflicts: string[] }[] => {
    const log = recordOf(item);
    const t = newestTriage(log);
    // A time that is not one (not known, or not a time) sorts after every time; two such go by ref key.
    const mine = t < 0 ? NaN : Date.parse(log[t]!.at);
    const counted = elsewhere.filter((each) => {
      if (each.triagedAt === undefined) return true;
      // A machine's Scope Soup cannot start it while it waits on an open blocker or child, so it holds nothing back until then (#390).
      if (/^scopesoup@/.test(open.get(each.key)!.holder!.actor.id) && (open.get(each.key)!.blockedBy.some((ref) => open.has(refKey(ref))) || openChildrenKeys(each.key).length > 0 || unreadChild(open.get(each.key)!, items))) return false;
      const theirs = Date.parse(each.triagedAt);
      if (Number.isNaN(theirs) || Number.isNaN(mine)) return Number.isNaN(theirs) && Number.isNaN(mine) ? each.key < refKey(item.ref) : !Number.isNaN(theirs);
      return theirs < mine || (theirs === mine && each.key < refKey(item.ref));
    });
    // One that waits on this Item through open Items' blockers holds it back from nothing (the two would wait on each other for good).
    return [...busy, ...counted].filter((each) => each.key !== refKey(item.ref) && !waitsOnKey(each.key, refKey(item.ref)));
  };
  // Where claims are shared, a job's work that neither this clone, the remote's branch nor main has is on another machine and not pushed
  // yet (#344): the revision its log names, unless a person's restart or a state line (a close, a reopen) came after it there. Read from
  // git as it is now.
  const workElsewhere = (job: Job | undefined, item: WorkItem): boolean => {
    if (!job?.head || !world.claims) return false;
    const log = recordOf(item);
    const named = log.findLastIndex((line) => (line.kind === "revision" || line.kind === "review") && line.fields.sha === job.head);
    const reset = log.slice(named + 1).some((line) => line.kind === "edited" && (typeof line.fields.state === "string" || (!line.by.agent && (line.fields.restart === "todo" || line.fields.restart === "triage"))));
    if (named < 0 || reset) return false;
    const holds = (sha: string | undefined): boolean => sha !== undefined && world.git.contains(job.head!, sha) === true;
    return !holds(world.git.branches.get(job.branch)) && !holds(world.git.remoteBranches.get(job.branch)) && !holds(world.git.main);
  };
  // The Items a change that is not their own work is open or merged for.
  const covered = new Set(store.list<Change>("change").filter((change) => change.state === "open" || change.state === "merged").flatMap((change) => change.works.filter((work) => !(work.host === change.ref.host && work.id === change.ref.id)).map(refKey)));
  const itemObs: ItemObs[] = [];
  for (const item of items) {
    const key = refKey(item.ref);
    const job = jobs[key];
    const mine = live.filter((each) => refKey(each.session.subject) === key).map((each) => ({ id: each.session.ref.id, role: each.session.role as Role }));
    // A held implementor's wrap-up (#5) is the job's session too while the tick has not read its end.
    const keeps = keepsOf(job);
    const ended = sessionIdOf(job) ?? (keeps?.is === "wrapping" ? keeps.session : undefined);
    const settlingRole = ended && mine.length === 0 ? (world.store.get<Session>({ host: "scopesoup", kind: "session", id: ended })?.role as Role | undefined) : undefined;
    const wInput = {
      item, job, live: mine.map((each) => each.role), settling: !!ended && mine.length === 0, ...(settlingRole ? { settlingRole } : {}), open, switches, level: world.configNow.level, usageReserve, now: at,
      workCapped: waiting >= caps.work, triageCapped: waiting >= caps.triage, covered: covered.has(key), paceHolds: live.length === 0 && kickBlocked, liveCount: live.length, slots: world.configNow.settings.maxParallelSessions.value, busy: busyFor(item), claimant,
      workElsewhere: workElsewhere(job, item), unreadChild: unreadChild(item, items),
    };
    const w = waitsFor(wInput);
    const next = firstStep(wInput, w);
    // Its open blockers and open children (#386), as the product reads what holds it.
    const blockers = [...new Set([...item.blockedBy.map(refKey), ...openChildrenKeys(key).map(refKey)])].filter((each) => open.has(each)).concat(unreadChild(item, items) ? [unreadChildKey(key)] : []);
    const others = busyFor(item);
    const paths = job ? usedOf(job) : [];
    const conflicts = conflictsOf(key);
    const holder = item.holder;
    // A merged job of an Item reopened since is over: the next tick drops it, so the product's W of it is not compared (#482, long seed 90).
    const over = job?.at.kind === "merged" && !closedState(item) && (item.merged?.reopened !== undefined || job.nothingLeft !== undefined);
    // With no job, the product's W is compared where the checker's has a first step: what else holds an Item with no job is not in the
    // product's W yet (#542).
    const product = (job && !over) || next ? productWaitsFor({
      ...(job ? { phase: phaseOf(job), ...(pickOf(job) ? { pick: pickOf(job)! } : {}) } : {}),
      facts: { closed: closedState(item), heldByPerson: personHolds(item, claimant), answered: shown.parkedByWork.get(key)?.ask?.is === "answered-elsewhere", backlog: !!item.backlog, blockers, textHash: itemTextHash(item), ...(clearWithoutTriage(item) ? { skipsTriage: true } : {}) },
      world: {
        now: at, switches, level: world.configNow.level, usageHolds: () => usageReserve, paceHolds: () => live.length === 0 && kickBlocked, waiting: { count: waiting, caps },
        sameFiles: others.filter((other) => other.paths.some((p) => paths.includes(p)) || conflicts.includes(other.key.split(":").pop()!) || other.conflicts.includes(item.ref.id)).map((other) => other.key),
        claimedElsewhere: !!holder && holder.actor.bot === true && (!job || holder.actor.id !== claimant) && (!holder.until || holder.until > at),
        workElsewhere: workElsewhere(job, item),
      },
    }) : undefined;
    // The served page is read for an Item that waits for a person, at ticks only (it is the costly part of a step).
    // It is read again only when W changed since the step before.
    const tickStep = action.kind === "tick" || action.kind === "inside-tick";
    const was = previous?.items.find((each) => each.key === key);
    const same = was?.served !== undefined && was.w.kind === w.kind && JSON.stringify(was.w) === JSON.stringify(w);
    const served = w.kind === "answered" || (w.kind === "person" && tickStep) ? (same ? was!.served : await world.page(item.ref.id)) : undefined;
    const asks = asksOn(key);
    itemObs.push({ key, id: item.ref.id, item, ...(asks.length > 0 ? { asks } : {}), paths: job ? pathsOf(job) : [], used: job ? usedOf(job) : [], host: hostItems ? (hostItems.get(key) ?? null) : null, ...(job ? { job } : {}), w, ...(next ? { next } : {}), ...(product ? { product } : {}), ...(cards.get(key) ? { card: cards.get(key)! } : {}), ...(served !== undefined ? { served } : {}), live: mine });
  }
  const lastSeq = store.lastSeq();
  const fromSeq = previous?.lastSeq ?? 0;
  const events = store.eventsAfter(fromSeq, 100_000);
  const first = store.eventsAfter(0, 1)[0];
  const git = world.git;
  const started: StartObs[] = world.runner.requests.slice(startedBefore).map((request) => {
    const each = [...world.runner.live.values()].find((l) => l.request === request);
    const session = each?.session.ref.id ?? store.list<Session>("session").filter((s) => refKey(s.subject) === refKey(request.subject)).at(-1)?.ref.id ?? "";
    return { session, item: refKey(request.subject), role: request.role as Role, limitAtStart: each?.limitAtStart ?? world.configNow.settings.maxParallelSessions.value, request };
  });
  const requestsBefore = previous ? previous.ledger.requests.filter((r) => r.step < world.step).length : 0;
  return {
    seed, host: world.host.info.id, machine: world.machine, step: world.step, action, at, level: world.configNow.level, ...(world.personReviews ? { personReviews: true } : {}), ...(world.reviewers ? { reviewers: world.reviewers } : {}), slots: world.configNow.settings.maxParallelSessions.value, switches, usageReserve, overPace, ...(snapshot.paced ? { paced: true } : {}), kickBlocked, waiting, caps, retriageShare: settings.retriageShare.value, fair: world.fair,
    items: itemObs, sessions: store.list<Session>("session"), started, liveCount: live.length, events, lastSeq,
    ...(first ? { firstEvent: JSON.stringify(first) } : {}),
    answers: knownAnswers(store), tick: action.kind === "tick" || action.kind === "inside-tick" ? world.lastTick : null, tickError: world.tickError,
    git: {
      main: git.main, branches: new Map(git.branches), pushed: new Map(git.remoteBranches), tags: new Map(git.tags), stash: git.stash.map((entry) => ({ ...entry })), unique: uniqueLeftovers(git), worktrees: [...git.worktrees.values()].map((t) => ({ ...t, dirty: [...t.dirty], untracked: [...t.untracked] })),
      owners: new Map(git.owners), deleted: [...git.deleted], remoteDeleted: git.origin.remoteDeleted.filter((each) => each.machine === git.machine), mainMoves: [...git.mainMoves],
      contains: (a, d) => git.contains(a, d), commit: (sha) => git.commits.get(sha), touching: (since, until, paths) => touchingCount(git, since, until, paths),
    },
    ledger: world.ledger,
    requests: world.ledger.requests.slice(requestsBefore).filter((r) => r.step === world.step),
    remote: { refusedRewrites: world.remote.refusedRewrites.length, down: world.remote.down > 0 || world.wasDown, items: world.github?.fake.issues.size ?? world.remote.files.size, retries: world.remote.retries, refusing: world.refusingNow() },
    owed: readOwedPushes(store).map(({ branch, since, error }) => ({ branch, since, error })),
    owing: Object.keys(loadOutbox(store)),
    // While the host does not answer, the last read stands: Items are never removed from it, so what it had still exists (I1).
    ...(hostItems ? { hostRead: { version: world.hostVersion(), items: hostItems } } : previous?.hostRead ? { hostRead: previous.hostRead } : {}),
    draining: world.queue.draining,
    listed: board.queue.waiting.flatMap((each) => each.items.map((link) => link.key)),
    queued: [...world.queue.waiting.keys(), ...world.queue.notices.flatMap((n) => (n.kind === "mark-merged" ? n.members.map((m) => refKey(m.change)) : n.kind === "send-back" ? [refKey(n.change)] : []))],
    ...(world.github ? { github: {
      mine: (await world.github.records.read("none")).of,
      posted: world.github.posted, asked: new Map([...world.github.fake.issues.keys()].map((id) => [id, world.github!.answered(id)])),
      labels: new Map([...world.github.fake.issues].map(([id, issue]) => [id, labelsOf(issue)])), soupClosed: world.github.soupClosed, bodies: new Map([...world.github.fake.issues].map(([id, issue]) => [id, issue.body ?? ""])),
      touched: world.github.touched, login: world.github.fake.login, skews: world.github.site.skews, polled: world.polled === "all" || world.polled === "full", full: world.polled === "full", rightsUnread: world.github.rightsUnread, linksUnread: world.github.linksUnread, limited: world.github.refusing, recordsDown: world.github.recordsWereDown, recordsOffline: !world.github.records.online, troubles: world.github.troubles, closed: new Set([...world.github.fake.issues].filter(([, issue]) => issue.state === "closed").map(([id]) => id)),
    } } : {}),
    fairTicks: world.fair && previous ? previous.fairTicks + (action.kind === "tick" ? 1 : 0) : 0,
  };
}

/** Commits on `until` since `since` that touch any of `paths`; an unknown `since` counts as one (permissive). */
export function touchingCount(git: FakeGit, since: string, until: string, paths: readonly string[]): number {
  if (!git.commits.has(since)) return 1;
  return git.between(since, until).filter((c) => c.paths.some((p) => paths.includes(p))).length;
}

export function uniqueLeftovers(git: FakeGit): Set<string> {
  const out = new Set<string>();
  const branchOf = (item: string | undefined): string => `scopesoup/${item?.split(":").pop() ?? ""}`;
  for (const [ref, madeBy] of git.owners) {
    if (!madeBy.scopesoup) continue;
    const sha = ref.startsWith("refs/tags/") ? git.tags.get(ref.slice(10)) : ref.startsWith("refs/heads/") ? git.branches.get(ref.slice(11)) : undefined;
    if (sha !== undefined && !git.safe(sha, branchOf(madeBy.item))) out.add(ref);
  }
  for (const entry of git.stash) if (entry.scopesoup && !git.stashSafe(entry, entry.branch)) out.add(`stash:${entry.sha}`);
  return out;
}

/**
 * The checker's own pace (#223): a live window whose use is over the line from 0 at its start to its budget at its reset, at
 * the latest moment a session started now could end (the session timeout from now, at most the reset).
 */
/** A fresh window: at most about one session's worth used (the simulator's own copy of the product's floor). */
const FRESH: Record<UsageWindowKind, number> = { five_hour: 0.05, seven_day: 0.01 };

export function overThePace(sample: UsageSample | null, now: number, budget: Record<UsageWindowKind, number | null>, longestMs: number, floor?: Record<UsageWindowKind, number>): boolean {
  const length: Record<UsageWindowKind, number> = { five_hour: 5 * 3600_000, seven_day: 7 * 24 * 3600_000 };
  return (sample?.windows ?? []).some((window) => {
    const reset = Date.parse(window.resetsAt);
    if (window.utilization === undefined || !(reset > now)) return false;
    const end = Math.min(reset, now + longestMs);
    const level = budget[window.kind];
    if (level === null || (floor && window.utilization <= floor[window.kind])) return false;
    return window.utilization > (level * (end - (reset - length[window.kind]))) / length[window.kind];
  });
}
