// The simulated world: the real tick, store, host actions, sync and server (its request handlers, called in the process), with a
// fake clock, the meta branch in memory, the fake runner and git, and a fake person who acts only on what the Item page offers.
// A run is a list of plain actions (`Action`); `apply` carries one out. What the world records for the rules is in `Ledger`.

import { Readable } from "node:stream";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { ConfigSource } from "../config/loader.ts";
import type { ProjectConfig, RoleMode } from "../config/types.ts";
import { validateConfig } from "../config/validate.ts";
import type { DecisionOption, Parked, Ref, Session, SessionStatus, WorkItem } from "../model/types.ts";
import { optionText, refKey } from "../model/types.ts";
import { logOf, SET_LARGE } from "../orchestrator/scope.ts";
import { restructuringDecided, restructuringNow } from "../core/restructure.ts";
import { restructuringOf, workLeft } from "../orchestrator/restructure.ts";
import { createHostActions, loggedLinkTypes } from "../orchestrator/hostActions.ts";
import { closeAnswer } from "../core/answerReuse.ts";
import { personScope } from "../core/scope.ts";
import { draftAction, draftQuestion } from "../core/draftQuestion.ts";
import { keepsOf, loadJobs, owesHandOver, parkedOf, rewriteOf, sessionIdOf, stepAt } from "../orchestrator/jobs.ts";
import type { QueueDriver, Notice, QueueSink } from "../orchestrator/queueDriver.ts";
import type { TickReport } from "../orchestrator/tick.ts";
import { tick, WRAP_UP } from "../orchestrator/tick.ts";
import { initialState } from "../queue/state.ts";
import type { PickRequestPort, ScopeSoupServer } from "../server/server.ts";
import { HOLD_MS } from "../server/restructureHold.ts";
import { createServer } from "../server/server.ts";
import { applyControl, mergeQueueOn, mergeQueueStopped, pauseAtStartup, setRolesForTest } from "../store/control.ts";
import { KEYS } from "../store/keys.ts";
import type { Store } from "../store/store.ts";
import { openStore } from "../store/store.ts";
import { syncHost } from "../sync/syncHost.ts";
import type { Host, NewWork, WriteOutcome, WritePort } from "../ports/host.ts";
import { FakeGit, PATHS } from "./git.ts";
import type { StashEntry } from "./git.ts";
import { logLinesOnly, readBeforeWritesSwitched } from "../hosts/localLog.ts";
import { parseItem } from "../hosts/metaBranch/item.ts";
import { serializeItem } from "../hosts/metaBranch/serialize.ts";
import type { RestructureOp } from "../model/restructure.ts";
import type { ItemWrite } from "./metaHost.ts";
import { MetaRemote, metaHost } from "./metaHost.ts";
import type { NetworkFault } from "./github.ts";
import { GithubSite, labelsOf, MEMBER, NEEDS_DECISION, SimGithub, STRANGER, TODO } from "./github.ts";
import type { Sync } from "../sync/sync.ts";
import { createSync } from "../sync/sync.ts";
import { readMarker } from "../hosts/github/conventions.ts";
import type { Rng } from "./random.ts";
import { random } from "./random.ts";
import type { SimRunner } from "./runner.ts";
import { simRunner } from "./runner.ts";

export const T0 = Date.parse("2026-11-18T10:00:00.000Z");
export const PERSON = "Ada";

/** One step of a run, as plain data: a run is replayed, shrunk and pasted as a list of these. `v` seeds the step's own choices. */
export type Action =
  | { kind: "tick" }
  | { kind: "end"; item: string; v: number }
  | { kind: "answer"; item: string; v: number }
  | { kind: "edit"; item: string; v: number }
  | { kind: "close"; item: string; state: "done" | "abandoned" }
  | { kind: "reopen"; item: string }
  | { kind: "claim"; item: string }
  | { kind: "release"; item: string }
  /** `keen`: the person picks the review or the merge queue whenever the page offers one (#268). */
  | { kind: "move"; item: string; v: number; keen?: true }
  /** A person decides the rewrite of the Item's description another Item's triage proposed (#171). */
  | { kind: "proposed"; item: string; v: number }
  | { kind: "lane"; item: string; to: "todo" | "backlog" }
  /** A person drags the Item to In progress, or picks it in the State menu: the state `doing`, no claim (#379). Pasted runs only. */
  | { kind: "mark-started"; item: string }
  | { kind: "start-over"; item: string }
  | { kind: "new-item"; v: number }
  | { kind: "switch"; to: "pause" | "resume" | "stop" }
  | { kind: "level"; to: number }
  | { kind: "slots"; to: number }
  | { kind: "sync" }
  | { kind: "clock"; ms: number }
  | { kind: "main-commit"; v: number }
  | { kind: "person-refs"; v: number }
  | { kind: "host-down"; steps: number }
  | { kind: "foreign-claim"; item: string }
  | { kind: "usage"; reserve: boolean; pace?: true }
  /** A person sets the caps on what waits for them (#223): new triage waits from `triage` things waiting, new work from `work`. */
  | { kind: "caps"; triage: number; work: number }
  | { kind: "restart" }
  | { kind: "lose-store" }
  /**
   * A person acts during a tick: while a session starts, or with `after`, once that many of the tick's other awaited calls (the runner's and
   * the host actions', #451) have returned, before the tick goes on. With `request` it is the other way round (#525): a poll and the tick
   * run during the person's request, once `after` of that request's own host writes have returned.
   */
  | { kind: "inside-tick"; inner: Action; after?: number; request?: true }
  | { kind: "queue"; item: string; merge: boolean }
  | { kind: "person-merge"; item: string }
  /**
   * A person acts on a draft Item an agent proposed (#339): `decide` approves or denies it; without, one of a lane change, a move,
   * a claim, an assign, Approve or Deny, drawn from `v`. The N rules check that only Approve makes it work.
   */
  | { kind: "draft"; item: string; v: number; decide?: "approve" | "deny" }
  /** A person acts on GitHub itself, not on the board: where the Items are its issues. What exactly is drawn from `v`. */
  | { kind: "on-github"; item: string; act: GithubAct; v: number }
  /** Where the Items are on GitHub: what happens to one of Scope Soup's requests there, after that many others. */
  | { kind: "network"; how: NetworkFault; after: number }
  /** Where the Items are on GitHub: the remote of Scope Soup's records (git) cannot be reached for that many ticks, while GitHub can. */
  | { kind: "records-down"; steps: number }
  | { kind: "fair" };

export type GithubAct = "reply" | "describe" | "close" | "reopen" | "delete-comment" | "edit-comment" | "label" | "link" | "assign" | "comment";

/** What the fake person sent and the server answered. */
export interface Request {
  step: number;
  path: string;
  body: Record<string, unknown>;
  status: number;
  response: unknown;
  item?: string;
  /** The page the request was made from: the W the checker saw then, for B3. */
  shownParkedAt?: string;
  /** Not a request: a person did on GitHub what this one would do (`on-github`). */
  onGithub?: true;
  /** Refused, yet one of its writes took effect on GitHub before the connection broke. */
  landed?: true;
  /** The server's own calls to the host for this request that went through, if any. */
  wrote?: number;
}

/** What an implementor says when it commits nothing and finds nothing left (#386). */
export const NOTHING_TO_CHANGE = "Nothing to change.";

export interface Ledger {
  requests: Request[];
  /** Items a person asked to close (done or abandoned), by key, with the step. */
  closesAsked: Map<string, number>;
  /** Items a person closed as a duplicate by answering its duplicate question with the answer that closes it (`stopsOn`), by step (#337). */
  duplicatesClosed: Map<string, number>;
  /** The last text a person wrote or accepted, by key. */
  texts: Map<string, { title: string; body: string }>;
  /** Each session the simulator ended: what it returned. */
  ended: {
    step: number; item: string; role: string; session: string; status: SessionStatus; merged?: "told" | "untold";
    /** A well-formed result that settles the step (not a failure, a refusal or "not done"). */ settled: boolean;
    /** An implementor's "done" that committed nothing in its session (#386). */ nothing?: true;
    /** A review's verdict, with no `must` finding when it approves. */ approved?: boolean;
    /** The revision that review read: its branch's head. */ head?: string;
    /** Which review role it was (#463). */ reviewer?: string;
  }[];
  /** Answers the server accepted: item key and the text. */
  answers: { step: number; item: string; text: string }[];
  /** How many times each item was asked something (an answer step found something offered), in the fair tail. */
  asksInFair: Map<string, number>;
  /** Steps that were tried but had nothing to act on (skipped). */
  skipped: number;
  /** Things the world saw happen, counted for the coverage guard. */
  seen: Map<string, number>;
  /** The restructurings a person accepted, by their ids (#395). */
  restructured?: Map<string, Restructured>;
}

export interface WorldOptions {
  items: number;
  level: number;
  slots: number;
  /**
   * Triages age (#217): a person's commit on main often touches a path a waiting To do Item's triage named, and sometimes a day
   * passes with it, so Scope Soup has To do Items to triage again within its share. The long runs set it on every seed.
   */
  ageing?: true;
  /** Where the Items are: on the meta branch, or absent that; on a GitHub (src/sim/github.ts). */
  on?: "github";
  /** Triage now and then proposes a restructuring (#395), and the person decides on it, with the connection breaking halfway. */
  restructures?: true;
  /** A person reviews every approved change before the merge queue (`review.personReviews: "always"`, #462). */
  personReviews?: true;
  /** Two review roles (`review.roles`, #463), run serial or parallel. */
  reviewers?: RoleMode;
  /** Writes to the host are off (#551): Scope Soup only adds lines to the Items' logs, on this machine. One machine only. */
  writesOff?: true;
  /**
   * The implementor mostly leaves its change unmerged; the person raises the level to 4 while such a change waits on its failed hand-over,
   * answers it or picks a move for it, and lowers the level again later (#591). A profile of its own, as `meanwhile`.
   */
  raises?: true;
}

/** The review roles of a world that has them (#463). */
export const SIM_REVIEWERS = [{ name: "security", prompt: "Look for injection." }, { name: "style", prompt: "Names and layout.", model: "model-of-style" }];

/** Another machine's person with the same restructuring on their page: the list they see, their Accept of it, and time that passes for every machine. */
export interface Rival {
  ops: RestructureOp[];
  press: () => Promise<number>;
  /** Accept of the list as their page shows it by then. */
  again: () => Promise<number>;
  wait: (ms: number) => void;
}

/** A restructuring a person accepted: the lists they sent or saw (their own version too), and every write made for it, in order. */
export interface Restructured {
  item: string;
  /** The list as triage proposed it; a list of `lists` that is another one was edited by a person, and the page warned of what it loses (`lostText`). */
  proposed?: RestructureOp[];
  lists: RestructureOp[][];
  writes: ItemWrite[];
  /** The texts an edit of another Item may replace ("<id> <itemTextHash>"): what the triage could read when it started, and what the person was shown and chose to replace. */
  on: Set<string>;
  /** Why it could not be finished, though it was shown without problems and nothing but the connection changed. */
  stuck?: string;
  /** Those of the step `step`. */
  now: ItemWrite[];
  /** What other requests of a person wrote since, on any board, each with how many of `writes` were made before it. */
  since?: { after: number; writes: ItemWrite[] }[];
  /** Ended as carried out whole, or stopped halfway. */
  over?: "done" | "stopped";
  /** The last step that touched it. */
  step: number;
}

/** One machine of several (the multiplayer profile, `multi.ts`): its name, its Items' id prefix, and what it shares with the others. */
export interface MachineOptions {
  machine: string;
  idPrefix: string;
  /** The meta remote as this machine reaches it (`multi.ts` gives each machine a link that can be offline on its own). */
  remote: MetaRemote;
  git: FakeGit;
  requests?: PickRequestPort;
  /** This machine's clock minus the shared one, in milliseconds. */
  skew: number;
  /** The GitHub the machines share (`on: "github"`). */
  site?: GithubSite;
}


/** The waiting caps a run sets (#223); the defaults until a `caps` action. */
export interface SimCaps {
  triage: number;
  work: number;
}

function makeConfig(level: number, slots: number, machine = "laptop-a", caps?: SimCaps, personReviews = false, reviewers?: RoleMode): ProjectConfig {
  const result = validateConfig({
    project: "synthetic", machineName: machine, repoPath: "/srv/clone", level,
    settings: {
      maxParallelSessions: { value: slots, reason: "simulator" },
      ...(caps ? { waitingCapTriage: { value: caps.triage, reason: "simulator" }, waitingCapWork: { value: caps.work, reason: "simulator" } } : {}),
    },
    remoteUrl: "git@git.example.invalid:team/project.git", checkCommand: ["node", "check.js"],
    ...(personReviews || reviewers ? { review: { ...(personReviews ? { personReviews: "always" } : {}), ...(reviewers ? { roles: SIM_REVIEWERS, roleMode: reviewers } : {}) } } : {}),
  }, "/srv/scopesoup");
  if (!result.ok) throw new Error(result.errors.join("\n"));
  return result.config;
}

/**
 * The queue as the simulator runs it at level 4: it takes changes and merges or sends back when the simulator says. A drain takes
 * the waiting changes into a batch (`inFlight`) and runs beside the ticks until the simulator decides each of them, as the real
 * one runs while it checks: across a level change too, and it ends with the process (a restart).
 */
export interface SimQueue extends QueueDriver {
  waiting: Map<string, { ref: Ref; sha: string }>;
  notices: Notice[];
  /** Changes a drain of this process took into a batch, decided only by the simulator's queue step. */
  inFlight: Set<string>;
  /** A drain of this process runs. */
  draining: boolean;
  /** Wakes the drain after the simulator decided something. */
  wake: () => void;
}

