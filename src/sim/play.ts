// A seeded run: the world, a list of actions drawn by weight (or given, to replay), the rules checked after every step, a fair
// tail at the end, and, on a failure, a report of one screen and the steps shrunk to a pasteable test.

import type { Rule } from "./rules.ts";
import { RULES } from "./rules.ts";
import { GITHUB_RULES, WRITES_OFF_RULES } from "./githubRules.ts";
import type { Observation } from "./observe.ts";
import { observe } from "./observe.ts";
import type { Rng } from "./random.ts";
import { random } from "./random.ts";
import { wText } from "./waits.ts";
import type { Action, WorldOptions } from "./world.ts";
import { numberOf, SimWorld } from "./world.ts";
import type { WorkItem } from "../model/types.ts";
import { refKey } from "../model/types.ts";
import { askOf, keepsOf, owesHandOver, parkedOf, pickedFor } from "../orchestrator/jobs.ts";
import { readProposedRewrites } from "../orchestrator/aboutOthers.ts";
import { mergeQueueOn, switchState } from "../store/control.ts";
import { openBranchQuestion } from "../model/branchQuestion.ts";

export type Profile = "calm" | "normal" | "rough";

export interface RunOptions extends WorldOptions {
  /** Random steps before the fair tail. */
  steps: number;
  profile: Profile;
  /** The person often acts during a tick, at any of its awaits (#451). A profile of its own, so the other runs draw as they did. */
  meanwhile?: boolean;
  /** The long run: losing the store is a step too. */
  long?: boolean;
  /** Print every step (SCOPESOUP_SIM_TRACE=1). */
  trace?: boolean;
}

export interface Failure {
  rule: string;
  step: number;
  message: string;
}

export interface RunResult {
  seed: number;
  options: RunOptions;
  actions: Action[];
  failures: Failure[];
  /** The first failure in full words, one screen, per rule. */
  reports: Map<string, string>;
  seen: Map<string, number>;
  /** Every W kind seen, as `kind` or `person(why)`. */
  waits: Set<string>;
  events: string[];
  steps: number;
  /** Changes merged to main (by a session, the queue or a person's merge of an Item's branch). */
  merges: number;
}

/** The options a seed plays with: 3 to 6 Items (up to 12 in the long run), a level from 2 to 4, 1 to 3 slots, and a profile. */
export function optionsFor(seed: number, long: boolean, steps: number): RunOptions {
  const rnd = random(seed * 7919);
  return {
    items: long ? 3 + rnd.int(10) : 3 + rnd.int(4),
    level: 2 + rnd.int(3),
    slots: 1 + rnd.int(3),
    steps,
    profile: (["calm", "normal", "normal", "rough"] as const)[rnd.int(4)]!,
    long,
    // Every seed of the long run plays a world where triages age and days pass (#217, #264).
    ...(long ? { ageing: true as const } : {}),
    // A third of the seeds have a person review every approved change before the merge queue (#462). Drawn last, so the
    // draws before it stay as they were.
    ...(rnd.int(3) === 0 ? { personReviews: true as const } : {}),
    // A third of the seeds have two review roles, serial or parallel (#463). Drawn after the others, so those stay as they were.
    ...(rnd.int(3) === 0 ? { reviewers: rnd.pick(["serial", "parallel"] as const)! } : {}),
  };
}

/**
 * A person acts on an Item whose work is busy (#268): a session runs on it, it is parked, or it owes a hand-over. They pick a move on
 * its page or decide a proposed rewrite of its description. The long run of the single-machine profile only; the normal run and the
 * multiplayer runs draw as they did.
 */
const BUSY: Record<Profile, number> = { calm: 3, normal: 6, rough: 8 };
const HOT = 25;

const WEIGHTS: Record<Profile, Record<string, number>> = {
  calm: { tick: 30, end: 22, answer: 22, other: 5, sync: 8, clock: 6, world: 2, restart: 0.5, inside: 0.5 },
  normal: { tick: 30, end: 20, answer: 20, other: 10, sync: 8, clock: 6, world: 4, restart: 1, inside: 1 },
  rough: { tick: 28, end: 18, answer: 16, other: 16, sync: 6, clock: 6, world: 8, restart: 2, inside: 2 },
};

