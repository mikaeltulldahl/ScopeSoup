// The multiplayer profile of the lifecycle simulator (#211, plan step 4): two or three machines, each a whole `SimWorld` (its own
// store, server, runner, tick, clone and clock skew), sharing the in-memory meta remote (compare-and-swap writes, `metaHost.ts`),
// the picks' requests on it, and the git remote's main and commits (`GitOrigin`). Steps are drawn for one machine at a time: the
// single-machine steps (`draw` in `play.ts`), a fetch (the meta remote into the store, then the picks asked of this machine), a
// machine going offline for a while, another machine's push landing between this machine's read and its swap (a rejected push), and
// a person's pick on this machine's board for an Item whose work runs on another. Each machine is checked after its own steps with
// the single-machine rules that apply to one machine of several; the rules across machines (`multiRules.ts`) after every step and,
// after all machines sync and stop, at the end.
//
// With `on: "github"` (#543) the machines share a GitHub and the records beside it instead (`GithubSite`, `github.ts`), each with a network
// of its own that fails, and people act on GitHub too. The picks' requests are on the meta remote there as well. No push of another
// machine gets ahead of a swap: an append to the records has no swap to lose, as the real writer puts its lines after the others'.

import { loadOutbox, owedJobLine, owedLines, withOutbox } from "../orchestrator/outbox.ts";
import { parkedOf, rewritePosted } from "../orchestrator/jobs.ts";
import { itemStamp } from "../core/item-page.ts";
import { readRequests } from "../hosts/metaBranch/requests.ts";
import { serializeLogLine } from "../hosts/metaBranch/serialize.ts";
import { refKey } from "../model/types.ts";
import type { RecordedAnswer, ScopeSoupEvent, WorkItem } from "../model/types.ts";
import { WriteLater } from "../ports/host.ts";
import type { PickRequestPort } from "../server/server.ts";
import { knownAnswers } from "../store/answers.ts";
import { FakeGit, GitOrigin } from "./git.ts";
import { GithubSite } from "./github.ts";
import { answerStands, GITHUB_RULES } from "./githubRules.ts";
import { parseLog } from "../hosts/metaBranch/log.ts";
import { MetaRemote, NotReached } from "./metaHost.ts";
import type { MetaFiles } from "./metaHost.ts";
import type { MultiObs, MultiRule } from "./multiRules.ts";
import { MULTI_RULES, multiRulesFor, noteTexts } from "./multiRules.ts";
import type { Observation } from "./observe.ts";
import { observe } from "./observe.ts";
import type { Profile, RunOptions } from "./play.ts";
import { actionText, draw, fairRound, shrinkList } from "./play.ts";
import type { Rng } from "./random.ts";
import { random } from "./random.ts";
import type { Rule } from "./rules.ts";
import { RULES } from "./rules.ts";
import type { SessionRequest } from "../orchestrator/ports.ts";
import { wText } from "./waits.ts";
import type { Action, Request, Rival } from "./world.ts";
import { PERSON, SimWorld, T0 } from "./world.ts";

/**
 * One machine's way to the shared meta remote: the same remote, but offline on its own (`down`), and with other machines' pushes
 * that land between its read and its swap (`races`), so its swap is refused and it reads and decides again.
 */
export class RemoteLink {
  shared: MetaRemote;
  down = 0;
  /** How many of this machine's next swaps another machine's push gets ahead of. */
  races = 0;
  /** Another machine's push, made when a race is due. */
  racer: (() => void) | null = null;

  constructor(shared: MetaRemote) {
    this.shared = shared;
  }

  get version(): number {
    return this.shared.version;
  }

  get files(): ReadonlyMap<string, MetaFiles> {
    return this.shared.files;
  }

  get next(): Map<string, number> {
    return this.shared.next;
  }

  get refusedRewrites(): string[] {
    return this.shared.refusedRewrites;
  }

  get retries(): number {
    return this.shared.retries;
  }

  set retries(n: number) {
    this.shared.retries = n;
  }

  // A restructuring's writes and the break in the middle of them are noted on the remote, whichever machine writes.
  get watched(): MetaRemote["watched"] {
    return this.shared.watched;
  }

  set watched(writes: MetaRemote["watched"]) {
    this.shared.watched = writes;
  }

  get cut(): MetaRemote["cut"] {
    return this.shared.cut;
  }

  set cut(cut: MetaRemote["cut"]) {
    this.shared.cut = cut;
  }

  swap(expected: number, next: ReadonlyMap<string, MetaFiles>): boolean {
    if (this.down > 0) throw new NotReached("the remote did not answer");
    if (this.races > 0 && this.racer) {
      this.races--;
      // Not a write of the restructuring this machine carries out.
      const { watched, cut } = this;
      Object.assign(this, { watched: null, cut: null });
      this.racer();
      Object.assign(this, { watched, cut });
    }
    return this.shared.swap(expected, next);
  }