function simQueue(paused: () => boolean): SimQueue {
  let woken: (() => void) | null = null;
  const deliver = async (sink: QueueSink): Promise<void> => {
    // As the real driver: a notice is kept until it is taken; a throw keeps it for the next time.
    while (q.notices.length > 0) {
      await sink.deliver(q.notices[0]!);
      q.notices.shift();
    }
  };
  const q: SimQueue = {
    waiting: new Map(), notices: [], inFlight: new Set(), draining: false,
    wake() {
      const w = woken;
      woken = null;
      w?.();
    },
    async enqueue() {
      return { ok: false, reason: "not wired" } as never;
    },
    reconcile(keep) {
      for (const key of [...q.waiting.keys()]) if (!keep.has(key)) q.waiting.delete(key);
      for (const key of [...q.inFlight]) if (!keep.has(key)) q.inFlight.delete(key);
    },
    async drain(sink: QueueSink) {
      q.draining = true;
      try {
        for (;;) {
          await deliver(sink);
          // As the real one: with merging paused (or below level 4) the batch under way finishes and no new one is built.
          if (!paused()) for (const key of q.waiting.keys()) q.inFlight.add(key);
          for (const key of [...q.inFlight]) if (!q.waiting.has(key)) q.inFlight.delete(key);
          if (q.inFlight.size === 0) return;
          await new Promise<void>((resolve) => {
            woken = resolve;
          });
        }
      } finally {
        q.draining = false;
      }
    },
    deliverDecided: deliver,
    state: () => initialState(),
    pausedWhy: () => null,
    resume() {},
    checkMissing: () => null,
  };
  return q;
}

/** The number in an Item's id: 3 of `A-3`, and an issue's id is its number. */
export const numberOf = (id: string): number => Number(/^\d+$/.test(id) ? id : id.slice(2));

/** The polls of GitHub between two that read everything; the server's 120 are an hour of them, and a run has no time for that. */
const FULL_EVERY = 12;

export class SimWorld {
  ms = T0;
  step = 0;
  store: Store;
  remote: MetaRemote;
  host: Host;
  /** Where agents' drafts are made: the same remote, another id prefix. */
  draftsHost: Host;
  git: FakeGit;
  /** This machine's name, as its claims name it (`scopesoup@<machine>`). */
  machine: string;
  private requests: PickRequestPort | undefined;
  runner: SimRunner;
  server: ScopeSoupServer;
  queue: SimQueue;
  configNow: ProjectConfig;
  source: ConfigSource;
  fair = false;
  /** Items whose implementor asked once under Fair, and whose wrap-up failed once under Fair. */
  private fairAsked = new Set<string>();
  /** When Fair began, and the rewrites proposed before it that the person decided on since. */
  private fairSince = Infinity;
  private fairOld = new Set<string>();
  /** Items whose person's review (#462) was answered under Fair: the first is a step of its own, not one of the asks B7 counts. */
  private fairReviewed = new Set<string>();
  /** The Items whose implementor found nothing to change under Fair. */
  private fairNothing = new Set<string>();
  private fairWrapFailed = new Set<string>();
  /** What the last tick reported, when the step was a tick. */
  lastTick: TickReport | null = null;
  readonly ageing: boolean;
  readonly restructures: boolean;
  /** A person reviews every approved change before the merge queue (#462). */
  readonly personReviews: boolean;
  /** Its implementor mostly leaves its change unmerged (`raises`, #591). */
  readonly raises: boolean;
  /** The world's review roles run so (#463); none: one reviewer. */
  readonly reviewers: RoleMode | undefined;
  /** An Item the person closed and opens again soon (`restructuring`). */
  wantedBack: string | undefined;
  /** By the ref key of the Item: the texts its triage started with, when it proposed a restructuring. */
  triagedOn = new Map<string, Map<string, { hash: string; body: string }>>();
  /** Set by `multi.ts`. */
  rival: ((id: string, proposal: string, v: number) => Promise<Rival | null>) | null = null;
  /** This machine sleeps when the write of the restructuring that is under way is made, until this is over. */
  private asleep: (() => Promise<void>) | null = null;
  /** The writes of the person's requests that are under way (`request`), and how many those are. */
  private asked = { open: 0, writes: [] as ItemWrite[] };
  /** A restructuring's new Items made without the remote: they reach it at the first sync that does, as the real host's unshared commits. */
  private unshared: NewWork[] = [];
  /** The tick threw: the rules read it (G2). */
  tickError: string | null = null;
  ledger: Ledger = { requests: [], closesAsked: new Map(), duplicatesClosed: new Map(), texts: new Map(), ended: [], answers: [], asksInFair: new Map(), skipped: 0, seen: new Map() };
  restarts = 0;
  /** The host did not answer during the last tick. */
  wasDown = false;
  /** A request to make while the tick awaits the runner (the "inside a tick" step). */
  private pendingInside: Action | null = null;
  /** How many of the tick's awaited calls return before the person acts; absent: they act while a session starts. */
  private insideAfter: number | undefined;
  /** How many more host writes of the person's request return before the tick runs inside it (`inside-tick` with `request`). */
  private tickAfter: number | undefined;
  /** The server's calls to the host that went through (`Request.wrote`). */
  private serverWrites = 0;
  /** One machine of several (`multi.ts`): the steps only the single-machine profile takes are left out, so its runs stay as they were. */
  readonly shared: boolean;
  /** The read-back the server asks for after it wrote a description does not come (a fetch that failed): the store reads the old text until a sync. */
  private lagRead = false;
  /** A read-back was lost: the server's next poll reads it, so a minute or more on the clock syncs first. */
  private readBackOwed = false;
  private actions: ReturnType<typeof createHostActions>;
  /** Writes to the host are off (#551). */
  writesOff: boolean;
  /** The meta branch as the people who file Items write it, whatever Scope Soup may write. */
  private readonly filer: Host;
  /** The GitHub the Items are on (`on: "github"`). The meta branch remote then holds nothing, and only says whether the network is there. */
  readonly github: SimGithub | null;
  /** The poll loop over GitHub, as the server runs it. */
  private polls: Sync | null = null;
  /** The step of the last poll. */
  private polledAt = -1;
  /** A poll in this step brought everything GitHub has here (`full`: every open issue read again). */
  get polled(): "none" | "all" | "full" {
    const clean = !!this.github && this.polledAt === this.step && !this.github.disturbed && this.store.getValue(KEYS.sync)?.includes('"error"') === false && this.github.records.online;
    return !clean ? "none" : this.github!.listedAll ? "full" : "all";
  }
  /** The poll the server asked for without waiting for it (`onRefresh`). */
  private refreshing: Promise<void> | null = null;
  /** Waits for that poll: a step ends with nothing under way. */
  async refreshed(): Promise<void> {
    while (this.refreshing) {
      await this.refreshing;
      this.refreshing = null;
    }
  }
  /** Whether this machine's Scope Soup claims the Items it works on (the host's actions say). */
  get claims(): boolean {
    return this.actions.claims === true;
  }

  constructor(options: WorldOptions, machine?: MachineOptions) {
    this.store = openStore(":memory:");
    this.machine = machine?.machine ?? "laptop-a";
    this.shared = machine !== undefined;
    this.ageing = options.ageing === true;
    this.restructures = options.restructures === true;
    this.remote = machine?.remote ?? new MetaRemote();
    this.git = machine?.git ?? new FakeGit();
    this.requests = machine?.requests;
    this.personReviews = options.personReviews === true;
    this.reviewers = options.reviewers;
    this.raises = options.raises === true;
    this.configNow = makeConfig(options.level, options.slots, this.machine, undefined, this.personReviews, this.reviewers);
    this.source = { load: () => ({ config: this.configNow, changed: false }) };
    this.github = options.on === "github" ? new SimGithub({
      ms: () => this.ms, skew: machine?.skew ?? 0, pass: (ms) => void (this.ms += ms), step: () => this.step, down: () => this.remote.down > 0, machine: this.machine, count: (what) => this.count(what),
    }, machine?.site ?? new GithubSite(options.items, T0)) : null;
    this.writesOff = options.writesOff === true;
    this.filer = metaHost({ remote: this.remote, machine: this.machine, idPrefix: machine?.idPrefix ?? "A", now: () => this.now() });
    this.host = this.github?.host(this.writesOff) ?? (this.writesOff ? logLinesOnly(this.filer) : this.filer);
    if (this.restructures) this.host = { ...this.host, write: this.restructureWrites(this.host.write!) };
    // Agents' drafts (#339) on the same meta branch, under their own prefix, so the ids of the Items people file stay as they were.
    this.draftsHost = metaHost({ remote: this.remote, machine: this.machine, idPrefix: `D${machine?.idPrefix ?? "A"}`, now: () => this.now() });
    this.actions = this.makeActions();
    this.runner = this.makeRunner(1);
    this.queue = this.makeQueue();
    this.server = this.makeServer();
    // Agents and merging started, as after a person pressed both Start buttons; usage allowed.
    setRolesForTest(this.store, "started");
    this.store.setValue(KEYS.mergeQueue, "started");
    this.usage(false);
  }

  /**
   * Files the starting Items; separate from the constructor so it can await. A person filed them in To do (#221), so the runs pasted
   * before Backlog existed keep their meaning; Items filed later land in Backlog, and the lane action moves them.
   */
  async init(items: number): Promise<void> {
    for (let i = 0; !this.github && i < items; i++) {
      await this.filer.write!.createWork!({ title: `Item ${i + 1}`, body: `Do thing ${i + 1}.`, lane: "todo", log: [{ kind: "created", by: { who: PERSON, agent: false } }] });
    }
    await this.sync();
  }

  now(): string {
    return new Date(this.ms).toISOString();
  }

  count(what: string): void {
    this.ledger.seen.set(what, (this.ledger.seen.get(what) ?? 0) + 1);
  }

  private makeActions(): ReturnType<typeof createHostActions> {
    if (this.github) this.polls = createSync({ store: this.store, hosts: [this.host], intervalMs: 30_000, now: () => new Date(this.ms), setTimer: () => () => undefined, fullEvery: FULL_EVERY, fullFirst: readBeforeWritesSwitched(this.host, this.items()) ? [this.host.info.id] : [] });
    return createHostActions({ host: this.host, git: async () => ({ code: 0, stdout: "", stderr: "" }), config: () => this.configNow, store: this.store });
  }

  /** A new process: the adapter and the poll loop remember nothing. */
  private connectAgain(): void {
    if (this.github) this.host = this.github.host(this.writesOff);
    this.actions = this.makeActions();
  }

  private makeRunner(firstId: number): SimRunner {
    return simRunner({
      store: this.store, git: this.git, host: this.host.info.id, now: () => this.now(), limit: () => this.configNow.settings.maxParallelSessions.value, step: () => this.step,
      failWrites: () => this.remote.down > 0,
      refusePush: (branch) => this.refusesPush(branch),
      strict: this.shared,
      during: async () => {
        if (this.insideAfter === undefined) await this.applyInside();
      },
    }, firstId);
  }

  private async applyInside(): Promise<void> {
    const inner = this.pendingInside;
    if (!inner) return;
    this.pendingInside = null;
    await this.apply(inner);
  }

  /** The tick's port `of`, whose awaited calls count down `insideAfter`: the person acts once it is at 0, before the tick has the answer. */
  private interrupted<T extends object>(of: T): T {
    if (this.insideAfter === undefined) return of;
    return new Proxy(of, {
      get: (target, name) => {
        const value: unknown = Reflect.get(target, name, target);
        if (typeof value !== "function") return value;
        return (...args: unknown[]): unknown => {
          const given: unknown = value.apply(target, args);
          if (!(given instanceof Promise)) return given;
          return given.finally(async () => {
            if (this.insideAfter === undefined || this.insideAfter-- > 0 || !this.pendingInside) return;
            this.count(`meanwhile-${this.pendingInside.kind}`);
            this.count(`meanwhile-in-${String(name)}`);
            await this.applyInside();
          });
        };
      },
    });
  }

  /** The server's writes `of` to the host, which count down `tickAfter`: a poll and the tick run once it is at 0, before the request goes on. */
  private ticking<T extends object>(of: T): T {
    return new Proxy(of, {
      get: (target, name) => {
        const value: unknown = Reflect.get(target, name, target);
        if (typeof value !== "function") return value;
        return (...args: unknown[]): unknown => {
          const given: unknown = value.apply(target, args);
          if (!(given instanceof Promise)) return given;
          return given.then(async (done: unknown) => {
            this.serverWrites++;
            if (this.tickAfter === undefined || this.tickAfter-- > 0) return done;
            this.tickAfter = undefined;
            this.count("meanwhile-in-request");
            await this.sync();
            await this.apply({ kind: "tick" });
            return done;
          });
        };
      },
    });
  }

  /** The person's `act` with a poll and the tick inside its request, after `after` of its writes; with fewer writes the tick comes after it (false). */
  async tickInside(after: number, act: () => Promise<unknown>): Promise<boolean> {
    this.tickAfter = after;
    await act();
    if (this.tickAfter === undefined) return true;
    this.tickAfter = undefined;
    await this.apply({ kind: "tick" });
    return false;
  }

  private makeQueue(): SimQueue {
    const q = simQueue(() => this.configNow.level < 4 || !mergeQueueOn(this.store));
    q.enqueue = async (item, branch, _repo, _paths, approved) => {
      const sha = this.git.branches.get(branch);
      if (!sha) return { ok: false, reason: `no branch ${branch}` };
      if (sha !== approved) return { ok: false, reason: `${branch} is not at the approved revision`, moved: sha };
      q.waiting.set(refKey(item), { ref: item, sha });
      return { ok: true, sha };
    };
    return q;
  }