/** Where the Items are on GitHub (src/sim/github.ts): what people do there, and what the network does to Scope Soup's requests. */
const GITHUB: Record<Profile, Record<string, number>> = {
  calm: { people: 8, network: 2 },
  normal: { people: 14, network: 5 },
  rough: { people: 18, network: 12 },
};

function drawOnGithub(rnd: Rng, items: WorkItem[], asking: string[]): Action {
  const v = rnd.int(1_000_000);
  if (asking.length > 0 && rnd.chance(0.5)) return { kind: "on-github", item: rnd.pick(asking)!, act: rnd.chance(0.85) ? "reply" : "delete-comment", v };
  const act = rnd.pick(["describe", "describe", "close", "reopen", "delete-comment", "edit-comment", "label", "label", "link", "link", "assign", "comment"] as const)!;
  const open = items.filter((i) => i.state !== "done" && i.state !== "abandoned").map((i) => i.ref.id);
  const closed = items.filter((i) => i.state === "done" || i.state === "abandoned").map((i) => i.ref.id);
  return { kind: "on-github", item: rnd.pick(act === "reopen" ? closed : open) ?? items[0]?.ref.id ?? "", act, v };
}

/** The `raises` profile's own step, if it is one now: about a finished change whose hand-over failed and waits for the person. */
function raising(world: SimWorld, rnd: Rng, open: readonly WorkItem[], jobs: ReturnType<SimWorld["jobs"]>): Action | null {
  const waiting = open.filter((i) => parkedOf(jobs[refKey(i.ref)])?.retry === "hand-over").map((i) => i.ref.id);
  const { level } = world.configNow;
  if (waiting.length === 0) return level > 2 && rnd.chance(0.1) ? { kind: "level", to: 2 } : null;
  if (!rnd.chance(0.7)) return null;
  if (level < 4) return { kind: "level", to: 4 };
  world.count("answer-after-raise");
  const item = rnd.pick(waiting)!;
  return rnd.chance(0.7) ? { kind: "answer", item, v: rnd.int(1_000_000) } : { kind: "move", item, v: rnd.int(1_000_000), keen: true };
}