  read(): { version: number; files: ReadonlyMap<string, MetaFiles> } {
    if (this.down > 0) throw new NotReached("the remote did not answer");
    return this.shared.read();
  }
}

/** A map whose entries stay: `delete` keeps them. */
class KeptMap<K, V> extends Map<K, V> {
  override delete(_key: K): boolean {
    return false;
  }
}

export const MACHINES = ["laptop-a", "laptop-b", "laptop-c"];

export interface Machine {
  index: number;
  name: string;
  world: SimWorld;
  link: RemoteLink;
  /** This machine's clock minus the shared one, in milliseconds. */
  skew: number;
  /** The picks' request lines as this machine last fetched them, with its own writes since. */
  requests: string[];
  /** The last observation of this machine, for its rules. */
  prev?: Observation;
  memo: Map<string, Record<string, unknown>>;
  rules: Rule[];
  /** Sessions started so far on this machine (each runner's requests, across restarts). */
  started: { step: number; request: SessionRequest }[];
  /** The step of this machine's last sync (a fetch or the world's sync step). */
  syncedAt: number;
  /** The step this machine was last checked at, and the step another machine last acted at (a push it reads at its next tick). */
  checkedAt: number;
  othersActedAt: number;
  /** Ticks run with the remote up and no race due (M9). */
  onlineTicks: number;
  /** For each request whose writes stayed in the clone (it was offline): the step at which they reached the remote, `Infinity` while they wait. */
  reached: Map<Request, number>;
}

/** A step of a multiplayer run, as plain data. */
export type MultiAction =
  | { m: number; kind: "act"; a: Action }
  | { m: number; kind: "fetch" }
  | { m: number; kind: "offline"; steps: number }
  | { m: number; kind: "race"; n: number }
  | { m: number; kind: "pick"; item: string; v: number };

export interface MultiOptions extends RunOptions {
  machines: number;
  /** Called after every step, for looking into a run while it plays (a script, not the test). */
  inspect?: (world: MultiWorld, step: MultiAction) => void;
}

export interface MultiFailure {
  rule: string;
  step: number;
  machine?: string;
  message: string;
}

export interface MultiResult {
  seed: number;
  options: MultiOptions;
  steps: number;
  /** Every step taken, to replay (`given`). */
  actions: MultiAction[];
  failures: MultiFailure[];
  /** The first failure in full words, per rule. */
  reports: Map<string, string>;
  seen: Map<string, number>;
}

/**
 * The single-machine rules that hold for one machine of several. Left out: the ones that compare the shared host with this
 * machine's own ledger (B2, E1, E3: another machine's person writes there too; `multiRules.ts` has them across machines), K1 (a link
 * accepted on another machine's board is read against the questions this machine's job was parked on), and,
 * on the machines other than the first, the ones that name the first machine's claimant (C3, H3). On GitHub the same, for the same
 * reasons: its host is as shared, and a link made there is read against another machine's questions as well. All P rules hold there.
 */
const NOT_PER_MACHINE = new Set(["B2", "E1", "E3", "K1"]);
const FIRST_MACHINE_ONLY = new Set(["C3", "H3"]);
/**
 * Rules about what takes the remote (letting go of a claim; closing a merged Item, C2, #238): not checked while the machine is
 * offline (longer than a single run's "host down").
 */
const OFFLINE_EXCUSED = new Set(["C2", "C3", "H3"]);
/** Rules that a person's request excuses: one on another machine's board counts too. */
const EXCUSED_BY_ANY_BOARD = new Set(["C1", "J1", "J2", "J3"]);
/**
 * Rules that compare with the step before: with another machine's step in between, this one may read what it pushed ("run again at
 * once", F3; a card another machine moved, read by an assign, L2).
 */
const ALONE_ONLY = new Set(["F3", "L2"]);

export function rulesFor(index: number, on?: "github"): Rule[] {
  return (on === "github" ? GITHUB_RULES : RULES).filter((rule) => !NOT_PER_MACHINE.has(rule.id) && (index === 0 || !FIRST_MACHINE_ONLY.has(rule.id)));
}

