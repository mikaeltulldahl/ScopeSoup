// One test per rule of rules.ts, named by its id, that builds the bad state by hand and shows the rule fires, so no rule is green
// because it checks nothing. Below them, runs shrunk by the simulator and pasted here (`failsOn`): each fails its rule on today's code.

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { CardView } from "../core/views.ts";
import type { LogRecord, RecordedAnswer, ScopeSoupEvent, WorkItem } from "../model/types.ts";
import type { Job, JobAt } from "../orchestrator/jobs.ts";
import type { SessionRequest } from "../orchestrator/ports.ts";
import { WRAP_UP } from "../orchestrator/tick.ts";
import { FakeGit } from "./git.ts";
import type { GitObs, ItemObs, Observation, StartObs } from "./observe.ts";
import { observe, touchingCount, uniqueLeftovers } from "./observe.ts";
import type { RunOptions } from "./play.ts";
import { play } from "./play.ts";
import type { Rule } from "./rules.ts";
import { RULE_IDS, RULES } from "./rules.ts";
import type { W } from "./waits.ts";
import { unreadChildKey, waitsFor, wText } from "./waits.ts";
import type { Action, Ledger, Restructured } from "./world.ts";
import type { ItemFields } from "../hosts/metaBranch/item.ts";
import type { RestructureOp } from "../model/restructure.ts";
import { itemTextHash } from "../core/answerReuse.ts";
import type { ItemWrite } from "./metaHost.ts";
import { metaHost } from "./metaHost.ts";
import { SIM_REVIEWERS, SimWorld } from "./world.ts";
import { refKey } from "../model/types.ts";
import { atStep, saveJobs } from "../orchestrator/jobs.ts";
import { TOO_LARGE } from "../orchestrator/scope.ts";
import { triagedText } from "../orchestrator/recheck.ts";

const AT = "2026-11-18T10:00:00.000Z";
const key = (id: string): string => `metaBranch:work:${id}`;

function gitObs(g: FakeGit = new FakeGit()): GitObs {
  return {
    main: g.main, branches: new Map(g.branches), pushed: new Map(g.remoteBranches), tags: new Map(g.tags), stash: [...g.stash], unique: uniqueLeftovers(g), worktrees: [...g.worktrees.values()], owners: new Map(g.owners),
    deleted: [...g.deleted], remoteDeleted: g.origin.remoteDeleted.filter((each) => each.machine === g.machine), mainMoves: [...g.mainMoves], contains: (a, d) => g.contains(a, d), commit: (sha) => g.commits.get(sha), touching: (since, until, paths) => touchingCount(g, since, until, paths),
  };
}

function ledger(over: Partial<Ledger> = {}): Ledger {
  return { requests: [], closesAsked: new Map(), duplicatesClosed: new Map(), texts: new Map(), ended: [], answers: [], asksInFair: new Map(), skipped: 0, seen: new Map(), ...over };
}

function workItem(id: string, over: Partial<WorkItem> = {}): WorkItem {
  return { ref: { host: "metaBranch", kind: "work", id }, title: `Item ${id}`, state: "todo", hostState: "todo", labels: [], blockedBy: [], openChildren: 0, updatedAt: AT, ...over };
}

function job(id: string, over: Partial<Job> = {}): Job {
  return { item: { host: "metaBranch", kind: "work", id }, workspace: `w-${id}`, branch: `scopesoup/${id}`, failures: 0, fixRounds: 0, startedAt: AT, at: atStep("triage"), ...over };
}

function card(id: string, over: Partial<CardView> = {}): CardView {
  return { ref: { host: "metaBranch", kind: "work", id }, label: id, title: `Item ${id}`, key: key(id), lane: "backlog", actor: "agent", reason: "", tone: "neutral", unblocks: 0, needsDecision: false, ...over } as CardView;
}

function item(id: string, w: W, over: Partial<ItemObs> = {}): ItemObs {
  const work = over.item ?? workItem(id);
  return { key: key(id), id, item: work, host: work, w, paths: [], live: [], ...over, used: over.used ?? over.paths ?? [] };
}

function obs(over: Partial<Observation> = {}): Observation {
  return {
    host: "metaBranch", seed: 1, step: 1, action: { kind: "sync" }, at: AT, level: 3, slots: 2, switches: { triage: "started", implement: "started", review: "started", mergeQueue: "started" },
    usageReserve: false, overPace: false, kickBlocked: false, waiting: 0, caps: { triage: 2, work: 5 }, retriageShare: 0.05, fair: false, items: [], sessions: [], started: [], liveCount: 0, events: [], lastSeq: 0, answers: [], tick: null, tickError: null,
    git: gitObs(), ledger: ledger(), requests: [], remote: { refusedRewrites: 0, down: false, items: 0, retries: 0 },
    queued: [], draining: false, fairTicks: 0, ...over,
  };
}

function started(id: string, role: "triage" | "implement" | "review", over: Partial<SessionRequest> = {}): StartObs {
  return {
    session: `s-${id}`, item: key(id), role, limitAtStart: 2,
    request: { role, subject: { host: "metaBranch", kind: "work", id }, attempt: 1, workspace: `w-${id}`, branch: `scopesoup/${id}`, vars: { itemTitle: `Item ${id}`, itemBody: "Do it." }, ...over },
  };
}

const event = (subject: string | undefined, actor = "orchestrator", kind = "orchestrator.step"): ScopeSoupEvent => ({ seq: 1, at: AT, kind, ...(subject ? { subject } : {}), actor, data: {} });
const tick = { kind: "tick" } as Action;
const report = (over: object = {}) => ({ at: AT, started: [], running: 0, queued: 0, ...over });

const rule = (id: string): Rule => RULES.find((each) => each.id === id)!;
/** Runs the rule over the observations in order with one memo, and returns the first thing it says is wrong. */
function fires(id: string, ...steps: Observation[]): string | null {
  const memo = {};
  let prev: Observation | undefined;
  for (const o of steps) {
    const found = rule(id).check(o, prev, memo);
    if (found) return found;
    prev = o;
  }
  return null;
}

const NOTHING: W = { kind: "nothing" };
const SLOT: W = { kind: "start", role: "implement", cause: "slot" };