/** Draws the next action from what the world shows now. Targets are named by id, so a list replays with parts taken out. */
export function draw(world: SimWorld, rnd: Rng, options: RunOptions): Action {
  const items = world.items();
  const open = items.filter((i) => i.state !== "done" && i.state !== "abandoned");
  const ids = items.map((i) => i.ref.id);
  const v = () => rnd.int(1_000_000);
  const jobs = world.jobs();
  const live = [...world.runner.live.values()].map((l) => l.session.subject.id);
  // What a person may do while an Item's work is busy (#268): its session runs, it is parked, or it owes a hand-over.
  const busy = open.filter((i) => {
    const job = jobs[refKey(i.ref)];
    return live.includes(i.ref.id) || parkedOf(job) !== undefined || owesHandOver(job);
  }).map((i) => i.ref.id);
  const proposed = world.shared ? [] : Object.keys(readProposedRewrites(world.store)).map((key) => key.split(":").pop()!).filter((id) => open.some((i) => i.ref.id === id));
  const both = busy.filter((id) => proposed.includes(id));
  // A change the reviewer approved at the head it is at, not in the merge queue and not picked for it yet: the person asks for its review
  // again, or for the merge queue, also while that review runs again (a Merge queue pick over a review on an approved head, #211 step 3).
  const approved = open.filter((i) => {
    const job = jobs[refKey(i.ref)];
    return job?.review?.verdict === "approve" && job.head !== undefined && job.reviewedHead === job.head && parkedOf(job)?.as !== "queued" && job.at.kind !== "merged" && pickedFor(job, "merge-queue") === undefined;
  }).map((i) => i.ref.id);
  const reviewing = approved.filter((id) => [...world.runner.live.values()].some((l) => l.session.subject.id === id && l.session.role === "review"));
  // The person watches the board: while such a moment lasts (a proposed rewrite on a busy Item, an approved change), they act sooner.
  const hot = both.length > 0 || approved.length > 0;
  const weights: Record<string, number> = { ...WEIGHTS[options.profile], ...(options.meanwhile ? { tick: 12, inside: 20 } : {}), ...(options.long ? { lose: 0.3 } : {}), ...(world.github ? GITHUB[options.profile] : {}), ...(world.shared || !options.long ? {} : { busy: reviewing.length > 0 ? 4 * HOT : hot ? HOT : BUSY[options.profile] }) };
  // A person's Merge queue pick over a session that still runs: the tick that ends that session for it mostly comes before the session
  // ends by itself, so the hand-over owed beside the running session is what the tick reads (#211 step 3, #268).
  const owedOverSession = !world.shared && options.long === true && open.some((i) => owesHandOver(jobs[refKey(i.ref)]) && live.includes(i.ref.id));
  if (owedOverSession && rnd.chance(0.8)) return { kind: "tick" };
  if (world.wantedBack !== undefined && rnd.chance(0.3)) return { kind: "reopen", item: world.wantedBack };
  if (options.raises) {
    const raised = raising(world, rnd, open, jobs);
    if (raised) return raised;
  }
  const kind = rnd.weighted(weights);
  // An abandoned Item asks whether to throw its branch away (#342): its question is answered as any other.
  const asking = [...open.filter((i) => parkedOf(jobs[refKey(i.ref)]) || (i.openQuestions ?? []).length > 0), ...items.filter((i) => i.state === "abandoned" && openBranchQuestion(i))].map((i) => i.ref.id);
  // Drafts agents proposed (#339): a person acts on one now and then. No draw while there is none, so runs without stay as they were.
  const drafts = open.filter((i) => i.draft).map((i) => i.ref.id);
  const person = (): Action => {
    if (drafts.length > 0 && rnd.chance(0.3)) return { kind: "draft", item: rnd.pick(drafts)!, v: v() };
    const roll = rnd.int(16);
    const id = rnd.pick(open.length > 0 ? open.map((i) => i.ref.id) : ids) ?? "A-1";
    if (roll < 3) return { kind: "edit", item: id, v: v() };
    if (roll < 5) return { kind: "close", item: id, state: rnd.chance(0.5) ? "done" : "abandoned" };
    if (roll < 6) {
      const closed = items.filter((i) => i.state === "done" || i.state === "abandoned").map((i) => i.ref.id);
      return { kind: "reopen", item: rnd.pick(closed) ?? id };
    }
    if (roll < 7) return { kind: "claim", item: id };
    if (roll < 8) return { kind: "release", item: rnd.pick(open.filter((i) => i.holder).map((i) => i.ref.id)) ?? id };
    if (roll < 10) return { kind: "move", item: id, v: v() };
    if (roll < 11) return rnd.chance(0.5) ? { kind: "start-over", item: id } : { kind: "lane", item: id, to: rnd.chance(0.7) ? "todo" : "backlog" };
    if (roll < 12) return items.length < (options.long ? 14 : 8) ? { kind: "new-item", v: v() } : { kind: "edit", item: id, v: v() };
    if (roll < 14) return { kind: "switch", to: rnd.pick(["pause", "resume", "resume", "stop"] as const)! };
    if (roll < 15) return { kind: "level", to: rnd.pick([1, 2, 3, 4, 4, 3])! };
    return rnd.chance(0.75) ? { kind: "slots", to: 1 + rnd.int(3) } : ((triage: number) => ({ kind: "caps" as const, triage, work: triage + rnd.int(3) }))(1 + rnd.int(2));
  };
  switch (kind) {
    case "end":
      return live.length > 0 ? { kind: "end", item: rnd.pick(live)!, v: v() } : { kind: "tick" };
    case "answer":
      return asking.length > 0 ? { kind: "answer", item: rnd.pick(asking)!, v: v() } : { kind: "tick" };
    case "other":
      return person();
    case "sync":
      return { kind: "sync" };
    case "clock":
      // Where triages age (#217), half the clock steps are a person's commit on main instead (which may let a day pass).
      if (world.ageing && rnd.chance(0.5)) return { kind: "main-commit", v: v() };
      return { kind: "clock", ms: rnd.pick([1000, 60_000, 31 * 60_000, 3 * 3600_000])! };
    case "world": {
      const roll = rnd.int(7);
      if (roll === 0) return { kind: "main-commit", v: v() };
      if (roll === 1) return { kind: "host-down", steps: 1 + rnd.int(3) };
      // Another machine's agent claims an Item; never a draft, which no agent claims anywhere (#339, N1). Not on GitHub, where the other
      // machine is a real one (`multi.ts`, #543). The one-machine runs on the meta branch keep it: only they lose the store, also while
      // another machine holds an Item, and the multiplayer runs leave that out.
      if (roll === 2 && !world.github) return { kind: "foreign-claim", item: rnd.pick(open.filter((i) => !i.draft).map((i) => i.ref.id)) ?? "A-1" };
      if (roll === 3) {
        const which = rnd.int(10);
        return which < 4 ? { kind: "usage", reserve: true } : which < 7 ? { kind: "usage", reserve: false, pace: true } : { kind: "usage", reserve: false };
      }
      if (roll === 4 && world.queue.waiting.size > 0) return { kind: "queue", item: rnd.pick([...world.queue.waiting.keys()])!.split(":").pop()!, merge: rnd.chance(0.7) };
      const handed = Object.values(jobs).filter((j) => parkedOf(j)?.as === "handed-over" || parkedOf(j)?.as === "escalated").map((j) => j.item.id);
      if (roll === 5 && handed.length > 0) return { kind: "person-merge", item: rnd.pick(handed)! };
      // A person works in the clone while an Item runs: their tag, branch and stash entry are never an agent's (I6).
      if (roll === 6 && live.length > 0) return { kind: "person-refs", v: v() };
      return { kind: "main-commit", v: v() };
    }
    case "busy": {
      // Below level 4 the merge queue is no person's pick (#156): now and then they raise the level while such a change waits,
      // mostly while its review runs again.
      if (approved.length > 0 && world.configNow.level === 3 && rnd.chance(reviewing.length > 0 ? 0.8 : 0.2)) return { kind: "level", to: 4 };
      // Such a change waits while the agents or the merge queue are paused (a restart pauses them): the person resumes them.
      if (approved.length > 0 && (switchState(world.store, "review") !== "started" || !mergeQueueOn(world.store)) && rnd.chance(0.6)) return { kind: "switch", to: "resume" };
      if (both.length > 0 && rnd.chance(0.7)) return { kind: "proposed", item: rnd.pick(both)!, v: v() };
      if (proposed.length > 0 && rnd.chance(0.2)) return { kind: "proposed", item: rnd.pick(proposed)!, v: v() };
      if (reviewing.length > 0 && rnd.chance(0.9)) return { kind: "move", item: rnd.pick(reviewing)!, v: v(), keen: true };
      if (approved.length > 0 && rnd.chance(0.5)) return { kind: "move", item: rnd.pick(approved)!, v: v(), keen: true };
      return busy.length > 0 ? { kind: "move", item: rnd.pick(busy)!, v: v(), ...(rnd.chance(0.5) ? { keen: true as const } : {}) } : { kind: "tick" };
    }
    case "people":
      return drawOnGithub(rnd, items, asking);
    case "network":
      return rnd.chance(0.1) && !world.writesOff ? { kind: "records-down", steps: 1 + rnd.int(3) } : { kind: "network", how: rnd.pick(["unsent", "lost", "lost", "lost-502", "busy", "limit", "behind", "behind", "behind"] as const)!, after: rnd.int(12) };
    case "restart":
      return { kind: "restart" };
    case "lose":
      return { kind: "lose-store" };
    case "inside": {
      const inner = rnd.chance(0.5) && asking.length > 0 ? { kind: "answer" as const, item: rnd.pick(asking)!, v: v() } : person();
      // Half the decisions on a triage's rewrite have the tick inside the request, between its writes to the host (#525).
      if (options.meanwhile && inner.kind === "answer" && askOf(jobs[world.key(inner.item)])?.is === "rewrite" && rnd.chance(0.5)) return { kind: "inside-tick", inner, after: rnd.int(3), request: true };
      // Mostly on an Item whose session is over or that is parked: the tick is about to move it. A start is an await as any other.
      if (options.meanwhile && rnd.chance(0.9)) {
        const moving = open.filter((i) => jobs[refKey(i.ref)]).map((i) => i.ref.id);
        const onMoving = moving.length > 0 && inner.kind !== "answer" && rnd.chance(0.6);
        return { kind: "inside-tick", inner: onMoving ? (rnd.chance(0.5) ? { kind: "move", item: rnd.pick(moving)!, v: v() } : { kind: "lane", item: rnd.pick(moving)!, to: rnd.chance(0.5) ? "backlog" : "todo" }) : inner, after: 1 + rnd.int(12) };
      }
      return { kind: "inside-tick", inner };
    }
    default:
      return { kind: "tick" };
  }
}