  /** As `main.ts` gives the server a project on GitHub. */
  private githubServer(): ScopeSoupServer {
    const { host } = this;
    const actions = this.ticking(this.actions);
    const id = host.info.id;
    const logged = loggedLinkTypes(host.write);
    return createServer({
      store: this.store, port: 0, now: () => new Date(this.ms), configFile: "/srv/scopesoup/scopesoup.config.json",
      description: { host: id, replace: actions.replaceDescription! },
      hostEdit: { host: id, edit: actions.editItem!, ...(host.write?.keepsLinks ? { links: host.write.keepsLinks } : {}), ...(logged.length > 0 ? { logsLinks: logged } : {}), ...(actions.writeScope ? { scope: actions.writeScope } : {}) },
      labels: { host: id, change: actions.changeLabels! },
      ...(this.requests ? { requests: this.requests } : {}),
      questions: { host: id, answer: actions.answerQuestion!, ...(actions.answerQuestions ? { answerMany: actions.answerQuestions } : {}), ...(actions.checkRewrite ? { checkRewrite: actions.checkRewrite } : {}), ...(actions.keepAnswers ? { keep: actions.keepAnswers } : {}) },
      planning: () => ({ bugLabels: ["bug"], plannedSessions: this.configNow.settings.maxParallelSessions.value, level: this.configNow.level }),
      syncNow: () => this.sync(),
      onRefresh: () => void (this.refreshing ??= this.sync()),
    });
  }

  /** As `main.ts` gives the server a host whose writes are off: a port for log lines, and nothing that edits an Item. */
  private logOnlyServer(): ScopeSoupServer {
    return createServer({
      store: this.store, port: 0, now: () => new Date(this.ms), configFile: "/srv/scopesoup/scopesoup.config.json",
      logs: { host: this.host.info.id, write: this.host.write! },
      planning: () => ({ bugLabels: ["bug"], plannedSessions: this.configNow.settings.maxParallelSessions.value, level: this.configNow.level }),
      syncNow: () => this.sync(),
      onRefresh: () => void (this.refreshing ??= this.sync()),
    });
  }

  private makeServer(): ScopeSoupServer {
    if (this.writesOff) return this.logOnlyServer();
    if (this.github) return this.githubServer();
    return createServer({
      store: this.store, port: 0, now: () => new Date(this.ms), configFile: "/srv/scopesoup/scopesoup.config.json",
      items: { host: this.host.info.id, write: this.ticking(this.host.write!), work: this.host.work! }, machine: this.machine, ...(this.requests ? { requests: this.requests } : {}),
      drafts: { host: this.draftsHost.info.id, write: this.draftsHost.write!, read: (ref) => this.draftsHost.work!.getWork(ref), machine: this.machine },
      planning: () => ({ bugLabels: ["bug"], plannedSessions: this.configNow.settings.maxParallelSessions.value, level: this.configNow.level }),
      ...(this.restructures ? { restructure: [{ host: this.host.info.id, write: this.host.write!, read: async (ref: Ref) => (this.remote.down > 0 ? this.store.get<WorkItem>(ref) ?? null : this.host.work!.getWork(ref)), machine: this.machine }], workLeft: (ref: Ref) => workLeft(this.store, this.runner, ref) } : {}),
      syncNow: () => (this.lagRead ? Promise.resolve(void (this.readBackOwed = true)) : this.sync()),
    });
  }

  ref(id: string): Ref {
    return { host: this.host.info.id, kind: "work", id };
  }

  key(id: string): string {
    return refKey(this.ref(id));
  }

  items(): WorkItem[] {
    return this.store.list<WorkItem>("work", this.host.info.id).sort((a, b) => numberOf(a.ref.id) - numberOf(b.ref.id));
  }

  /**
   * A usage reading: in the reserve (99 %), low (10 %), or with `pace` the 5-hour window over its pace line but under its budget (70 %
   * with 3 of 5 hours gone, the line at 48 % now and 64 % an hour on): one session may start while nothing runs (the kick), no more.
   */
  /** The waiting caps the configuration holds now. */
  caps(): SimCaps {
    return { triage: this.configNow.settings.waitingCapTriage.value, work: this.configNow.settings.waitingCapWork.value };
  }

  usage(reserve: boolean, pace = false): void {
    const at = this.now();
    const u = reserve ? 0.99 : pace ? 0.7 : 0.1;
    this.store.addUsageSample({
      at, status: "allowed",
      windows: [
        { kind: "five_hour", utilization: u, resetsAt: new Date(this.ms + 2 * 3600_000).toISOString() },
        { kind: "seven_day", utilization: reserve ? 0.99 : 0.1, resetsAt: new Date(this.ms + 3.5 * 24 * 3600_000).toISOString() },
      ],
    });
  }

  async sync(): Promise<void> {
    if (this.github && this.polls) {
      this.github.settle();
      this.github.disturbed = false;
      this.github.listedAll = false;
      await this.polls.refreshNow();
      this.polledAt = this.step;
      return;
    }
    if (this.remote.down > 0) return;
    if (this.unshared.length > 0) {
      const { cut, watched } = this.remote;
      Object.assign(this.remote, { cut: null, watched: null });
      for (const input of this.unshared.splice(0)) await this.filer.write!.createWork!(input);
      Object.assign(this.remote, { cut, watched });
    }
    await syncHost(this.store, this.host, { pipelines: [], recentLimit: 0, batchLimit: 0, full: true }, () => this.now());
    this.readBackOwed = false;
  }

  /** The host's writes, after which this machine may sleep (`asleep`), and which keep a restructuring's new Item when the remote is gone, unless only a shared one is wanted. */
  private restructureWrites(write: WritePort): WritePort {
    const thenSleep = async (done: WriteOutcome): Promise<WriteOutcome> => {
      const sleep = this.asleep;
      this.asleep = null;
      await sleep?.();
      return done;
    };
    return {
      ...write,
      createWork: async (input, options) => {
        if (this.remote.down === 0 || options?.onlyShared || !/^Item \S+ of restructuring /m.test(input.body ?? "")) return thenSleep(await write.createWork!(input, options));
        this.unshared.push(input);
        return { work: this.ref(`unshared-${this.unshared.length}`), shared: "pending", conflict: false };
      },
      editWork: async (ref, patch, options) => thenSleep(await write.editWork!(ref, patch, options)),
    };
  }

  /** A person's request made these writes: the restructurings of before it, but for its own, may look otherwise now (O1). */
  private noteSince(writes: ItemWrite[], own?: Restructured): void {
    if (writes.length > 0) for (const each of this.ledger.restructured?.values() ?? []) if (each !== own) (each.since ??= []).push({ after: each.writes.length, writes });
  }

  /** One request to the server, in the process, as the board's person. */
  async request(method: "GET" | "POST", path: string, body?: Record<string, unknown>, item?: string): Promise<{ status: number; json: unknown }> {
    if (method === "POST" && this.restructures) {
      if (this.asked.open++ === 0) this.asked.writes = [];
      this.remote.watched ??= this.asked.writes;
    }
    const text = body === undefined ? "" : JSON.stringify(body);
    const landed = method === "POST" && this.github && item ? this.landing(item) : null;
    const reachedBefore = this.github?.landed ?? 0;
    const wroteBefore = this.serverWrites;
    const req = Object.assign(Readable.from(text === "" ? [] : [Buffer.from(text)]), {
      url: path, method, headers: { host: "127.0.0.1", "content-type": "application/json", "x-scopesoup-person": PERSON },
    }) as unknown as IncomingMessage;
    let status = 0;
    let out = "";
    const res: { headersSent: boolean; [name: string]: unknown } = {
      headersSent: false,
      writeHead(code: number) {
        status = code;
        res.headersSent = true;
        return res;
      },
      setHeader() {},
      end(chunk?: string) {
        if (typeof chunk === "string") out += chunk;
      },
      destroy() {},
    };
    await this.server.handle(req, res as unknown as ServerResponse);
    await this.refreshed();
    let json: unknown = null;
    try {
      json = out ? JSON.parse(out) : null;
    } catch {
      json = out;
    }
    if (method === "POST" && this.restructures && --this.asked.open === 0 && this.remote.watched === this.asked.writes) {
      this.remote.watched = null;
      this.noteSince(this.asked.writes);
    }
    if (status >= 400) landed?.();
    if (method === "POST") {
      const reached = status >= 400 && (this.github?.landed ?? 0) > reachedBefore;
      this.ledger.requests.push({ step: this.step, path, body: body ?? {}, status, response: json, ...(item ? { item } : {}), ...(reached ? { landed: true as const } : {}), ...(this.serverWrites > wroteBefore ? { wrote: this.serverWrites - wroteBefore } : {}) });
    }
    return { status, json };
  }

  /** The Item page as the server serves it to the board's person. */
  async page(id: string): Promise<PageJson | null> {
    const got = await this.request("GET", `/api/item?ref=${encodeURIComponent(this.key(id))}`);
    return got.status === 200 ? (got.json as PageJson) : null;
  }

  /** The newest live session of an item. */
  liveFor(id: string): string | undefined {
    const key = this.key(id);
    return [...this.runner.live.values()].filter((each) => refKey(each.session.subject) === key).map((each) => each.session.ref.id).at(-1);
  }

  /** The Items as their host has them, whatever the network does. */
  async readHost(): Promise<Map<string, WorkItem>> {
    return this.github ? this.github.read() : new Map((await this.host.work!.listWork()).items.map((item) => [refKey(item.ref), item]));
  }

  /** Changes with every change on the host; GitHub is read after every step. */
  hostVersion(): number {
    return this.github ? this.step : this.remote.version;
  }