/** The options a seed plays with: 2 or 3 machines, 3 to 5 Items (up to 8 in the long run), a level from 2 to 4, 1 to 2 slots, a person's review and review roles on a third of the seeds each. */
export function multiOptionsFor(seed: number, long: boolean, steps: number): MultiOptions {
  const rnd = random(seed * 104_729);
  return {
    machines: 2 + rnd.int(2),
    items: long ? 3 + rnd.int(6) : 3 + rnd.int(3),
    level: 2 + rnd.int(3),
    slots: 1 + rnd.int(2),
    steps,
    profile: (["calm", "normal", "normal", "rough"] as const)[rnd.int(4)] as Profile,
    long,
    // The long run plays a world where triages age and days pass (#264).
    ...(long ? { ageing: true as const } : {}),
    // A third of the seeds have a person review every approved change, and a third two review roles (#462, #463, #482). Drawn
    // last, so the draws before them stay as they were.
    ...(rnd.int(3) === 0 ? { personReviews: true as const } : {}),
    ...(rnd.int(3) === 0 ? { reviewers: rnd.pick(["serial", "parallel"] as const)! } : {}),
  };
}

/** The options a seed plays with on GitHub: as `multiOptionsFor`, with two machines. */
export function multiGithubOptionsFor(seed: number, steps: number, level?: number): MultiOptions {
  return { ...multiOptionsFor(seed, false, steps), machines: 2, on: "github", ...(level !== undefined ? { level } : {}) };
}

export class MultiWorld {
  /** The shared clock; each machine's is this plus its skew. */
  ms = T0;
  step = 0;
  remote = new MetaRemote();
  origin = new GitOrigin();
  /** The GitHub the Items are on, with the records beside it (`on: "github"`). */
  readonly site: GithubSite | null;
  /** The picks' request lines on the meta remote. */
  requestLines: string[] = [];
  machines: Machine[] = [];
  /** Items a person filed from another machine while this one wrote (the racer), with their text: key, step. */
  filed: { key: string; step: number; title: string; body: string }[] = [];
  /** Picks a board wrote as requests for another machine: the request id, the machine asked, the step. */
  picks: { id: string; for: string; from: string; step: number; item: string }[] = [];
  seen = new Map<string, number>();
  /**
   * Items a person asked to close, on any machine's board. A reopen does not take one off: another machine may not have fetched the
   * reopen yet, and still rightly shows the Item closed.
   */
  closesAsked: Map<string, number> = new KeptMap();
  /** Items a person closed as a duplicate by their answer, on any machine's board (I4). */
  duplicatesClosed: Map<string, number> = new KeptMap();
  private restructured: NonNullable<SimWorld["ledger"]["restructured"]> = new Map();
  private triagedOn: SimWorld["triagedOn"] = new Map();
  private sharedJ3: Record<string, unknown> = {};
  private rnd: Rng;
  private options: MultiOptions;
  /** A race's push is being made: it does not race again. */
  private racing = false;

  constructor(seed: number, options: MultiOptions) {
    this.options = options;
    this.rnd = random(seed * 31 + 7);
    this.site = options.on === "github" ? new GithubSite(options.items, T0) : null;
    const skews = random(seed * 613);
    for (let index = 0; index < options.machines; index++) {
      const name = MACHINES[index]!;
      const link = new RemoteLink(this.remote);
      const git = new FakeGit(this.origin);
      git.machine = name;
      const machine: Machine = {
        index, name, link, skew: index === 0 ? 0 : (skews.int(181) - 90) * 1000, requests: [], memo: new Map(), rules: rulesFor(index, options.on), started: [], syncedAt: 0, checkedAt: 0, othersActedAt: 0, onlineTicks: 0, reached: new Map(),
        world: undefined as unknown as SimWorld,
      };
      machine.world = new SimWorld(options, { machine: name, idPrefix: name.slice(-1).toUpperCase(), remote: link as unknown as MetaRemote, git, requests: this.requestPort(machine), skew: machine.skew, ...(this.site ? { site: this.site } : {}) });
      machine.world.ms = this.ms + machine.skew;
      // A person's close is the project's, whichever board it was made on (C1, A5, I4 read it).
      machine.world.ledger.closesAsked = this.closesAsked;
      machine.world.ledger.duplicatesClosed = this.duplicatesClosed;
      if (options.restructures) {
        // A restructuring proposed on one machine is decided on any.
        machine.world.ledger.restructured = this.restructured;
        machine.world.triagedOn = this.triagedOn;
        machine.world.rival = (id, proposal, v) => this.rival(machine, id, proposal, v);
      }
      // J3's "new" is new to the run, not to this machine: an Item filed and moved to To do on one board is not new where it is fetched.
      machine.memo = new Map(machine.rules.map((rule) => [rule.id, rule.id === "J3" ? this.sharedJ3 : {}]));
      link.racer = () => this.race(machine);
      this.machines.push(machine);
    }
  }

  count(what: string): void {
    this.seen.set(what, (this.seen.get(what) ?? 0) + 1);
  }