/** The fair tail, one round: release a person's holds, end each session, answer each ask, merge what was handed over, tick. */
export function fairRound(world: SimWorld, round: number): Action[] {
  const out: Action[] = [];
  const jobs = world.jobs();
  // A hold for a quick answer (#5), which under Fair each Item's implementor asks once: by the Item, Scope Soup restarts while it holds
  // (its wrap-up then runs while the answer arrives), a person drops it to Backlog and pulls it back, or the answer arrives in the hold.
  const holding = world.items().filter((i) => keepsOf(jobs[refKey(i.ref)])?.is === "holding").map((i) => i.ref.id);
  if (holding.some((id) => numberOf(id) % 3 === 0)) out.push({ kind: "restart" }, { kind: "fair" });
  for (const id of holding.filter((each) => numberOf(each) % 3 === 1)) out.push({ kind: "lane", item: id, to: "backlog" }, { kind: "lane", item: id, to: "todo" });
  // A hold that runs out (#338): with the default 1-hour prompt cache a hold lasts about an hour, longer than the round's own steps of
  // the clock, so for half the Items that would be answered within it the clock first runs past it (the answer then meets the wrap-up).
  if (holding.some((id) => numberOf(id) % 6 === 2)) out.push({ kind: "clock", ms: 61 * 60_000 }, { kind: "tick" });
  for (const item of world.items()) {
    // An abandoned Item's question about its branch (#342) is answered too.
    if (item.state === "abandoned" && openBranchQuestion(item)) out.push({ kind: "answer", item: item.ref.id, v: round });
    if (item.state === "done" || item.state === "abandoned") continue;
    const id = item.ref.id;
    const job = jobs[world.key(id)];
    if (item.holder && item.holder.actor.bot !== true) out.push({ kind: "release", item: id });
    // A draft (#339): under Fair a person first pulls it into To do, where it waits six rounds of ticks without being started (N1);
    // then they approve two of three, and deny the rest.
    if (item.draft) {
      const deny = Number(id.split("-").pop()) % 3 === 0;
      if (item.backlog) out.push({ kind: "lane", item: id, to: "todo" });
      else if (round >= 6) out.push({ kind: "draft", item: id, v: round, decide: deny ? "deny" : "approve" });
      continue;
    }
    // Backlog and To do (#221): under Fair a person pulls every Item into To do, again where GitHub still refuses requests at first.
    if (round === 0 || (world.github && item.backlog)) out.push({ kind: "lane", item: id, to: "todo" });
    // With writes off a person closes the issue of a change that merged (#551).
    if (world.writesOff && world.github && item.merged && !item.merged.reopened) out.push({ kind: "on-github", item: id, act: "close", v: round });
    if (world.liveFor(id)) out.push({ kind: "end", item: id, v: round * 31 + numberOf(id) });
    if (parkedOf(job)?.as === "handed-over") out.push({ kind: "person-merge", item: id });
    // An answer given already waits in the log while the work is pushed (#271): the person does not answer it again.
    // On GitHub the person answers every other Item there.
    else if (world.github && numberOf(id) % 2 === 0 && world.github.open(id).length > 0) out.push({ kind: "on-github", item: id, act: "reply", v: round });
    else if ((parkedOf(job) && !(job?.unpushed && (item.openQuestions ?? []).length === 0)) || (item.openQuestions ?? []).length > 0) out.push({ kind: "answer", item: id, v: round });
    if (world.queue.waiting.has(world.key(id))) out.push({ kind: "queue", item: id, merge: true });
  }
  out.push({ kind: "sync" }, { kind: "tick" }, { kind: "clock", ms: round % 3 === 2 ? 31 * 60_000 : 1000 }, { kind: "tick" });
  return out;
}