  async apply(action: Action): Promise<void> {
    this.github?.settle();
    switch (action.kind) {
      case "tick": {
        this.wasDown = this.remote.down > 0;
        if (this.github) this.github.recordsWereDown = this.github.recordsDown > 0;
        this.lastTick = null;
        this.tickError = null;
        const seq = this.store.lastSeq();
        try {
          this.lastTick = await tick({ store: this.store, runner: this.interrupted(this.runner), config: this.source, actions: this.interrupted(this.actions), now: () => this.now(), queue: this.queue, queueWaitMs: 0, ...(this.github || this.writesOff ? {} : { drafts: { host: this.draftsHost.info.id, write: this.interrupted(this.draftsHost.write!), read: (ref: Ref) => this.draftsHost.work!.getWork(ref) } }) });
        } catch (error) {
          this.tickError = error instanceof Error ? error.message : String(error);
        }
        // What the holds for a quick answer reached (#5): a hold that ran out, a wrap-up that could not be had, work not pushed.
        for (const e of this.store.eventsAfter(seq, 100_000)) {
          if (e.kind === "orchestrator.wrap_up") this.count("hold-timeout");
          if (e.kind === "orchestrator.hold_ended" && (e.data as { wrapped?: boolean }).wrapped === false) this.count("wrap-up-fallback");
          if (e.kind === "orchestrator.push_failed") this.count("push-failed");
          if (e.kind === "orchestrator.push_stuck") this.count("push-shown");
          if (e.kind === "orchestrator.push_owed") this.count("push-owed");
          if (e.kind === "orchestrator.push_failed" && /conflicts/.test(String((e.data as { reason?: string }).reason))) this.count("push-conflicting");
          if (e.kind === "orchestrator.branch_kept" && /cannot be merged/.test(String((e.data as { reason?: string }).reason))) this.count("push-conflict");
        }
        if (this.remote.down > 0) this.remote.down--;
        if (this.github && this.github.recordsDown > 0) this.github.recordsDown--;
        return;
      }
      case "end":
        return this.endSession(action.item, action.v);
      case "answer":
        return this.answer(action.item, action.v);
      case "edit": {
        const item = this.store.get<WorkItem>(this.ref(action.item));
        if (!item) return this.skip();
        const r = random(action.v);
        // Now and then the person changes the Item's links or its parent instead (#365, #368): the K rules check what that writes.
        const others = this.items().filter((each) => each.ref.id !== action.item).map((each) => each.ref.id);
        if (action.v % 16 === 7 && others.length > 0) {
          const type = r.pick(["blockedBy", "blocks", "related", "conflictsWith", "duplicateOf"] as const)!;
          // An add, a remove, or an edit: a remove and an add in one request, to another Item or (Save with no change) the same one.
          const kind = r.pick(["add", "add", "remove", "edit"] as const)!;
          const first = r.pick(others)!;
          const body = kind === "edit"
            ? { ref: this.key(action.item), remove: { type, item: first }, add: { type: r.chance(0.5) ? type : r.pick(["blockedBy", "blocks", "related", "conflictsWith", "duplicateOf"] as const)!, item: r.chance(0.4) ? first : r.pick(others)! } }
            : { ref: this.key(action.item), [kind]: { type, item: first } };
          // Now and then another request at the same time (#377): the other side of a blocker (a ring if both were written), or another add here.
          const also = r.chance(0.3)
            ? r.chance(0.5)
              ? { item: first, body: { ref: this.key(first), add: { type: "blockedBy", item: action.item } } }
              : { item: action.item, body: { ref: this.key(action.item), add: { type: r.pick(["blockedBy", "related", "conflictsWith"] as const)!, item: r.pick(others)! } } }
            : null;
          const got = await Promise.all([this.request("POST", "/api/item/link", body, action.item), ...(also ? [this.request("POST", "/api/item/link", also.body, also.item)] : [])]);
          for (const each of got) this.count(each.status === 200 ? "link-changed" : "link-refused");
          if (also) this.count("link-parallel");
          return;
        }
        // Or sets its size and paths, or assigns it to someone (#369, #370): the L rules check what that changes.
        if (action.v % 16 === 5) {
          const size = r.pick(["small", "medium", "large"] as const)!;
          const paths = PATHS.filter(() => r.chance(0.3));
          const got = await this.request("POST", "/api/item/scope", { ref: this.key(action.item), size, paths }, action.item);
          this.count(got.status === 200 ? "scope-set" : "scope-refused");
          return;
        }
        if (action.v % 16 === 13) {
          const got = await this.request("POST", "/api/item/assign", { id: action.item, to: r.pick(["jonas", "mira", PERSON])! }, action.item);
          this.count(got.status === 200 ? "assign" : "assign-refused");
          return;
        }
        // The parent is a link (#386): set as this Item's parent or child, taken away, or changed (a remove and an add).
        if (action.v % 16 === 11) {
          const had = item.parent?.id;
          const type = r.chance(0.3) ? "child" : "parent";
          const other = r.pick([...others, action.item]) ?? action.item;
          const body = had && r.chance(0.3) ? { ref: this.key(action.item), remove: { type: "parent", item: had } }
            : had && r.chance(0.5) ? { ref: this.key(action.item), remove: { type: "parent", item: had }, add: { type: "parent", item: other } }
            : { ref: this.key(action.item), add: { type, item: other } };
          const got = await this.request("POST", "/api/item/link", body, action.item);
          this.count(got.status === 200 ? "parent-changed" : "parent-refused");
          return;
        }
        const body = r.chance(0.2) ? `${item.body ?? ""}\n` : `Do thing ${action.item}, version ${action.v}.`;
        const got = await this.request("POST", "/api/item/edit", { ref: this.key(action.item), body }, action.item);
        // An edit the server found unchanged wrote nothing (with several machines, its store may be behind the remote's text).
        if (got.status === 200 && !(got.json as { unchanged?: boolean } | null)?.unchanged) {
          this.ledger.texts.set(this.key(action.item), { title: item.title, body: body.trim() });
          this.count("edit");
        }
        return;
      }
      case "close": {
        const got = await this.request("POST", "/api/item/edit", { ref: this.key(action.item), state: action.state }, action.item);
        if (got.status === 200) {
          this.ledger.closesAsked.set(this.key(action.item), this.step);
          this.count(`close-${action.state}`);
        }
        return;
      }
      case "reopen": {
        if (this.wantedBack === action.item) this.wantedBack = undefined;
        const got = await this.request("POST", "/api/item/edit", { ref: this.key(action.item), state: "todo" }, action.item);
        if (got.status === 200) {
          // On GitHub the board may not have read a close made there yet: its reopen changes nothing, and the close stands.
          const unchanged = !!this.github && (got.json as { unchanged?: boolean } | null)?.unchanged === true;
          if (!unchanged) this.ledger.closesAsked.delete(this.key(action.item));
          this.count("reopen");
        } else if ((got.json as { error?: { code?: string } } | null)?.error?.code === "RING") this.count("restructure-reopen-refused");
        return;
      }
      case "on-github":
        return this.onGithub(action.item, action.act, action.v);
      case "network":
        this.github?.fault(action.how, action.after);
        return;
      case "records-down":
        if (!this.github) return this.skip();
        this.github.recordsDown = action.steps;
        this.count("records-down");
        return;
      case "claim": {
        // On GitHub a person's hold is the issue's assignee, set there.
        if (this.github) return this.assignOnGithub(action.item, true);
        const got = await this.request("POST", "/api/item/claim", { id: action.item }, action.item);
        if (got.status === 200) this.count("claim");
        return;
      }
      case "release": {
        if (this.github) return this.assignOnGithub(action.item, false);
        const got = await this.request("POST", "/api/item/release", { id: action.item }, action.item);
        if (got.status === 200) this.count("release");
        return;
      }
      case "move": {
        const page = await this.page(action.item);
        const offered = Object.entries(page?.moves ?? {}).filter(([, why]) => !why?.why).map(([to]) => to);
        // A keen person picks only the review or the merge queue: with neither offered, they pick nothing.
        const keen = action.keen ? offered.filter((each) => each === "merge-queue" || each === "in-review") : offered;
        const to = random(action.v).pick(keen);
        if (!to) return this.skip();
        const before = this.busyAs(action.item);
        const kept = keepsOf(this.jobs()[this.key(action.item)])?.is;
        const got = await this.request("POST", "/api/item/move", { ref: this.key(action.item), to }, action.item);
        if (got.status === 200) {
          this.count(`move-${to}`);
          if (to === "todo" && (kept === "holding" || kept === "wrapping")) this.count("drop-in-hold");
          for (const as of before) this.count(`pick-over-${as}`);
          // A person's Merge queue while a review runs on an approved head (the review fix of #211 step 3).
          if (to === "merge-queue" && before.includes("session")) this.count("queue-pick-over-session");
          if (to === "merge-queue" && before.includes("review")) this.count("queue-pick-over-review");
        }
        return;
      }
      case "proposed":
        return this.proposed(action.item, action.v);
      case "draft":
        return this.onDraft(action.item, action.v, action.decide);
      case "lane": {
        if (this.writesOff) return this.laneOnHost(action.item, action.to);
        // Backlog and To do (#221): a person pulls an Item into To do or puts it back, the lane edit the State menu sends (Backlog
        // drops work under way first, or is refused).
        const kept = keepsOf(this.jobs()[this.key(action.item)])?.is;
        const got = await this.request("POST", "/api/item/edit", { ref: this.key(action.item), lane: action.to }, action.item);
        if (got.status === 200) this.count(`lane-${action.to}`);
        if (got.status === 200 && action.to === "backlog" && (kept === "holding" || kept === "wrapping")) this.count("drop-in-hold");
        return;
      }
      case "mark-started": {
        const got = await this.request("POST", "/api/item/edit", { ref: this.key(action.item), state: "doing" }, action.item);
        if (got.status === 200) this.count("mark-started");
        return;
      }
      case "start-over": {
        const page = await this.page(action.item);
        if (!page?.parked?.canStartOver) return this.skip();
        const got = await this.request("POST", "/api/start-over", { ref: this.key(action.item) }, action.item);
        if (got.status === 200) this.count("start-over");
        return;
      }
      case "new-item": {
        if (this.github) return this.newIssue(action.v);
        if (this.writesOff) return this.fileOnHost(action.v);
        const got = await this.request("POST", "/api/items", { title: `New item ${action.v}`, body: `Do new thing ${action.v}.` });
        if (got.status === 200) {
          const ref = (got.json as { ref?: string }).ref;
          if (ref) this.ledger.texts.set(ref, { title: `New item ${action.v}`, body: `Do new thing ${action.v}.` });
          this.count("new-item");
        }
        return;
      }
      case "switch": {
        await this.request("POST", `/api/${action.to}`, {});
        this.count(`switch-${action.to}`);
        return;
      }
      case "level":
        this.configNow = makeConfig(action.to, this.configNow.settings.maxParallelSessions.value, this.machine, this.caps(), this.personReviews, this.reviewers);
        this.count("level");
        return;
      case "slots":
        this.configNow = makeConfig(this.configNow.level, action.to, this.machine, this.caps(), this.personReviews, this.reviewers);
        return;
      case "caps":
        this.configNow = makeConfig(this.configNow.level, this.configNow.settings.maxParallelSessions.value, this.machine, { triage: action.triage, work: action.work }, this.personReviews, this.reviewers);
        this.count("caps");
        return;
      case "sync":
        return this.sync();
      case "clock":
        // A running server polls its host: a read-back a lost fetch owed comes with the next poll, within a minute.
        if (this.readBackOwed && action.ms >= 60_000) await this.sync();
        this.ms += action.ms;
        return;
      case "main-commit": {
        const r = random(action.v);
        // With `ageing`, often on a path a triaged To do Item named that waits for its implement step, and sometimes a day passes with it: aged
        // triages with real input since, what Scope Soup triages again within its share (#217).
        const items = new Map(this.items().map((item) => [refKey(item.ref), item]));
        const waiting = Object.values(this.jobs()).filter((job) => stepAt(job) === "implement" && !job.implement && !job.head && !sessionIdOf(job) && !parkedOf(job) && items.get(refKey(job.item))?.backlog !== true && (job.triage?.paths ?? []).length > 0);
        const named = [...new Set(waiting.flatMap((job) => job.triage!.paths))];
        const onNamed = this.ageing && named.length > 0 && r.chance(0.8);
        this.git.outsideCommit([onNamed ? r.pick(named)! : r.pick(PATHS)!]);
        this.count("main-commit");
        if (onNamed && r.chance(0.5)) {
          this.ms += 25 * 3600_000;
          // A reading of the new day comes in (the old one's windows have reset).
          this.usage(false);
          this.count("day-passes");
        }
        return;
      }
      case "person-refs":
        this.git.personRefs(action.v);
        this.count("person-refs");
        return;
      case "host-down":
        this.remote.down = action.steps;
        this.count("host-down");
        return;
      case "foreign-claim": {
        // Writes off is singleplayer: there is no other machine (#551).
        if (this.writesOff || !this.store.get(this.ref(action.item)) || this.remote.down > 0) return this.skip();
        // Another machine's Scope Soup claims it on the shared remote. On GitHub that machine is a real one (`multi.ts`, #543).
        if (this.github) return this.skip();
        const other = metaHost({ remote: this.remote, machine: "laptop-b", idPrefix: "B", now: () => this.now() });
        await other.write!.appendLog!(this.ref(action.item), { kind: "claimed", by: { who: "scopesoup", agent: true }, fields: { until: new Date(this.ms + 3600_000).toISOString() } }).catch(() => undefined);
        this.count("foreign-claim");
        return;
      }
      case "usage":
        this.usage(action.reserve, action.pace === true);
        return;
      case "restart":
        return this.restart();
      case "lose-store":
        return this.loseStore();
      case "inside-tick":
        if (action.request) return void (await this.tickInside(action.after ?? 0, () => this.apply(action.inner)));
        this.pendingInside = action.inner;
        this.insideAfter = action.after;
        await this.apply({ kind: "tick" });
        this.pendingInside = null;
        this.insideAfter = undefined;
        return;
      case "queue": {
        const entry = this.queue.waiting.get(this.key(action.item));
        // The real queue is driven only at level 4 while merging is on (`driveQueue`); a drain under way finishes its batch whatever
        // the level is now. Otherwise it neither merges nor sends back.
        // Stop ends a drain at its next step, so a stopped one decides nothing.
        const inFlight = this.queue.draining && this.queue.inFlight.has(this.key(action.item)) && !mergeQueueStopped(this.store);
        if (!entry || (!inFlight && (this.configNow.level < 4 || !mergeQueueOn(this.store)))) return this.skip();
        this.queue.waiting.delete(this.key(action.item));
        this.queue.inFlight.delete(this.key(action.item));
        if (action.merge) {
          const main = this.git.mergeToMain(entry.sha, "queue", this.key(action.item));
          this.queue.notices.push({ kind: "mark-merged", batch: this.step, members: [{ change: entry.ref, sha: main, head: entry.sha }], tested: main });
          this.count("queue-merged");
        } else {
          this.queue.notices.push({ kind: "send-back", change: entry.ref, sha: entry.sha, reason: { kind: "culprit", prefix: 0, chainSha: entry.sha, files: ["test/f.ts"], excerpt: "a test failed" } });
          this.count("queue-sent-back");
        }
        this.queue.wake();
        return;
      }
      case "person-merge": {
        const head = this.git.branches.get(`scopesoup/${action.item}`);
        if (!head || this.git.contains(head, this.git.main)) return this.skip();
        this.git.mergeToMain(head, "person", this.key(action.item));
        this.count("person-merge");
        // On GitHub the person merges a pull request that closes the issue ("Closes #N"): GitHub's close-on-merge, which Scope Soup leaves
        // to GitHub there (#184, #486).
        const issue = this.github?.issue(action.item);
        if (issue && issue.state !== "closed") {
          await this.github!.person("PATCH", `/${action.item}`, { state: "closed", state_reason: "completed" });
          this.ledger.closesAsked.set(this.key(action.item), this.step);
          this.did(action.item, "/api/item/edit", { state: "done" });
        }
        return;
      }
      case "fair":
        this.fair = true;
        this.fairSince = Math.min(this.fairSince, this.ms);
        this.remote.down = 0;
        this.ms += this.github?.mend() ?? 0;
        this.usage(false);
        applyControl(this.store, "resume", this.now(), "simulator", PERSON);
        for (const role of ["triage", "implement", "review", "mergeQueue"] as const) applyControl(this.store, `${role}.start`, this.now(), "simulator", PERSON);
        if (this.configNow.level < 2) this.configNow = makeConfig(2, this.configNow.settings.maxParallelSessions.value, this.machine, this.caps(), this.personReviews, this.reviewers);
        return;
    }
  }

  /**
   * A request the server refused because the connection broke may have reached GitHub: what it changed of the issue is the person's all the
   * same. Called before the request; what it returns, after it.
   */
  private landing(id: string): () => void {
    const github = this.github!;
    const was = structuredClone(github.issue(id));
    const had = new Set(github.comments(id).map((each) => each.id));
    return () => {
      const now = github.issue(id);
      if (!was || !now) return;
      if (now.state === "closed" && was.state === "open") this.ledger.closesAsked.set(this.key(id), this.step);
      if (now.state === "open" && was.state === "closed") this.ledger.closesAsked.delete(this.key(id));
      if (now.body !== was.body) this.ledger.texts.set(this.key(id), { title: now.title, body: (now.body ?? "").trim() });
      // Each answer in an answer comment that came with it, as the board would have counted it.
      for (const comment of github.comments(id)) {
        const marker = had.has(comment.id) || comment.user?.login !== github.fake.login ? undefined : readMarker(comment.body);
        if (marker?.kind !== "answer") continue;
        const entries = Array.isArray(marker.data.answers) ? (marker.data.answers as { answer?: unknown }[]) : [marker.data as { answer?: unknown }];
        for (const entry of entries) if (typeof entry.answer === "string") this.ledger.answers.push({ step: this.step, item: this.key(id), text: entry.answer });
      }
      this.count("refused-but-landed");
    };
  }