  async init(items: number): Promise<void> {
    await this.machines[0]!.world.init(items);
    for (const m of this.machines) await this.fetch(m);
  }

  /** The picks' requests as one machine reads and writes them: its last fetch; a write pushes the line, which moves the meta ref. */
  private requestPort(m: Machine): PickRequestPort {
    return {
      machine: m.name,
      list: () => readRequests(m.requests.join("\n")),
      write: async (line) => {
        try {
          if (this.recordsDown(m)) throw new WriteLater("the remote did not answer");
          const text = serializeLogLine({ at: m.world.now(), by: { ...line.by, machine: m.name }, kind: line.kind, fields: line.fields });
          for (let attempt = 0; ; attempt++) {
            if (attempt >= 5) return { ok: false, error: "the remote kept moving" };
            const { version, files } = m.link.read();
            if (m.link.swap(version, files)) break;
            this.remote.retries++;
          }
          this.requestLines.push(text);
          m.requests = [...this.requestLines];
          return { ok: true };
        } catch (error) {
          return { ok: false, error: error instanceof Error ? error.message : String(error) };
        }
      },
    };
  }

  /** Beside GitHub: this machine cannot reach the meta remote now, where the picks' requests are too, though it reaches GitHub. */
  private recordsDown(m: Machine): boolean {
    return (m.world.github?.recordsDown ?? 0) > 0;
  }

  /** Another machine's push gets in first: its person files an Item (in Backlog), or it pushes something else on the meta ref. */
  private race(m: Machine): void {
    if (this.racing) return;
    this.racing = true;
    try {
      this.raceOnce(m);
    } finally {
      this.racing = false;
    }
  }

  private raceOnce(m: Machine): void {
    const others = this.machines.filter((each) => each !== m && each.link.down === 0);
    const other = this.rnd.pick(others);
    if (!other) {
      this.remote.swap(this.remote.version, this.remote.files);
      return;
    }
    this.count("race");
    if (this.remote.files.size < (this.options.long ? 12 : 8) && this.rnd.chance(0.5)) {
      const n = this.rnd.int(1000);
      const title = `Filed on ${other.name} ${n}`;
      const body = `Do the thing filed on ${other.name}, ${n}.`;
      // Synchronous: the fake host writes before its first await, so this lands between the read and the swap.
      void other.world.host.write!.createWork!({ title, body, log: [{ kind: "created", by: { who: PERSON, agent: false } }] }).then((out) => {
        this.filed.push({ key: refKey(out.work!), step: this.step, title, body });
      });
      this.count("race-filed");
      return;
    }
    this.remote.swap(this.remote.version, this.remote.files);
  }

  /** Another machine whose person has the restructuring on their page, and how they accept it (`SimWorld.rival`). */
  private async rival(m: Machine, id: string, proposal: string, v: number): Promise<Rival | null> {
    const other = random(v).pick(this.machines.filter((each) => each !== m && each.link.down === 0));
    if (!other) return null;
    other.world.step = this.step;
    await other.world.sync();
    const shown = (await other.world.page(id))?.proposal;
    if (!shown?.id.startsWith(`${proposal}-`) || shown.elsewhere) return null;
    const press = async (list = shown.id): Promise<number> => (await other.world.request("POST", "/api/proposal", { ref: other.world.key(id), id: list, action: "accept" }, id)).status;
    const rival: Rival = {
      ops: shown.ops, press,
      again: async () => {
        await other.world.sync();
        const now = (await other.world.page(id))?.proposal;
        rival.ops = now?.ops ?? rival.ops;
        return press(now?.id);
      },
      wait: (ms) => this.setClock(this.ms + ms),
    };
    return rival;
  }

  /** Fetches the meta remote into the machine's store, then carries out the picks asked of it. */
  async fetch(m: Machine): Promise<void> {
    if (m.link.down > 0) return;
    if (!this.recordsDown(m)) m.requests = [...this.requestLines];
    await m.world.sync();
    const n = await m.world.server.carryOutRequests();
    await m.world.refreshed();
    if (n > 0) this.count("picks-carried-out");
    this.count("fetch");
  }

  setClock(ms: number): void {
    this.ms = ms;
    for (const m of this.machines) m.world.ms = this.ms + m.skew;
  }