export interface Played {
  result: RunResult;
  observations?: Observation[];
}

/** The rules of the world the options make. */
export const rulesFor = (options: Pick<RunOptions, "on" | "writesOff">): Rule[] => (options.writesOff ? WRITES_OFF_RULES[options.on ?? "metaBranch"] : options.on === "github" ? GITHUB_RULES : RULES);

/**
 * Plays a run. With `given`, the actions are replayed as they are (the fair tail included), and an action whose target is
 * gone does nothing; without, they are drawn from the seed. `stopAt` ends the run after that step (shrinking).
 */
export async function play(seed: number, options: RunOptions, given?: Action[], rules: Rule[] = rulesFor(options), stopAt = Infinity): Promise<RunResult> {
  const world = new SimWorld(options);
  await world.init(options.items);
  const rnd = random(seed);
  const actions: Action[] = [];
  const failures: Failure[] = [];
  const reports = new Map<string, string>();
  const waits = new Set<string>();
  const memo = new Map<string, Record<string, unknown>>(rules.map((rule) => [rule.id, {}]));
  let prev: Observation | undefined;
  const recent: string[] = [];
  const check = (o: Observation, only?: string): void => {
    for (const each of o.items) waits.add(each.w.kind === "person" ? `person(${each.w.why})` : each.w.kind === "start" ? `start(${each.w.cause})` : each.w.kind);
    // What #223 holds back, so the runs show they reach it: the pace holding a start, and new triage waiting at its cap.
    if (o.tick?.paced) waits.add("tick(paced)");
    for (const capped of o.tick?.capped ?? []) waits.add(capped.startsWith("new triage") ? "tick(triage-capped)" : "tick(work-capped)");
    for (const rule of rules) {
      if (reports.has(rule.id) || (only && rule.id !== only)) continue;
      let message: string | null;
      try {
        message = rule.check(o, prev, memo.get(rule.id)!);
      } catch (error) {
        message = `the check threw: ${error instanceof Error ? error.message : String(error)}`;
      }
      if (!message) continue;
      failures.push({ rule: rule.id, step: o.step, message });
      reports.set(rule.id, report(seed, o, rule.id, message, recent, options.long === true, options.writesOff ? "writesOff" : options.on === "github" ? "github" : "lifecycle"));
    }
  };
  const run = async (action: Action): Promise<void> => {
    world.step = actions.length;
    actions.push(action);
    const before = world.runner.requests.length;
    await world.apply(action);
    const o = await observe(world, seed, action, prev, before);
    // Triages Scope Soup took again on its own (#217), counted as they happen: a lost store takes its events with it.
    for (const e of o.events) if (e.kind === "orchestrator.triage_again") world.count((e.data as Record<string, unknown> | undefined)?.background === true ? "retriage-share" : "retriage-before-start");
    recent.push(`${o.step} ${actionText(action)}`);
    if (recent.length > 8) recent.shift();
    if (options.trace) console.log(`seed ${seed} step ${o.step}: ${actionText(action)} | ${o.items.map((i) => `${i.id} ${wText(i.w)}`).join(" · ")}`);
    check(o);
    prev = o;
  };
  if (given) {
    for (const action of given) {
      if (actions.length > stopAt) break;
      await run(action);
    }
  } else {
    for (let i = 0; i < options.steps; i++) await run(draw(world, rnd, options));
    await run({ kind: "fair" });
    // A store lost just before: the person pulls the Items into To do in the first round, so they are read first.
    if (world.items().length === 0) await run({ kind: "sync" });
    // The tail: N rounds, or until every Item is at an end.
    // Two ticks a round: about 40 ticks plus 25 per Item, as the issue starts N at.
    const rounds = 20 + 12 * (options.restructures ? world.items().length : options.items);
    for (let round = 0; round < rounds; round++) {
      for (const action of fairRound(world, round)) await run(action);
      if (world.items().every((i) => i.state === "done" || i.state === "abandoned")) break;
    }
  }
  if (prev && actions.length <= stopAt) {
    const final: Observation = { ...prev, final: true };
    check(final, "H1");
  }
  const events = world.store.eventsAfter(0, 1_000_000).map((e) => JSON.stringify([e.kind, e.subject ?? "", e.actor, e.data]).replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "uuid"));
  const merges = world.git.mainMoves.filter((m) => m.item).length;
  return { seed, options, actions, failures, reports, seen: world.ledger.seen, waits, events, steps: actions.length, merges };
}