  /** What a person did on GitHub, as the request that does the same on the board, so the rules count it as a person's. */
  private did(id: string, path: string, body: Record<string, unknown>): void {
    this.ledger.requests.push({ step: this.step, path, body: { ref: this.key(id), ...body }, status: 200, response: null, item: id, onGithub: true });
  }

  private async assignOnGithub(id: string, on: boolean): Promise<void> {
    const issue = this.github!.issue(id);
    const had = issue?.assignees?.length ? issue.assignees[0]!.login : undefined;
    if (!issue || on === (had !== undefined)) return this.skip();
    await this.github!.person(on ? "POST" : "DELETE", `/${id}/assignees`, { assignees: [had ?? MEMBER] });
    this.did(id, on ? "/api/item/claim" : "/api/item/release", { id });
    this.count(on ? "claim" : "release");
  }

  /** With writes off the board edits no Item, so people move and file them on the host itself (#551): a label on GitHub, else the Item's file. */
  private async laneOnHost(id: string, to: "backlog" | "todo"): Promise<void> {
    if (this.github) {
      const issue = this.github.issue(id);
      if (!issue || labelsOf(issue).includes(TODO) === (to === "todo")) return this.skip();
      await this.github.person(to === "todo" ? "POST" : "DELETE", to === "todo" ? `/${id}/labels` : `/${id}/labels/${encodeURIComponent(TODO)}`, to === "todo" ? { labels: [TODO] } : undefined);
      this.did(id, "/api/item/edit", { lane: to });
    } else {
      const item = this.store.get<WorkItem>(this.ref(id));
      if (!item || this.remote.down > 0 || item.state !== "todo") return this.skip();
      await this.filer.write!.editWork!(this.ref(id), { lane: to });
      this.ledger.requests.push({ step: this.step, path: "/api/item/edit", body: { ref: this.key(id), lane: to }, status: 200, response: null, item: id, onGithub: true });
      await this.sync();
    }
    this.count(`lane-${to}`);
  }

  private async fileOnHost(v: number): Promise<void> {
    if (this.remote.down > 0) return this.skip();
    const text = { title: `New item ${v}`, body: `Do new thing ${v}.` };
    const { work } = await this.filer.write!.createWork!({ ...text, lane: "backlog", log: [{ kind: "created", by: { who: PERSON, agent: false } }] });
    this.ledger.texts.set(refKey(work), text);
    this.ledger.requests.push({ step: this.step, path: "/api/items", body: text, status: 200, response: { ref: refKey(work) }, onGithub: true });
    await this.sync();
    this.count("new-item");
  }

  private async newIssue(v: number): Promise<void> {
    const title = `New item ${v}`;
    const body = `Do new thing ${v}.`;
    await this.github!.person("POST", "", { title, body, ...(v % 2 === 0 ? { labels: [TODO] } : {}) });
    const id = [...this.github!.fake.issues.keys()].at(-1)!;
    this.ledger.texts.set(this.key(id), { title, body });
    this.ledger.requests.push({ step: this.step, path: "/api/items", body: { title, body, todo: v % 2 === 0 }, status: 200, response: { ref: this.key(id) }, onGithub: true });
    this.count("new-item");
  }

  private async onGithub(id: string, act: GithubAct, v: number): Promise<void> {
    const github = this.github;
    const issue = github?.issue(id);
    if (!github || !issue) return this.skip();
    const r = random(v);
    const closed = issue.state === "closed";
    const done = (what: string): void => this.count(`github-${what}`);
    switch (act) {
      case "reply": {
        const reviewAsked = parkedOf(this.jobs()[this.key(id)])?.as === "needs-review";
        const way = await github.replyTo(id, r, this.fair);
        if (!way) return this.skip();
        this.fairAsk(this.key(id), reviewAsked);
        for (const { answer } of github.answered(id)) if (answer?.reply) this.ledger.answers.push({ step: this.step, item: this.key(id), text: answer.text });
        this.did(id, "/api/answer", { answer: way });
        return done(`reply-${way}`);
      }
      case "comment":
        github.reply(id, r.chance(0.5) ? MEMBER : STRANGER, r.chance(0.5) ? `Any news on ${v % 1000}?` : "A question: is this still wanted?");
        return done("comment");
      case "describe": {
        const body = `Written on GitHub, version ${v}.`;
        await github.person("PATCH", `/${id}`, { body });
        this.ledger.texts.set(this.key(id), { title: issue.title, body });
        this.did(id, "/api/item/edit", { body });
        return done("describe");
      }
      case "close": {
        if (closed) return this.skip();
        const state = r.chance(0.5) ? "done" : "abandoned";
        await github.person("PATCH", `/${id}`, { state: "closed", state_reason: state === "done" ? "completed" : "not_planned" });
        this.ledger.closesAsked.set(this.key(id), this.step);
        this.did(id, "/api/item/edit", { state });
        return done("close");
      }
      case "reopen":
        if (!closed) return this.skip();
        await github.person("PATCH", `/${id}`, { state: "open", state_reason: "reopened" });
        this.ledger.closesAsked.delete(this.key(id));
        this.did(id, "/api/item/edit", { state: "todo" });
        return done("reopen");
      case "delete-comment": {
        // Mostly one of Scope Soup's questions.
        const open = github.open(id).map((each) => each.id);
        const comment = open.length > 0 && r.chance(0.6) ? r.pick(open) : r.pick(github.comments(id))?.id;
        if (comment === undefined) return this.skip();
        const asked = open.includes(comment);
        github.deleteComment(comment);
        this.did(id, "/api/item/delete-comment", { comment, asked });
        return done(asked ? "delete-question" : "delete-comment");
      }
      case "edit-comment": {
        // Their own words in one of Scope Soup's comments, above its marker, or another text in a comment of theirs.
        const comment = r.pick(github.comments(id));
        if (!comment) return this.skip();
        const own = comment.user?.login !== github.fake.login;
        await github.person("PATCH", `/comments/${comment.id}`, { body: own ? `${comment.body} (edited ${v % 1000})` : `Note ${v % 1000}: ${comment.body}` });
        this.did(id, "/api/item/edit-comment", { comment: comment.id });
        return done(own ? "edit-own-comment" : "edit-scopesoup-comment");
      }
      case "label": {
        const name = r.pick([TODO, TODO, NEEDS_DECISION, "bug", "priority:major"] as const)!;
        const has = labelsOf(issue).includes(name);
        if (has) await github.person("DELETE", `/${id}/labels/${encodeURIComponent(name)}`);
        else await github.person("POST", `/${id}/labels`, { labels: [name] });
        this.did(id, "/api/item/edit", name === TODO ? { lane: has ? "backlog" : "todo" } : { labels: labelsOf(github.issue(id)!) });
        return done(`label-${name}`);
      }
      case "link": {
        const other = r.pick([...github.fake.issues.keys()].filter((each) => each !== id));
        if (!other) return this.skip();
        const to = github.issue(other)!;
        if (r.chance(0.5)) {
          const has = github.fake.blockedBy.get(id)?.has(to.id!) === true;
          if (has) await github.person("DELETE", `/${id}/dependencies/blocked_by/${to.id}`);
          else await github.person("POST", `/${id}/dependencies/blocked_by`, { issue_id: to.id });
          this.did(id, "/api/item/link", { [has ? "remove" : "add"]: { type: "blockedBy", item: other } });
          return done("link-blocker");
        }
        const had = /\/(\d+)$/.exec(issue.parent_issue_url ?? "")?.[1];
        // GitHub is taken to refuse a loop of sub-issues; a ring of blockers, or a child blocked by its parent, it takes.
        if (!had && github.above(id, other)) return this.skip();
        if (had) await github.person("DELETE", `/${had}/sub_issue`, { sub_issue_id: issue.id });
        else await github.person("POST", `/${other}/sub_issues`, { sub_issue_id: issue.id });
        this.did(id, "/api/item/link", { [had ? "remove" : "add"]: { type: "parent", item: had ?? other } });
        return done("link-parent");
      }
      case "assign":
        return this.assignOnGithub(id, (issue.assignees ?? []).length === 0);
    }
  }

  private skip(): void {
    this.ledger.skipped++;
  }

  /** When the remote's hook first refused each Item's push (`refusesPush`). */
  private refusedFrom = new Map<string, number>();

  /**
   * The remote's hook refuses the pushes of every fourth Item (2, 6, ...) for 45 minutes from the first one it refuses, with the remote up
   * (#271): Scope Soup keeps the claim and tries again, the board shows it after the patience, and once the hook takes it, it is pushed.
   */
  refusesPush(branch: string): boolean {
    const n = Number(/(\d+)$/.exec(branch)?.[1]);
    if (!Number.isInteger(n) || n % 4 !== 2) return false;
    const from = this.refusedFrom.get(branch) ?? this.ms;
    if (!this.refusedFrom.has(branch)) {
      this.refusedFrom.set(branch, from);
      this.count("push-refused");
    }
    return this.ms - from < 45 * 60_000;
  }

  /** The branches whose pushes the remote's hook refuses now (`refusesPush`), without starting a refusal. */
  refusingNow(): string[] {
    return [...this.refusedFrom].filter(([, from]) => this.ms - from < 45 * 60_000).map(([branch]) => branch);
  }

  /** Same store; a new runner with no live process, a new server, every switch paused (G1). */
  async restart(): Promise<void> {
    if (Object.values(this.jobs()).some((job) => keepsOf(job)?.is === "holding")) this.count("restart-mid-hold");
    this.restarts++;
    this.count("restart");
    // The old processes are gone: nothing they would have written arrives.
    this.runner.live.clear();
    // After the newest id, not the count: a session that could not start took an id and is not in the store.
    const firstId = Math.max(0, ...this.store.list<Session>("session").map((s) => Number(s.ref.id.slice(1)))) + 1;
    this.runner = this.makeRunner(firstId);
    // The merge queue keeps its state in the store, so it survives a restart; its drain does not (a new queue object, so the tick
    // starts a new one).
    const old = this.queue;
    this.queue = this.makeQueue();
    for (const [key, entry] of old.waiting) this.queue.waiting.set(key, entry);
    this.queue.notices.push(...old.notices);
    for (const key of old.inFlight) this.queue.inFlight.add(key);
    if (this.github) this.connectAgain();
    this.server = this.makeServer();
    pauseAtStartup(this.store, this.now());
  }

  /** A person turns writes to GitHub on (#551), which Scope Soup starts again for. */
  async turnWritesOn(): Promise<void> {
    this.writesOff = false;
    await this.apply({ kind: "restart" });
  }

  /** The store is lost: a new one, read back from the host; the runner's processes are gone too. */
  async loseStore(): Promise<void> {
    this.count("lose-store");
    this.store.close();
    this.store = openStore(":memory:");
    this.connectAgain();
    this.runner.live.clear();
    // Which worktree an Item holds is kept in the store (`src/orchestrator/slots.ts`): with the store, every holding is gone, and the
    // worktrees are free ones the next Item takes. The fake's worktrees are holdings, so they go too.
    this.git.worktrees.clear();
    this.runner = this.makeRunner(this.runner.requests.length + 100);
    this.queue = this.makeQueue();
    this.server = this.makeServer();
    pauseAtStartup(this.store, this.now());
    this.usage(false);
    await this.sync();
  }

  /** Ends the item's live session with a result made from `v` (and, in the fair tail, one that settles). */
  async endSession(id: string, v: number): Promise<void> {
    const sessionId = this.liveFor(id);
    if (!sessionId) return this.skip();
    const live = this.runner.live.get(sessionId)!;
    const role = live.session.role;
    const r = random(v);
    const others = this.items().filter((each) => each.ref.id !== id).map((each) => each.ref.id);
    let status: SessionStatus = "succeeded";
    let output: unknown;
    let extra: { resumeAt?: string } = {};
    let merged: "told" | "untold" | undefined;
    if (!this.fair && r.chance(0.12)) {
      const roll = r.int(4);
      status = roll === 0 ? "failed" : roll === 1 ? "limit" : roll === 2 ? "cancelled" : "succeeded";
      if (status === "limit") extra = { resumeAt: new Date(this.ms + 3600_000).toISOString() };
      output = status === "succeeded" ? { nonsense: true } : undefined;
      if (status === "succeeded") this.count("malformed");
      else this.count(`session-${status}`);
    } else if (role === "triage") {
      output = this.fair ? { ready: true, size: "small", paths: [r.pick(PATHS)!], questions: [] } : this.triageResult(id, r, others);
    } else if (role === "implement" && live.request.message === WRAP_UP && this.fair && !this.fairWrapFailed.has(id)) {
      // Under Fair each Item's first wrap-up fails (#5): Scope Soup keeps the work as it is, with what the implementor said when it asked.
      this.fairWrapFailed.add(id);
      status = "failed";
    } else if (role === "implement" && live.request.message === WRAP_UP) {
      // A held implementor's wrap-up (#5): it commits what it has and sums up, and asks its question again.
      this.git.commitWorktree(live.request.workspace, `wrap up ${id}`, "agent");
      output = { done: false, summary: `Where I am on ${id}: part done; left: the rest; asked: part 70.`, question: this.question(r, 70) };
      this.count("wrapped-up");
    } else if (role === "implement") {
      const res = this.implementResult(id, live.request.vars.finish ?? "", live.request.branch, live.request.workspace, r);
      output = res.output;
      merged = res.merged;
    } else {
      const roll = this.fair ? 0 : r.int(10);
      output = roll < 6 ? { verdict: "approve", findings: [] }
        : roll < 9 ? { verdict: "changes", findings: [{ severity: "must", file: r.pick(PATHS), text: `Fix ${v % 97}.` }] }
          : { verdict: "approve", findings: [{ severity: "should", text: "Tidy the name." }] };
    }
    // Now and then the agent proposes a new Item (#339), on every machine: often the same one again from this Item, which is
    // not made twice. Drawn from its own generator, so the rest of the run plays as it did until a draft exists.
    if (!this.fair && status === "succeeded" && typeof output === "object" && output !== null && !(output as { nonsense?: boolean }).nonsense && live.request.message !== WRAP_UP) {
      const d = random(v * 13 + 5);
      // Drafts live on the meta branch beside GitHub, and are played there.
      if (!this.github && d.chance(0.06)) {
        const title = d.chance(0.6) ? `Follow-up of ${id}` : `Follow-up of ${id}, part ${d.int(3)}`;
        output = { ...(output as Record<string, unknown>), drafts: [{ title, description: `Found while doing ${id}.`, verification: "It is done." }] };
        this.count("draft-proposed");
      }
    }
    // From its own generator too, and only where the run is about it.
    if (this.restructures && !this.fair && role === "triage" && status === "succeeded" && !(output as { nonsense?: boolean }).nonsense) {
      const texts = live.texts ?? new Map();
      const ops = (await this.proposeRing(id, random(v * 23 + 11))) ?? this.proposeOps(id, random(v * 17 + 3), texts);
      if (ops) this.triagedOn.set(this.key(id), texts);
      // A person wrote one of its other Items while it ran.
      const wrote = random(v * 19 + 7);
      const other = wrote.pick((ops ?? []).flatMap((op) => (op.op === "edit" && op.item !== id ? [op.item as string] : [])));
      if (other && wrote.chance(0.2) && this.remote.down === 0) {
        this.editElsewhere(other, wrote.int(1000));
        await this.sync();
      }
      if (ops) output = { ...(output as Record<string, unknown>), restructure: { reason: "It reads better so.", ops } };
    }
    this.runner.end(sessionId, status, output, extra);
    const out = output as { done?: boolean; nonsense?: boolean; summary?: string; verdict?: string; findings?: { severity?: string }[] } | undefined;
    const settled = status === "succeeded" && !!out && !out.nonsense && (role !== "implement" || out.done === true);
    const nothing = settled && role === "implement" && out?.summary === NOTHING_TO_CHANGE;
    const approved = settled && role === "review" ? out?.verdict === "approve" && !(out.findings ?? []).some((f) => f.severity === "must") : undefined;
    this.ledger.ended.push({ step: this.step, item: this.key(id), role, session: sessionId, status, ...(merged ? { merged } : {}), settled, ...(nothing ? { nothing: true as const } : {}), ...(approved !== undefined ? { approved, head: this.git.branches.get(live.request.branch), ...(live.request.reviewer ? { reviewer: live.request.reviewer.name } : {}) } : {}) });
    this.count(`ended-${role}`);
    // A review role's session (#463), as the world runs them.
    if (live.request.reviewer && status === "succeeded" && this.reviewers) this.count(`reviewer-${this.reviewers}`);
  }