  /** Draws the next step: which machine, then what. */
  draw(): MultiAction {
    const rnd = this.rnd;
    const m = this.machines[rnd.int(this.machines.length)]!;
    const roll = rnd.next();
    if (roll < 0.12) return { m: m.index, kind: "fetch" };
    if (roll < 0.14) return { m: m.index, kind: "offline", steps: 3 + rnd.int(15) };
    if (roll < 0.18 && !this.site) return { m: m.index, kind: "race", n: rnd.chance(0.1) ? 6 : 1 + rnd.int(3) };
    if (roll < 0.23) {
      const now = m.world.ms;
      const elsewhere = m.world.items().filter((i) => i.holder?.actor.bot && i.holder.actor.id !== `scopesoup@${m.name}` && (!i.holder.until || Date.parse(i.holder.until) > now) && i.state !== "done" && i.state !== "abandoned");
      const item = rnd.pick(elsewhere);
      if (item) return { m: m.index, kind: "pick", item: item.ref.id, v: rnd.int(1_000_000) };
    }
    let a = draw(m.world, rnd, this.options);
    // Another machine's claim is a real machine here; the store is not lost in this profile.
    if (a.kind === "foreign-claim" || a.kind === "lose-store") a = { kind: "tick" };
    if (a.kind === "inside-tick" && (a.inner.kind === "foreign-claim" || a.inner.kind === "lose-store")) a = { kind: "tick" };
    return { m: m.index, kind: "act", a };
  }

  async apply(step: MultiAction): Promise<void> {
    const m = this.machines[step.m]!;
    switch (step.kind) {
      case "fetch":
        return this.fetch(m);
      case "offline":
        m.link.down = Math.max(m.link.down, step.steps);
        this.count("offline");
        return;
      case "race":
        m.link.races = step.n;
        return;
      case "pick": {
        const item = m.world.store.get<WorkItem>(m.world.ref(step.item));
        if (!item) return;
        const r = random(step.v);
        const steps = r.pick([[{ kind: "move", to: "todo" }], [{ kind: "move", to: "triage" }], [{ kind: "state", state: "abandoned" }], [{ kind: "move", to: "todo" }, { kind: "lane", lane: "backlog" }]])!;
        const got = await m.world.request("POST", "/api/item/pick", { ref: m.world.key(step.item), seen: itemStamp(item), steps }, step.item);
        if (got.status === 202) {
          const requested = (got.json as { requested?: { id: string; for: string } }).requested;
          if (requested) this.picks.push({ id: requested.id, for: requested.for, from: m.name, step: this.step, item: m.world.key(step.item) });
          // Abandoned, asked of the machine where the work runs: a person's close, carried out there.
          if (JSON.stringify(steps).includes("abandoned")) this.closesAsked.set(m.world.key(step.item), this.step);
          this.count("pick-requested");
        }
        if (got.status === 200 && JSON.stringify(steps).includes("abandoned")) m.world.ledger.closesAsked.set(m.world.key(step.item), this.step);
        return;
      }
      case "act": {
        const a = step.a;
        if (a.kind === "clock") return this.setClock(this.ms + a.ms);
        // The world's own "host down" is this machine offline (its link), counted down by its ticks.
        const before = m.world.ms;
        const online = m.link.down === 0 && m.link.races === 0 && !this.recordsDown(m);
        await m.world.apply(a);
        if (online && (a.kind === "tick" || a.kind === "inside-tick")) m.onlineTicks++;
        // A day passed with a person's commit (ageing): it passes on the shared clock, for every machine (each reads its usage itself).
        if (m.world.ms !== before) this.setClock(m.world.ms - m.skew);
        return;
      }
    }
  }

  /** What the rules across machines read. */
  observe(final: boolean): MultiObs {
    const site = this.site;
    return {
      step: this.step,
      final,
      ...(site ? { host: "github", answerStands: (a: { item: string; text: string }) => answerStands({ posted: site.posted, asked: new Map([...site.fake.issues.keys()].map((id) => [id, this.machines[0]!.world.github!.answered(id)])) }, a) } : {}),
      machines: this.machines.map((m) => ({
        name: m.name,
        items: m.world.items(),
        answers: knownAnswers(m.world.store) as RecordedAnswer[],
        live: [...m.world.runner.live.values()].map((each) => refKey(each.session.subject)),
        events: m.world.store.eventsAfter(0, 1_000_000) as ScopeSoupEvent[],
        ledger: m.world.ledger,
        started: m.started,
        now: m.world.ms,
        down: m.link.down > 0 || this.recordsDown(m),
        jobs: m.world.jobs(),
        branches: new Map(m.world.git.branches),
        contains: (ancestor: string, descendant: string) => m.world.git.contains(ancestor, descendant),
        main: m.world.git.main,
        onlineTicks: m.onlineTicks,
        syncedAt: m.syncedAt,
        blockers: Object.fromEntries(withOutbox(m.world.items(), loadOutbox(m.world.store), m.world.jobs()).map((item) => [refKey(item.ref), item.blockedBy.map((each) => each.id).sort()])),
        owing: m.world.items().filter((item) => owedLines(loadOutbox(m.world.store), item, m.world.jobs()).length > 0).map((item) => refKey(item.ref)),
        waits: (a: { item: string; text: string }) => {
          const id = a.item.split(":").pop()!;
          const has = (files: ReadonlyMap<string, MetaFiles> | null): boolean => files?.get(id)?.log.includes(`"answer":${JSON.stringify(a.text)}`) === true;
          return has(m.world.clone.ours) && !has(this.remote.files);
        },
        reachedAt: (r: Request) => m.reached.get(r) ?? r.step,
        letGo: [...(m.world.clone.ours ?? [])].filter(([id, mine]) => letsGo(mine.log.slice(m.world.clone.seen.get(id)?.log.length ?? 0))).map(([id]) => m.world.key(id)),
        owesJobLines: m.world.items().filter((item) => owedJobLine(m.world.store, item.ref) !== undefined).map((item) => refKey(item.ref)),
      })),
      remote: this.site ? filesOf(this.site) : this.remote.files,
      requestLines: this.requestLines,
      picks: this.picks,
      filed: this.filed,
      newestWork: this.origin.newest,
      newestOn: this.origin.newestOn,
      remoteBranches: this.origin.remoteBranches,
    };
  }
}