describe("each rule fires on a bad state built by hand", { concurrency: 1 }, () => {
  test("every rule has a test here", () => {
    const named = new Set(TESTED);
    assert.deepEqual(RULE_IDS.filter((id) => !named.has(id)), []);
  });

  const TESTED: string[] = [];
  const it = (id: string, name: string, f: () => void): void => {
    TESTED.push(id);
    test(`${id}: ${name}`, f);
  };

  it("A1", "an Item parked for a person in the Queued lane (#207)", () => {
    const parked = obs({ items: [item("A-1", { kind: "person", why: "answer", n: 1 }, { card: card("A-1", { lane: "queued", actor: "anyone" }) })] });
    assert.match(fires("A1", parked) ?? "", /queued lane/);
    assert.equal(fires("A1", obs({ items: [item("A-1", { kind: "queue" }, { card: card("A-1", { lane: "queued", actor: "queue" }) })] })), null);
    // A review runs on an Item whose change the store has not read yet: In review, not To do (#230).
    assert.match(fires("A1", obs({ items: [item("A-1", { kind: "session", role: "review" }, { card: card("A-1", { lane: "todo" }) })] })) ?? "", /card is in todo/);
    // A question at implement, with a commit: In progress (#211).
    const asked = item("A-1", { kind: "person", why: "answer", n: 1 }, { job: job("A-1", { at: atStep("implement"), head: "1".repeat(40) }), card: card("A-1", { lane: "todo", actor: "anyone" }) });
    assert.match(fires("A1", obs({ items: [asked] })) ?? "", /its lane is in-progress/);
  });
  it("A1", "an owed hand-over waits in Queued from level 4, and never there below it (#507)", () => {
    const owed = (lane: "queued" | "in-review", level: number) =>
      obs({ level, items: [item("A-1", { kind: "start", role: "review", cause: "slot" }, { job: job("A-1", { at: { kind: "hand-over", step: "review" } }), card: card("A-1", { lane, actor: lane === "queued" ? "queue" : "agent" }) })] });
    assert.equal(fires("A1", owed("queued", 4)), null);
    assert.match(fires("A1", owed("in-review", 4)) ?? "", /owes its hand-over to the merge queue at level 4, but is in in-review/);
    assert.equal(fires("A1", owed("in-review", 3)), null);
    assert.match(fires("A1", owed("queued", 3)) ?? "", /queued lane/);
  });
  it("A1", "an Item the merge queue's list has while its card is in another lane (#530)", () => {
    const fixing = item("A-1", { kind: "session", role: "implement" }, { job: job("A-1", { at: atStep("implement") }), card: card("A-1", { lane: "in-progress", actor: "agent" }) });
    assert.match(fires("A1", obs({ listed: [key("A-1")], items: [fixing] })) ?? "", /listed as waiting in the merge queue, but its card is in in-progress/);
    assert.equal(fires("A1", obs({ listed: [], items: [fixing] })), null);
    assert.equal(fires("A1", obs({ listed: [key("A-1")], items: [item("A-1", { kind: "queue" }, { card: card("A-1", { lane: "queued", actor: "queue" }) })] })), null);
  });
  it("A1", "an owed hand-over below level 4 whose card does not say it waits for the level or the implementors, whatever text is written", () => {
    const writing = { from: "0".repeat(16), at: AT };
    const owed = (level: number, implement: "started" | "paused", reason: string) =>
      obs({ action: { kind: "tick" }, level, switches: { ...obs().switches, implement }, items: [item("A-1", { kind: "start", role: "review", cause: "level" }, { job: job("A-1", { at: { kind: "hand-over", step: "review", writing } }), card: card("A-1", { lane: "in-review", actor: "nobody", reason }) })] });
    const claimed = "held by scopesoup on laptop-a; no session is running here";
    assert.match(fires("A1", owed(1, "started", claimed)) ?? "", /owes a hand-over at level 1/);
    assert.equal(fires("A1", owed(1, "started", "its change is not merged, and at level 1 nothing is built or merged (raise the level to go on)")), null);
    assert.match(fires("A1", owed(2, "paused", claimed)) ?? "", /owes a hand-over at level 2 \(implementors paused\)/);
    assert.equal(fires("A1", owed(2, "paused", "its change is not merged, and implementors are paused (Resume on In progress)")), null);
    // A remote that could not be read before the pause is not looked at now, nor at level 4 with the merge queue paused (#542).
    const unread = "waits until the git remote can be read again, to look for its work there; it tries again by itself (no route to host)";
    assert.match(fires("A1", owed(2, "paused", unread)) ?? "", /owes a hand-over at level 2/);
    const four = (mergeQueue: "started" | "paused") => {
      const o = owed(4, "started", unread);
      return fires("A1", { ...o, switches: { ...o.switches, mergeQueue }, items: o.items.map((each) => ({ ...each, card: card("A-1", { lane: "queued", actor: "nobody", reason: unread }) })) });
    };
    assert.match(four("paused") ?? "", /owes a hand-over and the merge queue is paused/);
    assert.equal(four("started"), null);
  });
  it("A1", "an Item in Backlog with nothing under way whose card promises that the next tick goes on with it (#542)", () => {
    const put = (reason: string) => fires("A1", obs({ action: { kind: "tick" }, items: [item("A-1", { kind: "not-started" }, { item: { ...item("A-1", { kind: "not-started" }).item, backlog: true }, card: card("A-1", { lane: "in-review", actor: "nobody", reason }) })] }));
    assert.match(put("the next tick goes on with it") ?? "", /is in Backlog with nothing under way/);
    assert.equal(put("in Backlog: waits for a person to move it to To do"), null);
  });
  it("A1", "a card that calls an Item ready while its triage is next, with a job or with none yet (#517)", () => {
    const waits = (reason: string, over: Partial<ItemObs> = {}, w: W = { kind: "not-started" }) => obs({ action: { kind: "tick" }, items: [item("A-1", w, { card: card("A-1", { lane: "todo", reason }), ...over })] });
    const triage = { next: { role: "triage" as const, cause: "slot" as const } };
    assert.match(fires("A1", waits("ready; waiting for a free agent slot", triage)) ?? "", /its next step is its triage \(slot\), but the card says "ready; waiting for a free agent slot"/);
    assert.match(fires("A1", waits("ready, but agents are paused (press Resume all)", { next: { role: "triage", cause: "switch" } })) ?? "", /its next step is its triage \(switch\)/);
    assert.equal(fires("A1", waits("triage next; waiting for a free agent slot", triage)), null);
    // With a job at its triage step the same holds; an implement step that is next is ready.
    assert.match(fires("A1", waits("ready; waiting for a free agent slot", { job: job("A-1") }, { kind: "start", role: "triage", cause: "slot" })) ?? "", /its next step is its triage/);
    assert.equal(fires("A1", waits("ready; waiting for a free agent slot", { next: { role: "implement", cause: "slot" } })), null);
    // No first step is known for it (a draft, a question of its own): its words are not read.
    assert.equal(fires("A1", waits("ready; waiting for a free agent slot")), null);
    // Between ticks the card is the last tick's.
    assert.equal(fires("A1", { ...waits("ready; waiting for a free agent slot", triage), action: { kind: "sync" } }), null);
  });
  it("A1", "a card that waits for a free slot while a cap on what waits for a person holds its step (#526)", () => {
    const waits = (reason: string, over: Partial<ItemObs> = {}, w: W = { kind: "not-started" }) => obs({ action: { kind: "tick" }, waiting: 2, items: [item("A-1", w, { card: card("A-1", { lane: "todo", reason }), ...over })] });
    const capped = { next: { role: "triage" as const, cause: "cap" as const } };
    assert.match(fires("A1", waits("triage next; waiting for a free agent slot", capped)) ?? "", /its triage step waits until fewer things wait for a person, but the card says "triage next; waiting for a free agent slot"/);
    assert.equal(fires("A1", waits("triage next; new triage waits: 2 things wait for you (it starts below 2)", capped)), null);
    assert.equal(fires("A1", waits("triage next; new triage waits: 1 thing waits for you (it starts below 1)", capped)), null);
    // Pacing comes before the cap, but only while the snapshot has its hold.
    assert.equal(fires("A1", { ...waits("triage next; held back by usage pacing (5-hour window)", capped), paced: true }), null);
    assert.match(fires("A1", waits("triage next; held back by usage pacing (5-hour window)", capped)) ?? "", /waits until fewer things wait for a person/);
    // A cap lowered during the tick is not the one the tick read; one that held before it is.
    const lowered = { ...waits("triage next; waiting for a free agent slot", capped), action: { kind: "inside-tick" as const, inner: { kind: "caps" as const, triage: 1, work: 1 } }, caps: { triage: 1, work: 1 } };
    assert.equal(fires("A1", obs({ caps: { triage: 3, work: 5 } }), lowered), null);
    assert.match(fires("A1", obs({ caps: { triage: 2, work: 5 } }), lowered) ?? "", /waits until fewer things wait for a person/);
    // New work, the first implement step of a job, has its cap too.
    const work: W = { kind: "start", role: "implement", cause: "cap" };
    assert.match(fires("A1", waits("ready; waiting for a free agent slot", { job: job("A-1") }, work)) ?? "", /its implement step waits until fewer things wait for a person/);
    assert.equal(fires("A1", waits("ready; new work waits: 5 things wait for you (it starts below 5)", { job: job("A-1") }, work)), null);
  });
  it("A1", "a card in any lane that waits for a slot or a session while something else holds its step (#542)", () => {
    const at = (cause: Extract<W, { kind: "start" }>["cause"], reason: string) => obs({ action: { kind: "tick" }, items: [item("A-1", { kind: "start", role: "implement", cause }, { job: job("A-1", { at: atStep("implement"), head: "1".repeat(40) }), card: card("A-1", { lane: "in-progress", reason }) })] });
    for (const cause of ["switch", "level", "usage", "pace", "claim", "elsewhere", "same-files"] as const) {
      assert.match(fires("A1", at(cause, "its implement step waits for a free agent slot")) ?? "", new RegExp(`its implement step waits \\(${cause}\\), but the card says`));
      assert.match(fires("A1", at(cause, "the checks failed on the current revision; waiting for an implementor session")) ?? "", /but the card says/);
    }
    assert.equal(fires("A1", at("slot", "its implement step waits for a free agent slot")), null);
    assert.equal(fires("A1", at("switch", "its implement step is next, but implementors are paused (Resume on In progress)")), null);
    // Words of pacing stand for a timer or a cap only while the product has such a hold.
    for (const cause of ["timer", "cap"] as const) {
      const held = at(cause, "its implement step is next; held back by usage pacing");
      assert.match(fires("A1", held) ?? "", /but the card says/);
      assert.equal(fires("A1", { ...held, paced: true }), null);
    }
  });
  it("A1", "the product's W of an Item with no job differs from the first step the checker reads (#542)", () => {
    const fresh = (product: ItemObs["product"]) => obs({ items: [item("A-1", { kind: "not-started" }, { next: { role: "triage", cause: "cap" }, product })] });
    assert.match(fires("A1", fresh({ kind: "start", role: "triage", cause: "slot" })) ?? "", /the product's waitsFor says start\(triage, slot\), the checker's W is not-started, with triage \(cap\) as its first step/);
    assert.match(fires("A1", fresh({ kind: "start", role: "implement", cause: "cap" })) ?? "", /with triage \(cap\) as its first step/);
    assert.equal(fires("A1", fresh({ kind: "start", role: "triage", cause: "cap" })), null);
  });
  it("A1", "a blocker in To do, unless another machine's Scope Soup asks a person about it and this one has no job, or one the next tick drops (#282, #390)", () => {
    const blocked = (by: string, over: Partial<Observation> = {}, mine?: Job) => {
      const work = workItem("A-1", { needsDecision: true, openQuestions: [{ at: AT, by: { who: "scopesoup", agent: true, machine: by }, question: "Which one?", options: [] }] });
      return obs({ machine: "laptop-a", ...over, items: [item("A-1", { kind: "blocker", on: [key("A-2")] }, { item: work, host: work, ...(mine ? { job: mine } : {}), card: card("A-1", { lane: "todo", actor: "anyone" }) })] });
    };
    assert.match(fires("A1", blocked("laptop-a")) ?? "", /not Blocked/, "this machine's own question");
    assert.equal(fires("A1", blocked("laptop-b")), null, "laptop-b's question: a wait for answers comes before a blocker (#211)");
    const left = job("A-1", { at: atStep("implement") });
    assert.equal(fires("A1", blocked("laptop-b", {}, left)), null, "a fetch read it, and no tick has dropped the job here yet");
    assert.match(fires("A1", blocked("laptop-b", { action: tick }, left)) ?? "", /not Blocked/, "a tick left the job");
  });
  it("A1", "a blocked Item in Backlog anywhere but in Backlog until its work has begun, then anywhere but in Blocked (#221, #390)", () => {
    const at = (lane: "backlog" | "blocked" | "todo", over: Partial<Job> = {}, backlog = true) =>
      obs({ items: [item("A-1", { kind: "blocker", on: [key("A-2")] }, { item: workItem("A-1", backlog ? { backlog } : {}), job: job("A-1", over), card: card("A-1", { lane }) })] });
    // A person's one-off triage there, or a job the next tick drops: the board keeps it in Backlog, blocked or not.
    assert.equal(fires("A1", at("backlog")), null);
    assert.match(fires("A1", at("blocked")) ?? "", /in blocked, not Backlog/);
    assert.match(fires("A1", at("todo")) ?? "", /in todo, not Backlog/);
    assert.match(fires("A1", at("backlog", {}, false)) ?? "", /in backlog, not Blocked/, "an Item in To do");
    const begun = { at: atStep("implement"), head: "1".repeat(40) };
    assert.match(fires("A1", at("backlog", begun)) ?? "", /in backlog, not Blocked/, "a change exists");
    assert.equal(fires("A1", at("blocked", begun)), null);
  });
  it("A1", "a timed wait whose card says another cause (#211, #230)", () => {
    // Read after a tick (between ticks the card is the last tick's, #238).
    const at = (cause: "text" | "timer", reason: string) => obs({ action: { kind: "tick" }, items: [item("A-1", { kind: "start", role: "implement", cause }, { card: card("A-1", { lane: "todo", reason }) })] });
    assert.match(fires("A1", at("timer", "ready; waiting for a free agent slot")) ?? "", /waits for a timer/);
    assert.equal(fires("A1", at("timer", "the implement step failed once; it tries again in 30 s")), null);
    assert.match(fires("A1", at("text", "ready; waiting for a free agent slot")) ?? "", /read back/);
    assert.equal(fires("A1", at("text", "waits until the description written at a person's Accept is read back from metaBranch (at most 29 min more)")), null);
  });
  it("A1", "this machine's own claim shown as who holds the Item, between two of its steps (#527)", () => {
    const between = (machine: string, reason: string) => {
      const held = workItem("A-1", { holder: { actor: { id: `scopesoup@${machine}`, name: `scopesoup on ${machine}`, bot: true } } });
      return obs({ action: { kind: "tick" }, machine: "laptop-a", items: [item("A-1", { kind: "start", role: "review", cause: "slot" }, { item: held, job: job("A-1", { at: atStep("review"), head: "1".repeat(40) }), card: card("A-1", { lane: "in-review", actor: "agent", reason }) })] });
    };
    assert.match(fires("A1", between("laptop-a", "held by scopesoup on laptop-a; no session is running here")) ?? "", /waits for its next step here/);
    assert.equal(fires("A1", between("laptop-a", "waiting for a reviewer session")), null);
    assert.equal(fires("A1", between("laptop-b", "held by scopesoup on laptop-b; no session is running here")), null);
  });
  it("A2", "a person's turn while a session works on it (#194)", () => {
    assert.match(fires("A2", obs({ items: [item("A-1", { kind: "session", role: "implement" }, { card: card("A-1", { lane: "in-progress", actor: "anyone" }) })] })) ?? "", /person's turn/);
  });
  it("A2", "a person's turn on a question a person answered on another machine's board (#390)", () => {
    const set = `1@${AT}`;
    const bot = { who: "scopesoup", agent: true, machine: "laptop-a" };
    const open = { at: AT, by: bot, question: "Metres?", options: [], set };
    const asked = { at: AT, by: bot, kind: "question", fields: { question: "Metres?", set } };
    const answer = { at: AT, by: { who: "Ada", agent: false, machine: "laptop-b" }, kind: "answer", fields: { answer: "Yes", to: AT, toSet: set } };
    const parked = job("A-1", { parks: 1, at: { kind: "parked", step: "implement", parked: { as: "needs-decision", reason: "Metres?", at: AT, byStep: true } } });
    const at = (actor: "anyone" | "nobody", answered: boolean) => {
      const work = workItem("A-1", { log: answered ? [asked, answer] : [asked], ...(answered ? {} : { openQuestions: [open], needsDecision: true }) });
      return obs({ machine: "laptop-a", items: [item("A-1", { kind: "person", why: "answer", n: 1 }, { item: work, job: parked, card: card("A-1", { lane: "in-progress", actor }) })] });
    };
    assert.match(fires("A2", at("anyone", true)) ?? "", /though a person on another machine's board answered it/);
    assert.equal(fires("A2", at("nobody", true)), null);
    assert.equal(fires("A2", at("anyone", false)), null);
    assert.match(fires("A2", at("nobody", false)) ?? "", /waits for a person/);
  });
  it("A3", "an open question line on the host while nothing asks (#209)", () => {
    const host = workItem("A-1", { openQuestions: [{ at: AT, by: { who: "scopesoup", agent: true }, question: "Close it?", options: [] }] });
    assert.match(fires("A3", obs({ items: [item("A-1", { kind: "not-started" }, { host })] })) ?? "", /open question/);
  });
  it("A3", "a job parked on a question here is dropped as another machine holds the Item: rebuilt at the first tick that finds it free (#543)", () => {
    const question = { at: AT, by: { who: "scopesoup", agent: true, machine: "laptop-a" }, question: "Commit it?", options: [], set: `1@${AT}` };
    const under = job("A-1", { at: { kind: "parked", step: "implement", parked: { as: "escalated", reason: "Commit it?", at: AT } } as Job["at"], parks: 1 });
    const at = (action: Action, over: { holder?: string; until?: string; job?: Job; dropped?: Record<string, unknown> } = {}) => {
      const asked = workItem("A-1", { openQuestions: [question], ...(over.holder ? { holder: { actor: { id: over.holder, name: over.holder, bot: true }, until: over.until ?? "2026-11-19T23:00:00.000Z" } } : {}) });
      const events = over.dropped ? [{ kind: "orchestrator.job_dropped", subject: key("A-1"), data: { reason: "held", ...over.dropped } }] : [];
      return obs({ machine: "laptop-a", action, events: events as unknown as Observation["events"], items: [item("A-1", over.job ? { kind: "person", why: "escalated" } : { kind: "not-started" }, { item: asked, host: asked, ...(over.job ? { job: over.job } : {}) })] });
    };
    const b = "scopesoup@laptop-b";
    const parked = at({ kind: "sync" }, { holder: b, job: under });
    const drops = at(tick, { holder: b, dropped: { holder: b } });
    const lost = /A-1 has 1 open question line\(s\) on the host, but W is not-started/;
    assert.equal(fires("A3", parked, drops, at(tick, { holder: b }), at({ kind: "sync" }), at(tick, { job: under })), null);
    assert.match(fires("A3", parked, drops, at(tick)) ?? "", lost, "the Item is free, and the tick did not rebuild the job");
    assert.match(fires("A3", parked, drops, at(tick, { holder: b, until: "2026-11-18T09:00:00.000Z" })) ?? "", lost, "that machine's claim ran out");
    assert.match(fires("A3", parked, at(tick, { holder: b })) ?? "", lost, "no event says that the job went");
    assert.match(fires("A3", parked, at(tick, { holder: b, dropped: {} })) ?? "", lost, "it went for another reason");
    assert.match(fires("A3", at({ kind: "sync" }, { holder: b }), drops) ?? "", lost, "no job here was parked on it");
  });
  it("A3", "a park answered on another board, and the next park of the same instant answered there too: not read yet, it is excused (#284)", () => {
    // laptop-b parked, a person answered there, it went on and parked again, all in one second; this machine rebuilt the second park and
    // has read the first answer only (multiplayer seed 78). The host's answer to the second set is new, though its time and text match.
    const b = { who: "scopesoup", agent: true, machine: "laptop-b" };
    const person = { who: "Ada", agent: false, machine: "laptop-b" };
    const asked = (set: string) => ({ at: AT, by: b, kind: "question", fields: { question: `Q${set}`, set: `${set}@${AT}` } });
    const answer = (set: string) => ({ at: AT, by: person, kind: "answer", fields: { answer: "Go on with it.", to: AT, toSet: `${set}@${AT}` } });
    const parked = job("A-1", { parks: 2, at: { kind: "parked", step: "implement", parked: { as: "needs-decision", reason: "", at: AT, byStep: true } } });
    const read = workItem("A-1", { log: [asked("1"), answer("1"), asked("2")], openQuestions: [{ at: AT, by: b, question: "Q2", options: [], set: `2@${AT}` }] });
    const view = (host: WorkItem, action: Action) => obs({ machine: "laptop-a", action, items: [item("A-1", { kind: "person", why: "answer", n: 1 }, { item: read, host, job: parked })] });
    assert.equal(fires("A3", view(read, { kind: "sync" }), view(workItem("A-1", { log: [asked("1"), answer("1"), asked("2"), answer("2")] }), tick)), null);
    // With no answer to the second set on the host, the question that closed is not this park's.
    assert.match(fires("A3", view(read, { kind: "sync" }), view(workItem("A-1", { log: read.log! }), tick)) ?? "", /none of them open on the host/);
  });
  it("A3", "a park another machine asked again with a newer set, not read here yet: excused until a tick has read it (#485)", () => {
    // laptop-b parked set 2, withdrew a link proposal of it and parked again as set 3; laptop-a rebuilt set 2 from the log it had read
    // (multiplayer seed 321). The host's question line is set 3's.
    const b = { who: "scopesoup", agent: true, machine: "laptop-b" };
    const line = (set: string) => ({ at: AT, by: b, question: `Q${set}`, options: [], set: `${set}@${AT}` });
    const asked = (set: string) => ({ at: AT, by: b, kind: "question", fields: { question: `Q${set}`, set: `${set}@${AT}` } });
    const parked = job("A-1", { parks: 2, at: { kind: "parked", step: "triage", parked: { as: "needs-decision", reason: "Q2", at: AT } } });
    const two = workItem("A-1", { log: [asked("2")], openQuestions: [line("2")] });
    const three = workItem("A-1", { log: [asked("2"), asked("3")], openQuestions: [line("3")] });
    const view = (store: WorkItem, action: Action) => obs({ machine: "laptop-a", action, items: [item("A-1", { kind: "person", why: "answer", n: 1 }, { item: store, host: three, job: parked })] });
    assert.equal(fires("A3", view(two, { kind: "sync" }), view(two, tick)), null);
    // Read by a fetch: the next tick settles it.
    assert.equal(fires("A3", view(two, tick), view(three, { kind: "sync" })), null);
    assert.match(fires("A3", view(two, tick), view(three, { kind: "sync" }), view(three, tick)) ?? "", /none of them open on the host/);
  });
  it("A4", "a step started while W waited for a switch", () => {
    const before = obs({ items: [item("A-1", { kind: "start", role: "implement", cause: "switch" })] });
    assert.match(fires("A4", before, obs({ action: tick, started: [started("A-1", "implement")] })) ?? "", /while W was start\(implement, switch\)/);
  });
  it("A5", "parked as queued with nothing in the queue", () => {
    const left = [item("A-1", { kind: "queue" }, { job: job("A-1", { at: { kind: "parked", step: "triage", parked: { as: "queued", reason: "", at: AT } } }) })];
    assert.match(fires("A5", obs({ action: tick, items: left })) ?? "", /queue does not have it/);
    // A change that left for a person's hold hands over no revision: its job waits for a tick with no drain under way (#306).
    assert.equal(fires("A5", obs({ items: left })), null);
    assert.equal(fires("A5", obs({ action: tick, draining: true, items: left })), null);
  });
  it("A6", "the level raised inside the tick: only an Item the line names at a step above the level it had read may wait for a slot (#543)", () => {
    const says = (level: number, named: string) => `Nothing was started because 2 items wait at a step above level ${level} (Triage) (${named}); no item is ready.`;
    const waiting = (cause: "level" | "slot", role: "triage" | "implement") => item("A-1", { kind: "start", role, cause });
    const inside: Action = { kind: "inside-tick", inner: { kind: "level", to: 3 }, after: 4 };
    const before = obs({ level: 1, items: [waiting("level", "implement")] });
    const at = (idle: string, over: Partial<Observation> = {}) => obs({ action: inside, level: 3, items: [waiting("slot", "implement")], tick: report({ idle }), ...over });
    for (const named of ["A-1 at implement, A-3 at implement", "A-3 at implement, A-1 at implement"]) assert.equal(fires("A6", before, at(says(1, named))), null, named);
    const wrong: [string, Observation][] = [
      ["another Item is named", at(says(1, "A-11 at implement, DA-1 at implement"))],
      ["the line gives another reason", at("Nothing was started because no item is ready.")],
      ["the line names a level the tick had not read", at(says(2, "A-1 at implement"))],
      ["the step needed no higher level", at(says(1, "A-1 at triage"), { items: [waiting("slot", "triage")] })],
      ["the next tick still says so", at(says(1, "A-1 at implement"), { action: tick })],
    ];
    for (const [why, o] of wrong) assert.match(fires("A6", before, o) ?? "", /yet A-1 waits only for a slot/, why);
    assert.match(fires("A6", obs({ level: 3 }), at(says(1, "A-1 at implement"))) ?? "", /yet A-1 waits only for a slot/, "the level was not raised");
  });
  it("A6", "idle with no session while an Item waits only for a slot", () => {
    assert.match(fires("A6", obs({ action: tick, tick: report({ idle: "Nothing to do." }), items: [item("A-1", SLOT)] })) ?? "", /waits only for a slot/);
    // A hand-over this tick's settle left owed needs no slot: the next tick makes it (#282). One owed since before the tick does not wait.
    const owed = item("A-1", SLOT, { job: job("A-1", { at: { kind: "hand-over", step: "implement" } as JobAt }) });
    const idle = obs({ action: tick, tick: report({ idle: "Nothing to do." }), items: [owed] });
    assert.equal(fires("A6", obs({ items: [item("A-1", { kind: "person", why: "answer", n: 1 }, { job: job("A-1", { at: atStep("implement") }) })] }), idle), null);
    assert.match(fires("A6", obs({ items: [owed] }), idle) ?? "", /waits only for a slot/);
    // It names the slots only for an Item that waits for one (#542).
    const says = (idle: string, w: W): string | null => fires("A6", obs({ action: tick, tick: report({ idle }), liveCount: 1, items: [item("A-1", w)] }));
    const used = "Nothing was started because 1 session is running; the 1 session slot is in use.";
    const kept = "Nothing was started because the free slot is kept for the next step of work under way.";
    assert.match(says(used, { kind: "start", role: "implement", cause: "cap" }) ?? "", /no Item waits for a slot/);
    assert.equal(says(used, SLOT), null);
    assert.match(says(kept, { kind: "start", role: "implement", cause: "same-files" }) ?? "", /no step of work under way starts in a moment/);
    assert.equal(says(kept, { kind: "start", role: "review", cause: "timer" }), null);
  });
  it("A7", "everything asked is answered, but the card or the page still asks, or the tick does not go on (#447, #450)", () => {
    const parkedAt = (as: string): JobAt => ({ kind: "parked", step: "triage", parked: { as, reason: "Which?", at: AT } }) as JobAt;
    const done = (over: Partial<ItemObs> = {}): ItemObs => item("A-1", { kind: "answered" }, { job: job("A-1", { at: parkedAt("not-ready") }), card: card("A-1", { actor: "nobody" }), ...over });
    assert.equal(fires("A7", obs({ items: [done()] })), null);
    assert.match(fires("A7", obs({ items: [done({ card: card("A-1", { actor: "anyone", reason: "Answer it" }) })] })) ?? "", /it is a person's turn/);
    const refuses = (why: string) => fires("A7", obs({ items: [done({ served: { moves: { "in-review": { why } } } as unknown as NonNullable<ItemObs["served"]> })] }));
    assert.match(refuses("it waits for an answer on this page") ?? "", /its page refuses in-review/);
    assert.equal(refuses("everything it asked is answered, and its work goes on by itself"), null);
    assert.equal(fires("A7", obs({ items: [done({ card: card("A-1", { actor: "anyone", waits: "a push that fails" }) })] })), null);
    // The first tick that starts so goes on, unless the push is owed.
    assert.match(fires("A7", obs({ items: [done()] }), obs({ action: tick, items: [done()] })) ?? "", /did not go on from it/);
    const unpushed = { job: job("A-1", { at: parkedAt("not-ready"), unpushed: { owed: true } }) } as Partial<ItemObs>;
    assert.equal(fires("A7", obs({ items: [done(unpushed)] }), obs({ action: tick, items: [done(unpushed)] })), null);
    // With something open it is a person's turn.
    const open = item("A-1", { kind: "person", why: "answer", n: 1 }, { job: job("A-1", { at: parkedAt("needs-decision") }), card: card("A-1", { actor: "nobody", lane: "todo" }) });
    assert.match(fires("A2", obs({ items: [open] })) ?? "", /but the card's actor is nobody/);
  });
  it("B1", "an accepted answer missing from the next session's prompt", () => {
    const answers: RecordedAnswer[] = [{ subject: { host: "metaBranch", kind: "work", id: "A-1" }, answer: "metres", by: "Ada", at: AT }];
    const o = obs({ step: 5, answers, ledger: ledger({ answers: [{ step: 2, item: key("A-1"), text: "metres" }] }), started: [started("A-1", "triage")] });
    assert.match(fires("B1", o) ?? "", /not told the answer "metres"/);
    assert.match(fires("B1", obs({ ledger: ledger({ answers: [{ step: 0, item: key("A-1"), text: "metres" }] }) })) ?? "", /not in the store's answers/);
    // A held implementor's wrap-up: the tick that starts it is the first to read the answer.
    const wraps = (over: Partial<SessionRequest>): Observation => ({ ...o, started: [started("A-1", "implement", { resume: "agent-1", message: WRAP_UP, ...over })] });
    assert.equal(fires("B1", obs({ answers: [] }), wraps({})), null);
    assert.match(fires("B1", obs({ answers }), wraps({})) ?? "", /not told the answer "metres"/, "the store had it before the tick");
    assert.match(fires("B1", obs({ answers: [] }), wraps({ message: "Go on." })) ?? "", /not told the answer "metres"/, "no wrap-up");
    // A reply on GitHub that quotes a question with a title in it.
    const reply = 'Accept\n\n> It is related to A-2 "Item 2".';
    const quoted = (history: string): string | null => fires("B1", obs({ step: 5, answers: [{ ...answers[0]!, answer: reply }], ledger: ledger({ answers: [{ step: 2, item: key("A-1"), text: reply }] }), started: [started("A-1", "triage", { vars: { history } })] }));
    assert.equal(quoted('A person answered "Is it?": Accept > It is related to A-2 "Item 2".'), null);
    assert.match(quoted('A person answered "Is it?": Accept > It is related to A-2 "Item 3".') ?? "", /not told the answer "Accept/);
  });
  it("B2", "the description on the host is not the last a person wrote", () => {
    const o = obs({ items: [item("A-1", NOTHING, { host: workItem("A-1", { body: "Old text." }) })], ledger: ledger({ texts: new Map([[key("A-1"), { title: "Item A-1", body: "New text." }]]) }) });
    assert.match(fires("B2", o) ?? "", /not the last a person wrote/);
  });
  it("B3", "a request with a parked state the Item never had is carried out (#195)", () => {
    const o = obs({ requests: [{ step: 1, path: "/api/answer", body: { parkedAt: "2026-01-01T00:00:00.000Z" }, status: 200, response: {}, item: "A-1" }] });
    assert.match(fires("B3", o) ?? "", /carried out/);
  });
  it("B4", "a question still open about a closed Item (#199, #209)", () => {
    const host = workItem("A-1", { openQuestions: [{ at: AT, by: { who: "scopesoup", agent: true }, question: "Close A-2 as a duplicate of A-1?", options: [] }] });
    const o = obs({ items: [item("A-1", { kind: "person", why: "answer", n: 1 }, { host }), item("A-2", NOTHING, { item: workItem("A-2", { state: "abandoned" }) })] });
    assert.match(fires("B4", o) ?? "", /about A-2, which is closed/);
    // An open Item's title quoted in the question names no Item, even when it mentions a closed one (the long simulator's seed 1).
    const quoted = workItem("A-1", { openQuestions: [{ at: AT, by: { who: "scopesoup", agent: true }, question: 'Triage proposes a link: A-1 is blocked by DA-1 "Follow-up of A-2".', options: [] }] });
    assert.equal(fires("B4", obs({ items: [item("A-1", { kind: "person", why: "answer", n: 1 }, { host: quoted }), item("DA-1", NOTHING), item("A-2", NOTHING, { item: workItem("A-2", { state: "done" }) })] })), null);
  });
  it("B4", "a triage's link proposal about a closed Item: never on a board, and on the host until the next tick (#419)", () => {
    const link = 'Triage, round 1: a rewrite of the description and 1 question waits for an answer: 1. Triage proposes a link: A-1 is blocked by A-2 "Tide table".';
    const at = (action: Action, closed: boolean, question: string, asks: string[] = []) => obs({ action, items: [
      item("A-1", { kind: "person", why: "rewrite" }, { asks, host: workItem("A-1", { openQuestions: [{ at: AT, by: { who: "scopesoup", agent: true }, question, options: [] }] }) }),
      item("A-2", NOTHING, { item: workItem("A-2", closed ? { state: "abandoned" } : {}) }),
    ] });
    const close: Action = { kind: "close", item: "A-2", state: "abandoned" };
    assert.equal(fires("B4", at(tick, false, link, [link])), null);
    assert.match(fires("B4", at(tick, false, link, [link]), at(close, true, link, [link])) ?? "", /the board asks on A-1 about a link to A-2/);
    assert.equal(fires("B4", at(tick, false, link), at(close, true, link), at({ kind: "sync" }, true, link)), null);
    assert.match(fires("B4", at(tick, false, link), at(close, true, link), at(tick, true, link)) ?? "", /about A-2, which is closed/);
    // Another question about it is judged at once.
    const other = "Close A-2 as a duplicate of A-1?";
    assert.match(fires("B4", at(tick, false, other), at(close, true, other)) ?? "", /about A-2, which is closed/);
  });
  it("B4", "a link proposal about a closed Item stays on the host while a person holds the Item that asks (#543)", () => {
    const link = 'Triage, round 1: a rewrite of the description and 1 question waits for an answer: 1. Triage proposes a link: A-1 is blocked by A-2 "Tide table".';
    const [ada, bot] = [{ actor: { id: "Ada@laptop-a", name: "Ada on laptop-a" } }, { actor: { id: "scopesoup@laptop-a", name: "scopesoup on laptop-a", bot: true as const } }];
    const at = (action: Action, holder: typeof ada | undefined, question = link, asks: string[] = []) => {
      const asking = workItem("A-1", { openQuestions: [{ at: AT, by: { who: "scopesoup", agent: true }, question, options: [] }], ...(holder ? { holder } : {}) });
      return obs({ action, items: [item("A-1", { kind: "person", why: "rewrite" }, { asks, item: asking, host: asking }), item("A-2", NOTHING, { item: workItem("A-2", { state: "abandoned" }) })] });
    };
    const letGo: Action = { kind: "release", item: "A-1" };
    assert.equal(fires("B4", at(tick, ada), at(tick, ada), at(tick, ada), at(letGo, undefined)), null);
    // The first tick after they let go takes it off; one that did not, a tick that Scope Soup itself held the Item in, and a board that shows it are wrong.
    assert.match(fires("B4", at(tick, ada), at(letGo, undefined), at(tick, undefined)) ?? "", /about A-2, which is closed/);
    assert.match(fires("B4", at(tick, bot), at(tick, bot)) ?? "", /about A-2, which is closed/);
    assert.match(fires("B4", at(tick, ada), at(tick, ada, link, [link])) ?? "", /the board asks on A-1 about a link to A-2/);
    // Only the link proposal waits: another question about the closed Item is judged, also beside a proposal in the same words.
    for (const other of ["Close A-2 as a duplicate of A-1?", `${link} 2. Should it wait for A-2?`]) {
      assert.match(fires("B4", at(tick, ada, other), at(tick, ada, other)) ?? "", /about A-2, which is closed/);
    }
  });
  it("B4", "with several machines: a close first read in the tick that asked waits for the next tick; another machine's question is its own (#284)", () => {
    const asks = (machine: string) => workItem("A-1", { openQuestions: [{ at: AT, by: { who: "scopesoup", agent: true, machine }, question: "Close A-2 as a duplicate of A-1?", options: [] }] });
    const at = (action: Action, host: WorkItem, closed: boolean) => obs({ machine: "laptop-a", action, items: [item("A-1", { kind: "person", why: "answer", n: 1 }, { host }), item("A-2", NOTHING, { item: workItem("A-2", closed ? { state: "done" } : {}) })] });
    // Open before; the tick that asked read the close (another machine's person): excused. Still open after this machine's next tick: not.
    assert.equal(fires("B4", at({ kind: "sync" }, workItem("A-1"), false), at(tick, asks("laptop-a"), true)), null);
    assert.match(fires("B4", at({ kind: "sync" }, workItem("A-1"), false), at(tick, asks("laptop-a"), true), at(tick, asks("laptop-a"), true)) ?? "", /about A-2, which is closed/);
    // laptop-b's question is laptop-b's to withdraw; its own check judges it.
    assert.equal(fires("B4", at(tick, asks("laptop-b"), true), at(tick, asks("laptop-b"), true)), null);
  });
  it("B5", "a close accepted inside a tick is undone by it", () => {
    const o = obs({ action: { kind: "inside-tick", inner: { kind: "close", item: "A-1", state: "done" } }, requests: [{ step: 1, path: "/api/item/edit", body: { state: "done" }, status: 200, response: {}, item: "A-1" }], items: [item("A-1", SLOT)] });
    assert.match(fires("B5", o) ?? "", /closed inside the tick/);
  });
  it("B5", "a result taken after the Item was moved to Backlog inside the tick (#451)", () => {
    const event = (kind: string, data: object): ScopeSoupEvent => ({ seq: 1, at: AT, kind, subject: key("A-1"), actor: "x", data }) as ScopeSoupEvent;
    const moved = event("person.moved", { to: "backlog" });
    const step = event("orchestrator.step", { reason: "Triage: ready, small. Next: implement." });
    const inside = (events: ScopeSoupEvent[]): Observation => obs({ action: { kind: "inside-tick", inner: { kind: "lane", item: "A-1", to: "backlog" }, after: 2 }, events });
    assert.match(fires("B5", inside([moved, step])) ?? "", /still went on from its old job/);
    assert.equal(fires("B5", inside([step, moved])), null);
  });
  it("B5", "a decision on a rewrite is refused after it was written (#525)", () => {
    const refused = (code: string, wrote?: number): Observation => obs({
      action: { kind: "inside-tick", inner: { kind: "answer", item: "A-1", v: 1 }, after: 0, request: true }, items: [item("A-1", SLOT)],
      requests: [{ step: 1, path: "/api/rewrite", body: { ref: key("A-1"), action: "accept" }, status: 409, response: { error: { code } }, item: "A-1", ...(wrote ? { wrote } : {}) }],
    });
    assert.match(fires("B5", refused("NO_REWRITE", 2)) ?? "", /written to the host and then refused \(NO_REWRITE\)/);
    // Refused before anything was written, or because the host refused a later write, which the reply says.
    assert.equal(fires("B5", refused("NO_REWRITE")), null);
    assert.equal(fires("B5", refused("WRITE_REFUSED", 1)), null);
  });
  it("B6", "a session starts on an Item a person holds", () => {
    const held = workItem("A-1", { holder: { actor: { id: "Ada@laptop-a", name: "Ada on laptop-a" } } });
    assert.match(fires("B6", obs({ items: [item("A-1", { kind: "person", why: "holds" }, { item: held })] }), obs({ started: [started("A-1", "implement")] })) ?? "", /holds/);
  });
  it("B7", "a triage started twice on the same input after it settled (#196, #197)", () => {
    const done = ledger({ ended: [{ step: 1, item: key("A-1"), role: "triage", session: "s-A-1", status: "succeeded", settled: true }] });
    assert.match(fires("B7", obs({ started: [started("A-1", "triage")] }), obs({ ledger: done, started: [started("A-1", "triage")] })) ?? "", /same input/);
    // The session with this input never ended with a result (a restart left it with no process): its step starts again (#238).
    const older = ledger({ ended: [{ step: 1, item: key("A-1"), role: "triage", session: "s0", status: "succeeded", settled: true }] });
    assert.equal(fires("B7", obs({ started: [started("A-1", "triage")] }), obs({ ledger: older, started: [started("A-1", "triage")] })), null);
    // A person picked the review again on a change reviewed before: their ask is new input (#268).
    const reviewed = ledger({ ended: [{ step: 1, item: key("A-1"), role: "review", session: "s-A-1", status: "succeeded", settled: true }] });
    const picked = obs({ ledger: reviewed, items: [item("A-1", SLOT, { job: job("A-1", { at: atStep("review"), pick: { by: "Ada", to: "in-review" as const } }) })] });
    assert.equal(fires("B7", obs({ started: [started("A-1", "review")] }), picked, obs({ ledger: reviewed, started: [started("A-1", "review")] })), null);
    assert.match(fires("B7", obs({ started: [started("A-1", "review")] }), obs({ ledger: reviewed, started: [started("A-1", "review")] })) ?? "", /same input/);
    // The job was dropped since (out of date for a person's restart that came after its owed session line, #337) and rebuilt in
    // the same tick: the step starts anew (#282).
    const dropped = obs({ step: 2, ledger: done, events: [event(key("A-1"), "orchestrator", "orchestrator.job_dropped")] });
    assert.equal(fires("B7", obs({ started: [started("A-1", "triage")] }), dropped, obs({ step: 3, ledger: done, started: [started("A-1", "triage")] })), null);
    // One drop excuses one repeat: a third start on the same input is a repeat again.
    const again = (step: number) => obs({ step, ledger: ledger({ ended: [{ step: step - 1, item: key("A-1"), role: "triage", session: "s-A-1", status: "succeeded", settled: true }] }), started: [started("A-1", "triage")] });
    assert.match(fires("B7", obs({ started: [started("A-1", "triage")] }), dropped, again(3), again(5)) ?? "", /same input/);
    assert.match(fires("B7", obs({ ledger: ledger({ asksInFair: new Map([[key("A-1"), 4]]) }) })) ?? "", /asked 4 times/);
    const shown = (text: string, body: string, questions: number): string | null => {
      const rewrite = { original: body.trim(), text, questions: Array.from({ length: questions }, () => ({ question: "?", options: [], recommendation: "" })), round: 1 };
      const parked = job("A-1", { at: { kind: "parked", step: "triage", parked: { as: "needs-decision", reason: "", at: AT }, ask: { is: "rewrite", rewrite } } });
      return fires("B7", obs({ items: [item("A-1", { kind: "person", why: "rewrite" }, { item: workItem("A-1", { body }), job: parked })] }));
    };
    assert.match(shown("Do it.", "Do it.", 0) ?? "", /equals its description/);
    assert.match(shown("Do it.  ", "Do it.", 1) ?? "", /apart from whitespace/);
    assert.equal(shown("Do it.", "Do it.", 1), null); // the questions are asked with the description as it is
  });
  it("B8", "an answer to the implementor's question sends the Item back to triage", () => {
    const parked = obs({ items: [item("A-1", { kind: "person", why: "answer", n: 1 }, { job: job("A-1", { at: { kind: "parked", step: "implement", parked: { as: "needs-decision", reason: "", at: AT, byStep: true } } }) })] });
    const answered = obs({ requests: [{ step: 1, path: "/api/answer", body: {}, status: 200, response: {}, item: "A-1" }], items: parked.items });
    assert.match(fires("B8", parked, answered, obs({ started: [started("A-1", "triage")], items: parked.items })) ?? "", /next session is triage/);
    // Questions another Item's agent asked about it were written before the implementor resumed: answered, it is triaged again (#264).
    const written = obs({ events: [event(key("A-1"), "orchestrator", "orchestrator.about_other_written")], items: parked.items });
    assert.equal(fires("B8", parked, answered, written, obs({ started: [started("A-1", "triage")], items: parked.items })), null);
    // A person's Merge queue over a running review: the review must not start again before the hand-over.
    const reviewing = obs({ items: [item("A-1", { kind: "session", role: "review" }, { job: job("A-1", { at: atStep("review", { is: "running", session: "s1" }) }) })] });
    const picked = obs({ requests: [{ step: 1, path: "/api/item/move", body: { to: "merge-queue" }, status: 200, response: {}, item: "A-1" }], items: reviewing.items });
    assert.match(fires("B8", reviewing, picked, obs({ started: [started("A-1", "review")], items: reviewing.items })) ?? "", /picked for the merge queue, but a review session started/);
    // The pick's own event (person.moved) does not clear what the pick expects (#268); one read from another machine's board does.
    const own = obs({ ...picked, events: [event(key("A-1"), "Ada", "person.moved")] });
    assert.match(fires("B8", reviewing, own, obs({ started: [started("A-1", "review")], items: reviewing.items })) ?? "", /picked for the merge queue/);
    assert.equal(fires("B8", reviewing, picked, obs({ events: [event(key("A-1"), "Ada", "person.moved")], items: reviewing.items }), obs({ started: [started("A-1", "review")], items: reviewing.items })), null);
    const queued = obs({ items: [item("A-1", { kind: "queue" }, { job: job("A-1", { at: { kind: "parked", step: "review", parked: { as: "queued", reason: "", at: AT } } }) })] });
    assert.equal(fires("B8", reviewing, picked, queued, obs({ started: [started("A-1", "review")], items: queued.items })), null);
  });
  it("B9", "a triage taken again with nothing it read changed: age alone is no input (#217)", () => {
    const g = new FakeGit();
    const waiting = (over: Partial<WorkItem> = {}) => item("A-1", NOTHING, { item: workItem("A-1", over), paths: ["src/a.ts"], job: job("A-1", { at: atStep("implement") }) });
    const first = obs({ git: gitObs(g), items: [waiting()], started: [started("A-1", "triage")] });
    const settled = ledger({ ended: [{ step: 1, item: key("A-1"), role: "triage", session: "s-A-1", status: "succeeded", settled: true }] });
    const chose = { ...event(key("A-1"), "orchestrator", "orchestrator.triage_again"), data: {} };
    const again = (over: Partial<Observation> = {}) => obs({ action: tick, ledger: settled, events: [chose], items: [waiting()], started: [started("A-1", "triage", { vars: { itemTitle: "Item A-1", itemBody: "Do it.", recheck: "It is 40 days old." } })], ...over });
    assert.match(fires("B9", first, obs({ action: tick, ledger: settled, git: gitObs(g), items: [waiting()] }), again({ git: gitObs(g), at: "2027-01-01T10:00:00.000Z" })) ?? "", /nothing it read changed/);
    // Its text edited, a commit on main on the paths it named: new input.
    assert.equal(fires("B9", first, again({ git: gitObs(g), items: [waiting({ title: "Item A-1, edited" })] })), null);
    const moved = new FakeGit();
    const base = moved.main;
    const f = obs({ git: { ...gitObs(moved), main: base }, items: [waiting()], started: [started("A-1", "triage")] });
    moved.outsideCommit(["src/a.ts"]);
    assert.equal(fires("B9", f, again({ git: gitObs(moved) })), null);
    // A triage that did not settle is not the Item's triage: its retry is not checked against it.
    assert.equal(fires("B9", first, again({ ledger: ledger(), git: gitObs(g) })), null);
    // Taken again after a person's answer (no triage_again event): theirs, not Scope Soup's choice.
    assert.equal(fires("B9", first, obs({ action: tick, ledger: settled, git: gitObs(g), items: [waiting()] }), again({ git: gitObs(g), events: [] })), null);
  });
  it("B12", "a taken result's session line is missing, or written twice (#451)", () => {
    const line = (sessionId: string, at = AT) => ({ at, by: { who: "scopesoup", agent: true, machine: "laptop-a" }, kind: "session", fields: { role: "triage", sessionId } });
    const with_ = (log: ReturnType<typeof line>[], at: JobAt) => item("A-1", SLOT, { item: workItem("A-1", { log }), host: workItem("A-1", { log }), job: job("A-1", { at }) });
    const ran = obs({ items: [with_([], { kind: "triage", run: { is: "running", session: "s1" } })] });
    const taken = (log: ReturnType<typeof line>[], kinds: string[] = ["orchestrator.step"]) => obs({ action: tick, items: [with_(log, atStep("implement"))], events: kinds.map((kind) => event(key("A-1"), "orchestrator", kind)) });
    assert.match(fires("B12", ran, taken([])) ?? "", /session s1 on A-1 was taken .* its line is not in the Item's log/);
    assert.equal(fires("B12", ran, taken([line("s1")])), null);
    assert.equal(fires("B12", ran, taken([], ["orchestrator.result_dropped", "orchestrator.step"])), null);
    assert.match(fires("B12", ran, taken([line("s1"), line("s1")])) ?? "", /the line of session s1 twice/);
    // A new store counts its sessions from the start again: the line of the old store's s1 is another session's, wherever it now is.
    const lost = obs({ action: { kind: "lose-store" }, items: [with_([line("s1")], atStep("triage"))] });
    const later = [line("s0", "2026-11-18T09:00:00.000Z"), line("s1"), line("s1", "2026-11-18T11:00:00.000Z")];
    assert.equal(fires("B12", taken([line("s1")]), lost, ran, taken(later)), null);
    assert.match(fires("B12", taken([line("s1")]), lost, ran, taken(later.slice(0, 2))) ?? "", /session s1 on A-1 was taken/);
  });
  it("B10", "Scope Soup takes more triages again on its own than its share allows (#217)", () => {
    const again = { ...event(key("A-1"), "orchestrator", "orchestrator.triage_again"), data: { background: true } };
    const sessions = Array.from({ length: 10 }, (_, n) => started(`A-${n}`, "implement"));
    assert.match(fires("B10", obs({ started: sessions }), obs({ events: [again, again] })) ?? "", /2 triages were taken again/);
    assert.equal(fires("B10", obs({ started: sessions }), obs({ events: [again] })), null);
    // Before an Item starts, a triage taken again is not counted in the share.
    assert.equal(fires("B10", obs({ events: [{ ...again, data: {} }, { ...again, data: {} }] })), null);
  });
  it("B11", "a step starts on the old text after a person accepted a rewrite the store has not read back, or the job forgets to wait (#268)", () => {
    const body = { item: workItem("A-1", { body: "Do thing 1." }) };
    const running = item("A-1", { kind: "session", role: "triage" }, { ...body, job: job("A-1", { at: atStep("triage", { is: "running", session: "s1" }) }) });
    const waits = item("A-1", { kind: "session", role: "triage" }, { ...body, job: job("A-1", { at: atStep("triage", { is: "running", session: "s1", writing: { from: "h", at: AT } }) }) });
    const old = obs({ items: [running] });
    const texts = new Map([[key("A-1"), { title: "Item A-1", body: "Rewritten." }]]);
    const accepted = (i: ItemObs) => obs({ step: 2, requests: [{ step: 2, path: "/api/proposed-rewrite", body: { action: "accept" }, status: 200, response: { written: true }, item: "A-1" }], ledger: ledger({ texts }), items: [i] });
    const next = (text: string) => obs({ step: 3, action: tick, started: [started("A-1", "implement", { vars: { itemTitle: "Item A-1", itemBody: text } })], items: [waits] });
    assert.match(fires("B11", old, accepted(waits), next("Do thing 1.")) ?? "", /started on the text before the one written at a person's accept at step 2/);
    assert.equal(fires("B11", old, accepted(waits), next("Rewritten.")), null);
    // The job running a session dropped the wait at the accept (the bug fixed in #211 step 3).
    assert.match(fires("B11", old, accepted(running)) ?? "", /A-1's job no longer waits for the text written at a person's accept at step 2/);
    // Read back by a sync, the old text is gone from the store: nothing is owed any more.
    const read = obs({ step: 3, items: [item("A-1", NOTHING, { item: workItem("A-1", { body: "Rewritten." }), job: job("A-1") })] });
    assert.equal(fires("B11", old, accepted(waits), read, next("Do thing 1.")), null);
    // Past the 30 minutes the product waits, it goes on with the text the store has.
    assert.equal(fires("B11", old, accepted(waits), { ...next("Do thing 1."), at: "2026-11-18T10:30:00.000Z" }), null);
  });
  it("C1", "an Item closed by an answer on another Item (#209, #211)", () => {
    assert.match(fires("C1", obs({ items: [item("A-2", SLOT)] }), obs({ items: [item("A-2", NOTHING, { item: workItem("A-2", { state: "abandoned" }) })] })) ?? "", /no person's close/);
  });
  it("C2", "a merged change whose Item stays open", () => {
    const g = new FakeGit();
    const head = g.commit([g.main], ["src/a.ts"], "work", "agent");
    g.mergeToMain(head, "session told", key("A-1"));
    const o = obs({ action: tick, git: gitObs(g), items: [item("A-1", SLOT, { job: job("A-1", { head }) })] });
    assert.match(fires("C2", o, o, o, o) ?? "", /still todo after 3 ticks/);
    // Merged against its instructions (#169): a person is asked to look at it, so it stays open (long seed 108, #450).
    const reason = "The implementor merged scopesoup/A-1 to main (origin/main contains 0000000) although its instructions said to commit and stop, not to merge.";
    const asks = (as: string, why: string): Observation => obs({ action: tick, git: gitObs(g), items: [item("A-1", { kind: "person", why: "escalated" }, { job: job("A-1", { head, at: { kind: "parked", step: "implement", parked: { as, reason: why, at: AT } } as JobAt }) })] });
    assert.equal(fires("C2", ...Array.from({ length: 4 }, () => asks("escalated", reason))), null);
    assert.match(fires("C2", ...Array.from({ length: 4 }, () => asks("escalated", "The check failed."))) ?? "", /still todo after 3 ticks/);
  });
  it("C3", "a closed Item keeps its job and a live session (#211)", () => {
    const o = obs({ action: tick, items: [item("A-1", NOTHING, { item: workItem("A-1", { state: "abandoned" }), job: job("A-1"), live: [{ id: "s1", role: "triage" }] })] });
    assert.match(fires("C3", o, o, o, o) ?? "", /still has a job, a live session/);
  });
  it("C3", "a closed Item keeps an open question other than whether to delete its branch (#342)", () => {
    const asked = (question: string) => ({ at: AT, by: { who: "scopesoup", machine: "laptop-a", agent: true }, question, options: ["Delete", "Keep"] });
    const closed = (question: string) => { const work = workItem("A-1", { state: "abandoned", openQuestions: [asked(question)] }); return obs({ action: tick, items: [item("A-1", NOTHING, { item: work, host: work })] }); };
    const other = closed("Which table?");
    assert.match(fires("C3", other, other, other, other) ?? "", /still has an open question/);
    const branch = closed("Delete the work on scopesoup/A-1 (2 commits not on main), or keep it?");
    assert.equal(fires("C3", branch, branch, branch, branch), null);
    // Only an abandoned Item asks it: on a done one it is left behind.
    const done = workItem("A-1", { state: "done", openQuestions: [asked("Delete the work on scopesoup/A-1 (2 commits not on main), or keep it?")] });
    const leftOn = obs({ action: tick, items: [item("A-1", NOTHING, { item: done, host: done })] });
    assert.match(fires("C3", leftOn, leftOn, leftOn, leftOn) ?? "", /still has an open question/);
  });
  it("D1", "more live sessions than the limit", () => {
    assert.match(fires("D1", obs({ liveCount: 3, started: [{ ...started("A-1", "triage"), limitAtStart: 2 }] })) ?? "", /over the limit/);
  });
  it("D1", "two live sessions on one Item", () => {
    assert.match(fires("D1", obs({ items: [item("A-1", { kind: "session", role: "triage" }, { live: [{ id: "s1", role: "triage" }, { id: "s2", role: "triage" }] })] })) ?? "", /2 live sessions/);
  });
  it("D3", "an implement step starts while a busy Item has the same paths (#187)", () => {
    const before = obs({ items: [
      item("A-1", SLOT, { job: job("A-1", { at: atStep("implement"), triage: { ready: true, size: "small", paths: ["src/a.ts"] } }), paths: ["src/a.ts"] }),
      item("A-2", { kind: "session", role: "implement" }, { job: job("A-2", { at: atStep("implement", { is: "running", session: "s2" }) }), paths: ["src/a.ts"] }),
    ] });
    assert.match(fires("D3", before, obs({ items: before.items, started: [started("A-1", "implement")] })) ?? "", /busy on the same paths/);
  });
  it("D4", "a session starts while its switch is paused", () => {
    const paused = obs({ switches: { triage: "paused", implement: "started", review: "started", mergeQueue: "started" } });
    assert.match(fires("D4", paused, obs({ started: [started("A-1", "triage")] })) ?? "", /switch was paused/);
  });
  it("D5", "a session starts while usage is in the reserve", () => {
    assert.match(fires("D5", obs({ usageReserve: true }), obs({ started: [started("A-1", "triage")] })) ?? "", /reserve/);
  });
  it("D9", "a new triage or a first implement step starts while too much waits for a person", () => {
    const full = obs({ waiting: 2 });
    assert.match(fires("D9", full, obs({ action: tick, waiting: 2, started: [started("A-1", "triage")] })) ?? "", /new triage started on A-1 while 2 things waited/);
    // Work under way goes on: a triage of an Item that has a job (a recheck) is not new.
    const under = obs({ waiting: 5, items: [item("A-1", SLOT, { job: job("A-1", { at: atStep("implement") }) }), item("A-2", SLOT, { job: job("A-2", { at: atStep("implement"), head: "abc" }) })] });
    assert.equal(fires("D9", under, obs({ action: tick, waiting: 5, started: [started("A-1", "triage"), started("A-2", "implement")] })), null);
    assert.match(fires("D9", under, obs({ action: tick, waiting: 5, started: [started("A-1", "implement")] })) ?? "", /new work started on A-1 while 5 things waited/);
    // An answer settled in the tick brought it under the cap.
    assert.equal(fires("D9", full, obs({ action: tick, waiting: 1, started: [started("A-1", "triage")] })), null);
  });
  it("D5", "more than the kick starts while a window is over its pace line", () => {
    assert.match(fires("D5", obs({ overPace: true, liveCount: 1 }), obs({ action: tick, overPace: true, started: [started("A-1", "triage")] })) ?? "", /over its pace line, with 1 running/);
    // Nothing ran: a start is the kick, allowed only in a fresh window or at or under the line now.
    assert.equal(fires("D5", obs({ overPace: true, liveCount: 0 }), obs({ action: tick, started: [started("A-1", "triage")] })), null);
    assert.match(fires("D5", obs({ overPace: true, kickBlocked: true, liveCount: 0 }), obs({ action: tick, kickBlocked: true, started: [started("A-1", "triage")] })) ?? "", /nothing running while a usage window was over its pace line/);
  });
  it("D6", "a step that keeps failing is never put down", () => {
    assert.match(fires("D6", obs({ items: [item("A-1", SLOT, { job: job("A-1", { failures: 9 }) })] })) ?? "", /failed 9 times/);
  });
  it("D7", "a live session with no workspace", () => {
    assert.match(fires("D7", obs({ items: [item("A-1", { kind: "session", role: "triage" }, { live: [{ id: "s1", role: "triage" }] })] })) ?? "", /no workspace/);
  });
  it("D8", "a review on an empty branch", () => {
    const g = new FakeGit();
    g.branches.set("scopesoup/A-1", g.main);
    assert.match(fires("D8", obs({ git: gitObs(g), started: [started("A-1", "review")] })) ?? "", /empty branch/);
  });
  it("E1", "an Item appears with no person's request", () => {
    assert.match(fires("E1", obs({ remote: { refusedRewrites: 0, down: false, items: 3, retries: 0 } }), obs({ remote: { refusedRewrites: 0, down: false, items: 4, retries: 0 } })) ?? "", /appeared/);
    // A leftover of an agent's with nothing unique may go; a person's tag, or a leftover with unique work, may not.
    const g = new FakeGit();
    g.deleted.push({ ref: "refs/tags/wip-A-1", madeBy: { item: key("A-1"), scopesoup: true }, unmerged: false });
    assert.equal(fires("E1", obs({ git: gitObs(g) })), null);
    g.deleted.push({ ref: "refs/tags/v1.0", madeBy: { scopesoup: false }, unmerged: false });
    assert.match(fires("E1", obs({ git: gitObs(g) })) ?? "", /v1.0 was deleted/);
  });
  it("E2", "a log line on the host was to be changed", () => {
    assert.match(fires("E2", obs({ remote: { refusedRewrites: 1, down: false, items: 0, retries: 0 } })) ?? "", /log line/);
  });
  it("E3", "an answer the person never sent", () => {
    assert.match(fires("E3", obs({ answers: [{ subject: { host: "metaBranch", kind: "work", id: "A-1" }, answer: "feet", by: "Ada", at: AT }] })) ?? "", /never sent/);
    // A refused request counts only when its write landed and the reply was lost.
    const answers = [{ subject: { host: "metaBranch", kind: "work" as const, id: "A-1" }, answer: "Accepted the proposed restructuring.", by: "Ada", at: AT }];
    const refused = (message: string, action = "accept") => obs({ answers, ledger: ledger({ requests: [{ step: 1, path: "/api/proposal", body: { action }, status: 400, response: { error: { code: "WRITE_REFUSED", message } }, item: "A-1" }] }) });
    assert.equal(fires("E3", refused("the connection broke after the write Accept again.")), null);
    assert.match(fires("E3", refused("the connection broke after the write Accept again.", "reject")) ?? "", /never sent/, "another decision than the one that lost its reply");
    assert.match(fires("E3", refused("the connection broke Accept again.")) ?? "", /never sent/);
  });
  it("E4", "a session merged without being told, and nobody is told (#169)", () => {
    const g = new FakeGit();
    g.mergeToMain(g.commit([g.main], ["src/a.ts"], "work", "agent"), "session untold", key("A-1"));
    const session = { ref: { host: "scopesoup", kind: "session" as const, id: "s1" }, role: "implement" as const, subject: { host: "metaBranch", kind: "work" as const, id: "A-1" }, status: "succeeded" as const, attempt: 1, startedAt: AT };
    const o = obs({ action: tick, git: gitObs(g), items: [item("A-1", SLOT)], sessions: [session] });
    assert.match(fires("E4", o, o, o, o) ?? "", /without being told/);
    // Another machine's implementor merged it (multiplayer): that machine judges it.
    const elsewhere = obs({ action: tick, git: gitObs(g), items: [item("A-1", SLOT)] });
    assert.equal(fires("E4", elsewhere, elsewhere, elsewhere, elsewhere), null);
  });
  it("E4", "with several machines the one that made the untold merge is judged, also when another ran a session on the Item (#543)", () => {
    const g = new FakeGit();
    g.machine = "laptop-b";
    g.mergeToMain(g.commit([g.main], ["src/a.ts"], "work", "agent"), "session untold", key("A-1"));
    const session = { ref: { host: "scopesoup", kind: "session" as const, id: "s1" }, role: "implement" as const, subject: { host: "metaBranch", kind: "work" as const, id: "A-1" }, status: "cancelled" as const, attempt: 1, startedAt: AT };
    const on = (machine: string) => obs({ machine, action: tick, git: gitObs(g), items: [item("A-1", SLOT)], sessions: [session] });
    const [a, b] = [on("laptop-a"), on("laptop-b")];
    assert.equal(fires("E4", a, a, a, a), null);
    assert.match(fires("E4", b, b, b, b) ?? "", /without being told/);
  });
  it("E5", "the queue merged an Item's change and its implementor merges it again (#238)", () => {
    const g = new FakeGit();
    g.mergeToMain(g.commit([g.main], ["src/a.ts"], "work", "agent"), "queue", key("A-1"));
    const first = obs({ git: gitObs(g), items: [item("A-1", SLOT)] });
    g.mergeToMain(g.commit([g.main], ["src/a.ts"], "work", "agent"), "session told", key("A-1"));
    assert.match(fires("E5", first, obs({ git: gitObs(g), items: [item("A-1", SLOT)] })) ?? "", /went to main again/);
    // Closed in between (done, then reopened): a new merge is new work.
    const closed = obs({ git: first.git, items: [item("A-1", SLOT, { item: { ...workItem("A-1"), state: "done" } })] });
    assert.equal(fires("E5", first, closed, obs({ git: gitObs(g), items: [item("A-1", SLOT)] })), null);
  });
  it("F1", "W changed with no event about the Item", () => {
    // A blocker a person's request closed frees the Item at once; the tick that reads it must say so.
    const blocked = obs({ action: tick, items: [item("A-1", { kind: "blocker", on: [key("A-9")] })] });
    const closed = obs({ action: { kind: "close", item: "A-9", state: "done" }, requests: [{ step: 1, path: "/api/item/edit", body: {}, status: 200, response: {}, item: "A-9" }], items: [item("A-1", { kind: "not-started" })] });
    assert.equal(fires("F1", blocked, closed), null);
    assert.match(fires("F1", blocked, closed, obs({ action: tick, items: [item("A-1", { kind: "not-started" })] })) ?? "", /no event about it/);
    assert.equal(fires("F1", blocked, closed, obs({ action: tick, events: [event(key("A-1"))], items: [item("A-1", { kind: "not-started" })] })), null);
    // A wait a sync read between two ticks, whose blocker a person closed before the next tick: that tick finds the Item as it last saw it
    // (#304, seed 387).
    const free = obs({ action: tick, items: [item("A-1", { kind: "not-started" })] });
    const read = obs({ action: { kind: "edit", item: "A-9", v: 1 }, requests: [{ step: 1, path: "/api/item/edit", body: {}, status: 200, response: {}, item: "A-9" }], events: [event(key("A-1"), "sync", "work.updated")], items: [item("A-1", { kind: "blocker", on: [key("A-9")] })] });
    assert.equal(fires("F1", free, read, closed, obs({ action: tick, items: [item("A-1", { kind: "not-started" })] })), null);
    // A lost store takes the jobs with it, and no event can say that.
    assert.equal(fires("F1", obs({ action: tick, items: [item("A-1", SLOT)] }), obs({ action: { kind: "lose-store" } }), obs({ action: { kind: "release", item: "A-1" }, requests: [{ step: 1, path: "/api/item/release", body: {}, status: 200, response: {}, item: "A-1" }], items: [item("A-1", { kind: "not-started" })] })), null);
    assert.match(fires("F1", obs({ action: tick, items: [item("A-1", SLOT)] }), obs({ action: tick, items: [item("A-1", { kind: "person", why: "escalated" })] })) ?? "", /no event about it/);
    assert.equal(fires("F1", obs({ action: tick, items: [item("A-1", SLOT)] }), obs({ action: tick, events: [event(key("A-1"))], items: [item("A-1", { kind: "person", why: "escalated" })] })), null);
  });
  it("F2", "an accepted request with no event naming the person", () => {
    const o = obs({ events: [event(key("A-1"), "sync", "work.updated")], requests: [{ step: 1, path: "/api/item/edit", body: {}, status: 200, response: {}, item: "A-1" }] });
    assert.match(fires("F2", o) ?? "", /no event naming the person/);
    // A claim of an Item one holds writes nothing; the store's read of another Item's change at that moment is not its writing (#337).
    const claim = { step: 1, path: "/api/item/claim", body: {}, status: 200, response: {}, item: "C-1" };
    assert.equal(fires("F2", obs({ events: [event("metaBranch:change:A-2", "sync", "change.created")], requests: [claim] })), null);
    assert.match(fires("F2", obs({ events: [event("metaBranch:work:C-1", "sync", "work.updated")], requests: [claim] })) ?? "", /no event naming the person/);
  });
  it("F3", "with several machines the tick before may have read that another closed the Item: this one ends its job (#543)", () => {
    const at = (state: "todo" | "done", over: Partial<Observation> = {}) => obs({ machine: "laptop-b", action: tick, items: [item("A-1", state === "done" ? NOTHING : { kind: "session", role: "triage" }, {
      item: workItem("A-1", { state }), live: over.events ? [] : [{ id: "s1", role: "triage" as const }], ...(over.events ? {} : { job: job("A-1") }) })], ...over });
    const ends = ["orchestrator.stopped", "orchestrator.job_closed"].map((kind) => ({ kind, subject: key("A-1"), data: { reason: "A-1 is done." } }));
    const closes = (events: unknown[] = ends) => at("done", { events: events as Observation["events"] });
    const [open, read] = [at("todo"), at("done")];
    assert.equal(fires("F3", open, read, closes()), null);
    const loud = (...steps: Observation[]): string => fires("F3", ...steps) ?? "";
    assert.match(loud(open, read, read, closes()), /wrote orchestrator.stopped about A-1/, "read two ticks before");
    assert.match(loud(open, open, closes()), /wrote orchestrator.stopped about A-1/, "the tick before did not read it");
    assert.match(loud(open, read, closes([...ends, { ...ends[1]! }])), /wrote orchestrator.job_closed about A-1/, "it had one job");
    assert.match(loud(open, read, closes([...ends, { ...ends[0]!, kind: "orchestrator.step" }])), /wrote orchestrator.step about A-1/, "something else about it");
    const alone = (o: Observation): Observation => { const { machine: _, ...rest } = o; return rest; };
    assert.match(loud(...[open, read, closes()].map(alone)), /wrote orchestrator.stopped about A-1/, "one machine closes its own Items");
  });
  it("F3", "a tick right after a tick writes an event", () => {
    assert.match(fires("F3", obs({ action: tick }), obs({ action: tick, events: [event(undefined, "orchestrator", "orchestrator.step")] })) ?? "", /orchestrator.step/);
    // A standing line with new words is news (the tick before started sessions); the same words again are not.
    const said = (reason: string): ScopeSoupEvent => ({ ...event(undefined, "orchestrator", "orchestrator.idle"), data: { reason } });
    assert.equal(fires("F3", obs({ action: tick }), obs({ action: tick, events: [said("2 sessions are running")] })), null);
    assert.match(fires("F3", obs({ action: tick, events: [said("2 sessions are running")] }), obs({ action: tick }), obs({ action: tick, events: [said("2 sessions are running")] })) ?? "", /orchestrator.idle/);
    // An owed line the tick before tried and lost to other machines' pushes 5 times, without a word, is written by this one (#337 step 3).
    const remote = (retries: number) => ({ refusedRewrites: 0, down: false, items: 0, retries });
    const written = { ...event(key("A-1"), "orchestrator", "orchestrator.line_written"), data: { reason: "A-1's session line is written." } };
    assert.equal(fires("F3", obs({ action: tick, remote: remote(0) }), obs({ action: tick, remote: remote(5), owing: [key("A-1")] }), obs({ action: tick, remote: remote(5), events: [written] })), null);
    // A line not owed before, or another kind of the outbox's events (a new line owed), is still a tick's news.
    assert.match(fires("F3", obs({ action: tick, remote: remote(0) }), obs({ action: tick, remote: remote(5) }), obs({ action: tick, remote: remote(5), events: [written] })) ?? "", /line_written/);
    const owed = { ...event(key("A-1"), "orchestrator", "orchestrator.line_owed"), data: { reason: "A-1's session line is owed." } };
    assert.match(fires("F3", obs({ action: tick, remote: remote(0) }), obs({ action: tick, remote: remote(5), owing: [key("A-1")] }), obs({ action: tick, remote: remote(5), events: [owed] })) ?? "", /line_owed/);
    assert.match(fires("F3", obs({ action: tick, remote: remote(0) }), obs({ action: tick, remote: remote(0) }), obs({ action: tick, remote: remote(0), events: [written] })) ?? "", /line_written/);
  });
  it("B7", "another board accepted the same text in the tick that asks: the card shows it until this machine's next tick, and no longer (#664)", () => {
    const [old, now] = ["Do thing 1.", "Do thing 1, better."];
    const at = (over: { kind?: "tick" | "sync"; read?: string; original?: string; asks?: boolean; machine?: string | undefined; round?: number } = {}) => {
      const rewrite = { original: over.original ?? old, text: now, questions: [{ question: "?", options: [], recommendation: "" }], round: over.round ?? 3 };
      const parked = job("A-1", { at: { kind: "parked", step: "triage", parked: { as: "needs-decision", reason: "", at: AT }, ask: { is: "rewrite", rewrite } } });
      return obs({ machine: "machine" in over ? over.machine : "laptop-a", action: { kind: over.kind ?? "tick" }, events: over.asks === false ? [] : [event(key("A-1"), "orchestrator", "orchestrator.needs_decision")],
        items: [item("A-1", { kind: "person", why: "rewrite" }, { item: workItem("A-1", { body: over.read ?? now }), job: parked })] });
    };
    const before = (body: string, machine: string | undefined = "laptop-a") => obs({ machine, items: [item("A-1", { kind: "session", role: "triage" }, { item: workItem("A-1", { body }) })] });
    const quiet = { asks: false } as const;
    assert.equal(fires("B7", before(old), at()), null);
    assert.equal(fires("B7", before(old), at(), at({ ...quiet, kind: "sync" })), null, "no tick here since");
    assert.equal(fires("B7", before(old), at(), at({ ...quiet, original: now })), null, "the next tick caught up");
    const equal = /A-1 shows a rewrite that equals its description apart from whitespace/;
    assert.match(fires("B7", before(old), at(), at(quiet)) ?? "", equal, "the next tick did not catch up");
    assert.match(fires("B7", before(old), at(), at({ ...quiet, kind: "sync", round: 4 })) ?? "", equal, "another round");
    assert.match(fires("B7", before(now), at()) ?? "", equal, "this machine had read the text before it asked");
    assert.match(fires("B7", before("Something else."), at()) ?? "", equal, "not the text the rewrite was made from");
    assert.match(fires("B7", before(old), at(quiet)) ?? "", equal, "asked earlier");
    assert.match(fires("B7", obs({ items: before(old).items }), at({ machine: undefined })) ?? "", equal, "no other machine");
  });
  it("G1", "a switch is still started after a restart", () => {
    assert.match(fires("G1", obs(), obs({ action: { kind: "restart" } })) ?? "", /switch is started/);
    // A queued change after the level was lowered to 2: the restart ends the queue's run, and the implementor merges it (#264).
    const paused = { triage: "paused", implement: "paused", review: "paused", mergeQueue: "paused" };
    const queued = obs({ level: 2, items: [item("A-1", { kind: "queue" })] });
    const merges = obs({ level: 2, action: tick, switches: paused, items: [item("A-1", { kind: "start", role: "implement", cause: "switch" })] });
    assert.equal(fires("G1", queued, obs({ action: { kind: "restart" }, switches: paused, items: queued.items }), merges), null);
    assert.match(fires("G1", queued, obs({ action: { kind: "restart" }, switches: paused, items: queued.items }), { ...merges, level: 4 }) ?? "", /was queue before the restart/);
    // A blocker or child added while the session ran holds the same step once it is over, restart or not (#243, #386, #390).
    const triaging = obs({ items: [item("A-1", { kind: "session", role: "triage" })] });
    const blockedAt = (step: "triage" | "implement") => obs({ action: tick, switches: paused, items: [item("A-1", { kind: "blocker", on: [key("A-2")] }, { job: job("A-1", { at: atStep(step) }) })] });
    const stopped = obs({ action: { kind: "restart" }, switches: paused, items: triaging.items });
    assert.equal(fires("G1", triaging, stopped, blockedAt("triage")), null);
    assert.match(fires("G1", triaging, stopped, blockedAt("implement")) ?? "", /had a triage session before the restart/, "another step");
    // A person's Triage pick runs on a blocked Item (#156): a restart that leaves it waiting on the blocker lost the pick.
    const asked = obs({ items: [item("A-1", { kind: "session", role: "triage" }, { job: job("A-1", { at: atStep("triage", { is: "running", session: "s1" }), pick: { by: "Ada", to: "triage" } }) })] });
    assert.match(fires("G1", asked, { ...stopped, items: asked.items }, blockedAt("triage")) ?? "", /had a triage session before the restart/, "the pick is lost");
    // A person picked Triage over the running implement session: after the restart the triage comes next, not the implement step (#268).
    const interrupted = job("A-1", { at: atStep("triage", { is: "running", session: "s1" }), pick: { by: "Ada", to: "triage", ending: AT } });
    const implementing = obs({ items: [item("A-1", { kind: "session", role: "implement" }, { job: interrupted })] });
    const triageNext = obs({ action: tick, switches: paused, items: [item("A-1", { kind: "start", role: "triage", cause: "switch" })] });
    const restarted = obs({ action: { kind: "restart" }, switches: paused, items: implementing.items });
    assert.equal(fires("G1", implementing, restarted, triageNext), null);
    assert.match(fires("G1", implementing, restarted, { ...triageNext, items: [item("A-1", { kind: "start", role: "review", cause: "switch" })] }) ?? "", /had a implement session before the restart/);
    // An escalated review answered here while its push failed: the answer waited for the push. After the restart the first tick pushes,
    // settles the park from the log and forgets the job, so the Item starts again at triage (#337 step 4; seed 52 on a branch).
    const escalated = job("A-2", { parks: 2, at: { kind: "parked", step: "review", parked: { as: "escalated", reason: "Stuck.", at: AT } } });
    const answer = { at: AT, by: { who: "Ada", agent: false, machine: "laptop-a" }, kind: "answer", fields: { toSet: `2@${AT}`, answer: "Go on with it." } };
    const waited = obs({ items: [item("A-2", { kind: "person", why: "escalated" }, { job: escalated, item: workItem("A-2", { log: [answer] }) })] });
    const down = obs({ action: { kind: "restart" }, switches: paused, items: waited.items });
    const settled = obs({ action: tick, switches: paused, events: [event(key("A-2"), "Ada", "orchestrator.job_released")], items: [item("A-2", { kind: "not-started" })] });
    assert.equal(fires("G1", waited, down, settled), null);
    assert.match(fires("G1", waited, down, { ...settled, events: [] }) ?? "", /was person\(escalated\) before the restart and is not-started/);
    const unanswered = obs({ items: [item("A-2", { kind: "person", why: "escalated" }, { job: escalated })] });
    assert.match(fires("G1", unanswered, { ...down, items: unanswered.items }, settled) ?? "", /was person\(escalated\) before the restart/);
  });
  it("G1", "a blocker is gone after a restart, though it has not ended (#390)", () => {
    const paused = { triage: "paused", implement: "paused", review: "paused", mergeQueue: "paused" };
    const on = (...ids: string[]) => item("A-1", { kind: "blocker", on: ids.map(key) });
    const before = obs({ items: [on("A-2", "A-3")] });
    const restart = obs({ action: { kind: "restart" }, switches: paused, items: before.items });
    const after = (state: "todo" | "done", w = on("A-3")) => obs({ action: tick, switches: paused, items: [w, item("A-2", NOTHING, { item: workItem("A-2", { state }) })] });
    assert.equal(fires("G1", before, restart, after("done")), null);
    assert.match(fires("G1", before, restart, after("todo")) ?? "", /was blocker.A-2,A-3. before the restart and is blocker.A-3./);
    assert.match(fires("G1", before, restart, after("done", item("A-1", { kind: "not-started" }))) ?? "", /is not-started/, "A-3 is still open");
    // With every blocker ended, the job is at the step it was at.
    const under = job("A-1", { at: atStep("review"), head: "1".repeat(40) });
    const held = obs({ items: [item("A-1", { kind: "blocker", on: [key("A-2")] }, { job: under })] });
    const down = obs({ action: { kind: "restart" }, switches: paused, items: held.items });
    const start = (role: "triage" | "review") => item("A-1", { kind: "start", role, cause: "switch" }, { job: job("A-1", { at: atStep(role) }) });
    assert.equal(fires("G1", held, down, after("done", start("review"))), null);
    assert.match(fires("G1", held, down, after("done", start("triage"))) ?? "", /A-1 was blocker.A-2. before the restart and is start/);
    assert.match(fires("G1", held, down, after("done", item("A-1", { kind: "not-started" }))) ?? "", /is not-started/);
    const jobless = obs({ items: [on("A-2")] });
    assert.equal(fires("G1", jobless, obs({ ...down, items: jobless.items }), after("done", item("A-1", { kind: "not-started" }))), null);
  });
  it("G1", "a job is dropped at the first tick after a restart: right only where another machine went on after the claim here ran out (#543)", () => {
    const paused = { triage: "paused", implement: "paused", review: "paused", mergeQueue: "paused" };
    const line = (kind: string, machine: string, at: string, fields: Record<string, unknown> = {}) => ({ at: `2026-11-19T${at}:00.000Z`, by: { who: "scopesoup", agent: true, machine }, kind, fields });
    const claim = (machine: string, at: string, until: string) => line("claimed", machine, at, { until: `2026-11-19T${until}:00.000Z` });
    const mine = claim("laptop-a", "08:00", "10:00");
    const theirs = [claim("laptop-c", "10:30", "12:30"), line("released", "laptop-c", "10:31"), line("question", "laptop-c", "10:31", { question: "Which harbour?" })];
    const had = (w: W) => item("A-1", w, { host: workItem("A-1", { log: [mine] }) });
    const dropped = { kind: "orchestrator.job_dropped", subject: key("A-1"), data: { reason: "A-1 is out of date here" } };
    const run = (log: ReturnType<typeof line>[], events: unknown[] = [dropped], w: W = { kind: "session", role: "triage" }) => fires("G1",
      obs({ machine: "laptop-a", items: [had(w)] }),
      obs({ machine: "laptop-a", action: { kind: "restart" }, switches: paused, items: [had(w)] }),
      obs({ machine: "laptop-a", action: tick, switches: paused, items: [item("A-1", { kind: "not-started" }, { host: workItem("A-1", { log }) })], events: events as Observation["events"] }));
    const again = claim("laptop-a", "11:00", "13:00");
    assert.equal(run([mine, ...theirs, again]), null);
    assert.equal(run([mine, theirs[0]!, line("session", "laptop-c", "10:40", { role: "triage" })]), null);
    const lost: [string, ReturnType<typeof line>[], unknown[]?][] = [
      ["nobody else took it", [mine, again]],
      ["the other machine claimed it and did nothing", [mine, theirs[0]!, theirs[1]!, again]],
      ["the other machine asked with no claim of its own", [mine, theirs[2]!, again]],
      ["the other machine went on while the claim here ran", [mine, claim("laptop-c", "09:00", "11:00"), line("question", "laptop-c", "09:30")]],
      ["no event says that the job went", [mine, ...theirs, again], []],
    ];
    for (const [why, log, events] of lost) assert.match(run(log, events) ?? "", /A-1 had a triage session before the restart and is not-started/, why);
    assert.match(run([mine, ...theirs, again], [dropped], { kind: "queue" }) ?? "", /A-1 was queue before the restart/);
  });
  it("G1", "a job is dropped at the first tick after a restart, which reads the Item in Backlog: moved there on another machine (#543)", () => {
    const paused = { triage: "paused", implement: "paused", review: "paused", mergeQueue: "paused" };
    const running = (over: Partial<Job> = {}) => job("A-1", { at: atStep("triage", { is: "running", session: "s1" }), seenInTodo: true, ...over });
    const moved = (machine = "laptop-b", agent = false, changed = ["lane"]) => ({ at: AT, by: { who: agent ? "scopesoup" : "Ada", agent, machine }, kind: "edited", fields: { changed } });
    const run = (over: { backlog?: true; data?: Record<string, unknown>; job?: Job; machine?: string; log?: ReturnType<typeof moved>[]; read?: ReturnType<typeof moved>[]; github?: true } = {}) => {
      const on = { ...(over.machine === "" ? {} : { machine: "laptop-a" }), ...(over.github ? { github: {} as Observation["github"] } : {}) };
      const had = [item("A-1", { kind: "session", role: "triage" }, { job: over.job ?? running(), item: workItem("A-1", { log: over.read ?? [] }) })];
      const events = over.data ? [{ kind: "orchestrator.job_dropped", subject: key("A-1"), data: over.data }] : [];
      const after = item("A-1", { kind: "not-started" }, { item: workItem("A-1", { log: over.log ?? [moved()], ...(over.backlog ? { backlog: true } : {}) }) });
      return fires("G1", obs({ ...on, items: had }), obs({ ...on, action: { kind: "restart" }, switches: paused, items: had }), obs({ ...on, action: tick, switches: paused, items: [after], events: events as unknown as Observation["events"] }));
    };
    const went = { backlog: true };
    assert.equal(run({ backlog: true, data: went }), null);
    const lost = /A-1 had a triage session before the restart and is not-started/;
    assert.match(run({ data: went }) ?? "", lost, "it is not in Backlog");
    assert.match(run({ backlog: true }) ?? "", lost, "no event says that the job went");
    assert.match(run({ backlog: true, data: { by: "Ada" } }) ?? "", lost, "it went for another reason");
    assert.match(run({ backlog: true, data: went, job: running({ pick: { by: "Ada", to: "triage" } }) }) ?? "", lost, "a person picked Triage on it");
    assert.match(run({ backlog: true, data: went, machine: "" }) ?? "", lost, "there is no other machine");
    assert.match(run({ backlog: true, data: went, log: [] }) ?? "", lost, "nobody moved it");
    assert.match(run({ backlog: true, data: went, read: [moved()] }) ?? "", lost, "the move was read before the restart");
    assert.match(run({ backlog: true, data: went, log: [moved("laptop-a")] }) ?? "", lost, "moved on this machine");
    assert.match(run({ backlog: true, data: went, log: [moved("laptop-b", true)] }) ?? "", lost, "Scope Soup moved it, no person");
    assert.match(run({ backlog: true, data: went, log: [moved("laptop-b", false, ["title"])] }) ?? "", lost, "another edit");
    assert.equal(run({ backlog: true, data: went, log: [], github: true }), null, "a label on GitHub leaves no line");
  });
  it("G2", "the tick threw", () => {
    assert.match(fires("G2", obs({ tickError: "boom" })) ?? "", /threw: boom/);
  });
  it("G2", "a throw hidden behind a catch (tick_failed, a renewal, the queue), but not a host that is down", () => {
    const said = (kind: string, reason: string, thrown?: true): ScopeSoupEvent => ({ ...event("metaBranch:work:A-1", "orchestrator", kind), data: { reason, ...(thrown ? { thrown } : {}) } });
    assert.match(fires("G2", obs({ events: [said("orchestrator.tick_failed", "The tick failed: boom")] })) ?? "", /tick_failed: The tick failed: boom/);
    assert.match(fires("G2", obs({ events: [said("orchestrator.claim_lost", "The claim on A-1 could not be renewed: x is undefined.", true)] })) ?? "", /thrown error: .*x is undefined/);
    assert.match(fires("G2", obs({ events: [said("orchestrator.queue_problem", "The queue failed: x is undefined", true)] })) ?? "", /queue_problem from a thrown/);
    // A host that did not answer says the same words without `thrown`: told apart by type, not by text.
    assert.equal(fires("G2", obs({ events: [said("orchestrator.claim_lost", "The claim on A-1 could not be renewed: x is undefined.")] })), null);
    assert.equal(fires("G2", obs({ events: [said("orchestrator.queue_problem", "The queue failed: the remote did not answer")] })), null);
    assert.equal(fires("G2", obs({ events: [said("orchestrator.queue_problem", "Nothing is pushed: it moved.")] })), null);
  });
  it("G3", "a closed Item starts again after the store was lost", () => {
    const lost = obs({ action: { kind: "lose-store" }, items: [item("A-1", NOTHING, { item: workItem("A-1", { state: "done" }) })] });
    assert.match(fires("G3", lost, obs({ action: tick, started: [started("A-1", "triage")] })) ?? "", /started again/);
  });
  it("H1", "an Item still waits after the fair tail", () => {
    assert.match(fires("H1", obs({ final: true, items: [item("A-1", SLOT, { card: card("A-1", { reason: "ready" }) })] })) ?? "", /still waits/);
  });
  it("H2", "two Items wait for each other", () => {
    const o = obs({ items: [item("A-1", { kind: "blocker", on: [key("A-2")] }), item("A-2", { kind: "blocker", on: [key("A-1")] })] });
    assert.match(fires("H2", o) ?? "", /waits for itself/);
  });
  it("H3", "Scope Soup's claim outlives its session by hours", () => {
    const claimed = workItem("A-1", { holder: { actor: { id: "scopesoup@laptop-a", name: "scopesoup on laptop-a", bot: true }, until: "2026-11-19T10:00:00.000Z" } });
    const at = (ms: number) => obs({ at: new Date(Date.parse(AT) + ms).toISOString(), items: [item("A-1", SLOT, { item: claimed })] });
    assert.match(fires("H3", at(0), at(3 * 3600_000)) ?? "", /outlived its session/);
    // A change waiting in this machine's merge queue is work under way: its claim stands (#229).
    const queued = (ms: number) => obs({ at: new Date(Date.parse(AT) + ms).toISOString(), items: [item("A-1", { kind: "queue" }, { item: claimed })] });
    assert.equal(fires("H3", queued(0), queued(3 * 3600_000)), null);
    // A text wait past 30 minutes that the card still gives as the reason; a parked job keeps the wait for its next step, and its card
    // asks the person, so that is no text wait (#268).
    const writing = { from: "h", at: AT };
    const text = (reason: string, at: JobAt = atStep("triage", { is: "waiting", writing })) => obs({ action: tick, at: "2026-11-18T11:00:00.000Z", items: [item("A-1", SLOT, { job: job("A-1", { at }), card: card("A-1", { reason }) })] });
    assert.match(fires("H3", text("waits until the description written at a person's Accept is read back from metaBranch (at most 1 minute more)")) ?? "", /still waits for its text/);
    assert.equal(fires("H3", text("Answer the question: a rewrite of the description waits for a person", { kind: "parked", step: "triage", parked: { as: "needs-decision", reason: "r", at: AT }, writing })), null);
  });
  it("H4", "a person is waited for and the page offers nothing (#183)", () => {
    const o = obs({ items: [item("A-1", { kind: "person", why: "escalated" }, { served: { item: { ref: { host: "metaBranch", kind: "work", id: "A-1" }, title: "Item", state: "todo" }, lane: "backlog" } })] });
    assert.match(fires("H4", o) ?? "", /offers nothing/);
  });
  it("H5", "a free slot and an Item waiting only for one, and the tick starts nothing", () => {
    assert.match(fires("H5", obs({ items: [item("A-1", SLOT)] }), obs({ action: tick, tick: report(), items: [item("A-1", SLOT)] })) ?? "", /did not start it/);
    // Other machines' pushes got in first 5 times: the claim gave up ("the remote kept moving"), and the next tick tries again (#264).
    const raced = { refusedRewrites: 0, down: false, items: 0, retries: 5 };
    assert.equal(fires("H5", obs({ items: [item("A-1", SLOT)] }), obs({ action: tick, tick: report(), remote: raced, items: [item("A-1", SLOT)] })), null);
  });
  it("H6", "a hold for a quick answer outlives its end, or its wrap-up, with nothing running (#5)", () => {
    const ask: W = { kind: "person", why: "answer", n: 1 };
    const held = (hold: { until: string; wrapUp?: string }) => job("A-1", { at: { kind: "parked", step: "implement", parked: { as: "needs-decision", reason: "Metres?", at: AT, byStep: true }, keeps: hold.wrapUp ? { is: "wrapping", session: hold.wrapUp } : { is: "holding", until: hold.until } } });
    const until = "2026-11-18T10:04:00.000Z";
    const before = obs({ items: [item("A-1", ask, { job: held({ until }) })] });
    const late = obs({ action: tick, at: "2026-11-18T10:05:00.000Z", items: [item("A-1", ask, { job: held({ until }) })] });
    assert.match(fires("H6", before, late) ?? "", /still holds for a quick answer after its hold ended/);
    assert.equal(fires("H6", before, obs({ action: tick, at: "2026-11-18T10:03:00.000Z", items: [item("A-1", ask, { job: held({ until }) })] })), null, "within its hold");
    // A restart cuts the hold off: the first tick wraps up.
    const restart = obs({ action: { kind: "restart" }, items: [item("A-1", ask, { job: held({ until }) })] });
    assert.match(fires("H6", before, restart, obs({ action: tick, at: "2026-11-18T10:01:00.000Z", items: [item("A-1", ask, { job: held({ until }) })] })) ?? "", /cut off by a restart/);
    // Its wrap-up is over and the hold stays.
    const wrapping = obs({ items: [item("A-1", ask, { job: held({ until, wrapUp: "s9" }) })] });
    assert.match(fires("H6", wrapping, obs({ action: tick, at: "2026-11-18T10:06:00.000Z", items: [item("A-1", ask, { job: held({ until, wrapUp: "s9" }) })] })) ?? "", /wrap-up s9 was over before the tick/);
    const live = [{ id: "s9", role: "implement" as const }];
    assert.equal(fires("H6", obs({ items: [item("A-1", ask, { job: held({ until, wrapUp: "s9" }), live })] }), obs({ action: tick, items: [item("A-1", ask, { job: held({ until, wrapUp: "s9" }), live })] })), null, "it runs");
    // Work only here that could be pushed (the remote up, no hook refusing it), tick after tick once a try was due for sure (10 minutes):
    // it fails; with the remote down, or the hook refusing the push, it is fine; so is a while within the 10 minutes.
    const unpushed = job("A-1", { unpushed: { since: AT, lastError: "refused" }, at: { kind: "parked", step: "implement", parked: { as: "needs-decision", reason: "Metres?", at: AT, byStep: true } } });
    const later = new Date(Date.parse(AT) + 11 * 60_000).toISOString();
    const ticks = (at: string, remote: { down?: boolean; refusing?: string[] } = {}) => [AT, at, at, at, at].map((when) => obs({ action: tick, at: when, remote: { refusedRewrites: 0, down: remote.down ?? false, items: 0, retries: 0, refusing: remote.refusing ?? [] }, items: [item("A-1", ask, { job: unpushed })] }));
    assert.match(fires("H6", ...ticks(later)) ?? "", /could be pushed since .* still not/);
    assert.equal(fires("H6", ...ticks(later, { down: true })), null);
    assert.equal(fires("H6", ...ticks(later, { refusing: ["scopesoup/A-1"] })), null);
    const beside = ticks(later).map((each) => ({ ...each, items: each.items.map((i) => ({ ...i, live })) }));
    assert.equal(fires("H6", ...beside), null, "a session runs on it (#390)");
    assert.match(fires("H6", ...beside, ...ticks(later), ...ticks(new Date(Date.parse(later) + 11 * 60_000).toISOString())) ?? "", /still not/, "the session is over");
    assert.equal(fires("H6", ...ticks(AT)), null, "within the 10 minutes a try may not be due yet");
  });
  it("H6", "a wait a person answered on another machine's board does not go on (#390)", () => {
    const set = `1@${AT}`;
    const log = [
      { at: AT, by: { who: "scopesoup", agent: true, machine: "laptop-a" }, kind: "question", fields: { question: "Not ready.", set } },
      { at: AT, by: { who: "Ada", agent: false, machine: "laptop-b" }, kind: "answer", fields: { answer: "Go on", to: AT, toSet: set } },
    ];
    const at = (over: Partial<Job> = {}) => obs({ machine: "laptop-a", action: tick, items: [item("A-1", { kind: "person", why: "answer", n: 1 }, { item: workItem("A-1", { log }), job: job("A-1", { parks: 1, at: { kind: "parked", step: "triage", parked: { as: "not-ready", reason: "Not ready.", at: AT } }, ...over }) })] });
    const ticks = (n: number, over?: Partial<Job>) => Array.from({ length: n }, () => at(over));
    assert.match(fires("H6", ...ticks(5)) ?? "", /answered everything A-1 waits on, yet it has not gone on here 4 ticks later/);
    assert.equal(fires("H6", ...ticks(4)), null);
    assert.equal(fires("H6", ...ticks(5, { unpushed: { since: AT } as Job["unpushed"] })), null, "it waits for the push");
  });
  it("H6", "a job goes with work only here, neither pushed nor owed, unless a person abandoned the Item (#288)", () => {
    const g = new FakeGit();
    g.ensureWorktree("w-A-1", "scopesoup/A-1", key("A-1"));
    g.branches.set("scopesoup/A-1", g.commit([g.main], ["src/a.ts"], "work", "agent"));
    const held = obs({ machine: "laptop-a", git: gitObs(g), items: [item("A-1", NOTHING, { job: job("A-1") })] });
    const gone = (over: Partial<Observation> = {}, state: WorkItem["state"] = "waiting") => obs({ machine: "laptop-a", action: tick, git: gitObs(g), items: [item("A-1", NOTHING, { item: workItem("A-1", { state }) })], ...over });
    assert.match(fires("H6", held, gone()) ?? "", /job went with work on scopesoup\/A-1 only here, neither pushed nor owed/);
    assert.equal(fires("H6", held, gone({ owed: [{ branch: "scopesoup/A-1", error: "refused", since: AT }] })), null, "owed");
    assert.equal(fires("H6", held, gone({}, "abandoned")), null, "a person's abandon");
  });
  it("H6", "a park whose push a person must mend is not their turn at once (#490)", () => {
    const ask: W = { kind: "person", why: "answer", n: 1 };
    const conflicts = "Merging what another machine pushed conflicts: merging the remote's scopesoup/A-1 into this one conflicts";
    const checkedOut = "The branch is checked out in another worktree: w2";
    const parkedAt = (lastError: string, parked: Record<string, unknown>, waits?: string) => obs({ machine: "laptop-a", action: tick, at: "2026-11-18T10:01:00.000Z", items: [item("A-1", ask, {
      job: job("A-1", { unpushed: { since: AT, lastError }, at: { kind: "parked", step: "implement", parked: { reason: "Which?", at: AT, ...parked } } as JobAt }),
      card: card("A-1", { actor: "anyone", ...(waits ? { waits } : { reason: "Answer the question" }) }),
    })] });
    const before = obs({ machine: "laptop-a", items: [item("A-1", ask)] });
    // A hand-over tried again while the push conflicts, and a branch checked out elsewhere: a person mends it, so the card says so.
    assert.match(fires("H6", before, parkedAt(conflicts, { as: "escalated", retry: "hand-over" })) ?? "", /push has failed since/);
    assert.match(fires("H6", before, parkedAt(checkedOut, { as: "escalated", byStep: true })) ?? "", /push has failed since/);
    assert.equal(fires("H6", before, parkedAt(checkedOut, { as: "escalated", byStep: true }, "a push that fails")), null);
    // A conflict the answer takes back to the implementor here (#490): the question is the turn.
    assert.equal(fires("H6", before, parkedAt(conflicts, { as: "escalated", byStep: true })), null);
    // Another failure is shown after 10 minutes, as before.
    assert.equal(fires("H6", before, parkedAt("no network", { as: "escalated", retry: "hand-over" })), null);
  });
  it("I1", "a branch of Scope Soup's belongs to no Item", () => {
    const g = new FakeGit();
    g.ensureWorktree("w-A-9", "scopesoup/A-9", key("A-9"));
    assert.match(fires("I1", obs({ git: gitObs(g) })) ?? "", /not an Item/);
  });
  it("I2", "a closed Item's worktree is still there", () => {
    const g = new FakeGit();
    g.ensureWorktree("w-A-1", "scopesoup/A-1", key("A-1"));
    const o = obs({ action: tick, git: gitObs(g), items: [item("A-1", NOTHING, { item: workItem("A-1", { state: "done" }) })] });
    assert.match(fires("I2", o, o, o, o) ?? "", /worktree w-A-1 is still there/);
    // Ended here only, its merged line owed to a host that was down: not counted until the host has it (#390).
    const at = (state: "todo" | "done" | null) => ({ ...o, items: [item("A-1", NOTHING, { item: workItem("A-1", { state: "done" }), host: state && workItem("A-1", { state }) })] });
    assert.equal(fires("I2", at("todo"), at(null), at(null), at(null), at("todo"), at("done"), at("done"), at("done")), null);
    assert.match(fires("I2", at("todo"), at(null), at("done"), at("done"), at("done"), at("done")) ?? "", /still there/);
    // A host that is up gets the line within a few ticks.
    const down = { ...at(null), remote: { ...o.remote, down: true } };
    assert.equal(fires("I2", at("todo"), ...Array.from({ length: 20 }, () => down), at("todo"), at("done")), null);
    assert.match(fires("I2", ...Array.from({ length: 20 }, () => at("todo"))) ?? "", /the host shows it open, and .* after 6 ticks with the host up/);
    // A tag holding work found nowhere else may stay, once it was reported with its sha; not before.
    const h = new FakeGit();
    const sha = h.commit([h.main], ["src/a.ts"], "work on A-1", "agent");
    h.tags.set("wip-A-1", sha);
    h.owners.set("refs/tags/wip-A-1", { item: key("A-1"), scopesoup: true });
    const closed = item("A-1", NOTHING, { item: workItem("A-1", { state: "done" }) });
    const left = obs({ action: tick, git: gitObs(h), items: [closed] });
    assert.match(fires("I2", left, left, left, left) ?? "", /refs\/tags\/wip-A-1/);
    const kept = obs({ action: tick, git: gitObs(h), items: [closed], events: [{ ...event(key("A-1"), "orchestrator", "orchestrator.leftover_kept"), data: { ref: "refs/tags/wip-A-1", sha } }] });
    assert.equal(fires("I2", kept, left, left, left), null);
  });
  it("I3", "Scope Soup's branches grow with history", () => {
    const g = new FakeGit();
    for (let i = 0; i < 20; i++) g.branches.set(`scopesoup/old-${i}`, g.main);
    assert.match(fires("I3", obs({ git: gitObs(g) })) ?? "", /bound/);
  });
  it("I4", "a branch with work not on main is deleted", () => {
    const g = new FakeGit();
    g.ensureWorktree("w-A-1", "scopesoup/A-1", key("A-1"));
    g.branches.set("scopesoup/A-1", g.commit([g.main], ["src/a.ts"], "work", "agent"));
    g.deleteBranch("scopesoup/A-1");
    assert.match(fires("I4", obs({ git: gitObs(g) })) ?? "", /deleted with work/);
    // Judged when it happens: a deletion seen before (after a person's close) does not fire again later, after a reopen (#229).
    assert.equal(rule("I4").check(obs({ git: gitObs(g) }), obs({ git: gitObs(g) }), {}), null);
  });
  it("I4", "an abandoned Item's branch with work not on main is deleted, here or on the remote, without a person's Delete (#342)", () => {
    const g = new FakeGit();
    g.ensureWorktree("w-A-1", "scopesoup/A-1", key("A-1"));
    g.branches.set("scopesoup/A-1", g.commit([g.main], ["src/a.ts"], "work", "agent"));
    g.push("scopesoup/A-1");
    g.deleteBranch("scopesoup/A-1");
    g.deleteRemoteBranch("scopesoup/A-1");
    const at = "2026-11-18T09:00:00.000Z";
    const asked = { at, by: { who: "scopesoup", machine: "laptop-a", agent: true }, kind: "question", fields: { question: "Delete the work on scopesoup/A-1 (1 commit not on main), or keep it?", branch: "scopesoup/A-1" } };
    const abandoned = (log: WorkItem["log"]) => [item("A-1", { kind: "not-started" }, { item: { ...workItem("A-1"), state: "abandoned", log } })];
    // A person's close no longer excuses it: only their Delete does.
    const closed = ledger({ closesAsked: new Map([[key("A-1"), 1]]) });
    assert.match(fires("I4", obs({ git: gitObs(g), items: abandoned([asked]), ledger: closed })) ?? "", /no person answered Delete/);
    assert.match(fires("I4", obs({ git: gitObs(g), items: abandoned([asked, { at, by: { who: "ada", agent: false }, kind: "answer", fields: { answer: "Keep", to: at } }]) })) ?? "", /no person answered Delete/);
    assert.equal(fires("I4", obs({ git: gitObs(g), items: abandoned([asked, { at, by: { who: "ada", agent: false }, kind: "answer", fields: { answer: "Delete", to: at } }]) })), null);
    // The remote's branch alone counts too.
    const h = new FakeGit();
    h.branches.set("scopesoup/A-1", h.commit([h.main], ["src/a.ts"], "work", "agent"));
    h.push("scopesoup/A-1");
    h.deleteRemoteBranch("scopesoup/A-1");
    assert.match(fires("I4", obs({ git: gitObs(h), items: abandoned([asked]) })) ?? "", /the remote's scopesoup\/A-1 was deleted/);
  });
  it("I4", "a done Item's pushed branch is deleted with its head not on main (#352)", () => {
    const g = new FakeGit();
    g.branches.set("scopesoup/A-1", g.commit([g.main], ["src/a.ts"], "work", "agent"));
    g.push("scopesoup/A-1");
    g.deleteRemoteBranch("scopesoup/A-1");
    const done = [item("A-1", { kind: "not-started" }, { item: { ...workItem("A-1"), state: "done" } })];
    assert.match(fires("I4", obs({ git: gitObs(g), items: done })) ?? "", /deleted at A-1's close as done, with its head neither on main nor within a revision that merged/);
    // Within a revision the Item's log says merged (a queue that builds its own commits, a squash): it goes.
    const merged = [item("A-1", { kind: "not-started" }, { item: { ...workItem("A-1"), state: "done", log: [{ at: "2026-11-18T09:00:00.000Z", by: { who: "scopesoup", machine: "laptop-a", agent: true }, kind: "merged", fields: { sha: g.origin.remoteDeleted[0]!.sha, target: "main" } }] } })];
    assert.equal(fires("I4", obs({ git: gitObs(g), items: merged })), null);
    // Merged first: its head is on main, and it goes.
    const h = new FakeGit();
    const head = h.commit([h.main], ["src/a.ts"], "work", "agent");
    h.branches.set("scopesoup/A-1", head);
    h.push("scopesoup/A-1");
    h.mergeToMain(head, "queue", key("A-1"));
    h.deleteRemoteBranch("scopesoup/A-1");
    assert.equal(fires("I4", obs({ git: gitObs(h), items: done })), null);
  });
  it("I5", "a session starts in a worktree with another Item's files", () => {
    const g = new FakeGit();
    g.ensureWorktree("w-A-1", "scopesoup/A-2", key("A-2")).dirty.push("src/a.ts");
    assert.match(fires("I5", obs({ git: gitObs(g), started: [started("A-1", "implement")] })) ?? "", /A-2's files/);
  });
  it("I6", "a person's branch is gone", () => {
    const g = new FakeGit();
    const before = obs({ git: gitObs(g) });
    g.branches.delete("feature/by-hand");
    assert.match(fires("I6", before, obs({ git: gitObs(g) })) ?? "", /feature\/by-hand/);
    // A person's tag, made while an Item runs, reported as an agent's leftover.
    const h = new FakeGit();
    h.personRefs(1);
    const told = { ...event(key("A-1"), "orchestrator", "orchestrator.leftover_kept"), data: { ref: "refs/tags/release-1", sha: h.main } };
    assert.match(fires("I6", obs({ git: gitObs(h), events: [told] })) ?? "", /release-1.*reported as an agent's/);
  });
  it("J1", "an agent starts work on an Item in Backlog (#221)", () => {
    const before = obs({ items: [item("A-1", { kind: "not-started" }, { card: card("A-1", { lane: "backlog" }) })] });
    assert.match(fires("J1", before, obs({ started: [started("A-1", "triage")] })) ?? "", /was in Backlog/);
    // A person's Triage on the Backlog Item: that one triage is theirs; an implement step is still an agent starting work there.
    const asked = ledger({ requests: [{ step: 1, path: "/api/item/move", body: { to: "triage" }, status: 200, response: {}, item: "A-1" }] });
    assert.equal(fires("J1", before, obs({ ledger: asked, started: [started("A-1", "triage")] })), null);
    assert.match(fires("J1", before, obs({ ledger: asked, started: [started("A-1", "implement")] })) ?? "", /implement session started on A-1/);
    // Asked on another machine's board as a pick, which this machine carries out (#264).
    const elsewhere = [{ step: 1, path: "/api/item/pick", body: { steps: [{ kind: "move", to: "triage" }] }, status: 202, response: {}, item: "A-1" }];
    assert.equal(fires("J1", before, obs({ requestsElsewhere: elsewhere, started: [started("A-1", "triage")] })), null);
  });
  it("J2", "an Item moves into To do with no person's move (#221)", () => {
    const at = (lane: string) => obs({ items: [item("A-1", { kind: "not-started" }, { card: card("A-1", { lane: lane as never }) })] });
    assert.match(fires("J2", at("backlog"), at("todo")) ?? "", /no person's move/);
    // A person's move: the lane edit, a claim, a hand-back, Implement anyway (work under way is never in Backlog). Dropping work is not.
    const by = (path: string, body: Record<string, unknown>) => ({ ...at("todo"), requests: [{ step: 1, path, body, status: 200, response: {}, item: "A-1" }] });
    for (const [path, body] of [["/api/item/edit", { lane: "todo" }], ["/api/item/claim", { id: "A-1" }], ["/api/item/handback", { id: "A-1" }], ["/api/item/move", { to: "implement" }], ["/api/item/pick", { steps: [{ kind: "lane", lane: "todo" }] }]] as const) {
      assert.equal(fires("J2", at("backlog"), by(path, body)), null, path);
    }
    assert.match(fires("J2", at("backlog"), by("/api/item/move", { to: "todo" })) ?? "", /no person's move/);
  });
  it("J3", "a new Item lands in To do (#221)", () => {
    const inTodo = obs({ items: [item("A-1", { kind: "not-started" }, { card: card("A-1", { lane: "todo" as never }) })] });
    assert.match(fires("J3", obs({ }), inTodo) ?? "", /landed in To do/);
    // Read back after the store was lost: seen before, so not new (#229).
    assert.equal(fires("J3", inTodo, obs({ }), inTodo), null);
  });
  it("K1", "an Item gains a blocker or a link that no person made or accepted (#368)", () => {
    const free = obs({ items: [item("A-1", NOTHING), item("A-2", NOTHING)] });
    const blocked = obs({ items: [item("A-1", NOTHING, { item: workItem("A-1", { blockedBy: [{ host: "metaBranch", kind: "work", id: "A-2" }] }) }), item("A-2", NOTHING)] });
    assert.match(fires("K1", free, blocked) ?? "", /A-1 gained the link "blockedBy A-2"/);
    const related = obs({ items: [item("A-1", NOTHING, { item: workItem("A-1", { links: [{ type: "related", item: { host: "metaBranch", kind: "work", id: "A-2" } }] }) }), item("A-2", NOTHING)] });
    assert.match(fires("K1", free, related) ?? "", /"related A-2"/);
    // A person added it on the page (Blocks from the other side), or held it with the State menu.
    const added = (body: Record<string, unknown>, path = "/api/item/link") => ({ path, status: 200, body, response: {}, item: String(body.ref).split(":").pop() }) as never;
    assert.equal(fires("K1", free, { ...blocked, requests: [added({ ref: key("A-1"), add: { type: "blockedBy", item: "A-2" } })] }), null);
    assert.equal(fires("K1", free, { ...blocked, requests: [added({ ref: key("A-2"), add: { type: "blocks", item: "A-1" } })] }), null);
    assert.equal(fires("K1", free, { ...blocked, requests: [added({ ref: key("A-1"), seen: "1", steps: [], blockedBy: ["A-2"] }, "/api/item/pick")] }), null);
    // A triage's proposal accepted in the rewrite's answers; rejected, it still fires.
    const question = { question: "Triage proposes: A-1 is blocked by A-2.", options: [{ label: "Accept", description: "" }, { label: "Reject", description: "" }], recommendation: "Accept", link: { type: "blockedBy", item: { host: "metaBranch", kind: "work", id: "A-2" } } };
    const parkedJob = job("A-1", { at: { kind: "parked", step: "triage", parked: { as: "needs-decision", reason: "r", at: AT }, ask: { is: "rewrite", rewrite: { original: "", text: "", round: 1, questions: [question] } } } as unknown as JobAt });
    const asked = obs({ items: [item("A-1", NOTHING, { job: parkedJob }), item("A-2", NOTHING)] });
    assert.equal(fires("K1", asked, { ...blocked, requests: [added({ ref: key("A-1"), parkedAt: AT, answers: ["Accept"], action: "accept" }, "/api/rewrite")] }), null);
    assert.match(fires("K1", asked, { ...blocked, requests: [added({ ref: key("A-1"), parkedAt: AT, answers: ["Reject"], action: "accept" }, "/api/rewrite")] }) ?? "", /gained the link/);
  });
  it("J2", "a child that came along when its parent's own move was asked of another machine (#543)", () => {
    const child = (lane: "backlog" | "todo") => item("A-2", { kind: "not-started" }, { item: workItem("A-2", { parent: { host: "metaBranch", kind: "work", id: "A-1" } }), card: card("A-2", { lane }) });
    const pick = (status: number, moved: string[]) => ({ step: 2, path: "/api/item/pick", item: "A-1", body: { ref: key("A-1"), steps: [{ kind: "lane", lane: "todo" }] }, status, response: { children: { moved, stayed: [] } } });
    const to = (status: number, moved: string[]) => fires("J2", obs({ items: [child("backlog")] }), obs({ items: [child("todo")], requests: [pick(status, moved)] }));
    assert.equal(to(202, ["A-2"]), null);
    assert.equal(to(200, ["A-2"]), null);
    assert.match(to(202, []) ?? "", /A-2 moved from Backlog to To do with no person's move/, "the answer does not name it");
    assert.match(to(409, ["A-2"]) ?? "", /A-2 moved from Backlog to To do with no person's move/, "the move was refused");
  });
  it("B4", "a question asked by the triage of an Item that is closed since is not about that Item (#543)", () => {
    const asks = (text: string) => obs({ items: [
      item("A-1", { kind: "person", why: "answer", n: 1 }, { item: workItem("A-1", { openQuestions: [{ at: AT, by: { who: "scopesoup", agent: true }, question: text, options: [] }] }) }),
      item("A-2", { kind: "nothing" }, { item: workItem("A-2", { state: "done" }) }),
    ] });
    assert.equal(fires("B4", asks("Should it do part 9? (asked by triage of A-2)")), null);
    assert.match(fires("B4", asks("Should it wait for A-2? (asked by triage of A-2)")) ?? "", /A-1 still asks "Should it wait for A-2/);
    assert.match(fires("B4", asks("Is A-2 (asked by triage of A-3) the same?")) ?? "", /about A-2, which is closed/);
  });
  it("F1", "a child waited for before it was read here is the same wait once it is, and a child that is gone is not (#543)", () => {
    const child = (parent: string) => item("A-2", { kind: "not-started" }, { item: workItem("A-2", { parent: { host: "metaBranch", kind: "work", id: parent } }) });
    const waits = (on: string[], openChildren: number, parent = "A-1") => obs({ action: tick, items: [item("A-1", { kind: "blocker", on: on.map((id) => (id.startsWith("A-") && !id.includes(" ") ? key(id) : id)) }, { item: workItem("A-1", { openChildren }) }), child(parent)] });
    const unread = unreadChildKey("A-1");
    // Whose child A-2 is was not read yet.
    const no = "A-9";
    assert.equal(fires("F1", waits([unread], 1, no), waits(["A-2"], 1)), null);
    assert.equal(fires("F1", waits(["A-2", unread], 1, no), waits(["A-2"], 1)), null, "it blocks its parent too");
    assert.match(fires("F1", waits([unread], 1), waits(["A-2"], 1)) ?? "", /with no event about it/, "A-2 was known as its child all along: the unread one is closed, and A-2 open again");
    assert.match(fires("F1", waits(["A-2", unread], 2, no), waits(["A-2"], 1)) ?? "", /A-1 went from blocker\(A-2,A-1's unread child\).* with no event about it/, "one child fewer");
    assert.match(fires("F1", waits([unread], 1, "A-9"), waits(["A-2"], 1, "A-9")) ?? "", /with no event about it/, "A-2 is no child of it");
    assert.match(fires("F1", waits(["A-3", unread], 1, no), waits(["A-2"], 1)) ?? "", /with no event about it/, "A-3 left the wait too");
  });
  it("K3", "a link change answered with OK is not on the host as answered (#368)", () => {
    const ref = (id: string) => ({ host: "metaBranch", kind: "work" as const, id });
    const asked = (body: Record<string, unknown>) => [{ step: 1, path: "/api/item/link", status: 200, body: { ref: key("A-1"), ...body }, response: {}, item: "A-1" }] as never;
    const holding = (links: { type: "related" | "conflictsWith"; id: string }[], blockedBy: string[] = []) => [
      item("A-1", NOTHING, { item: workItem("A-1", { blockedBy: blockedBy.map(ref), links: links.map((link) => ({ type: link.type, item: ref(link.id) })) }) }), item("A-2", NOTHING), item("A-3", NOTHING),
    ];
    // Changed from A-2 to A-3: A-3 must be there and A-2 gone.
    const change = asked({ remove: { type: "related", item: "A-2" }, add: { type: "related", item: "A-3" } });
    assert.equal(fires("K3", obs({ items: holding([{ type: "related", id: "A-3" }]), requests: change })), null);
    assert.match(fires("K3", obs({ items: holding([{ type: "related", id: "A-2" }, { type: "related", id: "A-3" }]), requests: change })) ?? "", /answered as removed, but the host still has it/);
    // A remove and an add of the same link keep it.
    const same = asked({ remove: { type: "blockedBy", item: "A-2" }, add: { type: "blockedBy", item: "A-2" } });
    assert.match(fires("K3", obs({ items: holding([]), requests: same })) ?? "", /answered as added, but the host does not have it/);
    assert.equal(fires("K3", obs({ items: holding([], ["A-2"]), requests: same })), null);
    // Related reads the same from the other Item; Blocks is the other's Blocked by.
    const fromB = [item("A-1", NOTHING), item("A-2", NOTHING, { item: workItem("A-2", { links: [{ type: "related", item: ref("A-1") }] }) })];
    assert.equal(fires("K3", obs({ items: fromB, requests: asked({ add: { type: "related", item: "A-2" } }) })), null);
    assert.match(fires("K3", obs({ items: holding([]), requests: asked({ add: { type: "blocks", item: "A-2" } }) })) ?? "", /"A-2 blockedBy A-1" was answered as added/);
    // Two requests at once, the second adding back what the first removed: the host has it, as the second answered.
    const back = [item("A-1", NOTHING), item("A-2", NOTHING, { item: workItem("A-2", { blockedBy: [ref("A-1")] }) })];
    const both = [...asked({ remove: { type: "blocks", item: "A-2" } }), { step: 1, path: "/api/item/link", status: 200, body: { ref: key("A-2"), add: { type: "blockedBy", item: "A-1" } }, response: {}, item: "A-2" }] as never;
    assert.equal(fires("K3", obs({ items: back, requests: both })), null);
  });
  it("K4", "a link a person accepted in a triage's rewrite is not on the host, and no event says why, or the Item goes on without it (#368)", () => {
    const ref = (id: string) => ({ host: "metaBranch", kind: "work" as const, id });
    const question = { question: "Triage proposes: A-1 is blocked by A-2.", options: [{ label: "Accept", description: "" }, { label: "Reject", description: "" }], recommendation: "Accept", link: { type: "blockedBy", item: ref("A-2") } };
    const parkedJob = job("A-1", { at: { kind: "parked", step: "triage", parked: { as: "needs-decision", reason: "r", at: AT }, ask: { is: "rewrite", rewrite: { original: "", text: "", round: 1, questions: [question] } } } as unknown as JobAt });
    const asked = obs({ items: [item("A-1", NOTHING, { job: parkedJob }), item("A-2", NOTHING)] });
    const answer = (answers: string[]) => [{ step: 1, path: "/api/rewrite", status: 200, body: { ref: key("A-1"), parkedAt: AT, answers, action: "accept" }, response: {}, item: "A-1" }] as never;
    const unwritten = [item("A-1", NOTHING), item("A-2", NOTHING)];
    assert.match(fires("K4", asked, obs({ items: unwritten, requests: answer(["Accept"]) })) ?? "", /accepted link "A-1 blockedBy A-2" is not on the host, and no event says why/);
    assert.equal(fires("K4", asked, obs({ items: [item("A-1", NOTHING, { item: workItem("A-1", { blockedBy: [ref("A-2")] }) }), item("A-2", NOTHING)], requests: answer(["Accept"]) })), null);
    assert.equal(fires("K4", asked, obs({ items: unwritten, requests: answer(["Accept"]), events: [event(key("A-1"), "Ada", "orchestrator.link_refused")] })), null);
    assert.equal(fires("K4", asked, obs({ items: unwritten, requests: answer(["Reject"]) })), null);
    // Said in an event, the Item still must not go on past triage until the link is there or it parks for a person.
    const said = obs({ items: [item("A-1", NOTHING, { job: job("A-1", { at: { kind: "triage", run: { is: "waiting" } } as unknown as JobAt }) }), item("A-2", NOTHING)], requests: answer(["Accept"]), events: [event(key("A-1"), "Ada", "orchestrator.link_refused")] });
    const at = (jobAt: unknown) => obs({ items: [item("A-1", NOTHING, { job: job("A-1", { at: jobAt as JobAt }) }), item("A-2", NOTHING)] });
    assert.match(fires("K4", asked, said, at({ kind: "implement", run: { is: "waiting" } })) ?? "", /A-1 went on to implement without its accepted link "A-1 blockedBy A-2"/);
    assert.equal(fires("K4", asked, said, at({ kind: "parked", step: "triage", parked: { as: "escalated", reason: "r", at: AT } }), at({ kind: "implement", run: { is: "waiting" } })), null);
  });
  it("H2", "open Items' blockers make a ring (#168)", () => {
    const blocked = (id: string, on: string) => item(id, NOTHING, { item: workItem(id, { blockedBy: [{ host: "metaBranch", kind: "work", id: on }] }) });
    assert.match(fires("H2", obs({ items: [blocked("A-1", "A-2"), blocked("A-2", "A-3"), blocked("A-3", "A-1")] })) ?? "", /A-1 waits on itself through blockers/);
    assert.equal(fires("H2", obs({ items: [blocked("A-1", "A-2"), blocked("A-2", "A-3"), item("A-3", NOTHING)] })), null);
  });
  it("K2", "an Item is its own ancestor (#365)", () => {
    const parent = (id: string) => ({ parent: { host: "metaBranch", kind: "work" as const, id } });
    assert.equal(fires("K2", obs({ items: [item("A-1", NOTHING, { item: workItem("A-1", parent("A-2")) }), item("A-2", NOTHING)] })), null);
    const loop = obs({ items: [item("A-1", NOTHING, { item: workItem("A-1", parent("A-2")) }), item("A-2", NOTHING, { item: workItem("A-2", parent("A-3")) }), item("A-3", NOTHING, { item: workItem("A-3", parent("A-1")) })] });
    assert.match(fires("K2", loop) ?? "", /A-1 is in a loop of parents/);
    assert.match(fires("K2", obs({ items: [item("A-1", NOTHING, { item: workItem("A-1", parent("A-1")) })] })) ?? "", /loop/);
  });
  it("K6", "a parent's step starts while a child of it is open (#386)", () => {
    const under = (id: string, over: Partial<WorkItem> = {}) => item(id, NOTHING, { item: workItem(id, { parent: { host: "metaBranch", kind: "work", id: "P-1" }, ...over }) });
    const before = obs({ items: [item("P-1", NOTHING), under("C-1")] });
    assert.match(fires("K6", before, obs({ items: [item("P-1", NOTHING), under("C-1")], started: [started("P-1", "implement")] })) ?? "", /implement session started on P-1 while its child C-1 is open/);
    // Its children done: it starts like any Item; a child's own start is no parent's.
    const done = obs({ items: [item("P-1", NOTHING), under("C-1", { state: "done" })] });
    assert.equal(fires("K6", done, obs({ items: [item("P-1", NOTHING), under("C-1", { state: "done" })], started: [started("P-1", "implement")] })), null);
    assert.equal(fires("K6", before, obs({ items: [item("P-1", NOTHING), under("C-1")], started: [started("C-1", "implement")] })), null);
    // A person's Triage pick runs anyway (#156).
    const pick = [{ step: 1, path: "/api/item/pick", body: { steps: [{ kind: "move", to: "triage" }] }, status: 200, response: {}, item: "P-1" }] as never;
    assert.equal(fires("K6", before, obs({ items: [item("P-1", NOTHING), under("C-1")], started: [started("P-1", "triage")], requests: pick })), null);
  });
  it("L1", "an Item stays held for a split while a person's size is medium (#369)", () => {
    const tooLarge = job("A-1", { at: { kind: "parked", step: "triage", parked: { as: "not-ready", reason: TOO_LARGE, at: AT, verdict: true } } as unknown as JobAt });
    // Rebuilt from the log: no verdict, held all the same.
    const rebuilt = job("A-1", { at: { kind: "parked", step: "triage", parked: { as: "not-ready", reason: TOO_LARGE, at: AT } } as unknown as JobAt });
    const scoped = (size: string) => workItem("A-1", { log: [{ at: AT, by: { who: "Ada", agent: false }, kind: "scope", fields: { size, paths: [] } }] });
    const set = (size: string) => [{ step: 1, path: "/api/item/scope", body: { ref: key("A-1"), size, paths: [] }, status: 200, response: {}, item: "A-1" }] as never;
    assert.match(fires("L1", obs({ items: [item("A-1", NOTHING, { item: scoped("medium"), job: tooLarge })], requests: set("medium") })) ?? "", /A-1 is held for a split, but Ada set its size to medium/);
    assert.equal(fires("L1", obs({ items: [item("A-1", NOTHING, { item: scoped("large"), job: tooLarge })], requests: set("large") })), null);
    // Set on another board: held until a tick here reads the line, not after.
    const held = (j: Job, action: Observation["action"] = { kind: "sync" }) => obs({ action, items: [item("A-1", NOTHING, { item: scoped("medium"), job: j })] });
    const unread = obs({ items: [item("A-1", NOTHING, { item: workItem("A-1"), job: tooLarge })] });
    assert.equal(fires("L1", unread, held(tooLarge)), null);
    assert.equal(fires("L1", unread, held(tooLarge, { kind: "tick" })), null);
    assert.match(fires("L1", held(tooLarge), held(tooLarge, { kind: "tick" })) ?? "", /Ada set its size to medium/);
    assert.match(fires("L1", held(rebuilt), held(rebuilt, { kind: "tick" })) ?? "", /held for a split/);
    // Excused: the remote is down, a write failed, work waits to be pushed, another machine asked, the board said why it stays held.
    const down = { refusedRewrites: 0, down: true, items: 0, retries: 0 };
    assert.equal(fires("L1", { ...held(tooLarge), remote: down }, { ...held(tooLarge, { kind: "tick" }), remote: down }), null);
    assert.equal(fires("L1", held(tooLarge), { ...held(tooLarge, { kind: "tick" }), events: [event(key("A-1"), "orchestrator", "orchestrator.host_write_failed")] }), null);
    const unpushed = { ...tooLarge, unpushed: { since: AT } } as Job;
    assert.equal(fires("L1", held(unpushed), held(unpushed, { kind: "tick" })), null);
    const asked = (j: Job, action: Observation["action"] = { kind: "sync" }) => obs({ machine: "laptop-a", action, items: [item("A-1", NOTHING, { item: { ...scoped("medium"), openQuestions: [{ at: AT, by: { who: "scopesoup", machine: "laptop-b", agent: true }, question: TOO_LARGE, options: [] }] }, job: j })] });
    assert.equal(fires("L1", asked(tooLarge), asked(tooLarge, { kind: "tick" })), null);
    const stays = [{ step: 1, path: "/api/item/scope", body: { ref: key("A-1"), size: "medium", paths: [] }, status: 200, response: { message: "Ada set A-1's size to medium. It stays held for a split: its question could not be answered in its log (offline)." }, item: "A-1" }] as never;
    assert.equal(fires("L1", obs({ items: [item("A-1", NOTHING, { item: scoped("medium"), job: tooLarge })], requests: stays })), null);
  });
  it("L2", "an assign answered with OK is not on the host, or it moved the card (#370)", () => {
    const assigned = (to: string) => [{ step: 1, path: "/api/item/assign", body: { id: "A-1", to }, status: 200, response: {}, item: "A-1" }] as never;
    const heldBy = (who: string, over = {}) => item("A-1", NOTHING, { item: workItem("A-1", { holder: { actor: { id: `${who}@laptop-a`, name: who } }, ...over }) });
    const before = obs({ items: [item("A-1", NOTHING)] });
    assert.equal(fires("L2", before, obs({ items: [heldBy("mira")], requests: assigned("mira") })), null);
    assert.match(fires("L2", before, obs({ items: [item("A-1", NOTHING)], requests: assigned("mira") })) ?? "", /assigned to mira, but the host says nobody holds it/);
    assert.match(fires("L2", before, obs({ items: [heldBy("mira", { backlog: true })], requests: assigned("mira") })) ?? "", /assigning A-1 moved its card/);
    // The assign's write read a lane edit another machine's board made earlier, which this machine had not fetched (seed 347 of the long
    // multiplayer run, #485): that machine moved the card. An edit line of this machine's own does not excuse it.
    const lane = (machine: string) => ({ at: AT, by: { who: "Ada", agent: false, machine }, kind: "edited" as const, fields: { changed: ["lane"] } });
    assert.equal(fires("L2", obs({ machine: "laptop-a", items: [item("A-1", NOTHING)] }), obs({ machine: "laptop-a", items: [heldBy("mira", { backlog: true, log: [lane("laptop-b")] })], requests: assigned("mira") })), null);
    assert.match(fires("L2", obs({ machine: "laptop-a", items: [item("A-1", NOTHING)] }), obs({ machine: "laptop-a", items: [heldBy("mira", { backlog: true, log: [lane("laptop-a")] })], requests: assigned("mira") })) ?? "", /assigning A-1 moved its card/);
  });
  it("N1", "a draft gets a session or an agent's claim (#339)", () => {
    const draft = (over = {}, rest: Partial<ItemObs> = {}) => item("DA-1", NOTHING, { item: workItem("DA-1", { draft: true, proposedBy: { item: { host: "metaBranch", kind: "work", id: "A-1" }, role: "reviewer", id: "abc" }, backlog: true, ...over }), ...rest });
    assert.equal(fires("N1", obs({ items: [draft()] })), null);
    assert.match(fires("N1", obs({ items: [draft({}, { live: [{ id: "s1", role: "triage" }] })] })) ?? "", /the draft DA-1 has a triage session/);
    assert.match(fires("N1", obs({ items: [draft({ holder: { actor: { id: "scopesoup@laptop-a", name: "scopesoup@laptop-a", bot: true } } })] })) ?? "", /the draft DA-1 is claimed by/);
    // Approved, it is an Item like any other.
    assert.equal(fires("N1", obs({ items: [item("DA-1", NOTHING, { live: [{ id: "s1", role: "triage" }] })] })), null);
    // Approved on another machine's board, which then claimed it: this machine, not fetched yet, still has the mark; the host has neither
    // (seeds 341 and 408 of the long multiplayer run, #485).
    const claimed = { holder: { actor: { id: "scopesoup@laptop-b", name: "scopesoup on laptop-b", bot: true } } };
    assert.equal(fires("N1", obs({ machine: "laptop-a", items: [draft(claimed, { host: workItem("DA-1", claimed) })] })), null);
    assert.match(fires("N1", obs({ machine: "laptop-a", items: [draft({}, { host: workItem("DA-1", { draft: true, ...claimed }) })] })) ?? "", /the draft DA-1 is claimed by/);
  });
  it("N1", "a draft loses its mark while open without a person's Approve (#339)", () => {
    const by = { item: { host: "metaBranch", kind: "work" as const, id: "A-1" }, role: "reviewer" as const, id: "abc" };
    const approvedItem = item("DA-1", NOTHING, { item: workItem("DA-1", { proposedBy: by }) });
    assert.equal(fires("N1", obs({ items: [item("DA-1", NOTHING, { item: workItem("DA-1", { proposedBy: by, draft: true }) })] })), null);
    assert.equal(fires("N1", obs({ items: [approvedItem], requests: [{ step: 1, path: "/api/answers", body: { ref: key("DA-1"), answers: [{ answer: "Approve: It becomes an Item (on GitHub or Jira: it moves there)." }] }, status: 200, response: {} }] })), null);
    assert.equal(fires("N1", obs({ items: [item("DA-1", NOTHING, { item: workItem("DA-1", { proposedBy: by, state: "abandoned" }) })] })), null);
    assert.match(fires("N1", obs({ items: [approvedItem] })) ?? "", /the draft DA-1 is open and no draft any more, but no person approved it/);
    assert.match(fires("N1", obs({ items: [approvedItem], requests: [{ step: 1, path: "/api/answer", body: { ref: key("DA-1"), answer: "Deny" }, status: 200, response: {} }] })) ?? "", /no person approved it/);
  });
  it("N3", "the same draft is made twice (#339)", () => {
    const by = (id: string) => ({ item: { host: "metaBranch", kind: "work" as const, id: "A-1" }, role: "reviewer" as const, id });
    assert.equal(fires("N3", obs({ items: [item("DA-1", NOTHING, { item: workItem("DA-1", { proposedBy: by("abc") }) }), item("DA-2", NOTHING, { item: workItem("DA-2", { proposedBy: by("def") }) })] })), null);
    assert.match(fires("N3", obs({ items: [item("DA-1", NOTHING, { item: workItem("DA-1", { proposedBy: by("abc") }) }), item("DA-2", NOTHING, { item: workItem("DA-2", { proposedBy: by("abc"), state: "abandoned" }) })] })) ?? "", /DA-1 and DA-2 are the same draft from A-1, made twice/);
  });
  // A restructuring of A-1 with a new Item under it and an edit of A-2, and the writes of it as the remote saw them.
  const fields = (over: Partial<ItemFields> = {}): ItemFields => ({ title: "T", state: "todo", labels: [], blockedBy: [], body: "Old.", extra: [], ...over });
  const OPS: RestructureOp[] = [
    { op: "create", item: "new-1", title: "T", description: "", verification: "" }, { op: "link", item: "new-1", type: "parent", to: "A-1" },
    { op: "edit", item: "A-2", seen: itemTextHash(fields()), description: "New." },
  ];
  const madeAs = (id: string): ItemWrite => ({ id, after: fields({ body: `Item new-1 of restructuring abc12345 of ${key("A-1")}.`, parent: "A-1" }) });
  const EDITED: ItemWrite = { id: "A-2", before: fields(), after: fields({ body: "New." }) };
  const restructured = (writes: ItemWrite[], over: Partial<Restructured> = {}, host = [workItem("A-1"), workItem("A-2"), workItem("A-3", { parent: workItem("A-1").ref })]) => obs({
    ledger: ledger({ restructured: new Map([["abc12345", { item: key("A-1"), lists: [OPS], writes, on: new Set([`A-2 ${itemTextHash(fields())}`]), now: writes, step: 1, ...over }]]) }),
    hostRead: { version: 1, items: new Map(host.map((each) => [key(each.ref.id), each])) },
  });
  it("O1", "an operation of an accepted restructuring is done twice, not at all, over a newer text, or was never in the list (#395)", () => {
    assert.equal(fires("O1", restructured([madeAs("A-3"), EDITED], { over: "done" })), null);
    assert.equal(fires("O1", restructured([madeAs("A-3")])), null, "halfway, the rest may come later");
    assert.match(fires("O1", restructured([madeAs("A-3"), madeAs("A-4")])) ?? "", /"create new-1" happened 2 times/);
    assert.match(fires("O1", restructured([madeAs("A-3"), EDITED, { ...EDITED, after: fields({ body: "New. New." }) }])) ?? "", /"edit A-2" happened 2 times/);
    const over = { ...EDITED, before: fields({ body: "A person's newer text." }) };
    const chosen = (seen: string) => ({ lists: [[{ op: "edit" as const, item: "A-2", seen: itemTextHash(EDITED.before!), description: "New." }], [{ op: "edit" as const, item: "A-2", seen, description: "New." }]], on: new Set([EDITED.before!, over.before].map((each) => `A-2 ${itemTextHash(each)}`)) });
    assert.equal(fires("O1", restructured([EDITED, over], chosen(itemTextHash(over.before)))), null, "a person wrote over the edit, and accepted to replace that (#390)");
    assert.match(fires("O1", restructured([EDITED, over], chosen(""))) ?? "", /replaced a text it was not made on/);
    assert.match(fires("O1", restructured([madeAs("A-3")], { over: "done" })) ?? "", /it is done, and "edit A-2" never happened/);
    assert.match(fires("O1", restructured([madeAs("A-3"), EDITED], { over: "done" }, [workItem("A-1"), workItem("A-2"), workItem("A-3")])) ?? "", /the link "new-1 parent A-1" is not there/);
    const unlinked = (since: Restructured["since"]) => fires("O1", restructured([madeAs("A-3"), EDITED], { over: "done", now: [EDITED], ...(since ? { since } : {}) }, [workItem("A-1"), workItem("A-2"), workItem("A-3")]));
    const took: ItemWrite = { id: "A-3", before: madeAs("A-3").after, after: { ...madeAs("A-3").after, parent: "A-2" } };
    assert.equal(unlinked([{ after: 1, writes: [took] }]), null, "a person gave it another parent after it was made");
    for (const since of [undefined, [{ after: 0, writes: [took] }], [{ after: 1, writes: [EDITED] }]]) assert.match(unlinked(since) ?? "", /the link "new-1 parent A-1" is not there/);
    const marked = (id: string) => workItem(id, { body: madeAs(id).after.body, parent: workItem("A-1").ref });
    assert.match(fires("O1", restructured([madeAs("A-3")], {}, [workItem("A-1"), workItem("A-2"), marked("A-3"), marked("A-4")])) ?? "", /A-3 and A-4 are both "Item new-1 of restructuring abc12345/);
    assert.match(fires("O1", restructured([{ ...EDITED, before: fields({ body: "A person's newer text." }) }])) ?? "", /replaced a text it was not made on: A person's newer text\./);
    assert.match(fires("O1", restructured([EDITED], { on: new Set() })) ?? "", /replaced a text that triage did not have when it started and nobody chose to replace: Old\./);
    assert.match(fires("O1", restructured([{ id: "A-1", before: fields(), after: fields({ state: "abandoned" }) }])) ?? "", /"close A-1" was written, and no operation asks for it/);
  });
  it("O2", "a restructuring closes an Item with a session on it, or with commits that are not on main (#386)", () => {
    const close: ItemWrite = { id: "A-2", before: fields(), after: fields({ state: "abandoned" }) };
    assert.equal(fires("O2", obs({ items: [item("A-2", NOTHING)] }), restructured([close])), null);
    assert.match(fires("O2", obs({ items: [item("A-2", NOTHING, { live: [{ id: "s1", role: "implement" }] })] }), restructured([close])) ?? "", /closed A-2 with a implement session on it/);
    const g = new FakeGit();
    g.branches.set("scopesoup/A-2", g.commit([g.main], ["a.ts"], "work", "agent"));
    assert.match(fires("O2", obs({ items: [item("A-2", NOTHING)], git: gitObs(g) }), restructured([close])) ?? "", /whose branch has commits that are not on main/);
    const pushed = new FakeGit();
    pushed.remoteBranches.set("scopesoup/A-2", pushed.commit([pushed.main], ["a.ts"], "work", "person"));
    assert.match(fires("O2", obs({ items: [item("A-2", NOTHING)], git: gitObs(pushed) }), restructured([close])) ?? "", /whose pushed branch has commits that are not on main/);
  });
  it("O3", "a restructuring shown without problems cannot be finished (#395)", () => {
    assert.equal(fires("O3", restructured([madeAs("A-3")])), null, "halfway, and not tried again");
    assert.match(fires("O3", restructured([madeAs("A-3")], { stuck: "A-1 already waits on A-2" })) ?? "", /shown without problems and cannot be finished: A-1 already waits on A-2/);
  });
  it("O4", "a restructuring takes a text from the Item that gives it before the one that gets it has it (#395)", () => {
    const gives: ItemWrite = { id: "A-2", before: fields({ body: "Kept.\n\nMoved." }), after: fields({ body: "Kept." }) };
    const gets: ItemWrite = { id: "A-1", before: fields(), after: fields({ body: "Old.\n\nMoved." }) };
    const lists: RestructureOp[][] = [[{ op: "edit", item: "A-2", seen: "", description: "Kept." }, { op: "edit", item: "A-1", seen: "", description: "Old.\n\nMoved." }]];
    assert.match(fires("O4", restructured([gives], { lists })) ?? "", /took "Moved\." from A-2, and no Item it goes to has it/);
    assert.equal(fires("O4", restructured([gets, gives], { lists })), null);
    assert.equal(fires("O4", restructured([gives], { lists: [[lists[0]![0]!]] })), null, "a text that goes nowhere is simply replaced");
  });
  it("O4", "a person's edited list may leave a moved text in no Item where the page warned of it; an unedited list and the order of the writes may not (#438)", () => {
    const gives: ItemWrite = { id: "A-2", before: fields({ body: "Kept.\n\nMoved." }), after: fields({ body: "Kept." }) };
    const gets: ItemWrite = { id: "A-1", before: fields(), after: fields({ body: "Old.\n\nMoved." }) };
    const takes: RestructureOp = { op: "edit", item: "A-2", seen: "", description: "Kept." };
    const puts: RestructureOp = { op: "edit", item: "A-1", seen: "", description: "Old.\n\nMoved." };
    const proposed = [takes, puts];
    const lost = /took "Moved\." from A-2, and no Item it goes to has it/;
    // Their version leaves out the edit of A-1: the page warned, and the loss is theirs.
    assert.equal(fires("O4", restructured([gives], { proposed, lists: [proposed, [takes]] })), null);
    // The same loss from the list as triage proposed it is not.
    assert.match(fires("O4", restructured([gives], { proposed, lists: [proposed] })) ?? "", lost);
    // The order of the writes is still wrong where the edited list puts the text somewhere: it is not lost, only written too early.
    assert.match(fires("O4", restructured([gives], { proposed, lists: [proposed, [takes, { ...puts, description: "Old.\n\nMoved.\n\nMore." }]] })) ?? "", lost);
    const copied: RestructureOp = { op: "create", item: "new-1", title: "T", description: "Moved.", verification: "" };
    assert.match(fires("O4", restructured([gives], { proposed, lists: [proposed, [takes, copied]] })) ?? "", lost, "copied by hand: no warning, so no excuse");
    // An edited list that puts other text where the moved text went still loses it.
    assert.equal(fires("O4", restructured([gives], { proposed, lists: [proposed, [takes, { ...puts, description: "Old." }]] })), null);
  });
  it("R1", "a person's review waits on a change its reviewer did not approve (#462)", () => {
    const parked = (over: Partial<Job>) => obs({ items: [item("A-1", { kind: "person", why: "review" }, { job: job("A-1", { at: { kind: "parked", step: "review", parked: { as: "needs-review", reason: "Review it.", at: AT } }, head: "1".repeat(40), reviewedHead: "1".repeat(40), ...over }) })] });
    assert.match(fires("R1", parked({ review: { verdict: "changes", findings: [{ severity: "must", text: "Fix it." }] } })) ?? "", /did not approve/);
    assert.match(fires("R1", parked({ review: { verdict: "approve", findings: [] }, reviewedHead: undefined })) ?? "", /names no reviewed revision/);
    assert.equal(fires("R1", parked({ review: { verdict: "approve", findings: [] } })), null);
  });
  it("R2", "the merge queue takes a revision no person approved where a person reviews every change (#462)", () => {
    const head = "1".repeat(40);
    const waiting = obs({ personReviews: true, items: [item("A-1", { kind: "person", why: "review" }, { job: job("A-1", { at: { kind: "parked", step: "review", parked: { as: "needs-review", reason: "Review it.", at: AT } }, head, reviewedHead: head, review: { verdict: "approve", findings: [] } }) })] });
    const queued = (personReviews: boolean, sha = head) => obs({ personReviews, items: [item("A-1", { kind: "queue" }, { job: job("A-1", { at: { kind: "parked", step: "review", parked: { as: "queued", reason: "In the queue.", at: AT } }, head: sha, reviewedHead: head, queued: sha, review: { verdict: "approve", findings: [] } }) })] });
    const answer = (text: string) => obs({ personReviews: true, items: waiting.items, requests: [{ step: 1, path: "/api/answer", body: { answer: text }, status: 200, response: {}, item: "A-1" }] });
    assert.match(fires("R2", waiting, queued(true)) ?? "", /which no person approved/);
    assert.equal(fires("R2", waiting, queued(false)), null, "nobody reviews where the setting is off");
    assert.equal(fires("R2", waiting, answer("Approve: into the merge queue"), queued(true)), null);
    assert.match(fires("R2", waiting, answer("Rename the function."), queued(true)) ?? "", /which no person approved/, "findings approve nothing");
    // A commit made while it waited (a chat turn, a push) is not what the person approved: what the queue took is compared.
    assert.match(fires("R2", waiting, answer("Approve: into the merge queue"), queued(true, "2".repeat(40))) ?? "", /2222222, which no person approved/);
    // An Approve on another machine's board or on the host is in the Item's shared record: for the revision the review before it read
    // (#482; multiplayer seed 1, GitHub seed 2).
    const by = { who: "scopesoup", machine: "laptop-b", agent: true };
    const reviewLine = { at: AT, by, kind: "review", fields: { sha: head, verdict: "pass" } };
    const asked = { at: "2026-11-18T10:00:01.000Z", by, kind: "question", fields: { question: "Review it.", parked: "needs-review", set: "1@2026-11-18T10:00:01.000Z" } };
    const given = (text: string) => ({ at: "2026-11-18T10:00:02.000Z", by: { who: "Ada", machine: "laptop-b", agent: false }, kind: "answer", fields: { answer: text, toSet: "1@2026-11-18T10:00:01.000Z" } });
    const logged = (text: string) => obs({ personReviews: true, items: [item("A-1", { kind: "person", why: "review" }, { item: workItem("A-1", { log: [reviewLine, asked, given(text)] }), job: waiting.items[0]!.job! })] });
    assert.equal(fires("R2", waiting, logged("Approve"), queued(true)), null);
    assert.match(fires("R2", waiting, logged("Rename it."), queued(true)) ?? "", /which no person approved/);
    const onHost = (text: string) => obs({ personReviews: true, items: [item("A-1", { kind: "person", why: "review" }, { item: workItem("A-1", { hostRecord: { log: [reviewLine], rewriteRounds: 0, rewriteQuestions: [] }, answers: [{ subject: workItem("A-1").ref, to: "50", question: "Review it.", askedAt: asked.at, review: true, answer: text, by: "kim", at: AT }] }), job: waiting.items[0]!.job! })] });
    assert.equal(fires("R2", waiting, onHost("Approve"), queued(true)), null);
    assert.match(fires("R2", waiting, onHost("Not yet."), queued(true)) ?? "", /which no person approved/);
  });
  it("R6", "the merge queue takes a revision no reviewer approved (#591)", () => {
    const head = "1".repeat(40);
    const ended = (over: Partial<Ledger["ended"][number]> = {}): Ledger["ended"] => [{ step: 1, item: key("A-1"), role: "review", session: "s1", status: "succeeded", settled: true, approved: true, head, ...over }];
    const with_ = (queued: string | undefined, own: Ledger["ended"], elsewhere?: Ledger["ended"]) => obs({ ledger: ledger({ ended: own }), ...(elsewhere ? { endedElsewhere: [elsewhere] } : {}), items: [item("A-1", { kind: "queue" }, { job: job("A-1", queued ? { queued } : {}) })] });
    const before = with_(undefined, []);
    assert.match(fires("R6", before, with_(head, [])) ?? "", /1111111, a revision no reviewer approved/);
    assert.match(fires("R6", before, with_(head, ended({ approved: false }))) ?? "", /no reviewer approved/, "it asked for changes");
    assert.match(fires("R6", before, with_("2".repeat(40), ended())) ?? "", /2222222, a revision/, "a commit since the approval");
    assert.match(fires("R6", before, with_(head, ended({ item: key("A-2") }))) ?? "", /no reviewer approved/, "another Item's");
    assert.equal(fires("R6", before, with_(head, ended())), null);
    // The newest verdict on the revision counts, on any machine.
    const later = ended({ step: 2, session: "s2", approved: false });
    assert.match(fires("R6", before, with_(head, [...ended(), ...later])) ?? "", /no reviewer approved/, "asked for changes after an approval");
    assert.match(fires("R6", before, with_(head, ended(), later)) ?? "", /no reviewer approved/, "asked for changes on another machine");
    assert.equal(fires("R6", before, with_(head, [...ended({ approved: false }), ...ended({ step: 2, session: "s2" })])), null, "approved after it asked for changes");
    // With review roles, every role's.
    const roles = (own: Ledger["ended"]) => ({ ...with_(head, own), reviewers: "serial" as const });
    const [security, style] = SIM_REVIEWERS.map((role) => role.name) as [string, string];
    const both = (second: boolean) => roles([...ended({ reviewer: security, approved: !second }), ...ended({ step: 2, session: "s2", reviewer: style, approved: second })]);
    assert.match(fires("R6", before, roles(ended({ reviewer: security }))) ?? "", /no reviewer approved/, "one role alone");
    assert.match(fires("R6", before, both(true)) ?? "", /no reviewer approved/, "security asked for changes, style approved");
    assert.match(fires("R6", before, both(false)) ?? "", /no reviewer approved/, "style asked for changes, security approved");
    assert.equal(fires("R6", before, roles([...ended({ reviewer: security }), ...ended({ step: 2, session: "s2", reviewer: style })])), null);
    assert.equal(fires("R6", before, with_(head, [], ended())), null, "approved on another machine");
  });
  it("R3", "a round of review roles passes though a role failed, or without every role's verdict (#463)", () => {
    const sha = "1".repeat(40);
    const by = { who: "scopesoup", machine: "laptop-a", agent: true };
    const line = (kind: string, fields: Record<string, unknown>) => ({ at: AT, by, kind, fields: { sha, ...fields } });
    const withLog = (log: ReturnType<typeof line>[], reviewers?: "serial" | "parallel") => obs({ ...(reviewers ? { reviewers } : {}), items: [item("A-1", NOTHING, { item: { ...workItem("A-1"), log } })] });
    const both = [line("reviewer", { reviewer: "security", verdict: "pass" }), line("reviewer", { reviewer: "style", verdict: "fail" })];
    assert.match(fires("R3", withLog([...both, line("review", { verdict: "pass" })], "serial")) ?? "", /is "pass", but its roles said security pass, style fail/);
    assert.equal(fires("R3", withLog([...both, line("review", { verdict: "fail" })], "serial")), null);
    assert.match(fires("R3", withLog([both[0]!, line("review", { verdict: "pass" })], "parallel")) ?? "", /has no verdict of style before it/);
    assert.equal(fires("R3", withLog([both[0]!, line("review", { verdict: "pass" })])), null, "a world without roles has one reviewer");
    // An earlier round's verdicts do not count for the next.
    const passing = [line("reviewer", { reviewer: "security", verdict: "pass" }), line("reviewer", { reviewer: "style", verdict: "pass" }), line("review", { verdict: "pass" })];
    assert.match(fires("R3", withLog([...passing, line("review", { verdict: "pass" })], "serial")) ?? "", /has no verdict of security, style/);
  });
  it("R5", "a person's In review pick taken while a round of review roles is under way (#463)", () => {
    const verdict = { role: "security", key: "k", head: "1".repeat(40), review: { verdict: "changes" as const, findings: [{ severity: "must" as const, text: "Quote it." }] } };
    const at = (over: Partial<Job>) => obs({ items: [item("A-1", NOTHING, { job: job("A-1", { at: atStep("review"), head: "1".repeat(40), ...over }) })] });
    const picked = at({ pick: { by: "Ada", to: "in-review" } });
    assert.match(fires("R5", picked, at({ reviewers: [verdict] })) ?? "", /A-1's In review pick was taken while its round of review roles is under way \(security done\)/);
    assert.equal(fires("R5", picked, at({ reviewers: [verdict], pick: { by: "Ada", to: "in-review" } })), null);
    assert.equal(fires("R5", picked, at({})), null, "the round's verdict takes it");
    const asked = obs({ items: at({ reviewers: [verdict] }).items, requests: [{ step: 1, path: "/api/item/move", body: { to: "todo" }, status: 200, response: {}, item: "A-1" }] });
    assert.equal(fires("R5", picked, asked), null, "a person's own change");
  });
  it("Q1", "a question a person answered asked again while the answer stands (#489)", () => {
    const soup = { who: "scopesoup", agent: true, machine: "laptop-a" };
    const ada = { who: "Ada", agent: false, machine: "laptop-a" };
    const LATER = "2026-11-18T10:05:00.000Z";
    const asked = (set: string, asks: string[], at = AT) => ({ at, by: soup, kind: "question", fields: { question: `Triage, round 1: ${asks.join(" ")}`, set: `${set}@${at}`, rewrite: 1, asks } });
    const edited = (fields: Record<string, unknown>) => ({ at: LATER, by: ada, kind: "edited", fields });
    const rejected = { at: LATER, by: ada, kind: "answer", fields: { answer: "Rejected the triage's rewrite: work from the description as it stands." } };
    const text = workItem("A-1", { body: "Do it." });
    const answer = (over: Partial<RecordedAnswer> = {}): RecordedAnswer => ({ subject: text.ref, answer: "yes 10", by: "Ada", at: AT, question: "Should it do part 10?", textHash: itemTextHash(text), ...over });
    const step = (log: LogRecord[], answers: RecordedAnswer[], over: Partial<WorkItem> = {}) => {
      const now = { ...text, ...over, log };
      return obs({ machine: "laptop-a", answers, items: [item("A-1", NOTHING, { item: now, host: now })] });
    };
    const first = [asked("1", ["Should it do part 10?", "Triage proposes a link: A-1 is related to A-2 \"Other\"."])];
    const again = [...first, asked("2", ["Should it do part 10?"], LATER)];
    assert.match(fires("Q1", step(first, [answer()]), step(again, [answer()])) ?? "", /A-1: "Should it do part 10\?" was asked again at .*, though Ada answered it/);
    // Not answered, or answered on another text, or something since that makes the answer stale.
    assert.equal(fires("Q1", step(first, []), step(again, [])), null);
    assert.equal(fires("Q1", step(first, [answer()]), step(again, [answer()], { body: "Do it otherwise." })), null, "the Item's text changed");
    assert.equal(fires("Q1", step(first, [answer()]), step([...first, edited({ changed: ["work"], restart: "triage" }), ...again.slice(1)], [answer()])), null, "a person sent it back to Triage");
    assert.equal(fires("Q1", step(first, [answer()]), step([...first, rejected, ...again.slice(1)], [answer()])), null, "the rewrite was rejected");
    assert.equal(fires("Q1", step(first, [answer()]), step([...first, edited({ changed: ["state"], state: "todo" }), ...again.slice(1)], [answer()])), null, "reopened");
    // A link proposal is asked again after a reject; another machine's question is that machine's knowledge.
    const proposal = answer({ question: "Triage proposes a link: A-1 is related to A-2 \"Other\"." });
    assert.equal(fires("Q1", step(first, [proposal]), step([...first, asked("2", [proposal.question!], LATER)], [proposal])), null);
    const elsewhere = [...first, { ...asked("2", ["Should it do part 10?"], LATER), by: { ...soup, machine: "laptop-b" } }];
    assert.equal(fires("Q1", step(first, [answer()]), step(elsewhere, [answer()])), null);
    // An agent's decision parked alone is one too; Scope Soup's own question on a person's review is asked again for each new state of the work.
    const one = (question: string, parked: string, at = LATER) => ({ at, by: soup, kind: "question", fields: { question, options: [{ label: "yes 10", description: "go" }], parked, set: `2@${at}` } });
    assert.match(fires("Q1", step(first, [answer()]), step([...first, one("Should it do part 10?", "needs-decision")], [answer()])) ?? "", /asked again/);
    const review = "The reviewer approved scopesoup/A-1 at 0000000. A person reviews it before the merge queue.";
    assert.equal(fires("Q1", step(first, [answer({ question: review })]), step([...first, one(review, "needs-review")], [answer({ question: review })])), null);
  });
  it("R4", "a review session that is no role's, on another model, or a parallel one shown earlier sessions (#463)", () => {
    const review = (over: Partial<SessionRequest>, reviewers: "serial" | "parallel" = "parallel") => obs({ reviewers, started: [started("A-1", "review", over)] });
    assert.match(fires("R4", review({})) ?? "", /started as no review role's/);
    assert.match(fires("R4", review({ reviewer: { name: "style", prompt: "Names." } })) ?? "", /the style review of A-1 started on the reviewer's model, not its own/);
    assert.match(fires("R4", review({ reviewer: { name: "security", prompt: "Look." }, vars: { itemTitle: "T", itemBody: "B", history: "Earlier: ..." } })) ?? "", /parallel security review of A-1 was shown earlier sessions/);
    assert.equal(fires("R4", review({ reviewer: { name: "security", prompt: "Look." }, vars: { itemTitle: "T", itemBody: "B", history: "Earlier: ..." } }, "serial")), null);
    assert.equal(fires("R4", review({ reviewer: { name: "style", prompt: "Names." }, model: "model-of-style" })), null);
    assert.equal(fires("R4", obs({ started: [started("A-1", "review")] })), null, "a world without roles");
  });
  it("J1", "Scope Soup chooses to triage again an Item in Backlog (#217)", () => {
    const before = obs({ items: [item("A-1", NOTHING, { card: card("A-1", { lane: "backlog" }), job: job("A-1", { at: atStep("implement") }) })] });
    const chose = { ...event(key("A-1"), "orchestrator", "orchestrator.triage_again"), data: { background: true } };
    assert.match(fires("J1", before, obs({ events: [chose] })) ?? "", /in Backlog and Scope Soup chose to triage it again/);
    // In To do it may; a person's Triage in Backlog writes no such event.
    const inTodo = obs({ items: [item("A-1", NOTHING, { card: card("A-1", { lane: "todo" as never }), job: job("A-1", { at: atStep("implement") }) })] });
    assert.equal(fires("J1", inTodo, obs({ events: [chose] })), null);
  });
  it("J5", "a parent's move leaves an open child behind (#362)", () => {
    const parent = (lane: string) => item("P-1", NOTHING, { card: card("P-1", { lane: lane as never }) });
    const child = (id: string, lane: string, over: Partial<WorkItem> = {}) => item(id, NOTHING, { item: workItem(id, { parent: { host: "metaBranch", kind: "work", id: "P-1" }, ...over }), card: card(id, { lane: lane as never }) });
    const to = (steps: object[]) => [{ step: 1, path: "/api/item/pick", body: { steps }, status: 200, response: {}, item: "P-1" }];
    const toTodo = [{ kind: "move", to: "todo" }];
    assert.match(fires("J5", obs({ requests: to(toTodo), items: [parent("todo"), child("C-1", "backlog")] })) ?? "", /open child C-1 stayed in Backlog/);
    assert.equal(fires("J5", obs({ requests: to(toTodo), items: [parent("todo"), child("C-1", "todo"), child("C-2", "done", { state: "done" })] })), null);
    // Work under way is not behind a parent in To do, and a triage leaves Backlog children in Backlog.
    assert.equal(fires("J5", obs({ requests: to(toTodo), items: [parent("todo"), child("C-1", "in-progress")] })), null);
    assert.equal(fires("J5", obs({ requests: to([{ kind: "move", to: "triage" }]), items: [parent("todo"), child("C-1", "backlog")] })), null);
    // In Backlog, a child whose triage runs stays where it is; one whose job only waits is idle, and goes along (#390).
    const inBacklog = { ...child("C-1", "backlog"), job: job("C-1") };
    assert.equal(fires("J5", obs({ requests: to(toTodo), items: [parent("todo"), { ...inBacklog, w: { kind: "session", role: "triage" } }] })), null);
    assert.match(fires("J5", obs({ requests: to(toTodo), items: [parent("todo"), { ...inBacklog, w: { kind: "start", role: "implement", cause: "backlog" } }] })) ?? "", /open child C-1 stayed in Backlog/);
    // A move that only drops the work of a parent in Backlog leaves it there: its children stay too, and one that went to To do is wrong (#390).
    const stays = item("P-1", NOTHING, { item: workItem("P-1", { backlog: true }), card: card("P-1", { lane: "backlog" }) });
    const went = (path: string, body: object) => [{ step: 1, path, body: body as Record<string, unknown>, status: 200, response: { children: { moved: ["C-1"], stayed: [] } }, item: "P-1" }];
    assert.equal(fires("J5", obs({ requests: to(toTodo), items: [stays, child("C-1", "backlog", { backlog: true })] })), null);
    for (const requests of [went("/api/item/pick", { steps: toTodo }), went("/api/item/move", { to: "todo" })]) {
      assert.match(fires("J5", obs({ requests, items: [stays, child("C-1", "todo")] })) ?? "", /P-1 stayed in Backlog .* C-1 went to To do/);
    }
    // A child a person holds stays; a child moved alone is no parent's move.
    const held = { actor: { id: "Ada@laptop-a", name: "Ada" } };
    assert.equal(fires("J5", obs({ requests: to(toTodo), items: [parent("todo"), child("C-1", "backlog", { holder: held })] })), null);
    assert.equal(fires("J5", obs({ requests: [{ ...to(toTodo)[0]!, item: "C-1" }], items: [parent("todo"), child("C-1", "backlog")] })), null);
    // Back to Backlog: an idle child in To do is left behind; one under way (a job) is never behind.
    const backlog = [{ kind: "lane", lane: "backlog" }];
    assert.match(fires("J5", obs({ requests: to(backlog), items: [parent("backlog"), child("C-1", "todo")] })) ?? "", /stayed in To do/);
    // A child that waits in Blocked on a child of its own is in To do as well (#386).
    assert.match(fires("J5", obs({ requests: to(backlog), items: [parent("backlog"), child("C-1", "blocked")] })) ?? "", /stayed in To do/);
    const running = child("C-2", "in-progress");
    assert.equal(fires("J5", obs({ requests: to(backlog), items: [parent("backlog"), running] })), null);
    assert.equal(fires("J5", obs({ requests: to(backlog), items: [parent("backlog"), { ...child("C-3", "todo"), job: job("C-3") }] })), null);
  });
  it("M1", "a triage starts on a To do Item while a ready In progress Item waits for one (#379)", () => {
    const todo = item("A-1", NOTHING, { item: workItem("A-1") });
    const doing = (over: Partial<WorkItem> = {}, itemOver: Partial<ItemObs> = {}) => item("A-2", { kind: "not-started" }, { item: workItem("A-2", { state: "doing", ...over }), ...itemOver });
    const run = (waiting: ItemObs) => fires("M1", obs({ items: [todo, waiting] }), obs({ items: [todo, waiting], started: [started("A-1", "triage")] }));
    assert.match(run(doing()) ?? "", /triage started on A-1, in To do, while A-2 waits in In progress/);
    // Not ready: held by someone, blocked, asking, in Backlog, or already worked on (a job).
    assert.equal(run(doing({ holder: { actor: { id: "Ada@laptop-a", name: "Ada" } } })), null);
    assert.equal(run(doing({ needsDecision: true })), null);
    assert.equal(run(doing({ backlog: true })), null);
    assert.equal(run(doing({}, { job: job("A-2") })), null);
    assert.equal(run(doing({}, { w: { kind: "blocker", on: ["x"] } })), null);
    // The In progress Item started first: nothing is passed over.
    const both = obs({ items: [todo, doing()], started: [started("A-2", "triage"), started("A-1", "triage")] });
    assert.equal(fires("M1", obs({ items: [todo, doing()] }), both), null);
  });
});

type Shrunk = Omit<RunOptions, "items" | "level" | "slots"> & { items: number; level: number; slots: number };

/** A run the simulator shrank, replayed: it fails the rule on today's code. When the code is fixed, the test is turned round (`holdsOn`). */
async function failsOn(id: string, options: Shrunk, actions: Action[]): Promise<void> {
  const result = await play(1, options as RunOptions, actions, RULES.filter((each) => each.id === id));
  assert.ok(result.failures.some((f) => f.rule === id), `${id} held on the pasted steps`);
}

// (None fail on today's code: known.ts holds the others' seeds, and `failsOn` is kept for the next one.)
void failsOn;

describe("runs built by hand that failed A1 until the To do cards read waitsFor (#542)", { concurrency: 1 }, () => {
  test("A1: a To do Item with no job, behind a running session, is not called ready: its triage is next (#517)", async () => {
    await holdsOn("A1", { items: 3, level: 4, slots: 1, steps: 80, profile: "calm" }, [{ kind: "tick" }]);
  });
  test("A1: new triage held by the cap on what waits for a person, with every slot free, does not say it waits for a slot (#526)", async () => {
    const result = await play(1, { items: 3, level: 4, slots: 2, steps: 80, profile: "calm" } as RunOptions, [
      { kind: "caps", triage: 2, work: 5 },
      { kind: "lane", item: "A-3", to: "backlog" },
      { kind: "tick" },
      // Two triages each park on a question for a person.
      { kind: "end", item: "A-1", v: 1 },
      { kind: "end", item: "A-2", v: 1 },
      { kind: "tick" },
      { kind: "lane", item: "A-3", to: "todo" },
      { kind: "tick" },
    ], RULES.filter((each) => each.id === "A1"));
    assert.deepEqual(result.failures, []);
    // The run reached what the test is about: the tick held new triage by the cap.
    assert.ok(result.events.some((event) => event.includes("new triage waits: 2 things wait for you (it starts below 2)")), "the cap did not hold new triage");
  });
});

describe("runs the simulator shrank, held since their fix (links, #368)", { concurrency: 1 }, () => {
  // Fixed (#368): triage's blockedBy link held the Item at once, with no person's word; now it is a proposal.
  test("K1: seed 5, shrunk: a triage's blockedBy link is acted on before a person accepts it", async () => {
    await holdsOn("K1", { items: 4, level: 4, slots: 1, steps: 80, profile: "calm" }, [
      { kind: "tick" },
      { kind: "end", item: "A-1", v: 643162 },
      { kind: "tick" },
    ]);
  });
});

test("B4: restructuring seed 53, shrunk: a triage's link proposal about an Item a person just closed is off the board at once (#419)", async () => {
  await holdsOn("B4", { items: 6, level: 3, slots: 3, steps: 300, profile: "normal", ageing: true, restructures: true }, [
    { kind: "tick" },
    { kind: "end", item: "A-3", v: 805062 },
    { kind: "tick" },
    { kind: "close", item: "A-2", state: "abandoned" },
  ]);
});

test("B4: seed 3028 with a raised level, shrunk: a person holds the Item whose triage proposed a link to an Item closed since; the proposal goes at the tick after they let go (#543)", async () => {
  await holdsOn("B4", { items: 4, level: 2, slots: 3, steps: 150, profile: "rough" }, [
    { kind: "tick" },
    { kind: "end", item: "A-2", v: 667607 },
    { kind: "tick" },
    { kind: "claim", item: "A-2" },
    { kind: "close", item: "A-4", state: "done" },
    { kind: "tick" },
    { kind: "release", item: "A-2" },
    { kind: "tick" },
  ]);
});

test("A6: seed 930006, shrunk: the level is raised inside a tick that had read the lower one (#543)", async () => {
  await holdsOn("A6", { items: 3, level: 4, slots: 3, steps: 250, profile: "rough", personReviews: true, meanwhile: true }, [
    { kind: "tick" },
    { kind: "end", item: "A-1", v: 962940 },
    { kind: "inside-tick", inner: { kind: "answer", item: "A-1", v: 468772 }, after: 11 },
    { kind: "answer", item: "A-1", v: 755788 },
    { kind: "tick" },
    { kind: "clock", ms: 10800000 },
    { kind: "tick" },
    { kind: "end", item: "A-1", v: 905237 },
    { kind: "level", to: 1 },
    { kind: "inside-tick", inner: { kind: "edit", item: "A-3", v: 797933 }, after: 2 },
    { kind: "clock", ms: 10800000 },
    { kind: "end", item: "A-3", v: 859818 },
    { kind: "end", item: "A-2", v: 87328 },
    { kind: "inside-tick", inner: { kind: "level", to: 3 }, after: 4 },
    { kind: "tick" },
  ]);
});

/** A run the simulator shrank once, replayed: since its fix the rule holds on it. */
async function holdsOn(id: string, options: Shrunk, actions: Action[]): Promise<void> {
  const result = await play(1, options as RunOptions, actions, RULES.filter((each) => each.id === id));
  assert.deepEqual(result.failures.filter((f) => f.rule === id).map((f) => f.message), []);
}

describe("long seeds that broke rules (#450)", { concurrency: 1 }, () => {
  test("A3: long seed 53, shrunk: a lost store's job is not rebuilt while another machine's claim stands, and is at the first tick after", async () => {
    const steps: Action[] = [{ kind: "tick" }, { kind: "end", item: "A-1", v: 795664 }, { kind: "foreign-claim", item: "A-1" }, { kind: "tick" }, { kind: "lose-store" }, { kind: "tick" }];
    await holdsOn("A3", { items: 6, level: 3, slots: 3, steps: 600, profile: "normal", ageing: true }, steps);
    await holdsOn("A3", { items: 6, level: 3, slots: 3, steps: 600, profile: "normal", ageing: true }, [...steps, { kind: "clock", ms: 10800000 }, { kind: "sync" }, { kind: "tick" }, { kind: "tick" }]);
  });
});

describe("a person's change at an await of the tick (#451)", { concurrency: 1 }, () => {
  test("A3: restructuring seed 57, shrunk: an Item closed by a restructuring whose log line was lost is reopened with no question left open", async () => {
    await holdsOn("A3", { items: 3, level: 4, slots: 1, steps: 300, profile: "calm", ageing: true, restructures: true }, [
      { kind: "tick" }, { kind: "end", item: "A-1", v: 497317 }, { kind: "tick" }, { kind: "end", item: "A-2", v: 759935 }, { kind: "tick" },
      { kind: "answer", item: "A-1", v: 229364 }, { kind: "tick" }, { kind: "reopen", item: "A-2" },
    ]);
  });

  /** Two triages have ended; a person acts on A-2 after `after` of the awaited calls of the tick that settles them. Null: it made fewer. */
  async function settling(inner: Action, after: number): Promise<SimWorld | null> {
    const world = new SimWorld({ items: 2, level: 3, slots: 2 });
    await world.init(2);
    for (const action of [{ kind: "tick" }, { kind: "end", item: "A-1", v: 5 }, { kind: "end", item: "A-2", v: 5 }, { kind: "inside-tick", inner, after }] as Action[]) await world.apply(action);
    return world.ledger.seen.get(`meanwhile-${inner.kind}`) ? world : null;
  }
  const eventsOn = (world: SimWorld): string[] => world.store.eventsAfter(0, 10_000).filter((e) => e.subject === key("A-2") && (e.kind.startsWith("orchestrator.") || e.kind === "person.moved")).map((e) => e.kind);

  test("a triage's result is not taken once its Item is moved to Backlog, while the tick is on another Item or on this one", async () => {
    const taken: boolean[] = [];
    for (let after = 0; after < 30; after++) {
      const world = await settling({ kind: "lane", item: "A-2", to: "backlog" }, after);
      if (!world) break;
      const events = eventsOn(world);
      const step = events.indexOf("orchestrator.step");
      // Taken before the move, or never: the next tick drops it.
      assert.ok(step < events.indexOf("person.moved"), `after ${after}: ${events.join(", ")}`);
      await world.apply({ kind: "tick" });
      assert.equal(world.jobs()[key("A-2")], undefined, `after ${after}`);
      const log = world.items().find((each) => each.ref.id === "A-2")!.log ?? [];
      assert.equal(log.some((line) => line.kind === "session"), step >= 0, `after ${after}: its session is in the log only when its result was taken`);
      taken.push(step >= 0);
    }
    assert.ok(taken.includes(false) && taken.includes(true), "the move came before the result was taken, and after");
  });

  test("every live session is the one its job knows, whenever a person picks Triage during the tick that starts it", async () => {
    let acted = 0;
    for (let after = 0; after < 40; after++) {
      const world = new SimWorld({ items: 2, level: 3, slots: 2 });
      await world.init(2);
      world.store.tx(() => saveJobs(world.store, { [key("A-1")]: job("A-1", { at: atStep("implement"), seenInTodo: true, triaged: { at: AT, ...triagedText(world.items()[0]!), blockers: [] }, triage: { ready: true, size: "small", paths: ["src/a.ts"] } }) }));
      let picked: number | undefined;
      const { apply } = world;
      world.apply = async (action: Action): Promise<void> => {
        if (action.kind !== "start-over") return apply.call(world, action);
        picked = (await world.request("POST", "/api/item/move", { ref: key("A-1"), to: "triage" }, "A-1")).status;
      };
      await world.apply({ kind: "inside-tick", inner: { kind: "start-over", item: "A-1" }, after });
      if (picked === undefined) break;
      if (picked === 200) acted++;
      for (const { session } of world.runner.live.values()) {
        const at = world.jobs()[refKey(session.subject)]?.at as { run?: { session?: string } } | undefined;
        assert.equal(at?.run?.session, session.ref.id, `after ${after}: a ${session.role} session runs on ${session.subject.id} that its job does not know`);
      }
    }
    assert.ok(acted > 3, `the pick was taken ${acted} times`);
  });
});

describe("the checker reads what holds a first implement step back as the product does (#390)", { concurrency: 1 }, () => {
  /** A world where A-1 waits at its first implement step on src/a.ts, and `setUp` made what holds it. */
  async function waiting(setUp: (world: SimWorld) => Promise<void>): Promise<SimWorld> {
    const world = new SimWorld({ items: 3, level: 3, slots: 2 });
    await world.init(3);
    world.store.tx(() => saveJobs(world.store, { [key("A-1")]: job("A-1", { at: atStep("implement"), seenInTodo: true, triaged: { at: AT, ...triagedText(world.items()[0]!), blockers: [] }, triage: { ready: true, size: "small", paths: ["src/a.ts"] } }) }));
    await setUp(world);
    return world;
  }
  /** Plays a tick, and returns W of A-1 after it and what A1, A6 and H5 say is wrong; `was` is W before it. */
  async function ticked(world: SimWorld): Promise<{ was: string; w: string; wrong: string[]; started: boolean }> {
    const before = await observe(world, 1, { kind: "sync" }, undefined, 0);
    await world.apply({ kind: "tick" });
    const after = await observe(world, 1, { kind: "tick" }, before, 0);
    const wrong = ["A1", "A6", "H5"].flatMap((id) => fires(id, before, after) ?? []);
    const wOf = (o: Observation): string => wText(o.items.find((each) => each.id === "A-1")!.w);
    return { was: wOf(before), w: wOf(after), wrong, started: world.runner.requests.some((each) => each.subject.id === "A-1") };
  }

  test("an Item another machine holds is busy with a person's paths before any triage (#369; seed 16, wide 297, long 48)", async () => {
    const world = await waiting(async (w) => {
      await w.host.write!.appendLog!({ host: "metaBranch", kind: "work", id: "A-2" }, { kind: "scope", by: { who: "Ada", agent: false }, fields: { size: "small", paths: ["src/a.ts"] } });
      await w.apply({ kind: "foreign-claim", item: "A-2" });
      await w.apply({ kind: "sync" });
    });
    assert.deepEqual(await ticked(world), { was: "start(implement, same-files)", w: "start(implement, same-files)", wrong: [], started: false });
  });

  test("a blocked Item a machine's Scope Soup holds and has not begun is not busy; one an agent claimed itself is", async () => {
    const heldBy = (who: string, by: "blocker" | "child" | "nothing") => waiting(async (w) => {
      const a2 = { host: "metaBranch", kind: "work", id: "A-2" } as const;
      const a3 = { host: "metaBranch", kind: "work", id: "A-3" } as const;
      const other = metaHost({ remote: w.remote, machine: "laptop-b", idPrefix: "B", now: () => w.now() });
      if (by === "blocker") await w.host.write!.editWork!(a2, { blockedBy: [a3] });
      if (by === "child") await w.host.write!.editWork!(a3, { parent: a2 });
      await other.write!.appendLog!(a2, { kind: "session", by: { who: "scopesoup", agent: true }, fields: { role: "triage", ready: true, outcome: "succeeded", paths: ["src/a.ts"] } });
      await other.write!.appendLog!(a2, { kind: "claimed", by: { who, agent: true }, fields: { until: new Date(w.ms + 3600_000).toISOString() } });
      await w.apply({ kind: "sync" });
    });
    const starts = { was: "start(implement, slot)", w: "session(implement)", wrong: [], started: true };
    const waits = { was: "start(implement, same-files)", w: "start(implement, same-files)", wrong: [], started: false };
    assert.deepEqual(await ticked(await heldBy("scopesoup", "nothing")), waits);
    assert.deepEqual(await ticked(await heldBy("scopesoup", "blocker")), starts);
    assert.deepEqual(await ticked(await heldBy("scopesoup", "child")), starts);
    assert.deepEqual(await ticked(await heldBy("helper", "blocker")), waits);
  });

  test("a parent waits on an open child only the host's count tells of (#386; wide seed 219)", async () => {
    const world = await waiting(async (w) => {
      // Held elsewhere, so the tick does not read it for a start.
      await w.apply({ kind: "foreign-claim", item: "A-2" });
      await w.apply({ kind: "sync" });
      await w.host.write!.editWork!({ host: "metaBranch", kind: "work", id: "A-2" }, { parent: { host: "metaBranch", kind: "work", id: "A-1" } });
      // The store has read the parent again (a claim does), and not yet the child.
      const read = (await w.host.work!.listWork()).items.find((each) => each.ref.id === "A-1")!;
      w.store.tx(() => w.store.put(read, "sync", w.now()));
    });
    const { w, wrong, started } = await ticked(world);
    assert.match(w, /^blocker\(/);
    assert.deepEqual({ wrong, started }, { wrong: [], started: false });
  });
});

describe("a parent is a link (#386)", { concurrency: 1 }, () => {
  test("K1: long seed 1, shrunk: a person's Child link is the other Item's parent", async () => {
    await holdsOn("K1", { items: 9, level: 4, slots: 2, steps: 600, profile: "rough", ageing: true }, [{ kind: "tick" }, { kind: "edit", item: "A-6", v: 273771 }]);
  });
  test("A1: long seed 1, shrunk: a lost store with a question open on a parent that also waits on a child", async () => {
    await holdsOn("A1", { items: 9, level: 4, slots: 2, steps: 600, profile: "rough", ageing: true }, [
      { kind: "tick" },
      { kind: "end", item: "A-2", v: 749288 },
      { kind: "tick" },
      { kind: "end", item: "A-3", v: 400489 },
      { kind: "tick" },
      { kind: "edit", item: "A-9", v: 760459 },
      { kind: "lose-store" },
    ]);
  });
});

describe("drafts agents propose (#339)", { concurrency: 1 }, () => {
  // The triage of A-1 proposes a draft (end v 78), with room under the waiting caps (a draft counts as waiting for a person); a person picks Triage on it in Backlog, pulls it into To do, tries
  // to start it and give it away, then approves it.
  // Until then no tick starts it (N1; it fails with either guard taken out: `readyItems`, or the tick's job steps together with the
  // moves' refusal); only the Approve clears its mark (N1); proposed again, it is not made twice (N3).
  const steps: Action[] = [
    { kind: "caps", triage: 5, work: 5 }, { kind: "tick" }, { kind: "end", item: "A-1", v: 78 }, { kind: "tick" }, { kind: "sync" }, { kind: "move", item: "DA-1", v: 3 }, { kind: "tick" },
    { kind: "lane", item: "DA-1", to: "todo" }, { kind: "tick" }, { kind: "clock", ms: 60_000 }, { kind: "tick" },
    { kind: "draft", item: "DA-1", v: 1 }, { kind: "move", item: "DA-1", v: 3 }, { kind: "claim", item: "DA-1" }, { kind: "tick" }, { kind: "tick" },
    { kind: "draft", item: "DA-1", v: 0, decide: "approve" }, { kind: "tick" },
  ];
  test("N1 and N3 hold on a draft a person moves, tries to start, and approves", async () => {
    const result = await play(1, { items: 1, level: 3, slots: 2, steps: 20, profile: "calm" }, steps, RULES.filter((each) => each.id.startsWith("N")));
    assert.deepEqual(result.failures, []);
    assert.deepEqual(["draft-proposed", "lane-todo", "draft-approve"].map((what) => result.seen.get(what) ?? 0), [1, 1, 1]);
  });
});

describe("the checker's own mistakes on long seeds 22 and 90 (#482)", { concurrency: 1 }, () => {
  test("H5 and A6: long seed 22, shrunk: after Stop, a person's In review pick at level 2 waits for the switch, not a slot", async () => {
    const options = { items: 12, level: 2, slots: 2, steps: 600, profile: "normal", ageing: true, personReviews: true, reviewers: "serial" } as const;
    const steps: Action[] = [
      { kind: "tick" }, { kind: "end", item: "A-1", v: 47573 }, { kind: "tick" }, { kind: "clock", ms: 10800000 }, { kind: "tick" }, { kind: "end", item: "A-1", v: 612323 },
      { kind: "tick" }, { kind: "answer", item: "A-1", v: 211483 }, { kind: "move", item: "A-2", v: 390378 }, { kind: "inside-tick", inner: { kind: "reopen", item: "A-12" } },
      { kind: "move", item: "A-1", v: 299025, keen: true }, { kind: "switch", to: "stop" }, { kind: "tick" },
    ];
    await holdsOn("H5", options, steps);
    await holdsOn("A6", options, steps);
  });

  test("A4: long seed 90: a merged job of an Item reopened since is over, and the Item waits as one with no job", () => {
    const sha = "a".repeat(40);
    const merged = job("A-1", { at: { kind: "merged", step: "implement", sha } });
    const input = (item: WorkItem) => ({
      item, job: merged, live: [], open: new Map(), switches: { triage: "started", implement: "started", review: "started" }, level: 3, usageReserve: false, now: AT, liveCount: 0, slots: 1, busy: [], claimant: "scopesoup@laptop-a",
    });
    assert.equal(wText(waitsFor(input(workItem("A-1", { merged: { sha, target: "main", at: AT, reopened: AT } })))), "not-started");
    // Merged and not reopened (its close is owed, say): nothing waits.
    assert.equal(wText(waitsFor(input(workItem("A-1", { merged: { sha, target: "main", at: AT } })))), "nothing");
  });
});

describe("runs the simulator shrank, held since their fix", { concurrency: 1 }, () => {
  // Fixed (#379): a free slot started the triages of To do Items (the older ones) while A-3, marked In progress, waited for its own.
  test("M1: a triage never starts on a To do Item while a ready In progress Item waits for one", async () => {
    await holdsOn("M1", { items: 3, level: 3, slots: 2, steps: 10, profile: "calm" }, [{ kind: "mark-started", item: "A-3" }, { kind: "tick" }]);
  });

  // Fixed (#277): a Triage move named the session line its board had read by machine and time; the triage it asked for wrote its line
  // in the same instant on the same machine, so the restart still held, the job was dropped and rebuilt as a new triage over the cap.
  test("D9: a Triage move over a parked triage, and the triage it asks for in the same instant", async () => {
    await holdsOn("D9", {items: 9, level: 3, slots: 3, steps: 600, profile: "normal", ageing: true}, [
      {kind: "tick"},
      {kind: "end", item: "A-1", v: 553325},
      {kind: "tick"},
      {kind: "end", item: "A-3", v: 534739},
      {kind: "tick"},
      {kind: "end", item: "A-4", v: 761873},
      {kind: "move", item: "A-3", v: 921204},
      {kind: "tick"},
      {kind: "end", item: "A-3", v: 20176},
      {kind: "tick"},
      {kind: "tick"},
    ]);
  });

  // Fixed (#268): a host outage lost the revision line; recovery takes the revision the passing review names, so the merge is found.
  test("E5: the revision line lost to a host outage, merged by the queue, the store lost: no second merge", async () => {
    await holdsOn("E5", {items: 12, level: 4, slots: 2, steps: 600, profile: "normal", ageing: true}, [
      {kind: "close", item: "A-2", state: "done"},
      {kind: "tick"},
      {kind: "close", item: "A-1", state: "done"},
      {kind: "move", item: "A-3", v: 146012},
      {kind: "tick"},
      {kind: "move", item: "A-3", v: 836288},
      {kind: "tick"},
      {kind: "end", item: "A-5", v: 141136},
      {kind: "tick"},
      {kind: "lose-store"},
      {kind: "switch", to: "resume"},
      {kind: "tick"},
      {kind: "host-down", steps: 1},
      {kind: "end", item: "A-5", v: 853882},
      {kind: "tick"},
      {kind: "clock", ms: 60000},
      {kind: "tick"},
      {kind: "end", item: "A-5", v: 139211},
      {kind: "tick"},
      {kind: "queue", item: "A-5", merge: true},
      {kind: "lose-store"},
      {kind: "fair"},
      {kind: "tick"},
      {kind: "end", item: "A-5", v: 67},
      {kind: "tick"},
      {kind: "clock", ms: 1860000},
      {kind: "tick"},
      {kind: "end", item: "A-5", v: 98},
      {kind: "tick"},
      {kind: "clock", ms: 1000},
      {kind: "tick"},
      {kind: "end", item: "A-5", v: 129},
      {kind: "tick"},
      {kind: "queue", item: "A-5", merge: true},
    ]);
  });

  // Fixed (#268): a hand-over finds the reviewed revision on main already (the queue merged it, its notice lost with the store): merged.
  test("E5: merged by the queue, then the store lost: the rebuilt hand-over closes it, nothing is merged again", async () => {
    await holdsOn("E5", {items: 12, level: 4, slots: 2, steps: 600, profile: "normal", ageing: true}, [
      {kind: "close", item: "A-2", state: "done"},
      {kind: "tick"},
      {kind: "close", item: "A-1", state: "done"},
      {kind: "move", item: "A-3", v: 146012},
      {kind: "tick"},
      {kind: "move", item: "A-3", v: 836288},
      {kind: "tick"},
      {kind: "end", item: "A-5", v: 141136},
      {kind: "tick"},
      {kind: "lose-store"},
      {kind: "switch", to: "resume"},
      {kind: "tick"},
      {kind: "end", item: "A-5", v: 853882},
      {kind: "tick"},
      {kind: "clock", ms: 60000},
      {kind: "tick"},
      {kind: "end", item: "A-5", v: 139211},
      {kind: "tick"},
      {kind: "queue", item: "A-5", merge: true},
      {kind: "lose-store"},
      {kind: "fair"},
      {kind: "tick"},
      {kind: "clock", ms: 1860000},
      {kind: "tick"},
      {kind: "end", item: "A-5", v: 98},
      {kind: "tick"},
      {kind: "clock", ms: 1000},
      {kind: "tick"},
      {kind: "end", item: "A-5", v: 129},
      {kind: "tick"},
      {kind: "queue", item: "A-5", merge: true},
    ]);
  });

  // Fixed (#268): a move back to To do drops a hand-over the job owed, so its wait is the drop's.
  test("A1: an escalated hand-over answered, then put back in To do: no hand-over is waited for", async () => {
    await holdsOn("A1", {items: 9, level: 2, slots: 3, steps: 600, profile: "normal", ageing: true}, [
      {kind: "close", item: "A-5", state: "done"},
      {kind: "close", item: "A-2", state: "abandoned"},
      {kind: "tick"},
      {kind: "end", item: "A-3", v: 455629},
      {kind: "close", item: "A-1", state: "abandoned"},
      {kind: "level", to: 1},
      {kind: "tick"},
      {kind: "end", item: "A-7", v: 920581},
      {kind: "tick"},
      {kind: "end", item: "A-4", v: 10737},
      {kind: "end", item: "A-8", v: 728507},
      {kind: "tick"},
      {kind: "answer", item: "A-8", v: 731861},
      {kind: "tick"},
      {kind: "move", item: "A-8", v: 140223},
      {kind: "tick"},
      {kind: "end", item: "A-8", v: 299078},
      {kind: "tick"},
      {kind: "answer", item: "A-8", v: 640417},
      {kind: "move", item: "A-8", v: 118405},
    ]);
  });

  // Fixed (#268): a person's triage in Backlog that waits for the text a proposed rewrite's Accept wrote: the card says so.
  test("A1: Triage picked in Backlog, then a proposed rewrite accepted whose read-back is lost: the card waits for the text", async () => {
    await holdsOn("A1", {items: 5, level: 3, slots: 2, steps: 600, profile: "normal", ageing: true}, [
      {kind: "tick"},
      {kind: "new-item", v: 43420},
      {kind: "end", item: "A-1", v: 23580},
      {kind: "new-item", v: 441631},
      {kind: "end", item: "A-2", v: 867770},
      {kind: "tick"},
      {kind: "answer", item: "A-1", v: 304340},
      {kind: "tick"},
      {kind: "end", item: "A-1", v: 54964},
      {kind: "tick"},
      {kind: "answer", item: "A-1", v: 587039},
      {kind: "tick"},
      {kind: "answer", item: "A-1", v: 857647},
      {kind: "new-item", v: 86385},
      {kind: "end", item: "A-3", v: 620734},
      {kind: "move", item: "A-8", v: 398028},
      {kind: "tick"},
      {kind: "answer", item: "A-2", v: 855481},
      {kind: "end", item: "A-8", v: 121842},
      {kind: "tick"},
      {kind: "move", item: "A-7", v: 588930},
      {kind: "proposed", item: "A-7", v: 510000},
      {kind: "tick"},
    ]);
  });

  // Fixed (#268): the dropped result's event is committed after the job's change, so a paused tick keeps the change.
  test("G1: Triage picked over a running implement session, then a restart: the first tick drops its result once, for good", async () => {
    await holdsOn("G1", {items: 6, level: 3, slots: 3, steps: 600, profile: "calm", ageing: true}, [
      {kind: "tick"},
      {kind: "end", item: "A-3", v: 784039},
      {kind: "tick"},
      {kind: "clock", ms: 1000},
      {kind: "tick"},
      {kind: "move", item: "A-3", v: 164546},
      {kind: "restart"},
      {kind: "tick"},
    ]);
  });

  // Fixed (#268): a rewrite rejected whose read-back is lost: the store's stale question of the settled park asks nothing on the card.
  test("A1: a rewrite rejected whose read-back did not come: the card says the next step, not that it needs a decision", async () => {
    await holdsOn("A1", {items: 12, level: 2, slots: 3, steps: 600, profile: "calm", ageing: true}, [
      {kind: "tick"},
      {kind: "end", item: "A-2", v: 584883},
      {kind: "tick"},
      {kind: "sync"},
      {kind: "answer", item: "A-2", v: 390002},
      {kind: "tick"},
    ]);
  });

  // Held (#268): a job rebuilt from the log counts no parks, so its question line's set is not an earlier park's; the answer names it.
  test("A3: a question parked, the store lost and the job rebuilt, then answered: the question closes on the host", async () => {
    await holdsOn("A3", {items: 7, level: 4, slots: 1, steps: 600, profile: "calm", ageing: true}, [
      {kind: "tick"},
      {kind: "end", item: "A-1", v: 307922},
      {kind: "tick"},
      {kind: "lose-store"},
      {kind: "tick"},
      {kind: "answer", item: "A-1", v: 270589},
    ]);
  });

  // Fixed (#268): two triages running at once each find the other a blocker; the second link would close a ring and is not kept.
  test("H2: A-4's triage finds A-8 a blocker while A-8's triage runs, which then finds A-4 one: no ring", async () => {
    await holdsOn("H2", {items: 11, level: 3, slots: 3, steps: 600, profile: "normal", ageing: true}, [
      {kind: "tick"},
      {kind: "move", item: "A-2", v: 910517},
      {kind: "tick"},
      {kind: "end", item: "A-2", v: 96918},
      {kind: "tick"},
      {kind: "claim", item: "A-7"},
      {kind: "answer", item: "A-2", v: 807226},
      {kind: "end", item: "A-3", v: 391925},
      {kind: "end", item: "A-4", v: 854919},
      {kind: "close", item: "A-5", state: "done"},
      {kind: "tick"},
      {kind: "end", item: "A-8", v: 248149},
      {kind: "tick"},
    ]);
  });

  // The checker's W fixed (#268): a session that ended and is not settled yet keeps its own role, not the step a person's pick set.
  test("F1: Triage picked over a running implement session, which then ends: W stays the implement session until the tick", async () => {
    await holdsOn("F1", {items: 8, level: 2, slots: 2, steps: 600, profile: "normal", ageing: true}, [
      {kind: "claim", item: "A-2"},
      {kind: "close", item: "A-1", state: "done"},
      {kind: "close", item: "A-4", state: "done"},
      {kind: "close", item: "A-3", state: "done"},
      {kind: "close", item: "A-6", state: "abandoned"},
      {kind: "tick"},
      {kind: "end", item: "A-7", v: 35970},
      {kind: "new-item", v: 556275},
      {kind: "tick"},
      {kind: "move", item: "A-8", v: 561826},
      {kind: "tick"},
      {kind: "claim", item: "A-9"},
      {kind: "release", item: "A-9"},
      {kind: "move", item: "A-8", v: 428887, keen: true},
      {kind: "tick"},
      {kind: "end", item: "A-9", v: 894786},
      {kind: "tick"},
      {kind: "answer", item: "A-9", v: 630237},
      {kind: "tick"},
      {kind: "clock", ms: 10800000},
      {kind: "tick"},
      {kind: "move", item: "A-9", v: 785856},
      {kind: "end", item: "A-9", v: 9},
      {kind: "lane", item: "A-10", to: "todo"},
    ]);
  });

  // Fixed (#268): an answer to the park names it, also when the store still reads an earlier park's question.
  test("A3: a rewrite accepted whose read-back is lost, parked not ready, then answered: the not-ready question closes", async () => {
    await holdsOn("A3", {items: 9, level: 4, slots: 3, steps: 600, profile: "normal", ageing: true}, [
      {kind: "tick"},
      {kind: "end", item: "A-3", v: 59958},
      {kind: "tick"},
      {kind: "end", item: "A-4", v: 90194},
      {kind: "level", to: 2},
      {kind: "answer", item: "A-3", v: 6498},
      {kind: "tick"},
      {kind: "answer", item: "A-3", v: 295300},
      {kind: "close", item: "A-6", state: "abandoned"},
      {kind: "tick"},
      {kind: "end", item: "A-3", v: 503417},
      {kind: "end", item: "A-1", v: 181024},
      {kind: "tick"},
      {kind: "main-commit", v: 208949},
      {kind: "tick"},
      {kind: "end", item: "A-1", v: 7487},
      {kind: "close", item: "A-5", state: "abandoned"},
      {kind: "tick"},
      {kind: "end", item: "A-7", v: 724465},
      {kind: "tick"},
      {kind: "sync"},
      {kind: "answer", item: "A-7", v: 353567},
      {kind: "tick"},
      {kind: "answer", item: "A-7", v: 730785},
    ]);
  });

  // Fixed (#268): a move answers the park the store has not read back, also when it still reads an earlier park's question.
  test("A3: a rewrite rejected whose read-back is lost, parked not ready, then Implement anyway: the not-ready question is answered", async () => {
    await holdsOn("A3", {items: 7, level: 2, slots: 2, steps: 600, profile: "normal", ageing: true}, [
      {kind: "tick"},
      {kind: "end", item: "A-1", v: 430985},
      {kind: "tick"},
      {kind: "sync"},
      {kind: "answer", item: "A-1", v: 688638},
      {kind: "tick"},
      {kind: "move", item: "A-1", v: 163135},
    ]);
  });

  // Fixed (#268): a triage's rewrite accepted, and the read-back after the write lost: the card says it waits for the text.
  test("A1: a rewrite accepted whose read-back did not come: the card waits for the text, not for an answer", async () => {
    await holdsOn("A1", {items: 12, level: 2, slots: 2, steps: 600, profile: "normal", ageing: true}, [
      {kind: "tick"},
      {kind: "end", item: "A-1", v: 276319},
      {kind: "tick"},
      {kind: "sync"},
      {kind: "answer", item: "A-1", v: 524467},
      {kind: "tick"},
    ]);
  });

  // Fixed (#268): a person who merges the branch of finished work whose hand-over failed (escalated) makes the Item done.
  test("C2: done but not merged, escalated, then merged by a person: done within the ticks", async () => {
    await holdsOn("C2", {items: 9, level: 2, slots: 1, steps: 600, profile: "calm", ageing: true}, [
      {kind: "tick"},
      {kind: "end", item: "A-1", v: 996598},
      {kind: "tick"},
      {kind: "end", item: "A-2", v: 658503},
      {kind: "tick"},
      {kind: "end", item: "A-3", v: 885157},
      {kind: "tick"},
      {kind: "answer", item: "A-3", v: 347857},
      {kind: "tick"},
      {kind: "end", item: "A-3", v: 501425},
      {kind: "tick"},
      {kind: "clock", ms: 1000},
      {kind: "tick"},
      {kind: "end", item: "A-3", v: 178759},
      {kind: "tick"},
      {kind: "person-merge", item: "A-3"},
      {kind: "tick"},
      {kind: "tick"},
      {kind: "tick"},
    ]);
  });

  // The checker's W fixed (#268): an implement step whose session a limit cut off has begun, so it waits for its timer, not the same files.
  test("A1: an implement session cut off by the limit resumes on its timer, held by no same-files wait", async () => {
    await holdsOn("A1", {items: 9, level: 2, slots: 1, steps: 600, profile: "calm", ageing: true}, [
      {kind: "tick"},
      {kind: "end", item: "A-1", v: 995829},
      {kind: "tick"},
      {kind: "end", item: "A-2", v: 686222},
      {kind: "answer", item: "A-1", v: 715631},
      {kind: "tick"},
      {kind: "answer", item: "A-2", v: 298307},
      {kind: "tick"},
      {kind: "clock", ms: 1000},
      {kind: "tick"},
      {kind: "end", item: "A-1", v: 996598},
      {kind: "tick"},
    ]);
  });

  // Fixed (#268): a lost store does not hand over a change approved before the work was dropped and triaged again.
  test("A1: approved, put back in To do, triaged blocked, then the store is lost: no hand-over is rebuilt", async () => {
    await holdsOn("A1", {items: 7, level: 2, slots: 3, steps: 600, profile: "rough", ageing: true}, [
      {kind: "level", to: 3},
      {kind: "tick"},
      {kind: "end", item: "A-2", v: 534778},
      {kind: "tick"},
      {kind: "clock", ms: 1860000},
      {kind: "tick"},
      {kind: "end", item: "A-2", v: 984367},
      {kind: "tick"},
      {kind: "clock", ms: 60000},
      {kind: "tick"},
      {kind: "end", item: "A-2", v: 752435},
      {kind: "tick"},
      {kind: "move", item: "A-2", v: 973302, keen: true},
      {kind: "move", item: "A-2", v: 51184, keen: true},
      {kind: "tick"},
      {kind: "end", item: "A-2", v: 86247},
      {kind: "tick"},
      {kind: "lose-store"},
      {kind: "tick"},
    ]);
  });

  // Fixed (#268): a step a person picked at a level below its switch runs while the agents are paused; the card says its timer.
  test("A1: Implement anyway at level 1, cut off by a restart: the card says when it starts, not that agents are paused", async () => {
    await holdsOn("A1", {items: 7, level: 3, slots: 2, steps: 600, profile: "rough", ageing: true}, [
      {kind: "close", item: "A-1", state: "abandoned"},
      {kind: "foreign-claim", item: "A-2"},
      {kind: "slots", to: 3},
      {kind: "level", to: 1},
      {kind: "tick"},
      {kind: "end", item: "A-5", v: 411021},
      {kind: "end", item: "A-3", v: 652790},
      {kind: "tick"},
      {kind: "end", item: "A-7", v: 844819},
      {kind: "tick"},
      {kind: "move", item: "A-7", v: 578128},
      {kind: "tick"},
      {kind: "restart"},
      {kind: "tick"},
    ]);
  });

  // Fixed (#268): a step Scope Soup's lost store would rebuild from the log is not rebuilt for an Item a person moved to Backlog.
  test("J1: the store lost after a move to Backlog, and the Item still claimed: no triage starts there", async () => {
    await holdsOn("J1", {items: 3, level: 4, slots: 2, steps: 600, profile: "calm", ageing: true}, [
      {kind: "tick"},
      {kind: "end", item: "A-2", v: 64492},
      {kind: "tick"},
      {kind: "lane", item: "A-2", to: "backlog"},
      {kind: "lose-store"},
      {kind: "switch", to: "resume"},
      {kind: "tick"},
    ]);
  });

  // Fixed (#223): a move's words, written by the park's set before the store read its questions back, answer every question of the set.
  test("A3: a move answers both questions of a park the store has not read back", async () => {
    await holdsOn("A3", {items: 6, level: 2, slots: 2, steps: 600, profile: "rough"}, [
      {kind: "tick"},
      {kind: "end", item: "A-1", v: 784594},
      {kind: "tick"},
      {kind: "move", item: "A-1", v: 848690},
    ]);
  });

  // Fixed (#223): the ceiling is read again right before a start, so one lowered while the tick awaits holds the next start.
  test("D1: slots lowered inside a tick hold the next start", async () => {
    await holdsOn("D1", {items: 9, level: 4, slots: 2, steps: 600, profile: "rough"}, [{ kind: "inside-tick", inner: { kind: "slots", to: 1 } }]);
  });

  // Fixed (#223): a job made again on an Item counts its parks on from the log, so a re-triage's park in the same instant as the one
  // before does not get its set, and the earlier answer does not release it.
  test("A3: a re-triage's questions are not released by the answer to the park before", async () => {
    await holdsOn("A3", {items: 11, level: 3, slots: 2, steps: 600, profile: "calm"}, [
      {kind: "tick"},
      {kind: "end", item: "A-1", v: 997478},
      {kind: "tick"},
      {kind: "end", item: "A-3", v: 399605},
      {kind: "tick"},
      {kind: "answer", item: "A-3", v: 147897},
      {kind: "tick"},
      {kind: "end", item: "A-3", v: 70262},
      {kind: "tick"},
      {kind: "tick"},
    ]);
  });

  // Fixed (#255): a commit no longer forgets what was said, so a tick after a tick that started sessions says its idle line once, new,
  // and the next one says nothing (F3 now tells news from the same words again).
  test("F3: ticks in a row say a standing line once", async () => {
    await holdsOn("F3", { items: 6, level: 4, slots: 2, steps: 80, profile: "normal" }, [{ kind: "tick" }, { kind: "tick" }, { kind: "tick" }]);
  });

  // Fixed (#230): the answer, in the same second as the question and from a name that sorts first, folded before it.
  test("A3: an answer to a not-ready triage closes its question on the host (#230)", async () => {
    await holdsOn("A3", { items: 6, level: 4, slots: 2, steps: 80, profile: "normal" }, [
      { kind: "tick" },
      { kind: "end", item: "A-1", v: 781588 },
      { kind: "tick" },
      { kind: "answer", item: "A-1", v: 672227 },
    ]);
  });

  test("I2 and C3: an Item closed while its triage runs keeps nothing: the session is stopped, the worktree and claim go (#229)", async () => {
    const steps: Action[] = [{ kind: "tick" }, { kind: "close", item: "A-1", state: "abandoned" }, { kind: "tick" }, { kind: "tick" }, { kind: "tick" }];
    await holdsOn("I2", { items: 5, level: 3, slots: 3, steps: 80, profile: "normal" }, steps);
    await holdsOn("C3", { items: 5, level: 3, slots: 3, steps: 80, profile: "normal" }, steps);
  });

  test("G1: a session ended by a restart starts its step again, not counted as a failure, so a third restart does not escalate it (#238)", async () => {
    await holdsOn("G1", { items: 10, level: 3, slots: 3, steps: 600, profile: "rough" }, [
      { kind: "tick" },
      { kind: "end", item: "A-3", v: 951361 },
      { kind: "restart" },
      { kind: "tick" },
      { kind: "level", to: 1 },
      { kind: "clock", ms: 60000 },
      { kind: "switch", to: "resume" },
      { kind: "tick" },
      { kind: "end", item: "A-1", v: 289275 },
      { kind: "tick" },
      { kind: "clock", ms: 60000 },
      { kind: "end", item: "A-5", v: 313800 },
      { kind: "tick" },
      { kind: "restart" },
      { kind: "tick" },
    ]);
  });

  test("I1: the store lost while the host is down: the Items read before still own their branches (the checker's own setup, #238)", async () => {
    await holdsOn("I1", { items: 12, level: 4, slots: 2, steps: 600, profile: "normal" }, [{ kind: "tick" }, { kind: "host-down", steps: 3 }, { kind: "lose-store" }]);
  });

  test("C3: a closed Item's open question ends with it (#229)", async () => {
    await holdsOn("C3", { items: 4, level: 4, slots: 1, steps: 80, profile: "calm" }, [
      { kind: "tick" },
      { kind: "end", item: "A-1", v: 209723 },
      { kind: "tick" },
      { kind: "close", item: "A-1", state: "done" },
      { kind: "tick" },
      { kind: "tick" },
      { kind: "tick" },
    ]);
  });
  // Fixed (#368): a person made a busy Item wait on another that conflicts with it; the other waited for the busy one, so neither moved.
  test("H5: a busy Item blocked by an Item that conflicts with it: the other starts (seed 45)", async () => {
    await holdsOn("H5", { items: 3, level: 3, slots: 2, steps: 600, profile: "normal", ageing: true }, [
      {kind: "tick"},
      {kind: "main-commit", v: 374680},
      {kind: "end", item: "A-1", v: 28692},
      {kind: "move", item: "A-3", v: 652639},
      {kind: "restart"},
      {kind: "tick"},
      {kind: "tick"},
      {kind: "tick"},
      {kind: "tick"},
      {kind: "tick"},
      {kind: "sync"},
      {kind: "tick"},
      {kind: "foreign-claim", item: "A-3"},
      {kind: "clock", ms: 60000},
      {kind: "tick"},
      {kind: "main-commit", v: 491151},
      {kind: "tick"},
      {kind: "tick"},
      {kind: "restart"},
      {kind: "tick"},
      {kind: "tick"},
      {kind: "tick"},
      {kind: "tick"},
      {kind: "tick"},
      {kind: "tick"},
      {kind: "close", item: "A-1", state: "abandoned"},
      {kind: "tick"},
      {kind: "tick"},
      {kind: "main-commit", v: 484540},
      {kind: "tick"},
      {kind: "reopen", item: "A-1"},
      {kind: "tick"},
      {kind: "tick"},
      {kind: "tick"},
      {kind: "tick"},
      {kind: "tick"},
      {kind: "tick"},
      {kind: "tick"},
      {kind: "tick"},
      {kind: "tick"},
      {kind: "tick"},
      {kind: "tick"},
      {kind: "foreign-claim", item: "A-3"},
      {kind: "tick"},
      {kind: "tick"},
      {kind: "tick"},
      {kind: "tick"},
      {kind: "tick"},
      {kind: "tick"},
      {kind: "host-down", steps: 2},
      {kind: "sync"},
      {kind: "tick"},
      {kind: "tick"},
      {kind: "tick"},
      {kind: "tick"},
      {kind: "tick"},
      {kind: "tick"},
      {kind: "tick"},
      {kind: "tick"},
      {kind: "tick"},
      {kind: "tick"},
      {kind: "main-commit", v: 279834},
      {kind: "tick"},
      {kind: "main-commit", v: 374586},
      {kind: "tick"},
      {kind: "sync"},
      {kind: "main-commit", v: 169018},
      {kind: "usage", reserve: true},
      {kind: "tick"},
      {kind: "tick"},
      {kind: "tick"},
      {kind: "tick"},
      {kind: "usage", reserve: false, "pace": true},
      {kind: "tick"},
      {kind: "tick"},
      {kind: "edit", item: "A-2", v: 94871},
      {kind: "tick"},
      {kind: "tick"},
      {kind: "tick"},
      {kind: "tick"},
      {kind: "level", to: 3},
      {kind: "tick"},
      {kind: "tick"},
      {kind: "claim", item: "A-3"},
      {kind: "sync"},
      {kind: "tick"},
      {kind: "restart"},
      {kind: "tick"},
      {kind: "move", item: "A-2", v: 157604},
      {kind: "tick"},
      {kind: "tick"},
      {kind: "tick"},
      {kind: "tick"},
      {kind: "start-over", item: "A-1"},
      {kind: "tick"},
      {kind: "tick"},
      {kind: "tick"},
      {kind: "tick"},
      {kind: "tick"},
      {kind: "tick"},
      {kind: "tick"},
      {kind: "tick"},
      {kind: "tick"},
      {kind: "sync"},
      {kind: "tick"},
      {kind: "tick"},
      {kind: "main-commit", v: 649726},
      {kind: "tick"},
      {kind: "tick"},
      {kind: "tick"},
      {kind: "tick"},
      {kind: "tick"},
      {kind: "main-commit", v: 263558},
      {kind: "tick"},
      {kind: "tick"},
      {kind: "usage", reserve: true},
      {kind: "restart"},
      {kind: "tick"},
      {kind: "tick"},
      {kind: "tick"},
      {kind: "tick"},
      {kind: "tick"},
      {kind: "tick"},
      {kind: "tick"},
      {kind: "tick"},
      {kind: "sync"},
      {kind: "tick"},
      {kind: "reopen", item: "A-2"},
      {kind: "tick"},
      {kind: "reopen", item: "A-3"},
      {kind: "tick"},
      {kind: "tick"},
      {kind: "tick"},
      {kind: "tick"},
      {kind: "tick"},
      {kind: "tick"},
      {kind: "slots", to: 2},
      {kind: "tick"},
      {kind: "lose-store"},
      {kind: "tick"},
      {kind: "inside-tick", inner: {kind: "lane", item: "A-3", to: "todo"}},
      {kind: "tick"},
      {kind: "main-commit", v: 232922},
      {kind: "tick"},
      {kind: "edit", item: "A-2", v: 139431},
      {kind: "tick"},
      {kind: "tick"},
      {kind: "sync"},
      {kind: "tick"},
      {kind: "tick"},
      {kind: "tick"},
      {kind: "main-commit", v: 14919},
      {kind: "tick"},
      {kind: "tick"},
      {kind: "tick"},
      {kind: "main-commit", v: 443013},
      {kind: "main-commit", v: 339095},
      {kind: "tick"},
      {kind: "main-commit", v: 340883},
      {kind: "tick"},
      {kind: "tick"},
      {kind: "tick"},
      {kind: "main-commit", v: 758898},
      {kind: "tick"},
      {kind: "tick"},
      {kind: "clock", ms: 1000},
      {kind: "tick"},
      {kind: "tick"},
      {kind: "tick"},
      {kind: "tick"},
      {kind: "tick"},
      {kind: "release", item: "A-3"},
      {kind: "tick"},
      {kind: "tick"},
      {kind: "reopen", item: "A-1"},
      {kind: "inside-tick", inner: {kind: "edit", item: "A-1", v: 738284}},
      {kind: "fair"},
      {kind: "lane", item: "A-1", to: "todo"},
      {kind: "lane", item: "A-2", to: "todo"},
      {kind: "lane", item: "A-3", to: "todo"},
      {kind: "sync"},
      {kind: "tick"},
      {kind: "clock", ms: 1000},
      {kind: "tick"},
      {kind: "end", item: "A-2", v: 33},
      {kind: "end", item: "A-3", v: 34},
      {kind: "sync"},
      {kind: "tick"},
      {kind: "clock", ms: 1000},
      {kind: "tick"},
      {kind: "sync"},
      {kind: "tick"},
      {kind: "clock", ms: 1860000},
      {kind: "tick"},
      {kind: "end", item: "A-3", v: 96},
      {kind: "sync"},
      {kind: "tick"},
      {kind: "clock", ms: 1000},
      {kind: "tick"},
      {kind: "restart"},
      {kind: "fair"},
      {kind: "answer", item: "A-3", v: 4},
      {kind: "sync"},
      {kind: "tick"},
      {kind: "clock", ms: 1000},
      {kind: "tick"},
      {kind: "end", item: "A-3", v: 158},
      {kind: "sync"},
      {kind: "tick"},
      {kind: "clock", ms: 1860000},
      {kind: "tick"},
      {kind: "end", item: "A-3", v: 189},
      {kind: "sync"},
      {kind: "tick"},
      {kind: "clock", ms: 1000},
      {kind: "tick"},
      {kind: "end", item: "A-3", v: 220},
      {kind: "sync"},
      {kind: "tick"},
      {kind: "clock", ms: 1000},
    ]);
  });
  // Fixed (#507): with person reviews on, an approved Item whose hand-over to the paused merge queue was owed stayed In review.
  test("A1: an owed hand-over to the merge queue waits in Queued (seed 1, lifecycle)", async () => {
    await holdsOn("A1", { items: 5, level: 4, slots: 2, steps: 80, profile: "rough", personReviews: true }, [
      {"kind":"tick"},
      {"kind":"fair"},
      {"kind":"lane","item":"A-1","to":"todo"},
      {"kind":"release","item":"A-2"},
      {"kind":"lane","item":"A-2","to":"todo"},
      {"kind":"lane","item":"A-4","to":"todo"},
      {"kind":"lane","item":"A-5","to":"todo"},
      {"kind":"lane","item":"A-6","to":"todo"},
      {"kind":"sync"},
      {"kind":"tick"},
      {"kind":"clock","ms":1000},
      {"kind":"tick"},
      {"kind":"end","item":"A-1","v":32},
      {"kind":"end","item":"A-2","v":33},
      {"kind":"end","item":"A-4","v":35},
      {"kind":"sync"},
      {"kind":"tick"},
      {"kind":"clock","ms":1000},
      {"kind":"tick"},
      {"kind":"end","item":"A-1","v":63},
      {"kind":"end","item":"A-2","v":64},
      {"kind":"end","item":"A-4","v":66},
      {"kind":"sync"},
      {"kind":"tick"},
      {"kind":"clock","ms":1860000},
      {"kind":"tick"},
      {"kind":"lane","item":"A-1","to":"backlog"},
      {"kind":"lane","item":"A-1","to":"todo"},
      {"kind":"lane","item":"A-4","to":"backlog"},
      {"kind":"lane","item":"A-4","to":"todo"},
      {"kind":"clock","ms":3660000},
      {"kind":"tick"},
      {"kind":"answer","item":"A-1","v":3},
      {"kind":"answer","item":"A-2","v":3},
      {"kind":"answer","item":"A-4","v":3},
      {"kind":"sync"},
      {"kind":"tick"},
      {"kind":"clock","ms":1000},
      {"kind":"tick"},
      {"kind":"end","item":"A-2","v":126},
      {"kind":"answer","item":"A-2","v":4},
      {"kind":"sync"},
      {"kind":"tick"},
      {"kind":"clock","ms":1000},
      {"kind":"tick"},
      {"kind":"end","item":"A-1","v":156},
      {"kind":"end","item":"A-2","v":157},
      {"kind":"end","item":"A-4","v":159},
      {"kind":"sync"},
      {"kind":"tick"},
      {"kind":"clock","ms":1860000},
      {"kind":"tick"},
      {"kind":"end","item":"A-2","v":188},
      {"kind":"end","item":"A-4","v":190},
      {"kind":"end","item":"A-5","v":191},
      {"kind":"sync"},
      {"kind":"tick"},
      {"kind":"clock","ms":1000},
      {"kind":"tick"},
      {"kind":"answer","item":"A-2","v":7},
      {"kind":"end","item":"A-4","v":221},
      {"kind":"end","item":"A-5","v":222},
      {"kind":"sync"},
      {"kind":"tick"},
      {"kind":"clock","ms":1000},
      {"kind":"tick"},
      {"kind":"answer","item":"A-5","v":8},
      {"kind":"sync"},
      {"kind":"tick"},
      {"kind":"clock","ms":1860000},
      {"kind":"tick"},
    ]);
  });
  test("K4: a link accepted in answers that send the triage round again is written all the same (seed 13)", async () => {
    await holdsOn("K4", { items: 10, level: 4, slots: 2, steps: 600, profile: "normal", ageing: true }, [
      { kind: "tick" },
      { kind: "end", item: "A-2", v: 870598 },
      { kind: "tick" },
      { kind: "answer", item: "A-2", v: 655814 },
    ]);
  });
});