  /** A person's action on a draft Item (#339): see the `draft` action. What the server answered is counted. */
  private async onDraft(id: string, v: number, decide?: "approve" | "deny"): Promise<void> {
    const item = this.store.get<WorkItem>(this.ref(id));
    if (!item?.draft || item.state === "done" || item.state === "abandoned") return this.skip();
    const what = decide ?? random(v).pick(["lane", "lane", "move", "claim", "assign", "approve", "deny"] as const)!;
    const counted = (name: string, status: number) => this.count(`draft-${name}${status === 200 ? "" : "-refused"}`);
    if (what === "approve" || what === "deny") {
      // Answered as a person answers its question on the Item page: the option's text, naming the question by its `at`.
      const asked = draftQuestion(item);
      if (!asked) return this.skip();
      const answer = optionText(asked.options.find((option) => typeof option !== "string" && draftAction(option.label) === what)!);
      const got = await this.request("POST", "/api/answers", { ref: this.key(id), answers: [{ answer, to: asked.at }] }, id);
      // Deny is a person's close of the draft, sent on its own page (C1).
      if (got.status === 200 && what === "deny") this.ledger.closesAsked.set(this.key(id), this.step);
      return counted(what, got.status);
    }
    if (what === "lane") return counted("lane", (await this.request("POST", "/api/item/edit", { ref: this.key(id), lane: item.backlog ? "todo" : "backlog" }, id)).status);
    if (what === "move") return counted("move", (await this.request("POST", "/api/item/move", { ref: this.key(id), to: random(v + 1).pick(["triage", "in-review", "todo"] as const)! }, id)).status);
    if (what === "claim") return counted("claim", (await this.request("POST", "/api/item/claim", { id }, id)).status);
    return counted("assign", (await this.request("POST", "/api/item/assign", { id, to: "jonas" }, id)).status);
  }

  /**
   * Operations triage proposes on the Item and others: new Items (now and then named as the id the host gives next), text moved from one
   * Item into another in either direction or along a chain, links, a close (often of an Item with work on its branch, here or only pushed);
   * now and then a list the check refuses.
   */
  private proposeOps(id: string, r: Rng, texts: ReadonlyMap<string, { body: string }>): Record<string, unknown>[] | null {
    if (!r.chance(0.7) || this.items().length > 12) return null;
    const open = this.items().filter((each) => !each.draft && each.state !== "done" && each.state !== "abandoned");
    const others = open.filter((each) => each.ref.id !== id).map((each) => each.ref.id);
    const n = r.int(1_000_000);
    const ops: Record<string, unknown>[] = [];
    const next = `A-${Math.max(0, ...this.items().map((each) => Number(/^A-(\d+)$/.exec(each.ref.id)?.[1] ?? 0))) + 1}`;
    const made = Array.from({ length: this.rival && r.chance(0.6) ? 2 : r.int(3) }, (_, i) => (i === 1 && r.chance(0.3) ? next : `new-${i + 1}`));
    const parent = (item: string): string | undefined => open.find((each) => each.ref.id === item)?.parent?.id;
    for (const name of made) {
      ops.push({ op: "create", item: name, title: `Part ${name} of ${id}, ${n}`, description: `Do ${name} of ${n}.`, verification: "" });
      if (r.chance(0.6)) ops.push({ op: "link", item: name, type: "parent", to: r.chance(0.8) ? id : r.pick([...others, ...made]) });
      if (others.length > 0 && r.chance(0.3)) ops.push({ op: "link", item: name, type: r.pick(["blockedBy", "related", "conflictsWith"] as const), to: r.pick(others) });
    }
    if (others.length > 0 && r.chance(0.6)) {
      // Each gives its text to the one after it; the last gives nothing away.
      const chain = [...new Set([id, r.pick(others)!, ...(r.chance(0.4) ? [r.pick(others)!] : [])])].map((item) => ({ item, at: r.int(1000) })).sort((a, b) => a.at - b.at).map((each) => each.item);
      const text = (item: string): string => texts.get(item)?.body.trim() ?? "";
      for (const [index, item] of chain.entries()) {
        const from = chain[index - 1];
        ops.push({ op: "edit", item, description: [index === chain.length - 1 ? text(item) : `What is left of ${item}, ${n}.`, ...(from ? [text(from), `The above is from ${from}, ${n}.`] : [])].filter(Boolean).join("\n\n") });
      }
    }
    const third = r.pick(others);
    if (third && r.chance(0.3)) {
      const had = parent(third);
      if (had) ops.push({ op: "unlink", item: third, type: "parent", to: had });
      if (!had || r.chance(0.5)) ops.push({ op: "link", item: third, type: "parent", to: r.pick([...open.map((each) => each.ref.id), ...made]) });
    }
    if (r.chance(0.35)) {
      const worked = others.filter((each) => [this.git.branches, this.git.remoteBranches].some((all) => all.has(`scopesoup/${each}`) && this.git.contains(all.get(`scopesoup/${each}`)!, this.git.main) !== true));
      const closed = r.chance(0.35) ? id : worked.length > 0 && r.chance(0.7) ? r.pick(worked) : r.pick(others);
      const of = r.pick([...others, ...made].filter((each) => each !== closed));
      // Work that nothing else says is there: a branch left here by an earlier job, or pushed by a person from a clone of their own.
      const branch = `scopesoup/${closed}`;
      if (closed && closed !== id && !this.git.branches.has(branch) && !this.git.remoteBranches.has(branch) && r.chance(0.5)) {
        const here = r.chance(0.5);
        (here ? this.git.branches : this.git.remoteBranches).set(branch, this.git.commit([this.git.main], [r.pick(PATHS)!], `work on ${closed}`, here ? "agent" : "person"));
        if (here) this.git.owners.set(`refs/heads/${branch}`, { item: this.key(closed), scopesoup: true });
      }
      if (closed) ops.push({ op: "close", item: closed, ...(of && r.chance(0.5) ? { duplicateOf: of } : {}) });
    }
    if (ops.length === 0) return null;
    this.count("restructure-proposed");
    // In any order: Scope Soup finds the order to write them in.
    return ops.map((op) => ({ op, at: r.int(1000) })).sort((a, b) => a.at - b.at).map((each) => each.op);
  }

  /** A list that closes the Item in the middle of a chain of waits a person made, and has the last wait on the first: a ring until the close is written. Often it takes the chain apart too. */
  private async proposeRing(id: string, r: Rng): Promise<Record<string, unknown>[] | null> {
    if (!r.chance(0.2) || this.remote.down > 0 || this.items().length > 12) return null;
    const jobs = this.jobs();
    const free = this.items().filter((each) => each.ref.id !== id && !each.draft && each.state === "todo" && !each.holder && !jobs[this.key(each.ref.id)]).map((each) => each.ref.id);
    const [first, middle, last] = free.map((item) => ({ item, at: r.int(1000) })).sort((a, b) => a.at - b.at).map((each) => each.item);
    if (!first || !middle || !last) return null;
    for (const [item, on] of [[first, middle], [middle, last]] as const) await this.request("POST", "/api/item/link", { ref: this.key(item), add: { type: "blockedBy", item: on } }, item);
    // Closed by a person before they decide, the middle Item holds nothing back, so the list makes no ring until it is opened again (#422).
    if (r.chance(0.5)) await this.apply({ kind: "close", item: middle, state: "abandoned" });
    await this.sync();
    this.count("restructure-proposed");
    this.count("restructure-ring");
    return [
      { op: "create", item: "new-1", title: `Instead of ${middle}`, description: `Do what ${middle} did.`, verification: "" },
      { op: "close", item: middle },
      { op: "link", item: last, type: "blockedBy", to: first },
      ...(r.chance(0.5) ? [{ op: "unlink", item: first, type: "blockedBy", to: middle }] : []),
    ];
  }