/** Whether new log lines of a machine end with it letting the Item go. */
function letsGo(log: string): boolean {
  return parseLog(log).entries.filter((line) => line.kind === "claimed" || line.kind === "released").at(-1)?.kind === "released";
}

/**
 * A machine's requests that other machines can see since step `since`: by the step their write reached the remote, which is a later one
 * than the request's when it waited in the clone of a machine offline (#589). One that still waits is seen by nobody.
 */
export function reachedSince(requests: readonly Request[], reached: ReadonlyMap<Request, number>, since: number, now: number): Request[] {
  return requests.filter((r) => {
    const at = reached.get(r) ?? r.step;
    return at > since && at <= now;
  });
}

/** The issues as the rules across machines read an Item on the meta remote: its state and text, and its record as the log. */
function filesOf(site: GithubSite): Map<string, MetaFiles> {
  return new Map([...site.fake.issues].map(([id, issue]) => {
    const state = issue.state !== "closed" ? "todo" : issue.state_reason === "completed" ? "done" : "abandoned";
    const log = site.fake.records.of({ host: "github", id }).map((line) => serializeLogLine({ ...line, by: { ...line.by, machine: line.by.machine ?? "" } })).join("\n");
    return [id, { itemMd: `---\nid: ${id}\ntitle: ${issue.title}\nstate: ${state}\n---\n\n${issue.body ?? ""}\n`, log }];
  }));
}

const isClosed = (item: WorkItem): boolean => item.state === "done" || item.state === "abandoned";

export function multiActionText(world: MultiWorld, step: MultiAction): string {
  const name = world.machines[step.m]!.name;
  switch (step.kind) {
    case "act":
      return `${name}: ${actionText(step.a)}`;
    case "offline":
      return `${name}: offline for ${step.steps} steps`;
    case "race":
      return `${name}: ${step.n} push(es) of others get ahead of its next swaps`;
    case "pick":
      return `${name}: a person picks for ${step.item} (${step.v})`;
    default:
      return `${name}: ${step.kind}`;
  }
}

/**
 * Plays a multiplayer run: random steps, the fair tail on every machine, then every machine syncs and stops, and the end is checked.
 * `given`: these steps instead of the random ones and the tail, to replay a run (exactly, but for what other machines push in a race,
 * which is drawn as the run goes). `only`: check this rule alone.
 */