export function actionText(action: Action): string {
  switch (action.kind) {
    case "end":
      return `end the session of ${action.item} (${action.v})`;
    case "answer":
      return `person answers ${action.item} (${action.v})`;
    case "inside-tick":
      if (action.request) return `${actionText(action.inner)}, with a tick inside the request after ${action.after ?? 0} of its writes`;
      return `tick, with inside it${action.after === undefined ? "" : ` after ${action.after} awaits`}: ${actionText(action.inner)}`;
    case "clock":
      return `clock +${action.ms / 1000} s`;
    default: {
      const { kind, ...rest } = action as Record<string, unknown>;
      const args = Object.values(rest).join(" ");
      return args ? `${kind} ${args}` : String(kind);
    }
  }
}

function report(seed: number, o: Observation, rule: string, message: string, recent: string[], long: boolean, file: string): string {
  return [
    `seed ${seed}, step ${o.step}, rule ${rule}: ${message}`,
    `step ${o.step}: ${actionText(o.action)}`,
    `last steps: ${recent.join(" · ")}`,
    `Items: ${o.items.map((i) => `${i.id} W=${wText(i.w)} lane=${i.card?.lane ?? "-"}`).join(" · ")}`,
    `replay: ${long ? "SCOPESOUP_LONG=1 " : ""}SCOPESOUP_SIM_SEED=${seed} node --test src/sim/${file}.property.test.ts`,
  ].join("\n");
}