  /**
   * The person decides on the restructuring the page shows: mostly Accept, sometimes their own version, Reject, or Stop here once it has
   * begun. Now and then the connection breaks at a write, or another machine's person edits one of its Items in the middle.
   */
  private async restructuring(id: string, r: Rng): Promise<void> {
    const key = this.key(id);
    // The page as the remote stands, so that what is refused then is not refused for news.
    await this.sync();
    const proposal = (await this.page(id))?.proposal;
    if (!proposal) return this.skip();
    const plan = restructuringNow(this.store.get<WorkItem>(this.ref(id))!, restructuringOf(this.jobs()[key]));
    if (!plan) return this.skip();
    const begun = proposal.done.length > 0;
    const stuck = proposal.problems.length > 0;
    const roll = this.fair ? (stuck ? 9 : 0) : r.int(10);
    const action = roll < 6 ? "accept" : begun ? "stop" : roll < 8 ? "edit" : "reject";
    // Their own version: what stands in the way left out, else the last operation unless it makes an Item; now and then they also choose to replace newer texts than
    // the list was made on, as they see them now.
    const replace = r.chance(0.5);
    const wrong = new Set(proposal.problems.map((each) => each.op));
    const own = plan.ops.filter((op, index) => plan.ops.length === 1 || (stuck && wrong.size < plan.ops.length ? !wrong.has(index) : index !== plan.ops.length - 1 || op.op === "create"))
      .map((op) => (replace && op.op === "edit" && proposal.items[op.item] ? { ...op, seen: proposal.items[op.item]!.seen } : op));
    const all = (this.ledger.restructured ??= new Map());
    const entry: Restructured = all.get(plan.id) ?? { item: key, lists: [], writes: [], on: new Set([...(this.triagedOn.get(key) ?? [])].map(([item, { hash }]) => `${item} ${hash}`)), now: [], step: this.step };
    if (action === "edit" && replace) for (const [item, { seen }] of Object.entries(proposal.items)) entry.on.add(`${item} ${seen}`);
    const writes: ItemWrite[] = [];
    if (!this.fair && (action === "accept" || action === "edit") && r.chance(0.7)) {
      const after = r.int(5);
      const edited = r.pick(plan.ops.filter((op) => op.op === "edit").map((op) => op.item));
      if (edited && r.chance(0.3)) this.remote.cut = { after, then: () => this.editElsewhere(edited, r.int(1000)) };
      else this.remote.cut = { after, how: r.chance(0.5) ? "before" : "lost" };
    }
    // Another machine's person accepts the same restructuring at the same moment, or while this machine carries it out.
    const rival = this.rival && !this.fair && r.chance(0.7) ? await this.rival(id, plan.id, r.int(1_000_000)) : null;
    if (rival && r.chance(0.6)) this.remote.cut = null;
    const pressed: Promise<number>[] = [];
    this.remote.watched = writes;
    // Or this machine sleeps after a write until its hold ran out, and the other goes on, breaks at some write itself or finishes.
    let slept = false;
    if (rival && r.chance(0.4)) {
      const breaks = r.chance(0.7) ? { after: 1 + r.int(5), how: r.chance(0.5) ? "before" as const : "lost" as const } : null;
      this.remote.cut = null;
      this.asleep = async () => {
        slept = true;
        rival.wait(HOLD_MS + 5 * 60_000);
        this.remote.cut = breaks;
        pressed.push(rival.again());
        await pressed[0];
        this.remote.cut = null;
      };
    }
    // Or it loses its connection for a while in the middle, and the other goes on once the hold ran out (`send`).
    else if (rival && r.chance(0.5)) {
      this.remote.cut = { after: r.int(5), then: () => {
        this.remote.down = 3 + r.int(15);
      } };
    }
    // Either may be the first by a moment.
    else if (rival && (this.remote.cut || r.chance(0.5))) pressed.push(r.chance(0.5) ? rival.press() : Promise.resolve().then(rival.press));
    else if (rival) this.remote.cut = { after: r.int(5), then: () => void pressed.push(Promise.resolve().then(rival.press)) };
    const cut = this.remote.cut;
    const send = async (what: string, seen: typeof proposal): Promise<{ status: number; error?: { code?: string; message?: string } }> => {
      this.remote.watched = writes;
      const answer = await this.request("POST", "/api/proposal", { ref: key, id: seen.id, action: what, ...(what === "edit" ? { ops: own } : {}) }, id);
      if (rival && this.remote.down > 0) {
        this.count("restructure-offline");
        rival.wait(HOLD_MS + 5 * 60_000);
        pressed.push(rival.again());
      }
      const rivals = await Promise.all(pressed);
      rivalWon ||= rivals.includes(200);
      rivalBegan ||= rivals.some((status) => status !== 409);
      this.remote.watched = null;
      this.asleep = null;
      return { status: answer.status, ...(answer.json as { error?: { code?: string; message?: string } } | null) };
    };
    let rivalWon = false;
    let rivalBegan = false;
    let got = await send(action, proposal);
    if (pressed.length > 0) this.count("restructure-both");
    if (rivalWon) this.count("restructure-by-rival");
    if (slept && rivalBegan && !rivalWon) this.count("restructure-slept");
    let retried: RestructureOp[] | undefined;
    const broke = cut !== null && this.remote.cut === null;
    this.remote.cut = null;
    const counted = (as: string): void => this.count(got.status === 200 ? `restructure-${as}` : `restructure-${got.error?.code ?? got.status}`);
    counted(action);
    if (got.status !== 200 && /commits? over main/.test(got.error?.message ?? "")) this.count("restructure-close-with-commits");
    if (got.status !== 200 && broke) this.count("restructure-halfway");
    // Shown without problems, and only the connection broke: accepting (again, at once, now and then) finishes it.
    const elsewhere = pressed.length > 0 || (broke && cut !== null && "then" in cut);
    if (got.status !== 200 && !elsewhere && this.remote.down === 0) {
      let clean = action === "accept" && !stuck && !proposal.elsewhere;
      if (broke && r.chance(0.5)) {
        await this.sync();
        const again = (await this.page(id))?.proposal;
        clean ||= action === "edit" && again?.problems.length === 0;
        if (again) {
          // Triage's own again, when the connection broke before their version was shared.
          retried = again.ops;
          got = await send("accept", again);
          counted("accept");
          if (got.status === 200) this.count("restructure-finished");
        } else if (restructuringDecided(this.store.get<WorkItem>(this.ref(id))!, plan.id)) clean = false; // The decision landed, its answer was lost: nothing waits.
      } else if (broke) clean = false;
      if (clean && got.status !== 200) entry.stuck = got.error?.message ?? String(got.status);
    } else if (got.status === 200 && begun && action === "accept") this.count("restructure-finished");
    if (writes.length === 0 && got.status !== 200 && !rivalWon && !entry.stuck) return;
    if (action === "reject" && pressed.length === 0) return;
    all.set(plan.id, entry);
    entry.proposed = plan.ops;
    entry.step = this.step;
    // Not the list of the one who was refused.
    if (rival && rivalBegan && !rivalWon) entry.lists.push(rival.ops);
    if ((action === "accept" || action === "edit") && !(pressed.length > 0 && !slept && this.remote.down === 0 && got.status === 409)) entry.lists.push(action === "edit" ? own : plan.ops);
    if (rival && rivalWon) entry.lists.push(rival.ops);
    if (retried) entry.lists.push(retried);
    // They want back the Item they closed before such a list was to (`proposeRing`).
    const closed = plan.ops.find((op) => op.op === "close")?.item;
    if (got.status === 200 && closed && plan.ops.some((op) => op.op === "link" && op.type === "blockedBy") && !writes.some((write) => write.id === closed)) this.wantedBack = closed;
    entry.writes.push(...writes);
    entry.now = writes;
    this.noteSince(writes, entry);
    if (got.status === 200 && action !== "reject") entry.over = action === "stop" ? "stopped" : "done";
    if (rivalWon) entry.over = "done";
    // What the person accepted is theirs: the texts, and the closes.
    for (const write of writes) {
      const now = parseItem(this.remote.files.get(write.id)!.itemMd, write.id);
      // Not one a person elsewhere wrote over since.
      if ((write.before?.title !== write.after.title || write.before.body !== write.after.body) && now.ok && now.fields.body === write.after.body) this.ledger.texts.set(this.key(write.id), { title: write.after.title, body: write.after.body.trim() });
      if (write.after.state === "abandoned" && write.before?.state !== "abandoned") this.ledger.closesAsked.set(this.key(write.id), this.step);
    }
  }

  /** A person on another machine writes the Item's description, straight to the remote: this machine's store does not know. */
  private editElsewhere(id: string, v: number): void {
    const watched = this.remote.watched;
    this.remote.watched = null;
    const file = this.remote.files.get(id);
    const parsed = file && parseItem(file.itemMd, id);
    const body = `Written elsewhere, ${v}.`;
    // Not made when another machine's write came first.
    if (parsed?.ok && this.remote.swap(this.remote.version, new Map(this.remote.files).set(id, { itemMd: serializeItem(id, { ...parsed.fields, body }), log: file!.log }))) {
      this.ledger.texts.set(this.key(id), { title: parsed.fields.title, body });
      this.count("restructure-edit-elsewhere");
    }
    this.remote.watched = watched;
  }

  private question(r: Rng, n: number): { question: string; options: DecisionOption[]; recommendation: string } {
    const options = [{ label: `yes ${n}`, description: "go ahead" }, { label: `no ${n}`, description: "leave it" }];
    return { question: `Should it do part ${n}?`, options, recommendation: options[r.int(2)]!.label };
  }

  private triageResult(id: string, r: Rng, others: string[]): unknown {
    const item = this.store.get<WorkItem>(this.ref(id));
    const ready = r.chance(0.85);
    const paths = [r.pick(PATHS)!, ...(r.chance(0.3) ? [r.pick(PATHS)!] : [])];
    const n = r.chance(0.6) ? 0 : r.chance(0.75) ? 1 : 2;
    const questions = Array.from({ length: n }, (_, i) => this.question(r, r.int(5) * 10 + i));
    const roll = r.int(10);
    const body = item?.body ?? "";
    const rewrite = roll < 5 ? undefined : roll === 5 ? `${body}  ` : roll < 9 ? `Rewritten: ${item?.title ?? id}, take ${r.int(3)}.` : "Rewritten: the same as before.";
    const other = r.pick(others);
    // Whose description another Item's triage rewrites: often one whose work is busy now (#268). Single machine only.
    const busyOthers = this.shared ? [] : others.filter((each) => this.busyAs(each).length > 0);
    // Proposed links (#368): any type, now and then a second one, to another Item or the same.
    const types = ["duplicateOf", "conflictsWith", "blockedBy", "blocks", "related"] as const;
    const links = other && r.chance(0.15)
      ? [{ type: r.pick(types)!, item: other, reason: "they overlap" }, ...(r.chance(0.4) ? [{ type: r.pick(types)!, item: r.pick(others)!, reason: "they touch" }] : [])]
      : undefined;
    let aboutOthers: { item: string; questions: { question: string; options: DecisionOption[]; recommendation: string }[]; rewrite?: string }[] | undefined = other && r.chance(0.05) ? [{ item: other, questions: [this.question(r, 90)] }] : undefined;
    // Drawn here, before the proposed rewrite below, so the results drawn before it was added stay as they were.
    const size = r.chance(0.9) ? "small" : "large";
    // A rewrite of another Item's description with no question: proposed there for a person (#171). Single machine only.
    if (!this.shared && other && !aboutOthers && r.chance(0.15)) {
      const target = busyOthers.length > 0 && r.chance(0.6) ? r.pick(busyOthers)! : other;
      const title = this.store.get<WorkItem>(this.ref(target))?.title ?? target;
      aboutOthers = [{ item: target, questions: [], rewrite: `Rewritten by the triage of ${id}: ${title}, take ${r.int(3)}.` }];
      this.count("rewrite-proposed");
    }
    if (questions.length > 0) this.count("asked-questions");
    if (rewrite) this.count("rewrite");
    for (const link of links ?? []) this.count(`link-${link.type}`);
    return {
      ready, ...(ready ? {} : { notReadyReason: "It is not clear what to do." }), size, paths, questions,
      blockers: [], ...(rewrite !== undefined ? { rewrite } : {}), ...(links ? { links } : {}), ...(aboutOthers ? { aboutOthers } : {}),
    };
  }

  private implementResult(id: string, finish: string, branch: string, workspace: string, r: Rng): { output: unknown; merged?: "told" | "untold" } {
    const told = /merge it to/.test(finish);
    // Under Fair each Item's first implementor asks once (#5): the fair round answers it, within its hold or after its wrap-up.
    const askFair = this.fair && !this.fairAsked.has(id);
    if (askFair) this.fairAsked.add(id);
    // And for every third Item one that has no work yet finds nothing to change, once (#386).
    const nothingFair = this.fair && !askFair && Number(id.split("-").pop()) % 3 === 1 && !this.fairNothing.has(id) && (() => { const head = this.git.branches.get(branch); return !head || this.git.contains(head, this.git.main) === true; })();
    if (nothingFair) this.fairNothing.add(id);
    const roll = askFair ? 11 : nothingFair ? 10 : this.fair ? 0 : r.int(20);
    const commit = (): string => {
      const head = this.git.branches.get(branch) ?? this.git.main;
      // Mostly on the paths the triage named; now and then elsewhere.
      const named = this.jobs()[this.key(id)]?.triage?.paths ?? [];
      const sha = this.git.commit([head], [(r.chance(0.8) ? r.pick(named) : undefined) ?? r.pick(PATHS)!], `work on ${id}`, "agent");
      this.git.branches.set(branch, sha);
      this.git.origin.newest.set(branch, sha);
      this.git.origin.newestOn.set(branch, this.git.machine);
      return sha;
    };
    // An agent's leftovers now and then (rule group I). A stash entry's changes are in the commit that follows, when one does.
    let stashed: StashEntry | undefined;
    if (!this.fair && r.chance(0.1)) {
      const tree = this.git.worktrees.get(workspace);
      const kind = r.int(5);
      if (kind === 0) {
        const head = this.git.branches.get(branch) ?? this.git.main;
        stashed = { workspace, item: this.key(id), scopesoup: true, sha: this.git.commit([head], [], `WIP on ${branch}`, "agent"), branch };
        this.git.stash.push(stashed);
      }
      if (kind === 1) {
        this.git.tags.set(`scopesoup/${id}-wip`, this.git.branches.get(branch) ?? this.git.main);
        this.git.owners.set(`refs/tags/scopesoup/${id}-wip`, { item: this.key(id), scopesoup: true });
      }
      if (kind === 2) {
        this.git.branches.set(`scopesoup/${id}-extra`, this.git.branches.get(branch) ?? this.git.main);
        this.git.owners.set(`refs/heads/scopesoup/${id}-extra`, { item: this.key(id), scopesoup: true });
      }
      if (kind === 3 && tree) tree.dirty.push(r.pick(PATHS)!);
      if (kind === 4 && tree) tree.untracked.push(`notes-${id}.txt`);
      this.count("leftover");
    }
    if (roll < 10) {
      const head = commit();
      if (stashed) stashed.same = head;
      let merged: "told" | "untold" | undefined;
      if ((told && (this.fair || r.chance(this.raises ? 0.2 : 0.75))) || (!told && r.chance(0.03))) {
        this.git.mergeToMain(head, told ? "session told" : "session untold", this.key(id));
        merged = told ? "told" : "untold";
      }
      return { output: { done: true, summary: "Did it." }, ...(merged ? { merged } : {}) };
    }
    if (roll < 11) {
      // Now and then it says so with its work not committed: that must never close the Item as done (C1).
      const tree = this.git.worktrees.get(workspace);
      if (tree && r.chance(0.4)) {
        tree.dirty.push(r.pick(PATHS)!);
        this.count("nothing-with-edits");
      } else this.count("nothing-to-change");
      return { output: { done: true, summary: NOTHING_TO_CHANGE } };
    }
    if (roll < 17) {
      this.count("implement-question");
      // Mostly it has worked before it asks: commits on the branch, and now and then edits not committed yet (#271: work a wait keeps).
      if ((this.fair && Number(id.split("-").pop()) % 3 !== 1) || (!this.fair && r.chance(0.7))) commit();
      const tree = this.git.worktrees.get(workspace);
      if (tree && !this.fair && r.chance(0.3)) tree.dirty.push(r.pick(PATHS)!);
      return { output: { done: false, summary: "Need to ask.", question: this.question(r, 70) } };
    }
    return { output: { done: false, summary: "Could not finish." } };
  }

  /** What the Item's job is busy with now, for the reach counts: a session (and `review` when it is a review's), parked, an owed hand-over. */
  private busyAs(id: string): string[] {
    const job = this.jobs()[this.key(id)];
    const live = this.liveFor(id);
    const out: string[] = [];
    if (live) out.push("session", ...(this.runner.live.get(live)!.session.role === "review" ? ["review"] : []));
    if (parkedOf(job)) out.push("parked");
    if (owesHandOver(job)) out.push("hand-over");
    return out;
  }