export async function playMulti(seed: number, options: MultiOptions, multiRules: MultiRule[] = options.on === "github" ? multiRulesFor("github") : MULTI_RULES, given?: readonly MultiAction[], only?: string): Promise<MultiResult> {
  if (only) multiRules = multiRules.filter((rule) => rule.id === only);
  const world = new MultiWorld(seed, options);
  if (only) for (const m of world.machines) m.rules = m.rules.filter((rule) => rule.id === only);
  await world.init(options.items);
  const actions: MultiAction[] = [];
  /** GitHub as the last step left it, whichever machine took it (P5). */
  let site: Observation["github"];
  const failures: MultiFailure[] = [];
  const reports = new Map<string, string>();
  const recent: string[] = [];
  const multiMemo = new Map<string, Record<string, unknown>>(multiRules.map((rule) => [rule.id, {}]));
  const fail = (rule: string, message: string, machine?: string): void => {
    failures.push({ rule, step: world.step, message, ...(machine ? { machine } : {}) });
    if (reports.has(rule)) return;
    reports.set(rule, [
      `seed ${seed}, step ${world.step}, rule ${rule}${machine ? ` on ${machine}` : ""}: ${message}`,
      `last steps: ${recent.join(" · ")}`,
      `machines: ${world.machines.map((m) => `${m.name} (skew ${m.skew / 1000} s${m.link.down > 0 ? ", offline" : ""}): ${m.prev?.items.map((i) => `${i.id} W=${wText(i.w)}`).join(" · ") ?? ""}`).join(" | ")}`,
      `replay: ${options.long ? "SCOPESOUP_LONG=1 " : ""}SCOPESOUP_SIM_SEED=${seed} SCOPESOUP_SIM_STEPS=${options.steps} node --test src/sim/${options.on === "github" ? "github" : "multi"}.property.test.ts`,
    ].join("\n"));
  };
  const checkMachine = async (m: Machine, action: Action, before: number, runner: unknown, only?: string): Promise<void> => {
    const o = await observe(m.world, seed, action, m.prev, runner === m.world.runner ? before : 0);
    // For the rules a person's request excuses (C1, J1, J2, J3), a request on any board since this machine's sync before last counts:
    // this machine sees its effect at its next sync.
    const since = m.syncedAt;
    // On GitHub a poll may fail though the machine is online.
    if (action.kind === "sync" && m.link.down === 0 && (!m.world.github || m.world.polled !== "none")) m.syncedAt = world.step;
    // A reopen elsewhere counts as a move into To do: this machine may not have fetched the close, and sees the Item go from Backlog
    // straight to To do.
    const elsewhere = world.machines.filter((each) => each !== m).flatMap((each) => reachedSince(each.world.ledger.requests, each.reached, since, world.step))
      .map((r) => (r.path === "/api/item/edit" && r.body.state === "todo" ? { ...r, body: { ...r.body, lane: "todo" } } : r));
    if (o.github) {
      // What people did on GitHub itself since this machine was last checked is no machine's own: each reads it at its next poll.
      o.requests = [...o.requests, ...world.machines.filter((each) => each !== m).flatMap((each) => each.world.ledger.requests.filter((r) => r.onGithub && r.step > m.checkedAt))];
      // Parked on it, or still posting it with its questions (tried again at each of that machine's ticks).
      o.rewritesElsewhere = world.machines.filter((each) => each !== m).flatMap((each) => Object.values(each.world.jobs()).flatMap((job) => rewritePosted(job)?.id
        ?? (parkedOf(job)?.retry === "post" ? world.site!.posted.filter((p) => p.machine === each.name && String(p.issue) === job.item.id).map((p) => String(p.comment.id)) : [])));
    }
    o.endedElsewhere = world.machines.filter((each) => each !== m).map((each) => each.world.ledger.ended);
    const anyBoard: Observation = elsewhere.length > 0 ? { ...o, requests: [...o.requests, ...elsewhere] } : o;
    o.answersElsewhere = world.machines.filter((each) => each !== m).flatMap((each) => each.world.ledger.answers);
    o.requestsElsewhere = world.machines.filter((each) => each !== m).flatMap((each) => each.world.ledger.requests);
    // The end's H1 check reads every request again (from 0): those sessions were counted when they started.
    if (!only) for (const s of o.started) m.started.push({ step: world.step, request: s.request });
    for (const rule of m.rules) {
      if (reports.has(rule.id) || (only && rule.id !== only)) continue;
      // A claim is released on the remote: the ticks of a machine offline "for a while" do not count against it.
      if (OFFLINE_EXCUSED.has(rule.id) && (m.link.down > 0 || m.world.wasDown)) continue;
      let message: string | null;
      try {
        const seen = EXCUSED_BY_ANY_BOARD.has(rule.id) ? anyBoard : o;
        // Without a previous step F3 only learns (its memory of what was said), and L2 only reads who holds the Item.
        // P5 compares the descriptions with those before this very step.
        const before = ALONE_ONLY.has(rule.id) && m.othersActedAt > m.checkedAt ? undefined : rule.id === "P5" && m.prev && site ? { ...m.prev, github: site } : m.prev;
        message = rule.check(only ? { ...seen, final: true } : seen, before, m.memo.get(rule.id)!);
      } catch (error) {
        message = `the check threw: ${error instanceof Error ? error.message : String(error)}`;
      }
      if (message) fail(rule.id, message, m.name);
    }
    m.prev = o;
    site = o.github;
    m.checkedAt = world.step;
  };
  const checkAcross = (final: boolean): void => {
    const o = world.observe(final);
    noteTexts(o, multiMemo.get("M5") ?? {});
    for (const rule of multiRules) {
      if (reports.has(rule.id)) continue;
      if (rule.final && !final) continue;
      let message: string | null;
      try {
        message = rule.check(o, multiMemo.get(rule.id)!);
      } catch (error) {
        message = `the check threw: ${error instanceof Error ? error.message : String(error)}`;
      }
      if (message) fail(rule.id, message);
    }
  };
  const run = async (step: MultiAction): Promise<void> => {
    world.step++;
    actions.push(step);
    const m = world.machines[step.m]!;
    m.world.step = world.step;
    const runner = m.world.runner;
    const before = runner.requests.length;
    await world.apply(step);
    // A machine offline "for a while" comes back as the steps pass, whichever machine acts.
    for (const each of world.machines) if (each !== m && each.link.down > 0 && step.kind !== "offline") each.link.down--;
    for (const each of world.machines) if (each !== m) each.othersActedAt = world.step;
    recent.push(`${world.step} ${multiActionText(world, step)}`);
    if (recent.length > 10) recent.shift();
    if (options.trace) console.log(`seed ${seed} step ${world.step}: ${multiActionText(world, step)}`);
    options.inspect?.(world, step);
    if (m.world.clone.ours) for (const r of m.world.ledger.requests) if (r.step === world.step) m.reached.set(r, Infinity);
    for (const each of world.machines) if (!each.world.clone.ours) for (const [r, at] of each.reached) if (at === Infinity) each.reached.set(r, world.step);
    // Each machine is checked after its own steps. Its rules read the steps of this profile as a fetch (a sync) or, for the
    // others (offline, a race, a pick), as a step that is neither a tick nor a sync.
    const action: Action = step.kind === "act" ? step.a : step.kind === "fetch" ? { kind: "sync" } : { kind: "host-down", steps: 0 };
    await checkMachine(m, action, before, runner);
    checkAcross(false);
  };

  for (const step of given ?? []) await run(step);
  if (!given) await playDrawn(world, options, run);
  // Every machine syncs and stops: two fetches each, so a pick carried out on one is read by the others.
  const played = actions.length;
  for (let pass = 0; pass < 2; pass++) for (const m of world.machines) await run({ m: m.index, kind: "fetch" });
  if (!only || only === "H1") for (const m of world.machines) if (m.prev) await checkMachine(m, { kind: "sync" }, 0, null, "H1");
  checkAcross(true);
  const seen = new Map(world.seen);
  for (const m of world.machines) for (const [what, n] of m.world.ledger.seen) seen.set(what, (seen.get(what) ?? 0) + n);
  return { seed, options, steps: world.step, actions: actions.slice(0, played), failures, reports, seen };
}