/**
 * Shrinks a failing run for one rule: cut at the failing step, then take out chunks (halves, quarters, single steps), keeping a
 * removal when the rule still fails. At most 200 replays or 5 s.
 */
export async function shrink(result: RunResult, rule: string): Promise<Action[]> {
  const rules = rulesFor(result.options).filter((r) => r.id === rule);
  const failing = result.failures.find((f) => f.rule === rule);
  if (!failing) return result.actions;
  return shrinkList(result.actions.slice(0, failing.step + 1), async (candidate) => (await play(result.seed, result.options, candidate, rules)).failures.some((f) => f.rule === rule));
}

/** Takes chunks out of a list of steps as long as it `failsStill`: at most 200 replays or `limitMs`. */
export async function shrinkList<T>(steps: readonly T[], failsStill: (candidate: T[]) => Promise<boolean>, limitMs = 5000): Promise<T[]> {
  let list = [...steps];
  const until = Date.now() + limitMs;
  let replays = 0;
  const fails = (candidate: T[]): Promise<boolean> => {
    replays++;
    return failsStill(candidate);
  };
  for (let size = Math.max(1, Math.floor(list.length / 2)); size >= 1; size = Math.floor(size / 2)) {
    for (let at = 0; at < list.length && replays < 200 && Date.now() < until;) {
      const candidate = [...list.slice(0, at), ...list.slice(at + size)];
      if (candidate.length > 0 && (await fails(candidate))) list = candidate;
      else at += size;
    }
    if (replays >= 200 || Date.now() >= until) break;
  }
  return list;
}

/** The shrunk steps as a test to paste into `src/sim/rules.test.ts`. */
export function pasteable(result: RunResult, rule: string, actions: Action[]): string {
  const { items, level, slots, steps, profile, ageing, restructures, on, personReviews, reviewers, writesOff } = result.options;
  return [
    `test("${rule}: seed ${result.seed}, shrunk", async () => {`,
    `  await failsOn("${rule}", ${JSON.stringify({ items, level, slots, steps, profile, ...(ageing ? { ageing } : {}), ...(restructures ? { restructures } : {}), ...(on ? { on } : {}), ...(writesOff ? { writesOff } : {}), ...(personReviews ? { personReviews } : {}), ...(reviewers ? { reviewers } : {}) })}, [`,
    ...actions.map((a) => `    ${JSON.stringify(a)},`),
    "  ]);",
    "});",
  ].join("\n");
}