  /** Makes a request after which, when `lag`, the server's read-back of a description it wrote does not come (single machine only). */
  private async lagging<T>(lag: boolean, request: () => Promise<T>): Promise<T> {
    this.lagRead = lag && !this.shared;
    try {
      return await request();
    } finally {
      this.lagRead = false;
    }
  }

  /**
   * The person decides a rewrite of the Item's description another Item's triage proposed, whatever its work is doing: mostly Accept,
   * sometimes Edit or Reject. Half the time the read-back after the write does not come, so the store reads the old text until a sync.
   */
  async proposed(id: string, v: number): Promise<void> {
    const page = await this.page(id);
    const proposal = page?.proposedRewrite;
    if (!page || !proposal) return this.skip();
    const r = random(v);
    const key = this.key(id);
    const roll = this.fair ? 0 : r.int(10);
    const action = roll < 7 ? "accept" : roll < 8 ? "edit" : "reject";
    const text = `Edited by a person, ${v % 1000}.`;
    const before = this.busyAs(id);
    const lag = !this.fair && r.chance(0.5);
    const got = await this.lagging(lag, () => this.request("POST", "/api/proposed-rewrite", { ref: key, at: proposal.at, action, ...(action === "edit" ? { text } : {}) }, id));
    if (got.status !== 200) return;
    this.count(`proposed-${action}`);
    if (!this.writesOff && action === "accept") this.ledger.texts.set(key, { title: page.item.title, body: proposal.text.trim() });
    if (!this.writesOff && action === "edit") this.ledger.texts.set(key, { title: page.item.title, body: text });
    if (!(got.json as { written?: boolean } | null)?.written) return;
    if (lag) this.count("read-back-lost");
    for (const as of before) this.count(`accept-over-${as}`);
  }

  /** The person answers what the page asks: the recommendation half the time, another option, free text, or a stale request. */
  async answer(id: string, v: number): Promise<void> {
    const page = await this.page(id);
    if (!page) return this.skip();
    // An answer within a hold for a quick answer, or while its wrap-up runs (#5).
    const kept = keepsOf(this.jobs()[this.key(id)])?.is;
    if (kept === "holding") this.count("answer-in-hold");
    if (kept === "wrapping") this.count("answer-in-wrap-up");
    const r = random(v);
    const key = this.key(id);
    const stale = !this.fair && r.chance(0.05);
    // The option a person chose, by its label, with the answer's text (none: their own words).
    const choose = (q: { options?: DecisionOption[]; recommendation?: string }): { text: string; label?: string } => {
      const chosen = (o: DecisionOption): { text: string; label: string } => ({ text: optionText(o), label: typeof o === "string" ? o : o.label });
      if (!q.options || q.options.length === 0) return { text: `My own answer ${v % 1000}` };
      const rec = q.options.find((o) => (typeof o === "string" ? o : o.label) === q.recommendation);
      if (this.fair || r.chance(0.5)) return chosen(rec ?? q.options[0]!);
      if (r.chance(0.7)) return chosen(r.pick(q.options)!);
      return { text: `My own answer ${v % 1000}` };
    };
    const pick = (q: { options?: DecisionOption[]; recommendation?: string }): string => choose(q).text;
    // The option that closes this Item as a duplicate of another carries the stop label (`closeAnswer`, a rewrite question's `stopsOn`).
    const closesThis = (label: string | undefined, stopsOn?: string): boolean =>
      label !== undefined && (label === stopsOn || this.items().some((other) => other.ref.id !== id && label === closeAnswer(id, other.ref.id)));
    const noteClose = (labels: (string | undefined)[], stops: (string | undefined)[] = []): void => {
      if (labels.some((label, index) => closesThis(label, stops[index]))) this.ledger.duplicatesClosed.set(key, this.step);
    };
    const refusedAsAnswered = (got: { status: number; json: unknown }): boolean => got.status === 409 && (got.json as { error?: { code?: string } } | null)?.error?.code === "ALREADY_ANSWERED";
    // Read before the answer settles the park.
    const review = parkedOf(this.jobs()[key])?.as === "needs-review";
    const fairCount = (): void => this.fairAsk(key, review);
    if (page.proposal) {
      fairCount();
      return this.restructuring(id, r);
    }
    const parkedAt = stale ? "2026-01-01T00:00:00.000Z" : page.parked?.at;
    const parked = page.parked;
    const ask = parked?.ask;
    if (ask?.is === "rewrite" && parkedAt) {
      // Now and then a person answers one of the rewrite's questions by its index first, and decides on the rewrite later (#444, #459).
      const unanswered = ask.rewrite.questions.filter((q) => q.answer === undefined);
      if (!this.fair && unanswered.length > 0 && ((v >> 6) & 3) === 0) {
        const q = unanswered[0]!;
        const choice = choose(q);
        const got = await this.request("POST", "/api/answers", { ref: key, parkedAt, answers: [{ question: q.index, answer: choice.text }] }, id);
        if (got.status === 200 && !(got.json as { already?: boolean } | null)?.already) {
          this.count("rewrite-answered-by-index");
          this.ledger.answers.push({ step: this.step, item: key, text: choice.text });
        }
        return;
      }
      // One answered by its index already is decided with that answer, and is not a new answer.
      const labelOf = (q: { options?: DecisionOption[] }, text: string): string | undefined =>
        (q.options ?? []).map((o) => (typeof o === "string" ? o : o.label)).find((label) => text === label || text.startsWith(`${label}:`));
      const choices = ask.rewrite.questions.map((q) => (q.answer !== undefined ? { text: q.answer, label: labelOf(q, q.answer), given: true } : { ...choose(q), given: false }));
      // Each answer at its question's place: one about an Item that is closed now is not asked, and has none (#422).
      const answers: string[] = [];
      const labels: (string | undefined)[] = [];
      ask.rewrite.questions.forEach((q, i) => {
        answers[q.index] = choices[i]!.text;
        labels[q.index] = choices[i]!.label;
      });
      for (let i = 0; i < answers.length; i++) answers[i] ??= "";
      // The questions this machine's job asks, by index, where it has the job: a duplicate question's `stopsOn` closes the Item.
      const decisions = rewriteOf(loadJobs(this.store)[key])?.questions ?? [];
      const roll = this.fair ? 0 : r.int(10);
      let action = roll < 5 ? "accept" : roll < 7 ? "edit" : "reject";
      const text = `Edited by a person, ${v % 1000}.`;
      // Now and then the read-back after the description is written does not come, as when a fetch fails after the write (from `v`, so
      // the draws stay as they were; single machine only).
      const decide = () => this.request("POST", "/api/rewrite", { ref: key, parkedAt, answers, action, ...(action === "edit" ? { text } : {}) }, id);
      let got = await this.lagging(!this.fair && ((v >> 4) & 1) === 1, decide);
      // The description was edited since: Accept is refused, and the message says to edit or reject it.
      if (this.fair && (got.json as { error?: { code?: string } } | null)?.error?.code === "BODY_CHANGED") {
        action = "reject";
        got = await decide();
      }
      // Refused as answered already (a reply on GitHub came first, which the page did not show yet): the same ask, decided again once the
      // page shows it, not a new one (#486).
      if (!refusedAsAnswered(got)) fairCount();
      if (got.status === 200) {
        this.count(`rewrite-${action}`);
        const settled = (got.json as { settled?: string }).settled;
        // A rewrite that only changes whitespace from the text the page showed changes nothing (with several machines, the page may
        // be behind the remote's text, and accepting it rightly leaves that text alone).
        const same = ask.rewrite.text.replace(/\s+/g, " ").trim() === (page.item.body ?? "").replace(/\s+/g, " ").trim();
        // A rewrite that proposes no text (only questions) writes none at Accept (#296, seed 264).
        const proposes = ask.rewrite.text.replace(/\s+/g, " ").trim() !== ask.rewrite.original.replace(/\s+/g, " ").trim();
        if (!this.writesOff && settled === "accepted" && !same && proposes) this.ledger.texts.set(key, { title: page.item.title, body: ask.rewrite.text.trim() });
        if (!this.writesOff && settled === "edited") this.ledger.texts.set(key, { title: page.item.title, body: text });
        choices.forEach(({ text, given }) => given || this.ledger.answers.push({ step: this.step, item: key, text }));
        noteClose(Array.from(labels), decisions.map((decision) => (decision.duplicateOf ? decision.stopsOn : undefined)));
      }
      return;
    }
    if (ask?.is === "questions" && ask.list.some((q) => q.answer === undefined) && parkedAt) {
      const open = ask.list.map((q, i) => ({ q, i })).filter((each) => each.q.answer === undefined);
      const chosen = this.fair || r.chance(0.7) ? open : [open[0]!];
      const picked = chosen.map(({ q, i }) => ({ question: i, choice: choose(q) }));
      const answers = picked.map(({ question, choice }) => ({ question, answer: choice.text }));
      const got = await this.request("POST", "/api/answers", { ref: key, parkedAt, answers }, id);
      if (!refusedAsAnswered(got)) fairCount();
      if (got.status === 200) {
        this.count("answered");
        noteClose(picked.map(({ choice }) => choice.label));
        answers.forEach((each) => this.ledger.answers.push({ step: this.step, item: key, text: each.answer }));
      }
      return;
    }
    // Large because a person set it so, and triage proposes no split: an answer only asks triage again. Under Fair the person takes the
    // other way out the park names, a smaller size.
    // On any machine: one without the job reads it as the Item's open question, and setting the size ends it there too (#437).
    if (this.fair && (parked?.reason ?? page.questions?.[0]?.question)?.startsWith(SET_LARGE)) {
      if (personScope(logOf(this.items().find((each) => each.ref.id === id)))?.size !== "large") return this.skip();
      const got = await this.request("POST", "/api/item/scope", { ref: key, size: "medium" }, id);
      this.count(got.status === 200 ? "scope-set" : "scope-refused");
      return;
    }
    if (ask && ask.is !== "answered-elsewhere") {
      const choice = ask.is === "question" ? choose(ask.decision) : ask.is === "questions" ? choose(ask.list[0]!) : { text: "Go on with it." };
      const text = choice.text;
      const got = await this.request("POST", "/api/answer", { ref: key, answer: text, ...(parkedAt ? { parkedAt } : {}) }, id);
      // One they answered before, shown until the next tick takes the answer, is not asked again.
      if (!(got.json as { already?: boolean } | null)?.already) fairCount();
      if (got.status === 200) {
        this.count("answered");
        noteClose([choice.label]);
        this.ledger.answers.push({ step: this.step, item: key, text });
      }
      return;
    }
    const question = page.questions?.[0];
    if (question) {
      // Under Fair a person answers about half of the abandoned Items' branch questions Delete (#342), so both answers are played.
      const deletes = this.fair && page.item.state === "abandoned" && Number(id.replace(/\D/g, "")) % 2 === 1;
      const choice = deletes ? { text: optionText(question.options.find((o) => (typeof o === "string" ? o : o.label) === "Delete") ?? "Delete") } : choose(question);
      const text = choice.text;
      fairCount();
      const got = await this.request("POST", "/api/answer", { ref: key, answer: text, to: question.at }, id);
      if (got.status === 200) {
        this.count("answered");
        // An abandoned Item's question about its branch (#342), by the answer's kind.
        if (page.item.state === "abandoned") this.count(/^Delete\b/.test(text) ? "branch-delete" : "branch-keep");
        noteClose([choice.label]);
        this.ledger.answers.push({ step: this.step, item: key, text });
      }
      return;
    }
    if (page.proposedRewrite) {
      let action = this.fair ? "accept" : r.pick(["accept", "reject"] as const)!;
      // One proposed before Fair waited all along: only being asked about it again counts.
      const { at } = page.proposedRewrite;
      if (Date.parse(at) >= this.fairSince || this.fairOld.has(`${key}|${at}`)) fairCount();
      this.fairOld.add(`${key}|${at}`);
      const decide = () => this.request("POST", "/api/proposed-rewrite", { ref: key, at, action }, id);
      let got = await decide();
      // The description was edited since: Accept is refused, and the message says to edit or reject it.
      if (this.fair && (got.json as { error?: { code?: string } } | null)?.error?.code === "BODY_CHANGED") {
        action = "reject";
        got = await decide();
      }
      if (got.status === 200) {
        this.count(`proposed-${action}`);
        if (!this.writesOff && action === "accept") this.ledger.texts.set(key, { title: page.item.title, body: page.proposedRewrite.text.trim() });
      }
      return;
    }
    // Not ready, under Fair: a person says to implement it anyway.
    if (this.fair && page.moves?.implement && !page.moves.implement.why) {
      await this.request("POST", "/api/item/move", { ref: key, to: "implement" }, id);
      return;
    }
    this.skip();
  }

  /**
   * Counts an ask the fair person answered (B7). A person's review of the change (#462) is a step a level-4 project chose, not a
   * repeat: the first one of an Item is not counted, and one asked again is (#486).
   */
  private fairAsk(key: string, review: boolean): void {
    if (!this.fair) return;
    if (review && !this.fairReviewed.has(key)) {
      this.fairReviewed.add(key);
      return;
    }
    this.ledger.asksInFair.set(key, (this.ledger.asksInFair.get(key) ?? 0) + 1);
  }

  jobs(): ReturnType<typeof loadJobs> {
    return loadJobs(this.store);
  }
}

/** The parts of the served Item page the person reads. */
export interface PageJson {
  item: { ref: Ref; title: string; state: string; body?: string };
  lane: string | null;
  parked?: Parked;
  questions?: { at: string; question: string; options: DecisionOption[]; recommendation?: string }[];
  proposedRewrite?: { at: string; text: string };
  proposal?: { id: string; ops: RestructureOp[]; elsewhere?: { machine: string }; done: { op: number }[]; problems: { op: number; why: string }[]; items: Record<string, { seen: string }> };
  moves?: Record<string, { why?: string } | undefined>;
}