/** The random steps, then the fair tail. */
async function playDrawn(world: MultiWorld, options: MultiOptions, run: (step: MultiAction) => Promise<void>): Promise<void> {
  for (let i = 0; i < options.steps; i++) await run(world.draw());

  // The fair tail: every machine online and fair; round by round each machine fetches and plays its fair round.
  for (const m of world.machines) {
    m.link.down = 0;
    m.link.races = 0;
    await run({ m: m.index, kind: "act", a: { kind: "fair" } });
  }
  const rounds = 20 + 12 * (options.restructures ? world.remote.files.size : options.items);
  for (let round = 0; round < rounds; round++) {
    for (const m of world.machines) {
      await run({ m: m.index, kind: "fetch" });
      for (const a of fairRound(m.world, round)) await run({ m: m.index, kind: "act", a });
    }
    if (world.machines.every((m) => m.world.items().every(isClosed)) && world.machines.every((m) => m.world.runner.live.size === 0)) break;
  }
}

/** The steps of a failing run without those one rule's failure does not need, as `shrink` of `play.ts`. */
export function shrinkMulti(result: MultiResult, rule: string, limitMs = 5000): Promise<MultiAction[]> {
  const failing = result.failures.find((each) => each.rule === rule);
  if (!failing) return Promise.resolve(result.actions);
  // H1 is about the end of the fair tail: with steps taken out, the tail is no longer fair.
  if (rule === "H1") return Promise.resolve(result.actions);
  return shrinkList(result.actions.slice(0, failing.step), async (steps) => (await playMulti(result.seed, result.options, undefined, steps, rule)).failures.length > 0, limitMs);
}

/** The shrunk steps as a test to paste into `src/sim/githubRules.test.ts`. */
export function pasteableMulti(result: MultiResult, rule: string, steps: readonly MultiAction[]): string {
  const { trace, inspect, long, ...options } = result.options;
  void [trace, inspect, long];
  return [
    `test("${rule}: seed ${result.seed}, two machines, shrunk", async () => {`,
    `  await holdsOnMachines("${rule}", ${result.seed}, ${JSON.stringify(options)}, [`,
    ...steps.map((step) => `    ${JSON.stringify(step)},`),
    "  ]);",
    "});",
  ].join("\n");
}
